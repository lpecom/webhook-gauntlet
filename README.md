# webhook-gauntlet

**A webhook reliability toolkit — Stripe-style signature verification, idempotent processing, retries with backoff, a dead-letter queue with replay, and an adversarial simulator that demonstrates every guarantee instead of claiming it.**

Zero runtime dependencies. TypeScript on Node built-ins (`node:crypto`, `node:http`). Node 20+.

## The demo

`gauntlet simulate` fires a scripted barrage at the receiver — valid events, tampered payloads, wrong secrets, expired timestamps, duplicates, out-of-order sequences, malformed JSON, and a simulated downstream outage — then scores what actually happened. This is real output from `npm run demo`:

```text
> webhook-gauntlet@0.1.0 demo
> npm run -s build && node dist/cli.js simulate --standalone

webhook-gauntlet simulator
target: http://127.0.0.1:51513

   1. accepts a valid signed event within tolerance ................... PASS  202 accepted, then processed
   2. rejects a payload whose signature does not match ................ PASS  400 signature_mismatch
   3. rejects a signature produced with the wrong secret .............. PASS  400 signature_mismatch
   4. rejects replayed deliveries outside the tolerance window ........ PASS  400 timestamp_out_of_tolerance
   5. rejects a delivery with no signature header ..................... PASS  400 missing_header
   6. rejects a malformed signature header ............................ PASS  400 malformed_header
   7. processes a duplicated delivery exactly once .................... PASS  202 then 200 duplicate x2, processed 1 time(s)
   8. acknowledges but does not apply a stale out-of-order event ...... PASS  v2 applied, v1 acked (202) but skipped as stale
   9. rejects malformed JSON without crashing ......................... PASS  400 invalid_json, receiver still healthy
  10. retries a failing event and dead-letters it after max attempts .. PASS  dead-lettered after 3 attempts ("simulated downstream outage (fail_until_ms is in the future)")
  11. replays a dead-lettered event successfully ...................... PASS  replayed after the outage passed; DLQ empty

  11/11 guarantees held
  deliveries: 5 accepted | 6 rejected | 2 deduped | 1 dead-lettered | 1 replayed
```

The simulator exits non-zero if any guarantee fails, so the demo doubles as an end-to-end check.

## Quickstart

```bash
npm install     # installs dev deps and builds
npm test        # 37 tests; every test name reads as a guarantee
npm run demo    # one-command demo: in-process receiver + full barrage + scoreboard
```

Or the two-terminal version:

```bash
# terminal 1 — the receiver (watch it log retries and dead-letters live)
npm run serve

# terminal 2 — the barrage
npm run simulate
```

`npm run replay` re-delivers anything left in the dead-letter queue. Scenario 11 already drains it, so right after a simulate run it reports the queue empty — to watch a dead letter happen by hand, see [dead-letter one on purpose](#using-the-library) below.

No configuration needed: serve and simulate share a built-in demo secret. Override with `.env` (see `.env.example`) or `--secret`.

## Why I built this

Receiving webhooks correctly is deceptively hard. Delivery is at-least-once, so you get duplicates. Signatures must be verified over the **raw** bytes with a constant-time comparison, or you have a forgery (or timing-oracle) problem. Signed timestamps must be bounded, or captured deliveries can be replayed. Events arrive out of order. Your handler will sometimes be down exactly when the sender gives up retrying — and without a dead-letter queue plus a replay path, those events are simply gone.

Every one of those failure modes has bitten me in real payments integrations. My production payments work lives in private repositories, so I built this from scratch as the publishable version of the same problem space: the standard mitigations as a small, readable library and — the part I care about most — a simulator that *proves* each behavior against a running receiver instead of asserting it in prose.

## How a delivery flows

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

## What is inside

| Module | Purpose |
| --- | --- |
| `src/signature.ts` | Sign/verify `t=<unix>,v1=<hex hmac-sha256>` headers. Constant-time comparison, configurable tolerance window, multiple `v1` entries for secret rotation, typed error codes (`missing_header`, `malformed_header`, `timestamp_out_of_tolerance`, `signature_mismatch`). |
| `src/idempotency.ts` | Pluggable `IdempotencyStore` with an atomic first-writer-wins `claim()`. In-memory implementation included; the production path (Redis `SET NX PX`, Postgres `INSERT ... ON CONFLICT`) is documented in the interface. |
| `src/retry.ts` | Exponential backoff with `none` / `full` / `equal` jitter and injectable randomness for deterministic tests. |
| `src/dlq.ts` | Dead-letter queue interface + in-memory implementation. |
| `src/pipeline.ts` | Wires verify → idempotency → handler → retry → DLQ, plus `replay()` for operator-initiated re-delivery. |
| `src/receiver.ts` | Plain `node:http` receiver with `/webhook`, `/healthz`, and demo-only `/admin/*` endpoints. |
| `src/demo-handler.ts` | Demo business handler: simulated outages (`fail_until_ms`) and a version guard for out-of-order arrivals. |
| `src/simulator.ts` | The barrage and the scoreboard. |
| `src/cli.ts` | `gauntlet serve` / `simulate` / `replay` / `sign`. |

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

// In your HTTP route — pass the RAW body, never a re-serialized parse:
const decision = await pipeline.handleDelivery(rawBody, req.headers["gauntlet-signature"]);
res.writeHead(decision.status, { "content-type": "application/json" });
res.end(JSON.stringify(decision));
```

`gauntlet sign` produces valid headers for manual testing against `npm run serve`:

```bash
BODY='{"id":"evt_1","type":"demo.event"}'
curl -X POST http://127.0.0.1:8787/webhook \
  -H "gauntlet-signature: $(npx gauntlet sign "$BODY")" \
  -d "$BODY"
```

Dead-letter one on purpose: a `fail_until_ms` in the future makes the demo handler throw, so the delivery burns its 3 attempts and lands in the DLQ — then replay it once the "outage" has passed:

```bash
BODY="{\"id\":\"evt_outage\",\"type\":\"demo.event\",\"data\":{\"fail_until_ms\":$(( ($(date +%s) + 3) * 1000 ))}}"
curl -X POST http://127.0.0.1:8787/webhook \
  -H "gauntlet-signature: $(npx gauntlet sign "$BODY")" \
  -d "$BODY"

sleep 5 && npm run replay   # -> replayed evt_outage
```

## Design decisions worth calling out

- **Duplicates get a 2xx, not an error.** A retrying sender needs to be told "stop"; a 4xx/5xx would keep the retry storm alive. The response body still says `duplicate`.
- **202, not 200, for first deliveries.** Processing (with retries) is asynchronous; the response only promises acceptance. Webhook endpoints should return fast and never block the sender on business logic.
- **Signature mismatch outranks expiry.** An old *and* tampered delivery reports `signature_mismatch` — tolerance is only checked after the HMAC matches, so the more severe finding wins.
- **Ordering is a handler concern.** Senders do not guarantee order, so the pipeline does not pretend to restore it. The demo handler shows the standard mitigation: a per-object version guard that acknowledges stale events without applying them (the safest alternative is to ignore the event body and fetch current state).
- **Verify the raw bytes.** The pipeline signs and verifies the exact request body. Scenario 9 exists because "signed garbage" is a real case: the signature verifies, the JSON parse fails, and the receiver must reject cleanly rather than crash.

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

MIT — see [LICENSE](LICENSE). © 2026 Lucas Piffer
