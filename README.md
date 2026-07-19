# webhook-gauntlet

**A webhook reliability toolkit: Stripe-style signature verification, idempotent processing, retries with backoff, a dead-letter queue with replay, and an adversarial simulator that demonstrates every guarantee instead of claiming it.**

Zero runtime dependencies. TypeScript on Node built-ins (`node:crypto`, `node:http`). Node 20+.

![The scoreboard printed by npm run demo: all 11 simulator scenarios pass against an in-process receiver](docs/demo-scoreboard.png)

| Screenshot | What it shows |
| --- | --- |
| [demo-scoreboard.png](docs/demo-scoreboard.png) | `npm run demo`: the simulator fires all 11 scenarios at an in-process receiver and prints the scoreboard, 11/11 guarantees held. |
| [serve-and-simulate.png](docs/serve-and-simulate.png) | The two-terminal version: `npm run serve` logging rejections, retries, a dead-letter and a replay live (left) while `npm run simulate` runs the barrage against it (right). |

## Quickstart

```bash
npm install     # installs dev dependencies and compiles TypeScript to dist/
npm test        # 37 tests across 5 files, all named as guarantees; finishes in about a second
npm run demo    # one command: in-process receiver + full barrage + scoreboard
```

Expected result of `npm run demo`: the scoreboard in the screenshot above, ending in `11/11 guarantees held`, and exit code 0. The simulator exits non-zero if any guarantee fails, so the demo doubles as an end-to-end check.

Or the two-terminal version:

```bash
# terminal 1: the receiver (watch it log retries and dead-letters live)
npm run serve

# terminal 2: the barrage
npm run simulate
```

