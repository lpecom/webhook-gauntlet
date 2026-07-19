import { parseArgs } from "node:util";
import { loadDotEnv } from "./env.js";
import { createReceiver } from "./receiver.js";
import { runSimulation } from "./simulator.js";
import { signPayload } from "./signature.js";

/**
 * The `gauntlet` CLI.
 *
 *   gauntlet serve      run the receiver
 *   gauntlet simulate   fire the adversarial barrage and print the scoreboard
 *   gauntlet replay     re-deliver dead-lettered events
 *   gauntlet sign       produce a signature header for manual curl testing
 */

const DEFAULT_PORT = 8787;

/**
 * Built-in demo secret so serve + simulate agree with zero configuration.
 * It is intentionally public and worthless — override it with
 * WEBHOOK_SECRET or --secret for anything beyond the local demo.
 */
export const DEFAULT_SECRET = "whsec_demo_playground_secret";

function intOrUndefined(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Expected a non-negative integer, got "${value}".`);
  }
  return n;
}

function resolveSecret(flag: string | undefined): string {
  return flag ?? process.env.WEBHOOK_SECRET ?? DEFAULT_SECRET;
}

function resolvePort(flag: string | undefined): number {
  return intOrUndefined(flag) ?? intOrUndefined(process.env.PORT) ?? DEFAULT_PORT;
}

function resolveTolerance(flag: string | undefined): number | undefined {
  return intOrUndefined(flag) ?? intOrUndefined(process.env.TOLERANCE_SECONDS);
}

async function serve(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      port: { type: "string" },
      secret: { type: "string" },
      tolerance: { type: "string" },
      "max-attempts": { type: "string" },
      "base-delay-ms": { type: "string" },
    },
  });

  const secret = resolveSecret(values.secret);
  const maxAttempts = intOrUndefined(values["max-attempts"]);
  const baseDelayMs = intOrUndefined(values["base-delay-ms"]);
  const receiver = createReceiver({
    secret,
    toleranceSeconds: resolveTolerance(values.tolerance),
    retry: {
      ...(maxAttempts !== undefined ? { maxAttempts } : {}),
      ...(baseDelayMs !== undefined ? { baseDelayMs } : {}),
    },
    onLog: (line) => console.log(`[receiver] ${line}`),
  });

  const { url } = await receiver.listen(resolvePort(values.port));
  console.log(`webhook-gauntlet receiver listening on ${url}`);
  console.log(`  POST ${url}/webhook        signed deliveries`);
  console.log(`  GET  ${url}/admin/state    processed / stale / dead letters`);
  console.log(`  POST ${url}/admin/replay   re-deliver dead letters`);
  if (secret === DEFAULT_SECRET) {
    console.log(
      "  using the built-in demo secret; set WEBHOOK_SECRET or --secret to override",
    );
  }
  console.log("Press Ctrl+C to stop.");

  process.on("SIGINT", () => {
    console.log("\nshutting down");
    receiver
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
}

async function simulate(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      url: { type: "string" },
      secret: { type: "string" },
      standalone: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });

  const secret = resolveSecret(values.secret);
  let url = values.url ?? `http://127.0.0.1:${resolvePort(undefined)}`;
  let closeReceiver: (() => Promise<void>) | undefined;

  if (values.standalone) {
    const receiver = createReceiver({ secret });
    const listening = await receiver.listen(0);
    url = listening.url;
    closeReceiver = () => receiver.close();
  }

  try {
    const report = await runSimulation({
      url,
      secret,
      log: values.json ? () => {} : console.log,
    });
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    }
    await closeReceiver?.();
    process.exit(report.passed === report.total ? 0 : 1);
  } catch (error) {
    await closeReceiver?.();
    throw error;
  }
}

async function replay(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      url: { type: "string" },
      event: { type: "string" },
      all: { type: "boolean", default: false },
    },
  });

  const url = values.url ?? `http://127.0.0.1:${resolvePort(undefined)}`;
  const body =
    values.event !== undefined ? { eventId: values.event } : { all: true };

  let response: Response;
  try {
    response = await fetch(`${url}/admin/replay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error(`No receiver responding at ${url}. Is "gauntlet serve" running?`);
  }
  const { results } = (await response.json()) as {
    results: Array<{ eventId: string; replayed: boolean; error?: string }>;
  };

  if (results.length === 0) {
    console.log("Dead-letter queue is empty; nothing to replay.");
    process.exit(0);
  }
  let failures = 0;
  for (const result of results) {
    if (result.replayed) {
      console.log(`replayed ${result.eventId}`);
    } else {
      failures++;
      console.log(`failed   ${result.eventId}: ${result.error ?? "unknown error"}`);
    }
  }
  process.exit(failures === 0 ? 0 : 1);
}

async function sign(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      secret: { type: "string" },
      timestamp: { type: "string" },
    },
  });

  let payload = positionals[0];
  if (payload === undefined || payload === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.from(chunk));
    }
    payload = Buffer.concat(chunks).toString("utf8");
  }
  if (payload.length === 0) {
    throw new Error("Nothing to sign: pass a payload argument or pipe it on stdin.");
  }

  const header = signPayload({
    secret: resolveSecret(values.secret),
    payload,
    timestampSeconds: intOrUndefined(values.timestamp),
  });
  console.log(header);
}

function printHelp(): void {
  console.log(`webhook-gauntlet — webhook reliability toolkit

Usage:
  gauntlet serve     [--port ${DEFAULT_PORT}] [--secret <s>] [--tolerance 300]
                     [--max-attempts 3] [--base-delay-ms 250]
  gauntlet simulate  [--url http://127.0.0.1:${DEFAULT_PORT}] [--secret <s>] [--standalone] [--json]
  gauntlet replay    [--url http://127.0.0.1:${DEFAULT_PORT}] [--event <id> | --all]
  gauntlet sign      [--secret <s>] [--timestamp <unix>] '<payload>'   (or pipe on stdin)

Environment (also read from ./.env):
  PORT, WEBHOOK_SECRET, TOLERANCE_SECONDS

The simulator fires valid, tampered, duplicated, out-of-order, expired and
malformed deliveries at the receiver and prints a scoreboard of what was
accepted, rejected, deduped, dead-lettered and replayed.`);
}

async function main(): Promise<void> {
  loadDotEnv();
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "serve":
      return serve(rest);
    case "simulate":
      return simulate(rest);
    case "replay":
      return replay(rest);
    case "sign":
      return sign(rest);
    case undefined:
    case "help":
    case "--help":
    case "-h":
      printHelp();
      return;
    default:
      console.error(`Unknown command: ${command}\n`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
