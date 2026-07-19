import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createReceiver, type Receiver } from "../src/receiver.js";
import { signPayload } from "../src/signature.js";
import type { WebhookEvent } from "../src/types.js";

/**
 * End-to-end tests over real HTTP with real (fast) timers:
 * verify -> idempotency -> handler -> retry -> DLQ -> replay.
 */

const secret = "whsec_receiver_test";

let receiver: Receiver;
let baseUrl: string;

interface AdminState {
  pending: number;
  processed: Array<{ eventId: string; replay: boolean }>;
  skippedStale: Array<{ eventId: string; appliedVersion: number }>;
  deadLetters: Array<{ eventId: string; attempts: number }>;
}

beforeEach(async () => {
  receiver = createReceiver({
    secret,
    retry: {
      maxAttempts: 2,
      baseDelayMs: 20,
      factor: 2,
      maxDelayMs: 100,
      jitter: "none",
    },
  });
  const { url } = await receiver.listen(0);
  baseUrl = url;
});

afterEach(async () => {
  await receiver.close();
});

async function post(
  event: WebhookEvent,
): Promise<{ status: number; body: { outcome?: string; reason?: string } }> {
  const body = JSON.stringify(event);
  const res = await fetch(`${baseUrl}/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "gauntlet-signature": signPayload({ secret, payload: body }),
    },
    body,
  });
  return { status: res.status, body: await res.json() };
}

async function adminState(): Promise<AdminState> {
  const res = await fetch(`${baseUrl}/admin/state`);
  return (await res.json()) as AdminState;
}

async function waitFor(
  predicate: (state: AdminState) => boolean,
  timeoutMs = 3000,
): Promise<AdminState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await adminState();
    if (predicate(state)) return state;
    if (Date.now() > deadline) throw new Error("timed out waiting for state");
    await delay(20);
  }
}

describe("receiver over HTTP", () => {
  it("runs verify, idempotency and the handler end to end", async () => {
    const event: WebhookEvent = {
      id: "evt_http_1",
      type: "payment_intent.succeeded",
      data: { amount: 1200 },
    };

    const first = await post(event);
    expect(first.status).toBe(202);
    expect(first.body.outcome).toBe("accepted");

    await waitFor((s) => s.processed.some((p) => p.eventId === event.id));

    const duplicate = await post(event);
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.outcome).toBe("duplicate");
  });

  it("rejects an unsigned delivery over HTTP", async () => {
    const res = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "evt_unsigned", type: "charge.captured" }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get("x-gauntlet-outcome")).toBe("rejected");
    const body = (await res.json()) as { reason?: string };
    expect(body.reason).toBe("missing_header");
  });

  it("dead-letters a failing event and replays it after the outage passes", async () => {
    const failUntilMs = Date.now() + 300;
    const event: WebhookEvent = {
      id: "evt_http_dlq",
      type: "payout.paid",
      data: { fail_until_ms: failUntilMs },
    };

    const res = await post(event);
    expect(res.status).toBe(202);

    const withDead = await waitFor((s) =>
      s.deadLetters.some((d) => d.eventId === event.id),
    );
    expect(
      withDead.deadLetters.find((d) => d.eventId === event.id)?.attempts,
    ).toBe(2);

    // Wait for the simulated outage to lift, then replay.
    const remaining = failUntilMs - Date.now() + 50;
    if (remaining > 0) await delay(remaining);

    const replayRes = await fetch(`${baseUrl}/admin/replay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ eventId: event.id }),
    });
    const { results } = (await replayRes.json()) as {
      results: Array<{ replayed: boolean }>;
    };
    expect(results[0]?.replayed).toBe(true);

    const after = await adminState();
    expect(after.deadLetters).toHaveLength(0);
    expect(
      after.processed.some((p) => p.eventId === event.id && p.replay === true),
    ).toBe(true);
  });

  it("acknowledges but does not apply stale out-of-order events", async () => {
    const newer: WebhookEvent = {
      id: "evt_v2",
      type: "customer.updated",
      data: { object_id: "cus_7", version: 2 },
    };
    const older: WebhookEvent = {
      id: "evt_v1",
      type: "customer.updated",
      data: { object_id: "cus_7", version: 1 },
    };

    expect((await post(newer)).status).toBe(202);
    await waitFor((s) => s.processed.some((p) => p.eventId === newer.id));

    expect((await post(older)).status).toBe(202);
    const state = await waitFor((s) =>
      s.skippedStale.some((p) => p.eventId === older.id),
    );

    expect(
      state.skippedStale.find((p) => p.eventId === older.id)?.appliedVersion,
    ).toBe(2);
    expect(state.processed.some((p) => p.eventId === older.id)).toBe(false);
  });

  it("resets all state via the admin endpoint", async () => {
    await post({ id: "evt_reset_me", type: "charge.captured" });
    await waitFor((s) => s.processed.length === 1);

    const res = await fetch(`${baseUrl}/admin/reset`, { method: "POST" });
    expect(res.status).toBe(200);

    const state = await adminState();
    expect(state.processed).toHaveLength(0);
    expect(state.deadLetters).toHaveLength(0);

    // Same event id is accepted again after reset.
    const again = await post({ id: "evt_reset_me", type: "charge.captured" });
    expect(again.status).toBe(202);
  });
});