`npm run replay` re-delivers anything left in the dead-letter queue. Scenario 11 already drains it, so right after a simulate run it prints `Dead-letter queue is empty; nothing to replay.` To watch a dead letter happen by hand, see [dead-letter one on purpose](#the-gauntlet-cli) below.

No configuration needed: serve and simulate share a built-in demo secret. Override with `.env` (see `.env.example`) or `--secret`.

## Why I built this

Receiving webhooks correctly is deceptively hard. Delivery is at-least-once, so you get duplicates. Signatures must be verified over the **raw** bytes with a constant-time comparison, or you have a forgery (or timing-oracle) problem. Signed timestamps must be bounded, or captured deliveries can be replayed. Events arrive out of order. Your handler will sometimes be down exactly when the sender gives up retrying, and without a dead-letter queue plus a replay path those events are simply gone.

Every one of those failure modes has bitten me in real payments integrations. My production payments work lives in private repositories, so I built this from scratch as the publishable version of the same problem space: the standard mitigations as a small, readable library, and the part I care about most, a simulator that *proves* each behavior against a running receiver instead of asserting it in prose.

## The gauntlet CLI

Four commands, all defined in `src/cli.ts`. Every flag below exists in the code; defaults in parentheses.

| Command | What it does | Flags |
| --- | --- | --- |
| `gauntlet serve` | Runs the receiver on `node:http` with the demo handler behind it. Logs every decision: rejections with reason codes, attempts, dead-letters, replays. | `--port` (8787), `--secret` (built-in demo secret), `--tolerance` seconds (300), `--max-attempts` (3), `--base-delay-ms` (250) |
| `gauntlet simulate` | Fires the 11-scenario barrage at a receiver and prints the scoreboard. Exits 0 only if every guarantee holds. | `--url` (`http://127.0.0.1:8787`), `--secret`, `--standalone` (spin up an in-process receiver on a random port), `--json` (machine-readable report instead of the scoreboard) |
| `gauntlet replay` | Asks the receiver to re-deliver dead-lettered events via `POST /admin/replay`, then reports per-event success or failure. | `--url`, `--event <id>` for one event or `--all` for the whole queue |
| `gauntlet sign` | Produces a valid `t=...,v1=...` header for a payload, for manual curl testing. Reads the payload from the first argument or stdin. | `--secret`, `--timestamp` unix seconds (now) |

Environment variables `PORT`, `WEBHOOK_SECRET` and `TOLERANCE_SECONDS` are also read, including from a local `.env` file (real environment wins).

Manual delivery with `sign` against a running `npm run serve`:

```bash
BODY='{"id":"evt_1","type":"demo.event"}'
curl -X POST http://127.0.0.1:8787/webhook \
  -H "gauntlet-signature: $(npx gauntlet sign "$BODY")" \
  -d "$BODY"
# -> { "status": 202, "outcome": "accepted", "eventId": "evt_1" }
```

Dead-letter one on purpose: a `fail_until_ms` in the future makes the demo handler throw, so the delivery burns its 3 attempts and lands in the DLQ. Then replay it once the "outage" has passed:

```bash
BODY="{\"id\":\"evt_outage\",\"type\":\"demo.event\",\"data\":{\"fail_until_ms\":$(( ($(date +%s) + 3) * 1000 ))}}"
curl -X POST http://127.0.0.1:8787/webhook \
  -H "gauntlet-signature: $(npx gauntlet sign "$BODY")" \
  -d "$BODY"

sleep 5 && npm run replay   # -> replayed evt_outage
```

## The receiver's HTTP surface

| Route | Purpose |
| --- | --- |
| `POST /webhook` | Signed deliveries. Responds 202 accepted, 200 duplicate, or 400 rejected with a reason code. Bodies over 1 MB get 413. |
| `GET /healthz` | Liveness check. |
| `GET /admin/state` | Pending count, processed events, skipped-stale events, and the dead-letter queue. The simulator polls this to observe outcomes. |
| `POST /admin/replay` | `{ "eventId": "..." }` or `{ "all": true }` to re-deliver dead letters. |
| `POST /admin/reset` | Clears all state. The simulator calls this before a run. |

The `/admin` surface is unauthenticated, binds to 127.0.0.1 by default, and exists only so the simulator and the replay CLI can drive the local demo.

## The 11 simulator scenarios

Each scoreboard line is an observed behavior, not a claim. What each one proves:

| # | Scenario | What it proves |
| --- | --- | --- |
| 1 | accepts a valid signed event within tolerance | The happy path works: 202 on delivery, then the handler actually runs. |
| 2 | rejects a payload whose signature does not match | Tampering after signing is caught: the body is altered post-signature and the receiver answers 400 `signature_mismatch`. |
| 3 | rejects a signature produced with the wrong secret | An attacker who can format the header but lacks the secret gets 400 `signature_mismatch`. |
| 4 | rejects replayed deliveries outside the tolerance window | A capture-and-replay of an hour-old delivery gets 400 `timestamp_out_of_tolerance`. |
| 5 | rejects a delivery with no signature header | Unsigned traffic is refused outright with 400 `missing_header`. |
| 6 | rejects a malformed signature header | Garbage like `t=notanumber,v1=nothex` gets 400 `malformed_header`, not a crash. |
| 7 | processes a duplicated delivery exactly once | The same event delivered three times: first gets 202, the rest get 200 `duplicate`, and the handler runs exactly once. |
| 8 | acknowledges but does not apply a stale out-of-order event | Version 2 arrives before version 1; v1 is acked with 202 (so the sender stops retrying) but never applied over v2. |
| 9 | rejects malformed JSON without crashing | Validly signed garbage: the HMAC verifies, the JSON parse fails, the receiver answers 400 `invalid_json` and stays healthy. |
| 10 | retries a failing event and dead-letters it after max attempts | A simulated downstream outage makes the handler throw; the pipeline retries with backoff and dead-letters after 3 attempts. |
| 11 | replays a dead-lettered event successfully | After the outage window passes, an operator replay processes the event and leaves the DLQ empty. |

The closing tally from a real run: `5 accepted | 6 rejected | 2 deduped | 1 dead-lettered | 1 replayed`.

### What is real vs what is simulated

| Piece | Real or simulated |
| --- | --- |
| HTTP deliveries and responses | Real. The simulator makes actual `fetch` calls to a real `node:http` server. |
| HMAC-SHA256 signing and verification | Real. `node:crypto` with `timingSafeEqual`; the tampered and wrong-secret scenarios fail on real math. |
| Retries, backoff, dead-lettering, replay | Real code paths executing with real timers. |
| The downstream outage | Simulated. The demo handler throws while `now < data.fail_until_ms`, which is how scenario 10 forces the retry path deterministically. |
| The business handler | A demo stand-in (`src/demo-handler.ts`) that records processed events and applies a version guard, instead of doing real business work. |
| Persistence | In-memory only. The idempotency store and DLQ are process-local Maps (see Limitations). |
| The webhook sender | The simulator itself. It plays both well-behaved sender and attacker; no third-party provider is involved. |
| The secret | A public built-in placeholder so the demo needs zero setup. Anything beyond localhost needs `WEBHOOK_SECRET`. |

## Using the library

```ts
import { WebhookPipeline } from "webhook-gauntlet";

const pipeline = new WebhookPipeline({
  secret: process.env.WEBHOOK_SECRET!,
  handler: async (event, ctx) => {
    // Your business logic. Throw to trigger retry -> DLQ.
    // ctx.attempt is the 1-based attempt; ctx.replay marks operator replays.
  },
});

// In your HTTP route: pass the RAW body, never a re-serialized parse.
const decision = await pipeline.handleDelivery(rawBody, req.headers["gauntlet-signature"]);
res.writeHead(decision.status, { "content-type": "application/json" });
res.end(JSON.stringify(decision));
```

Everything exported from the package (`src/index.ts`):

| Export | Purpose |
| --- | --- |
| `WebhookPipeline` | The core: `handleDelivery(rawBody, header)` returns a `DeliveryDecision` (202 accepted / 200 duplicate / 400 rejected); `replay(eventId)` and `replayAll()` re-deliver dead letters; `idle()` awaits in-flight work; `pending` counts it. |
| `PipelineOptions`, `DeliveryDecision`, `HandlerContext`, `WebhookHandler`, `RejectionReason`, `ReplayResult` | The pipeline's option and result types. `PipelineOptions` accepts a custom `store`, `dlq`, `retry` policy, `toleranceSeconds`, `onLog`, and injectable `random` for deterministic jitter in tests. |
| `signPayload(options)` | Produce a `t=<unix>,v1=<hex hmac-sha256>` header for a payload. |
| `verifySignature(options)` | Verify a header against the raw payload. Throws `SignatureVerificationError` with a typed `code`; returns the signed timestamp. Supports multiple `v1` entries for secret rotation. |
| `SignatureVerificationError`, `SignatureErrorCode` | Typed failure: `missing_header`, `malformed_header`, `timestamp_out_of_tolerance`, `signature_mismatch`. |
| `SIGNATURE_HEADER`, `DEFAULT_TOLERANCE_SECONDS` | The header name (`gauntlet-signature`) and the default tolerance window (300 s). |
| `IdempotencyStore`, `InMemoryIdempotencyStore`, `idempotencyKeyForEvent` | Pluggable store with an atomic first-writer-wins `claim()`. The production shape (Redis `SET NX PX`, Postgres `INSERT ... ON CONFLICT`) is documented on the interface. |
| `ClaimResult`, `IdempotencyRecord`, `IdempotencyStatus` | Store result and record types. |
| `DEFAULT_RETRY_POLICY`, `computeDelayMs`, `RetryPolicy` | Exponential backoff (base 250 ms, factor 2, cap 30 s, 3 attempts) with `none` / `full` / `equal` jitter. |
| `DeadLetterQueue`, `InMemoryDeadLetterQueue`, `DeadLetterRecord` | DLQ interface and the in-memory implementation; records keep the event, attempt count and last error. |
| `createReceiver`, `Receiver`, `ReceiverOptions` | The `node:http` receiver used by `gauntlet serve` and by the receiver tests. |
| `createDemoHandler`, `createDemoState`, `DemoState`, `ProcessedEntry`, `SkippedStaleEntry` | The demo business handler: simulated outages via `fail_until_ms` and a per-object version guard for out-of-order arrivals. |
| `runSimulation`, `SimulateOptions`, `SimulationReport`, `ScenarioRow` | The barrage as a library function; `--json` on the CLI prints the same report it returns. |
| `isWebhookEvent`, `WebhookEvent` | The wire format (`id`, `type`, optional `created` and `data`) and its structural check. |

## How it works

```mermaid
sequenceDiagram
    participant S as Sender
    participant R as Receiver (/webhook)
    participant V as Signature verify
    participant I as Idempotency store
    participant H as Handler
    participant D as Dead-letter queue

    S->>R: POST raw body + gauntlet-signature: t=...,v1=...
    R->>V: HMAC-SHA256 over "t.body", timingSafeEqual, tolerance check
    alt missing / malformed / tampered / expired
        V-->>S: 400 rejected (reason code)
    else signature valid
        R->>I: claim(event.id)
        alt already claimed
            I-->>S: 200 duplicate (2xx tells the sender to stop retrying)
        else first delivery
            R-->>S: 202 accepted
            R->>H: attempt 1..N (exponential backoff + jitter between attempts)
            alt an attempt succeeds
                H-->>I: mark succeeded
            else all N attempts fail
                H->>D: dead-letter (event, attempts, last error)
                D-->>I: mark failed
            end
        end
    end
    Note over D: gauntlet replay re-delivers dead letters<br/>once the downstream recovers
```

The module map, one file per concern:

| Module | Purpose |
| --- | --- |
| `src/signature.ts` | Sign/verify `t=<unix>,v1=<hex hmac-sha256>` headers. Constant-time comparison, configurable tolerance window, multiple `v1` entries for secret rotation, typed error codes. |
| `src/idempotency.ts` | Pluggable `IdempotencyStore` with an atomic first-writer-wins `claim()`. In-memory implementation included. |
| `src/retry.ts` | Exponential backoff with `none` / `full` / `equal` jitter and injectable randomness for deterministic tests. |
| `src/dlq.ts` | Dead-letter queue interface plus the in-memory implementation. |
| `src/pipeline.ts` | Wires verify -> idempotency -> handler -> retry -> DLQ, plus `replay()` for operator-initiated re-delivery. |
| `src/receiver.ts` | Plain `node:http` receiver with `/webhook`, `/healthz`, and demo-only `/admin/*` endpoints. |
| `src/demo-handler.ts` | Demo business handler: simulated outages (`fail_until_ms`) and a version guard for out-of-order arrivals. |
| `src/simulator.ts` | The barrage and the scoreboard. |
| `src/cli.ts` | `gauntlet serve` / `simulate` / `replay` / `sign`. |
| `src/env.ts` | Minimal `.env` loader (KEY=VALUE lines only; real environment wins). |
| `src/types.ts` | The `WebhookEvent` wire format and its structural check. |

Data flow: the receiver reads the raw body (capped at 1 MB), hands it with the header to `WebhookPipeline.handleDelivery`, and answers from the returned decision. Verification always runs over the exact received bytes, before any JSON parsing. First deliveries claim the idempotency key and are processed asynchronously with retries; exhausted retries land in the DLQ with the event, attempt count and last error, ready for `replay`. The mock boundary sits exactly at the handler: everything up to and including retry/DLQ mechanics is the real library, and `demo-handler.ts` is the stand-in for business logic.

## Tests

`npm test` runs vitest: **37 tests in 5 files**, currently all passing in under a second. Every test name reads as a guarantee, so the suite doubles as a spec:

**test/signature.test.ts (12)**: accepts a valid signature within tolerance; accepts a signature aged just inside the tolerance window; rejects a payload whose signature does not match; rejects a signature produced with a different secret; rejects replayed events outside the tolerance window; rejects timestamps too far in the future; reports tampering, not expiry, when an old delivery is also tampered; rejects a missing signature header; rejects a malformed signature header; accepts when any of multiple v1 signatures matches (secret rotation); ignores unknown schemes in the header; verifies Buffer payloads identically to string payloads.

**test/pipeline.test.ts (9)**: processes a duplicated delivery exactly once; retries with exponential backoff and moves to the DLQ after max attempts; succeeds on a later attempt without dead-lettering; replays a dead-lettered event successfully; keeps a failed replay in the DLQ; reports not_found when replaying an unknown event; rejects malformed JSON without crashing; rejects a valid-JSON body that is not a webhook event; rejects tampered payloads before the handler ever runs.

**test/idempotency.test.ts (6)**: claims a fresh key for the first caller; returns duplicate for an already-claimed key; tracks terminal status after completion; refuses to complete an unclaimed key; clear() empties the store; derives keys from the event id.

**test/retry.test.ts (5)**: grows the delay exponentially without jitter; caps the delay at maxDelayMs; keeps equal jitter within [delay/2, delay]; keeps full jitter within [0, delay); rejects attempt numbers below 1.

**test/receiver.test.ts (5)**: runs verify, idempotency and the handler end to end; rejects an unsigned delivery over HTTP; dead-letters a failing event and replays it after the outage passes; acknowledges but does not apply stale out-of-order events; resets all state via the admin endpoint.

On top of that, `npm run demo` is an end-to-end check: it exits non-zero unless all 11 guarantees hold against a real HTTP receiver.

## Design decisions

- **Duplicates get a 2xx, not an error.** A retrying sender needs to be told "stop"; a 4xx/5xx would keep the retry storm alive. The response body still says `duplicate`.
- **202, not 200, for first deliveries.** Processing (with retries) is asynchronous; the response only promises acceptance. Webhook endpoints should return fast and never block the sender on business logic.
- **Signature mismatch outranks expiry.** An old *and* tampered delivery reports `signature_mismatch`. Tolerance is only checked after the HMAC matches, so the more severe finding wins.
- **Ordering is a handler concern.** Senders do not guarantee order, so the pipeline does not pretend to restore it. The demo handler shows the standard mitigation: a per-object version guard that acknowledges stale events without applying them (the safest alternative is to ignore the event body and fetch current state).
- **Verify the raw bytes.** The pipeline signs and verifies the exact request body. Scenario 9 exists because "signed garbage" is a real case: the signature verifies, the JSON parse fails, and the receiver must reject cleanly rather than crash.
- **Injectable clocks and randomness.** `verifySignature` takes `nowSeconds`, stores take a `now()` function, and the pipeline takes `random`, so the tests pin time and jitter instead of sleeping and hoping.

## Limitations (read before reusing)

This is a demonstration toolkit, deliberately small. It is **not** production software as-is:

- **Single process, in-memory state.** The idempotency store, DLQ, and retry timers all live in process memory. A restart loses claims, dead letters, and any pending backoff. Production needs a shared store (Redis/Postgres), a durable DLQ, and a durable retry mechanism (queue with redrive, or a job runner).
- **No horizontal scaling.** Two receiver instances with in-memory stores would each claim the same event. The store interface is async precisely so a shared backend can drop in, but none ships here.
- **`/admin/*` endpoints are unauthenticated.** They exist so the simulator and the replay CLI can observe and drive the demo receiver on localhost. A real deployment would not expose them.
- **The signature scheme mirrors Stripe's format but this is not a Stripe SDK.** Header name and constants differ; use Stripe's official library for actual Stripe webhooks.
- **The demo secret is public by design.** `gauntlet serve` and `gauntlet simulate` share a built-in placeholder so the demo works with zero setup. Anything beyond localhost needs `WEBHOOK_SECRET` set to a real value.
- **Replay is a single attempt.** Operator-initiated replays fail fast and stay in the DLQ on failure, rather than re-entering the backoff loop.
- **Scenarios 10 and 11 assume the default retry policy.** If you serve with `--max-attempts 1` or very long delays, those timing-sensitive scenarios will (correctly) report the difference.

## License

MIT license, see [LICENSE](LICENSE). © 2026 Lucas Piffer
