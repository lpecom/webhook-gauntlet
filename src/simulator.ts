import { setTimeout as delay } from "node:timers/promises";
import { signPayload } from "./signature.js";
import type { WebhookEvent } from "./types.js";

/**
 * The simulator: fires a scripted barrage of hostile and well-behaved
 * deliveries at a running receiver, then scores what actually happened
 * against what a reliable webhook receiver must guarantee. Every line of the
 * scoreboard is an observed behavior, not a claim.
 */

export interface SimulateOptions {
  url: string;
  secret: string;
  log?: (line: string) => void;
}

export interface ScenarioRow {
  index: number;
  name: string;
  pass: boolean;
  actual: string;
}

export interface Tallies {
  accepted: number;
  rejected: number;
  deduped: number;
  deadLettered: number;
  replayed: number;
}

export interface SimulationReport {
  url: string;
  rows: ScenarioRow[];
  tallies: Tallies;
  passed: number;
  total: number;
}

interface AdminState {
  pending: number;
  processed: Array<{ eventId: string; replay: boolean; attempt: number }>;
  skippedStale: Array<{
    eventId: string;
    version: number;
    appliedVersion: number;
  }>;
  deadLetters: Array<{ eventId: string; attempts: number; lastError: string }>;
}

interface DeliveryResponse {
  status: number;
  body: {
    outcome?: string;
    reason?: string;
    eventId?: string;
  };
}

class SimClient {
  constructor(
    private readonly baseUrl: string,
    private readonly secret: string,
    readonly tallies: Tallies,
  ) {}

  /** Sign an arbitrary raw body with the client's secret (current timestamp). */
  signRaw(body: string): string {
    return signPayload({ secret: this.secret, payload: body });
  }

  async deliverRaw(
    body: string,
    header: string | undefined,
  ): Promise<DeliveryResponse> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (header !== undefined) {
      headers["gauntlet-signature"] = header;
    }
    const res = await fetch(`${this.baseUrl}/webhook`, {
      method: "POST",
      headers,
      body,
    });
    const parsed = (await res.json().catch(() => ({}))) as DeliveryResponse["body"];
    if (res.status === 202) this.tallies.accepted++;
    else if (res.status === 200 && parsed.outcome === "duplicate")
      this.tallies.deduped++;
    else if (res.status === 400) this.tallies.rejected++;
    return { status: res.status, body: parsed };
  }

  async deliver(
    event: WebhookEvent,
    options: {
      timestampOffsetSeconds?: number;
      secret?: string;
      tamperAfterSigning?: (body: string) => string;
    } = {},
  ): Promise<DeliveryResponse> {
    const body = JSON.stringify(event);
    const header = signPayload({
      secret: options.secret ?? this.secret,
      payload: body,
      timestampSeconds:
        Math.floor(Date.now() / 1000) + (options.timestampOffsetSeconds ?? 0),
    });
    const finalBody = options.tamperAfterSigning
      ? options.tamperAfterSigning(body)
      : body;
    return this.deliverRaw(finalBody, header);
  }

  async state(): Promise<AdminState> {
    const res = await fetch(`${this.baseUrl}/admin/state`);
    return (await res.json()) as AdminState;
  }

  async reset(): Promise<void> {
    await fetch(`${this.baseUrl}/admin/reset`, { method: "POST" });
  }

  async replay(eventId: string): Promise<{ results: Array<{ replayed: boolean; error?: string }> }> {
    const res = await fetch(`${this.baseUrl}/admin/replay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId }),
    });
    return (await res.json()) as {
      results: Array<{ replayed: boolean; error?: string }>;
    };
  }

  async healthy(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/healthz`);
      return res.ok;
    } catch {
      return false;
    }
  }

  async waitFor(
    predicate: (state: AdminState) => boolean,
    timeoutMs = 8000,
  ): Promise<AdminState> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = await this.state();
      if (predicate(state)) return state;
      if (Date.now() > deadline) {
        throw new Error(`timed out after ${timeoutMs}ms waiting for receiver state`);
      }
      await delay(100);
    }
  }
}

interface ScenarioContext {
  dlqEventId?: string;
  failUntilMs?: number;
}

interface Scenario {
  name: string;
  run(
    client: SimClient,
    ctx: ScenarioContext,
  ): Promise<{ pass: boolean; actual: string }>;
}

