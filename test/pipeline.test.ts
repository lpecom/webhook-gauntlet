import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebhookPipeline } from "../src/pipeline.js";
import { signPayload } from "../src/signature.js";

const secret = "whsec_pipeline_test";

function signedBody(event: object): { body: string; header: string } {
  const body = JSON.stringify(event);
  return { body, header: signPayload({ secret, payload: body }) };
}

describe("delivery pipeline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("processes a duplicated delivery exactly once", async () => {
    const calls: string[] = [];
    const pipeline = new WebhookPipeline({
      secret,
      handler: (event) => {
        calls.push(event.id);
      },
    });
    const { body, header } = signedBody({ id: "evt_dup", type: "invoice.paid" });

    const first = await pipeline.handleDelivery(body, header);
    const second = await pipeline.handleDelivery(body, header);
    const third = await pipeline.handleDelivery(body, header);

    expect(first).toMatchObject({ status: 202, outcome: "accepted" });
    expect(second).toMatchObject({ status: 200, outcome: "duplicate" });
    expect(third).toMatchObject({ status: 200, outcome: "duplicate" });

    await pipeline.idle();
    expect(calls).toEqual(["evt_dup"]);
  });

  it("retries with exponential backoff and moves to the DLQ after max attempts", async () => {
    let calls = 0;
    const pipeline = new WebhookPipeline({
      secret,
      handler: () => {
        calls++;
        throw new Error("downstream down");
      },
      retry: {
        maxAttempts: 3,
        baseDelayMs: 100,
        factor: 2,
        maxDelayMs: 10_000,
        jitter: "none",
      },
    });
    const { body, header } = signedBody({ id: "evt_dlq", type: "payout.paid" });

    await pipeline.handleDelivery(body, header);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1); // first attempt is immediate

    await vi.advanceTimersByTimeAsync(99);
    expect(calls).toBe(1); // backoff of 100ms not elapsed yet
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2); // retry #1 exactly 100ms after failure

    await vi.advanceTimersByTimeAsync(199);
    expect(calls).toBe(2); // second backoff doubles to 200ms
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3); // retry #2 exactly 200ms later

    await pipeline.idle();
    const letters = await pipeline.dlq.list();
    expect(letters).toHaveLength(1);
    expect(letters[0]).toMatchObject({
      eventId: "evt_dlq",
      attempts: 3,
      lastError: "downstream down",
    });
    expect((await pipeline.store.get("evt:evt_dlq"))?.status).toBe("failed");
  });

  it("succeeds on a later attempt without dead-lettering", async () => {
    let calls = 0;
    const pipeline = new WebhookPipeline({
      secret,
      handler: () => {
        calls++;
        if (calls < 2) throw new Error("transient blip");
      },
      retry: {
        maxAttempts: 3,
        baseDelayMs: 50,
        factor: 2,
        maxDelayMs: 1_000,
        jitter: "none",
      },
    });
    const { body, header } = signedBody({ id: "evt_flaky", type: "charge.updated" });

    await pipeline.handleDelivery(body, header);
    await vi.advanceTimersByTimeAsync(50);
    await pipeline.idle();

    expect(calls).toBe(2);
    expect(await pipeline.dlq.list()).toHaveLength(0);
    expect((await pipeline.store.get("evt:evt_flaky"))?.status).toBe("succeeded");
  });

  it("replays a dead-lettered event successfully", async () => {
    let failing = true;
    const seen: Array<{ id: string; replay: boolean }> = [];
    const pipeline = new WebhookPipeline({
      secret,
      handler: (event, context) => {
        if (failing) throw new Error("outage");
        seen.push({ id: event.id, replay: context.replay });
      },
      retry: {
        maxAttempts: 2,
        baseDelayMs: 50,
        factor: 2,
        maxDelayMs: 1_000,
        jitter: "none",
      },
    });
    const { body, header } = signedBody({ id: "evt_replay", type: "payout.paid" });

    await pipeline.handleDelivery(body, header);
    await vi.advanceTimersByTimeAsync(50);
    await pipeline.idle();
    expect(await pipeline.dlq.list()).toHaveLength(1);

    failing = false;
    const result = await pipeline.replay("evt_replay");

    expect(result).toEqual({ eventId: "evt_replay", replayed: true });
    expect(await pipeline.dlq.list()).toHaveLength(0);
    expect(seen).toEqual([{ id: "evt_replay", replay: true }]);
    expect((await pipeline.store.get("evt:evt_replay"))?.status).toBe("succeeded");
  });

  it("keeps a failed replay in the DLQ", async () => {
    const pipeline = new WebhookPipeline({
      secret,
      handler: () => {
        throw new Error("still down");
      },
      retry: {
        maxAttempts: 1,
        baseDelayMs: 50,
        factor: 2,
        maxDelayMs: 1_000,
        jitter: "none",
      },
    });
    const { body, header } = signedBody({ id: "evt_stuck", type: "payout.paid" });

    await pipeline.handleDelivery(body, header);
    await pipeline.idle();
    expect(await pipeline.dlq.list()).toHaveLength(1);

    const result = await pipeline.replay("evt_stuck");
    expect(result.replayed).toBe(false);
    expect(result.error).toBe("still down");
    expect(await pipeline.dlq.list()).toHaveLength(1);
  });

  it("reports not_found when replaying an unknown event", async () => {
    const pipeline = new WebhookPipeline({ secret, handler: () => {} });
    const result = await pipeline.replay("evt_ghost");
    expect(result).toEqual({
      eventId: "evt_ghost",
      replayed: false,
      error: "not_found",
    });
  });

  it("rejects malformed JSON without crashing", async () => {
    const handler = vi.fn();
    const pipeline = new WebhookPipeline({ secret, handler });

    const raw = '{"id": "evt_broken", "type": ';
    const header = signPayload({ secret, payload: raw });
    const decision = await pipeline.handleDelivery(raw, header);
    expect(decision).toMatchObject({
      status: 400,
      outcome: "rejected",
      reason: "invalid_json",
    });
    expect(handler).not.toHaveBeenCalled();

    // The pipeline keeps working after the bad delivery.
    const { body, header: goodHeader } = signedBody({
      id: "evt_after",
      type: "charge.captured",
    });
    const ok = await pipeline.handleDelivery(body, goodHeader);
    expect(ok).toMatchObject({ status: 202, outcome: "accepted" });
    await pipeline.idle();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("rejects a valid-JSON body that is not a webhook event", async () => {
    const pipeline = new WebhookPipeline({ secret, handler: () => {} });
    const raw = JSON.stringify({ hello: "world" });
    const header = signPayload({ secret, payload: raw });
    const decision = await pipeline.handleDelivery(raw, header);
    expect(decision).toMatchObject({
      status: 400,
      outcome: "rejected",
      reason: "invalid_event",
    });
  });

  it("rejects tampered payloads before the handler ever runs", async () => {
    const handler = vi.fn();
    const pipeline = new WebhookPipeline({ secret, handler });
    const { header } = signedBody({ id: "evt_x", type: "charge.captured" });
    const tampered = JSON.stringify({ id: "evt_y", type: "charge.captured" });

    const decision = await pipeline.handleDelivery(tampered, header);
    expect(decision).toMatchObject({
      status: 400,
      outcome: "rejected",
      reason: "signature_mismatch",
    });
    await pipeline.idle();
    expect(handler).not.toHaveBeenCalled();
  });
});
