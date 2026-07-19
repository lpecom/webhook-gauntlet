import type { WebhookEvent } from "./types.js";

/**
 * Dead-letter queue: where events go after retries are exhausted, so a
 * transient outage never silently loses a delivery. Operators inspect the
 * queue and replay entries once the downstream dependency recovers.
 *
 * The in-memory implementation is for the demo and tests. In production the
 * DLQ must survive process restarts: a Postgres table, a Redis stream, or a
 * managed queue (SQS + redrive policy is the classic shape).
 */

export interface DeadLetterRecord {
  eventId: string;
  event: WebhookEvent;
  /** How many delivery attempts were made before dead-lettering. */
  attempts: number;
  lastError: string;
  deadLetteredAtMs: number;
}

export interface DeadLetterQueue {
  add(record: DeadLetterRecord): Promise<void>;
  get(eventId: string): Promise<DeadLetterRecord | undefined>;
  /** Remove an entry (after a successful replay). Returns true if it existed. */
  remove(eventId: string): Promise<boolean>;
  list(): Promise<DeadLetterRecord[]>;
  size(): Promise<number>;
  clear(): Promise<void>;
}

export class InMemoryDeadLetterQueue implements DeadLetterQueue {
  private readonly records = new Map<string, DeadLetterRecord>();

  async add(record: DeadLetterRecord): Promise<void> {
    this.records.set(record.eventId, record);
  }

  async get(eventId: string): Promise<DeadLetterRecord | undefined> {
    return this.records.get(eventId);
  }

  async remove(eventId: string): Promise<boolean> {
    return this.records.delete(eventId);
  }

  async list(): Promise<DeadLetterRecord[]> {
    return [...this.records.values()];
  }

  async size(): Promise<number> {
    return this.records.size;
  }

  async clear(): Promise<void> {
    this.records.clear();
  }
}
