/** A webhook event as it appears on the wire (the JSON body of a delivery). */
export interface WebhookEvent {
  /** Unique event id, e.g. "evt_1a2b3c". Idempotency keys derive from this. */
  id: string;
  /** Event type, e.g. "payment_intent.succeeded". */
  type: string;
  /** Unix seconds when the sender created the event. Optional on the wire. */
  created?: number;
  /** Event payload. The demo handler reads well-known keys from here. */
  data?: Record<string, unknown>;
}

/** Structural check for a parsed delivery body. */
export function isWebhookEvent(value: unknown): value is WebhookEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const v = value as Record<string, unknown>;
  if (typeof v.id !== "string" || v.id.length === 0) return false;
  if (typeof v.type !== "string" || v.type.length === 0) return false;
  if (v.created !== undefined && typeof v.created !== "number") return false;
  if (
    v.data !== undefined &&
    (typeof v.data !== "object" || v.data === null || Array.isArray(v.data))
  ) {
    return false;
  }
  return true;
}
