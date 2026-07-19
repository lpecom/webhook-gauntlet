import { describe, expect, it } from "vitest";
import {
  InMemoryIdempotencyStore,
  idempotencyKeyForEvent,
} from "../src/idempotency.js";

describe("idempotency store", () => {
  it("claims a fresh key for the first caller", async () => {
    const store = new InMemoryIdempotencyStore(() => 1000);
    const result = await store.claim("evt:evt_1");
    expect(result.claimed).toBe(true);
    expect(result.record.status).toBe("processing");
  });

  it("returns duplicate for an already-claimed key", async () => {
    const store = new InMemoryIdempotencyStore(() => 1000);
    await store.claim("evt:evt_1");
    const second = await store.claim("evt:evt_1");
    expect(second.claimed).toBe(false);
    expect(second.record.status).toBe("processing");
  });

  it("tracks terminal status after completion", async () => {
    const store = new InMemoryIdempotencyStore(() => 1000);
    await store.claim("evt:evt_1");
    await store.complete("evt:evt_1", "succeeded");
    expect((await store.get("evt:evt_1"))?.status).toBe("succeeded");
    const duplicate = await store.claim("evt:evt_1");
    expect(duplicate.claimed).toBe(false);
    expect(duplicate.record.status).toBe("succeeded");
  });

  it("refuses to complete an unclaimed key", async () => {
    const store = new InMemoryIdempotencyStore();
    await expect(store.complete("evt:never_seen", "succeeded")).rejects.toThrow(
      /unclaimed/,
    );
  });

  it("clear() empties the store", async () => {
    const store = new InMemoryIdempotencyStore();
    await store.claim("evt:evt_1");
    await store.clear();
    const result = await store.claim("evt:evt_1");
    expect(result.claimed).toBe(true);
  });

  it("derives keys from the event id", () => {
    expect(idempotencyKeyForEvent("evt_123")).toBe("evt:evt_123");
  });
});
