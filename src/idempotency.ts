/**
 * Idempotency: webhook senders retry, networks duplicate, operators replay.
 * The receiver must make "exactly-once processing" true even when delivery
 * is at-least-once. The key derives from the event id; the store answers one
 * question atomically: "am I the first delivery of this event?"
 *
 * The in-memory implementation below is single-process and is what the demo
 * and tests use. In production the store must be shared and durable:
 *  - Redis:    SET key value NX PX <ttl>  (claim == the SET succeeded)
 *  - Postgres: INSERT ... ON CONFLICT DO NOTHING on a unique key column
 *              (claim == rowCount is 1)
 * The interface is async precisely so those backends drop in.
 */

export type IdempotencyStatus = "processing" | "succeeded" | "failed";

export interface IdempotencyRecord {
  key: string;
  status: IdempotencyStatus;
  firstSeenAtMs: number;
  updatedAtMs: number;
}

export type ClaimResult =
  | { claimed: true; record: IdempotencyRecord }
  | { claimed: false; record: IdempotencyRecord };

export interface IdempotencyStore {
  /**
   * Atomically claim a key. First caller wins and gets `claimed: true`;
   * every later caller gets `claimed: false` plus the existing record.
   */
  claim(key: string): Promise<ClaimResult>;
  /** Record the terminal state of a claimed key. */
  complete(key: string, status: "succeeded" | "failed"): Promise<void>;
  get(key: string): Promise<IdempotencyRecord | undefined>;
  clear(): Promise<void>;
}

/** Derive the idempotency key for an event. */
export function idempotencyKeyForEvent(eventId: string): string {
  return `evt:${eventId}`;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, IdempotencyRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  async claim(key: string): Promise<ClaimResult> {
    const existing = this.records.get(key);
    if (existing !== undefined) {
      return { claimed: false, record: existing };
    }
    const record: IdempotencyRecord = {
      key,
      status: "processing",
      firstSeenAtMs: this.now(),
      updatedAtMs: this.now(),
    };
    this.records.set(key, record);
    return { claimed: true, record };
  }

  async complete(key: string, status: "succeeded" | "failed"): Promise<void> {
    const record = this.records.get(key);
    if (record === undefined) {
      throw new Error(`Cannot complete unclaimed idempotency key "${key}".`);
    }
    record.status = status;
    record.updatedAtMs = this.now();
  }

  async get(key: string): Promise<IdempotencyRecord | undefined> {
    return this.records.get(key);
  }

  async clear(): Promise<void> {
    this.records.clear();
  }
}
