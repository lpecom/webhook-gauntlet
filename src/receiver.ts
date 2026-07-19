import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { WebhookPipeline, type PipelineOptions } from "./pipeline.js";
import {
  createDemoHandler,
  createDemoState,
  resetDemoState,
  type DemoState,
} from "./demo-handler.js";
import { SIGNATURE_HEADER } from "./signature.js";

/**
 * The receiver: a plain node:http server that wires
 * verify -> idempotency -> handler -> retry -> DLQ.
 *
 * Routes:
 *  - POST /webhook       signed deliveries
 *  - GET  /healthz       liveness
 *  - GET  /admin/state   processed / skipped-stale / DLQ / pending counts
 *  - POST /admin/replay  { eventId } or { all: true } to re-deliver dead letters
 *  - POST /admin/reset   clear all state (the simulator calls this first)
 *
 * The /admin surface is unauthenticated and exists for the local demo only;
 * it binds to 127.0.0.1 by default. A production receiver would not expose it.
 */

const MAX_BODY_BYTES = 1_000_000;

export interface ReceiverOptions {
  secret: string;
  toleranceSeconds?: number;
  retry?: PipelineOptions["retry"];
  onLog?: (line: string) => void;
}

export interface Receiver {
  server: Server;
  pipeline: WebhookPipeline;
  state: DemoState;
  listen(port?: number, host?: string): Promise<{ port: number; url: string }>;
  close(): Promise<void>;
  reset(): Promise<void>;
}

export function createReceiver(options: ReceiverOptions): Receiver {
  const state = createDemoState();
  const pipeline = new WebhookPipeline({
    secret: options.secret,
    toleranceSeconds: options.toleranceSeconds,
    retry: options.retry,
    handler: createDemoHandler(state),
    onLog: options.onLog,
  });

  async function reset(): Promise<void> {
    await pipeline.idle();
    await pipeline.store.clear();
    await pipeline.dlq.clear();
    resetDemoState(state);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;

    if (req.method === "POST" && path === "/webhook") {
      const body = await readBody(req);
      const rawHeader = req.headers[SIGNATURE_HEADER];
      const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
      const decision = await pipeline.handleDelivery(body, header);
      res.setHeader("x-gauntlet-outcome", decision.outcome);
      respond(res, decision.status, decision);
      return;
    }

    if (req.method === "GET" && path === "/healthz") {
      respond(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && path === "/admin/state") {
      respond(res, 200, {
        pending: pipeline.pending,
        processed: state.processed,
        skippedStale: state.skippedStale,
        deadLetters: await pipeline.dlq.list(),
      });
      return;
    }

    if (req.method === "POST" && path === "/admin/replay") {
      const body = await readBody(req);
      let parsed: { eventId?: unknown };
      try {
        parsed = body.length > 0 ? JSON.parse(body.toString("utf8")) : {};
      } catch {
        respond(res, 400, { error: "invalid_json" });
        return;
      }
      const results =
        typeof parsed.eventId === "string"
          ? [await pipeline.replay(parsed.eventId)]
          : await pipeline.replayAll();
      respond(res, 200, { results });
      return;
    }

    if (req.method === "POST" && path === "/admin/reset") {
      await reset();
      respond(res, 200, { ok: true });
      return;
    }

    respond(res, 404, { error: "not_found" });
  }

  const server = createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      options.onLog?.(`request error: ${message}`);
      if (!res.headersSent) {
        respond(res, message === "body_too_large" ? 413 : 500, {
          error: message === "body_too_large" ? "body_too_large" : "internal_error",
        });
      } else {
        res.end();
      }
    });
  });

  return {
    server,
    pipeline,
    state,
    reset,
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          const address = server.address();
          if (address === null || typeof address === "string") {
            reject(new Error("unexpected server address"));
            return;
          }
          resolve({ port: address.port, url: `http://${host}:${address.port}` });
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function respond(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}