function buildScenarios(runId: string): Scenario[] {
  const evt = (
    suffix: string,
    type: string,
    data?: Record<string, unknown>,
  ): WebhookEvent => ({
    id: `evt_${runId}_${suffix}`,
    type,
    created: Math.floor(Date.now() / 1000),
    data,
  });

  return [
    {
      name: "accepts a valid signed event within tolerance",
      async run(client) {
        const event = evt("valid", "payment_intent.succeeded", {
          amount: 1000,
          currency: "eur",
        });
        const res = await client.deliver(event);
        await client.waitFor((s) =>
          s.processed.some((p) => p.eventId === event.id),
        );
        return {
          pass: res.status === 202 && res.body.outcome === "accepted",
          actual: `${res.status} ${res.body.outcome ?? res.body.reason}, then processed`,
        };
      },
    },
    {
      name: "rejects a payload whose signature does not match",
      async run(client) {
        const event = evt("tampered", "payment_intent.succeeded", {
          amount: 1000,
        });
        const res = await client.deliver(event, {
          tamperAfterSigning: (body) =>
            body.replace('"amount":1000', '"amount":999900'),
        });
        return {
          pass: res.status === 400 && res.body.reason === "signature_mismatch",
          actual: `${res.status} ${res.body.reason ?? res.body.outcome}`,
        };
      },
    },
    {
      name: "rejects a signature produced with the wrong secret",
      async run(client) {
        const res = await client.deliver(evt("wrongsecret", "charge.refunded"), {
          secret: "whsec_attacker_guess",
        });
        return {
          pass: res.status === 400 && res.body.reason === "signature_mismatch",
          actual: `${res.status} ${res.body.reason ?? res.body.outcome}`,
        };
      },
    },
    {
      name: "rejects replayed deliveries outside the tolerance window",
      async run(client) {
        const res = await client.deliver(evt("stale-ts", "charge.captured"), {
          timestampOffsetSeconds: -3600,
        });
        return {
          pass:
            res.status === 400 &&
            res.body.reason === "timestamp_out_of_tolerance",
          actual: `${res.status} ${res.body.reason ?? res.body.outcome}`,
        };
      },
    },
    {
      name: "rejects a delivery with no signature header",
      async run(client) {
        const res = await client.deliverRaw(
          JSON.stringify(evt("unsigned", "charge.captured")),
          undefined,
        );
        return {
          pass: res.status === 400 && res.body.reason === "missing_header",
          actual: `${res.status} ${res.body.reason ?? res.body.outcome}`,
        };
      },
    },
    {
      name: "rejects a malformed signature header",
      async run(client) {
        const res = await client.deliverRaw(
          JSON.stringify(evt("malformed-sig", "charge.captured")),
          "t=notanumber,v1=nothex",
        );
        return {
          pass: res.status === 400 && res.body.reason === "malformed_header",
          actual: `${res.status} ${res.body.reason ?? res.body.outcome}`,
        };
      },
    },
    {
      name: "processes a duplicated delivery exactly once",
      async run(client) {
        const event = evt("dup", "invoice.paid", { amount: 4200 });
        const first = await client.deliver(event);
        const second = await client.deliver(event);
        const third = await client.deliver(event);
        const state = await client.waitFor((s) =>
          s.processed.some((p) => p.eventId === event.id),
        );
        const processedCount = state.processed.filter(
          (p) => p.eventId === event.id,
        ).length;
        const pass =
          first.status === 202 &&
          second.status === 200 &&
          second.body.outcome === "duplicate" &&
          third.status === 200 &&
          third.body.outcome === "duplicate" &&
          processedCount === 1;
        return {
          pass,
          actual: `202 then 200 duplicate x2, processed ${processedCount} time(s)`,
        };
      },
    },
    {
      name: "acknowledges but does not apply a stale out-of-order event",
      async run(client) {
        const newer = evt("ooo-v2", "customer.updated", {
          object_id: "cus_42",
          version: 2,
        });
        const older = evt("ooo-v1", "customer.updated", {
          object_id: "cus_42",
          version: 1,
        });
        const resNewer = await client.deliver(newer);
        await client.waitFor((s) =>
          s.processed.some((p) => p.eventId === newer.id),
        );
        const resOlder = await client.deliver(older);
        const state = await client.waitFor((s) =>
          s.skippedStale.some((p) => p.eventId === older.id),
        );
        const skipped = state.skippedStale.find((p) => p.eventId === older.id);
        return {
          pass:
            resNewer.status === 202 &&
            resOlder.status === 202 &&
            skipped !== undefined &&
            skipped.appliedVersion === 2,
          actual: `v2 applied, v1 acked (202) but skipped as stale`,
        };
      },
    },
    {
      name: "rejects malformed JSON without crashing",
      async run(client) {
        // Validly signed garbage: the signature covers raw bytes, so it
        // verifies — the JSON parse is what must fail safely.
        const raw = '{"id": "evt_broken", "type": ';
        const res = await client.deliverRaw(raw, client.signRaw(raw));
        const alive = await client.healthy();
        return {
          pass: res.status === 400 && res.body.reason === "invalid_json" && alive,
          actual: `${res.status} ${res.body.reason ?? res.body.outcome}, receiver still healthy`,
        };
      },
    },
    {
      name: "retries a failing event and dead-letters it after max attempts",
      async run(client, ctx) {
        const failUntilMs = Date.now() + 2500;
        const event = evt("outage", "payout.paid", {
          fail_until_ms: failUntilMs,
        });
        const res = await client.deliver(event);
        const state = await client.waitFor((s) =>
          s.deadLetters.some((d) => d.eventId === event.id),
        );
        const record = state.deadLetters.find((d) => d.eventId === event.id);
        ctx.dlqEventId = event.id;
        ctx.failUntilMs = failUntilMs;
        const pass =
          res.status === 202 && record !== undefined && record.attempts >= 2;
        if (pass) client.tallies.deadLettered++;
        return {
          pass,
          actual: record
            ? `dead-lettered after ${record.attempts} attempts ("${record.lastError}")`
            : "never reached the DLQ",
        };
      },
    },
    {
      name: "replays a dead-lettered event successfully",
      async run(client, ctx) {
        if (ctx.dlqEventId === undefined || ctx.failUntilMs === undefined) {
          return { pass: false, actual: "skipped: no dead-lettered event to replay" };
        }
        // Wait out the simulated outage so the replay can succeed.
        const remaining = ctx.failUntilMs - Date.now() + 250;
        if (remaining > 0) await delay(remaining);
        const replay = await client.replay(ctx.dlqEventId);
        const result = replay.results[0];
        const state = await client.state();
        const reprocessed = state.processed.find(
          (p) => p.eventId === ctx.dlqEventId && p.replay === true,
        );
        const stillDead = state.deadLetters.some(
          (d) => d.eventId === ctx.dlqEventId,
        );
        const pass =
          result !== undefined &&
          result.replayed === true &&
          reprocessed !== undefined &&
          !stillDead;
        if (pass) client.tallies.replayed++;
        return {
          pass,
          actual: pass
            ? "replayed after the outage passed; DLQ empty"
            : `replay result: ${JSON.stringify(result)}, still in DLQ: ${stillDead}`,
        };
      },
    },
  ];
}

