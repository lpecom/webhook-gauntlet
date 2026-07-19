/**
 * Retry policy: exponential backoff with jitter.
 *
 * delay(attempt) = min(maxDelayMs, baseDelayMs * factor^(attempt - 1))
 * then jittered:
 *  - "none":  the raw exponential value (deterministic; used in tests)
 *  - "full":  uniform in [0, delay)        (AWS-style full jitter)
 *  - "equal": uniform in [delay/2, delay)  (keeps a floor, spreads the herd)
 */

export interface RetryPolicy {
  /** Total attempts including the first delivery. */
  maxAttempts: number;
  baseDelayMs: number;
  factor: number;
  maxDelayMs: number;
  jitter: "none" | "full" | "equal";
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 250,
  factor: 2,
  maxDelayMs: 30_000,
  jitter: "equal",
};

/**
 * Delay before the retry that follows a failed `attempt` (1-based).
 * `random` is injectable so tests can pin the jitter.
 */
export function computeDelayMs(
  attempt: number,
  policy: RetryPolicy,
  random: () => number = Math.random,
): number {
  if (attempt < 1) {
    throw new Error(`attempt must be >= 1, got ${attempt}`);
  }
  const exponential = Math.min(
    policy.maxDelayMs,
    policy.baseDelayMs * Math.pow(policy.factor, attempt - 1),
  );
  switch (policy.jitter) {
    case "none":
      return exponential;
    case "full":
      return Math.floor(random() * exponential);
    case "equal":
      return Math.floor(exponential / 2 + random() * (exponential / 2));
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
