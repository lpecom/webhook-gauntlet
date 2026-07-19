import { describe, expect, it } from "vitest";
import { computeDelayMs, type RetryPolicy } from "../src/retry.js";

const base: RetryPolicy = {
  maxAttempts: 5,
  baseDelayMs: 100,
  factor: 2,
  maxDelayMs: 100_000,
  jitter: "none",
};

describe("retry backoff", () => {
  it("grows the delay exponentially without jitter", () => {
    expect([1, 2, 3, 4].map((a) => computeDelayMs(a, base))).toEqual([
      100, 200, 400, 800,
    ]);
  });

  it("caps the delay at maxDelayMs", () => {
    const capped: RetryPolicy = { ...base, maxDelayMs: 250 };
    expect([1, 2, 3, 4].map((a) => computeDelayMs(a, capped))).toEqual([
      100, 200, 250, 250,
    ]);
  });

  it("keeps equal jitter within [delay/2, delay]", () => {
    const policy: RetryPolicy = { ...base, jitter: "equal" };
    expect(computeDelayMs(2, policy, () => 0)).toBe(100); // floor: half of 200
    expect(computeDelayMs(2, policy, () => 0.999999)).toBeLessThan(200);
    expect(computeDelayMs(2, policy, () => 0.999999)).toBeGreaterThanOrEqual(100);
  });

  it("keeps full jitter within [0, delay)", () => {
    const policy: RetryPolicy = { ...base, jitter: "full" };
    expect(computeDelayMs(2, policy, () => 0)).toBe(0);
    expect(computeDelayMs(2, policy, () => 0.5)).toBe(100);
    expect(computeDelayMs(2, policy, () => 0.999999)).toBeLessThan(200);
  });

  it("rejects attempt numbers below 1", () => {
    expect(() => computeDelayMs(0, base)).toThrow(/attempt/);
  });
});
