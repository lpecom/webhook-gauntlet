import {
  SignatureVerificationError,
  verifySignature,
  type SignatureErrorCode,
} from "./signature.js";
import {
  InMemoryIdempotencyStore,
  idempotencyKeyForEvent,
  type IdempotencyStore,
} from "./idempotency.js";
import {
  DEFAULT_RETRY_POLICY,
  computeDelayMs,
  sleep,
  type RetryPolicy,
} from "./retry.js";
import { InMemoryDeadLetterQueue, type DeadLetterQueue } from "./dlq.js";
import { isWebhookEvent, type WebhookEvent } from "./types.js";

/**
 * The delivery pipeline: verify -> idempotency -> handler -> retry -> DLQ.
 *
 * Decisions returned to the HTTP layer:
 *  - 400 rejected:  bad signature, bad JSON, or not an event. The sender is
 *                   told immediately; nothing is processed.
 *  - 200 duplicate: the event id was already claimed. Answering 2xx (not an
 *                   error) is deliberate — it tells a retrying sender to stop.
 *  - 202 accepted:  the event is claimed and queued; processing (with retries
 *                   and dead-lettering) happens asynchronously, which is why
 *                   the response is "accepted", not "processed".
 *
 * Ordering note: senders do not guarantee delivery order, so the pipeline
 * does not try to reorder arrivals. The mitigation lives in the handler:
 * treat events as facts about state, carry a version (or fetch the current
 * object), and skip anything older than what was already applied. The demo
 * handler in demo-handler.ts shows the version-guard pattern.
 */

export interface HandlerContext {
  /** 1-based delivery attempt. Replays restart at 1. */
  attempt: number;
  /** True when this invocation came from an operator replay of a dead letter. */
  replay: boolean;
}

export type WebhookHandler = (
  event: WebhookEvent,
  context: HandlerContext,
) => void | Promise<void>;

export type RejectionReason =
  | SignatureErrorCode
  | "invalid_json"
  | "invalid_event";

export type DeliveryDecision =
  | { status: 202; outcome: "accepted"; eventId: string }
  | { status: 200; outcome: "duplicate"; eventId: string }
  | { status: 400; outcome: "rejected"; reason: RejectionReason; detail: string };

export interface ReplayResult {
  eventId: string;
  replayed: boolean;
  error?: string;
}

export interface PipelineOptions {
  secret: string;
  handler: WebhookHandler;
  toleranceSeconds?: number;
  retry?: Partial<RetryPolicy>;
  store?: IdempotencyStore;
  dlq?: DeadLetterQueue;
  onLog?: (line: string) => void;
  /** Injectable randomness for jitter (tests pin this). */
  random?: () => number;
}

export class WebhookPipeline {
  readonly store: IdempotencyStore;
  readonly dlq: DeadLetterQueue;
  private readonly retryPolicy: RetryPolicy;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(private readonly options: PipelineOptions) {
    this.store = options.store ?? new InMemoryIdempotencyStore();
    this.dlq = options.dlq ?? new InMemoryDeadLetterQueue();
    this.retryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry };
  }

  /** Deliveries currently being processed (including ones waiting on backoff). */
  get pending(): number {
    return this.inFlight.size;
  }

  /**
   * Handle one HTTP delivery: verify the signature over the raw body, parse,
   * claim the idempotency key, and (for first deliveries) start async
   * processing. Never throws for bad input — malformed deliveries become
   * 400 decisions, and the process stays alive.
   */
  async handleDelivery(
    rawBody: string | Buffer,
    signatureHeader: string | null | undefined,
  ): Promise<DeliveryDecision> {
    try {
      verifySignature({
        secret: this.options.secret,
        payload: rawBody,
        header: signatureHeader,
        toleranceSeconds: this.options.toleranceSeconds,
      });
    } catch (error) {
      if (error instanceof SignatureVerificationError) {
        this.log(`delivery rejected: ${error.code}`);
        return {
          status: 400,
          outcome: "rejected",
          reason: error.code,
          detail: error.message,
        };
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(
        typeof rawBody === "string" ? rawBody : rawBody.toString("utf8"),
      );
    } catch {
      this.log("delivery rejected: invalid_json");
      return {
        status: 400,
        outcome: "rejected",
        reason: "invalid_json",
        detail:
          "Body is not valid JSON. The delivery was rejected without affecting the receiver.",
      };
    }

    if (!isWebhookEvent(parsed)) {
      this.log("delivery rejected: invalid_event");
      return {
        status: 400,
        outcome: "rejected",
        reason: "invalid_event",
        detail:
          'Body must be a JSON object with non-empty string "id" and "type" fields.',
      };
    }
    const event = parsed;

    const key = idempotencyKeyForEvent(event.id);
    const claim = await this.store.claim(key);
    if (!claim.claimed) {
      this.log(
        `${event.id} duplicate delivery ignored (already ${claim.record.status})`,
      );
      return { status: 200, outcome: "duplicate", eventId: event.id };
    }

    this.track(this.process(event, key));
    return { status: 202, outcome: "accepted", eventId: event.id };
  }

  /** Re-deliver one dead-lettered event. Removed from the DLQ on success. */
  async replay(eventId: string): Promise<ReplayResult> {
    const record = await this.dlq.get(eventId);
    if (record === undefined) {
      return { eventId, replayed: false, error: "not_found" };
    }
    try {
      await this.options.handler(record.event, { attempt: 1, replay: true });
      await this.dlq.remove(eventId);
      await this.store.complete(idempotencyKeyForEvent(eventId), "succeeded");
      this.log(`${eventId} replayed successfully`);
      return { eventId, replayed: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`${eventId} replay failed, kept in DLQ: ${message}`);
      return { eventId, replayed: false, error: message };
    }
  }

  /** Re-deliver every dead-lettered event, sequentially. */
  async replayAll(): Promise<ReplayResult[]> {
    const results: ReplayResult[] = [];
    for (const record of await this.dlq.list()) {
      results.push(await this.replay(record.eventId));
    }
    return results;
  }

  /** Resolves once all in-flight deliveries (and their retries) settle. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  private track(task: Promise<void>): void {
    const tracked: Promise<void> = task.finally(() => {
      this.inFlight.delete(tracked);
    });
    this.inFlight.add(tracked);
  }

  private async process(event: WebhookEvent, key: string): Promise<void> {
    const policy = this.retryPolicy;
    for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
      try {
        await this.options.handler(event, { attempt, replay: false });
        await this.store.complete(key, "succeeded");
        this.log(`${event.id} processed on attempt ${attempt}`);
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt >= policy.maxAttempts) {
          await this.dlq.add({
            eventId: event.id,
            event,
            attempts: attempt,
            lastError: message,
            deadLetteredAtMs: Date.now(),
          });
          await this.store.complete(key, "failed");
          this.log(
            `${event.id} dead-lettered after ${attempt} attempts: ${message}`,
          );
          return;
        }
        const delayMs = computeDelayMs(attempt, policy, this.options.random);
        this.log(
          `${event.id} attempt ${attempt} failed (${message}); retrying in ${delayMs}ms`,
        );
        await sleep(delayMs);
      }
    }
  }

  private log(line: string): void {
    this.options.onLog?.(line);
  }
}
