import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Stripe-style webhook signatures.
 *
 * Header format:  t=<unix seconds>,v1=<hex hmac-sha256>
 * Signed payload: `${t}.${rawBody}` with the shared secret as the HMAC key.
 *
 * Verification rules (mirrors the scheme Stripe documents for
 * `Stripe-Signature`, but this is an independent implementation, not a
 * drop-in Stripe library):
 *  - the header may carry several `v1` entries (secret rotation); any match wins
 *  - comparison uses crypto.timingSafeEqual, never `===`
 *  - the signed timestamp must be within a tolerance window of "now" to stop
 *    replay of captured deliveries
 *  - unknown schemes (e.g. `v0=...`) are ignored for forward compatibility
 */

export const SIGNATURE_HEADER = "gauntlet-signature";
export const DEFAULT_TOLERANCE_SECONDS = 300;

const HEX_HMAC_SHA256 = /^[0-9a-f]{64}$/i;

export type SignatureErrorCode =
  | "missing_header"
  | "malformed_header"
  | "timestamp_out_of_tolerance"
  | "signature_mismatch";

export class SignatureVerificationError extends Error {
  readonly code: SignatureErrorCode;

  constructor(code: SignatureErrorCode, message: string) {
    super(message);
    this.name = "SignatureVerificationError";
    this.code = code;
  }
}

export interface SignOptions {
  secret: string;
  payload: string | Buffer;
  /** Unix seconds. Defaults to now. */
  timestampSeconds?: number;
}

/** Produce a `t=...,v1=...` header value for a payload. */
export function signPayload(options: SignOptions): string {
  const timestamp =
    options.timestampSeconds ?? Math.floor(Date.now() / 1000);
  return `t=${timestamp},v1=${hmacHex(options.secret, timestamp, options.payload)}`;
}

export interface VerifyOptions {
  secret: string;
  /** The raw request body, exactly as received (before JSON parsing). */
  payload: string | Buffer;
  /** The raw signature header value, or null/undefined when absent. */
  header: string | null | undefined;
  /** Allowed clock skew between signing and verification. Default 300s. */
  toleranceSeconds?: number;
  /** Injectable clock (unix seconds) for tests. Defaults to Date.now(). */
  nowSeconds?: number;
}

/**
 * Verify a signature header against the raw payload.
 * Throws SignatureVerificationError with a specific `code` on failure;
 * returns the signed timestamp on success.
 *
 * A signature mismatch is reported before a tolerance failure: an expired
 * *and* tampered delivery is a tampered delivery.
 */
export function verifySignature(options: VerifyOptions): { timestamp: number } {
  const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  const header = options.header;

  if (header === null || header === undefined || header.trim() === "") {
    throw new SignatureVerificationError(
      "missing_header",
      `Missing ${SIGNATURE_HEADER} header on the delivery.`,
    );
  }

  const { timestamp, candidates } = parseHeader(header);

  const expected = Buffer.from(
    hmacHex(options.secret, timestamp, options.payload),
    "hex",
  );
  let matched = false;
  for (const candidateHex of candidates) {
    const candidate = Buffer.from(candidateHex, "hex");
    // Both buffers are guaranteed 32 bytes by the header grammar, so
    // timingSafeEqual never throws. The loop deliberately checks every
    // candidate instead of breaking early.
    if (timingSafeEqual(expected, candidate)) {
      matched = true;
    }
  }
  if (!matched) {
    throw new SignatureVerificationError(
      "signature_mismatch",
      "No v1 signature matches the expected HMAC. Either the payload was tampered with after signing or the secrets differ.",
    );
  }

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ageSeconds = now - timestamp;
  if (ageSeconds > tolerance) {
    throw new SignatureVerificationError(
      "timestamp_out_of_tolerance",
      `Signed timestamp is ${ageSeconds}s old; tolerance is ${tolerance}s. Rejecting to prevent replay of a captured delivery.`,
    );
  }
  if (ageSeconds < -tolerance) {
    throw new SignatureVerificationError(
      "timestamp_out_of_tolerance",
      `Signed timestamp is ${-ageSeconds}s in the future; tolerance is ${tolerance}s.`,
    );
  }

  return { timestamp };
}

function parseHeader(header: string): {
  timestamp: number;
  candidates: string[];
} {
  let timestamp: number | undefined;
  const candidates: string[] = [];

  for (const rawPart of header.split(",")) {
    const part = rawPart.trim();
    const eq = part.indexOf("=");
    if (eq <= 0) {
      throw new SignatureVerificationError(
        "malformed_header",
        `Signature header segment "${part}" is not a key=value pair.`,
      );
    }
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);

    if (key === "t") {
      if (!/^\d+$/.test(value)) {
        throw new SignatureVerificationError(
          "malformed_header",
          "Signature timestamp (t=) must be an unsigned integer of unix seconds.",
        );
      }
      timestamp = Number(value);
    } else if (key === "v1") {
      if (!HEX_HMAC_SHA256.test(value)) {
        throw new SignatureVerificationError(
          "malformed_header",
          "v1 signature must be exactly 64 hex characters (HMAC-SHA256).",
        );
      }
      candidates.push(value);
    }
    // Unknown keys (e.g. v0) are ignored on purpose.
  }

  if (timestamp === undefined || candidates.length === 0) {
    throw new SignatureVerificationError(
      "malformed_header",
      "Signature header must contain t=<unix seconds> and at least one v1=<hex> entry.",
    );
  }
  return { timestamp, candidates };
}

function hmacHex(
  secret: string,
  timestamp: number,
  payload: string | Buffer,
): string {
  return createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(typeof payload === "string" ? Buffer.from(payload, "utf8") : payload)
    .digest("hex");
}
