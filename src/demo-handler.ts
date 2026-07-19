import type { WebhookEvent } from "./types.js";
import type { WebhookHandler } from "./pipeline.js";

/**
 * The demo business handler behind the receiver. It exists so the simulator
 * can exercise every pipeline path with plain event data:
 *
 *  - `data.fail_until_ms` (unix ms): simulates a downstream outage. The
 *    handler throws while now < fail_until_ms, which drives the retry ->
 *    dead-letter path; a later replay succeeds because the "outage" is over.
 *
 *  - `data.object_id` + `data.version`: version guard for out-of-order
 *    arrivals. Webhook senders do not guarantee ordering, so the handler
 *    tracks the highest version applied per object and acknowledges-but-skips
 *    anything older. This is the standard mitigation; the alternative is to
 *    ignore the event body and fetch the object's current state instead.
 */

export interface ProcessedEntry {
  eventId: string;
  type: string;
  attempt: number;
  replay: boolean;
  atMs: number;
}

export interface SkippedStaleEntry {
  eventId: string;
  objectId: string;
  version: number;
  appliedVersion: number;
  atMs: number;
}

export interface DemoState {
  processed: ProcessedEntry[];
  skippedStale: SkippedStaleEntry[];
  appliedVersions: Map<string, number>;
}

export function createDemoState(): DemoState {
  return { processed: [], skippedStale: [], appliedVersions: new Map() };
}

export function resetDemoState(state: DemoState): void {
  state.processed.length = 0;
  state.skippedStale.length = 0;
  state.appliedVersions.clear();
}

export function createDemoHandler(
  state: DemoState,
  now: () => number = Date.now,
): WebhookHandler {
  return (event, context) => {
    const failUntil = numberField(event, "fail_until_ms");
    if (failUntil !== undefined && now() < failUntil) {
      throw new Error("simulated downstream outage (fail_until_ms is in the future)");
    }

    const objectId = stringField(event, "object_id");
    const version = numberField(event, "version");
    if (objectId !== undefined && version !== undefined) {
      const applied = state.appliedVersions.get(objectId);
      if (applied !== undefined && version <= applied) {
        state.skippedStale.push({
          eventId: event.id,
          objectId,
          version,
          appliedVersion: applied,
          atMs: now(),
        });
        return; // acknowledged, deliberately not applied
      }
      state.appliedVersions.set(objectId, version);
    }

    state.processed.push({
      eventId: event.id,
      type: event.type,
      attempt: context.attempt,
      replay: context.replay,
      atMs: now(),
    });
  };
}

function numberField(event: WebhookEvent, key: string): number | undefined {
  const value = event.data?.[key];
  return typeof value === "number" ? value : undefined;
}

function stringField(event: WebhookEvent, key: string): string | undefined {
  const value = event.data?.[key];
  return typeof value === "string" ? value : undefined;
}