const useColor = process.stdout.isTTY === true;
const green = (s: string): string => (useColor ? `[32m${s}[0m` : s);
const red = (s: string): string => (useColor ? `[31m${s}[0m` : s);

function formatRow(row: ScenarioRow, verdictColumn: number): string {
  const label = `  ${String(row.index).padStart(2)}. ${row.name} `;
  const dots = ".".repeat(Math.max(2, verdictColumn - label.length));
  const verdict = row.pass ? green("PASS") : red("FAIL");
  return `${label}${dots} ${verdict}  ${row.actual}`;
}

export async function runSimulation(
  options: SimulateOptions,
): Promise<SimulationReport> {
  const log = options.log ?? console.log;
  const tallies: Tallies = {
    accepted: 0,
    rejected: 0,
    deduped: 0,
    deadLettered: 0,
    replayed: 0,
  };
  const client = new SimClient(options.url, options.secret, tallies);

  if (!(await client.healthy())) {
    throw new Error(
      `No receiver responding at ${options.url}. Start one with "gauntlet serve" (same secret), or use "gauntlet simulate --standalone".`,
    );
  }
  await client.reset();

  const runId = Date.now().toString(36);
  const scenarios = buildScenarios(runId);
  const ctx: ScenarioContext = {};
  const rows: ScenarioRow[] = [];
  const verdictColumn =
    Math.max(...scenarios.map((s) => `  NN. ${s.name} `.length)) + 2;

  log("webhook-gauntlet simulator");
  log(`target: ${options.url}`);
  log("");

  for (const [i, scenario] of scenarios.entries()) {
    let row: ScenarioRow;
    try {
      const result = await scenario.run(client, ctx);
      row = { index: i + 1, name: scenario.name, ...result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      row = { index: i + 1, name: scenario.name, pass: false, actual: `error: ${message}` };
    }
    rows.push(row);
    log(formatRow(row, verdictColumn));
  }

  const passed = rows.filter((r) => r.pass).length;
  log("");
  log(`  ${passed}/${rows.length} guarantees held`);
  log(
    `  deliveries: ${tallies.accepted} accepted | ${tallies.rejected} rejected | ` +
      `${tallies.deduped} deduped | ${tallies.deadLettered} dead-lettered | ${tallies.replayed} replayed`,
  );

  return { url: options.url, rows, tallies, passed, total: rows.length };
}
