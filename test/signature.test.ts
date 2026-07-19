import { describe, expect, it } from "vitest";
import {
  SignatureVerificationError,
  signPayload,
  verifySignature,
  type SignatureErrorCode,
} from "../src/signature.js";

const secret = "whsec_test_secret";
const payload = JSON.stringify({ id: "evt_1", type: "demo.event" });
const nowSeconds = 1_700_000_000;

function sign(offsetSeconds = 0, signingSecret = secret): string {
  return signPayload({
    secret: signingSecret,
    payload,
    timestampSeconds: nowSeconds + offsetSeconds,
  });
}

function codeOf(fn: () => unknown): SignatureErrorCode | "none" {
  try {
    fn();
    return "none";
  } catch (error) {
    if (error instanceof SignatureVerificationError) return error.code;
    throw error;
  }
}

describe("signature verification", () => {
  it("accepts a valid signature within tolerance", () => {
    const result = verifySignature({ secret, payload, header: sign(), nowSeconds });
    expect(result.timestamp).toBe(nowSeconds);
  });

  it("accepts a signature aged just inside the tolerance window", () => {
    expect(
      codeOf(() =>
        verifySignature({
          secret,
          payload,
          header: sign(-299),
          nowSeconds,
          toleranceSeconds: 300,
        }),
      ),
    ).toBe("none");
  });

  it("rejects a payload whose signature does not match", () => {
    const header = sign();
    const tampered = payload.replace("evt_1", "evt_2");
    expect(
      codeOf(() =>
        verifySignature({ secret, payload: tampered, header, nowSeconds }),
      ),
    ).toBe("signature_mismatch");
  });

  it("rejects a signature produced with a different secret", () => {
    const header = sign(0, "whsec_wrong_secret");
    expect(
      codeOf(() => verifySignature({ secret, payload, header, nowSeconds })),
    ).toBe("signature_mismatch");
  });

  it("rejects replayed events outside the tolerance window", () => {
    const header = sign(-301);
    expect(
      codeOf(() =>
        verifySignature({
          secret,
          payload,
          header,
          nowSeconds,
          toleranceSeconds: 300,
        }),
      ),
    ).toBe("timestamp_out_of_tolerance");
  });

  it("rejects timestamps too far in the future", () => {
    const header = sign(301);
    expect(
      codeOf(() =>
        verifySignature({
          secret,
          payload,
          header,
          nowSeconds,
          toleranceSeconds: 300,
        }),
      ),
    ).toBe("timestamp_out_of_tolerance");
  });

  it("reports tampering, not expiry, when an old delivery is also tampered", () => {
    const header = sign(-4000);
    const tampered = payload.replace("evt_1", "evt_2");
    expect(
      codeOf(() =>
        verifySignature({ secret, payload: tampered, header, nowSeconds }),
      ),
    ).toBe("signature_mismatch");
  });

  it("rejects a missing signature header", () => {
    for (const header of [undefined, null, "", "   "]) {
      expect(
        codeOf(() => verifySignature({ secret, payload, header, nowSeconds })),
      ).toBe("missing_header");
    }
  });

  it("rejects a malformed signature header", () => {
    const malformed = [
      "gibberish",
      "t=123",
      `v1=${"a".repeat(64)}`,
      "t=notanumber,v1=" + "a".repeat(64),
      "t=123,v1=nothex",
      "t=123,v1=" + "a".repeat(63),
      "=t123,v1=" + "a".repeat(64),
    ];
    for (const header of malformed) {
      expect(
        codeOf(() => verifySignature({ secret, payload, header, nowSeconds })),
        `header: ${header}`,
      ).toBe("malformed_header");
    }
  });

  it("accepts when any of multiple v1 signatures matches (secret rotation)", () => {
    const header = `${sign()},v1=${"a".repeat(64)}`;
    expect(
      codeOf(() => verifySignature({ secret, payload, header, nowSeconds })),
    ).toBe("none");
  });

  it("ignores unknown schemes in the header", () => {
    const header = `${sign()},v0=legacy-scheme-value`;
    expect(
      codeOf(() => verifySignature({ secret, payload, header, nowSeconds })),
    ).toBe("none");
  });

  it("verifies Buffer payloads identically to string payloads", () => {
    const header = sign();
    expect(
      codeOf(() =>
        verifySignature({
          secret,
          payload: Buffer.from(payload, "utf8"),
          header,
          nowSeconds,
        }),
      ),
    ).toBe("none");
  });
});
