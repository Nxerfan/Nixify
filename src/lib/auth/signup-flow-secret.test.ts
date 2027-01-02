import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHmac } from "crypto";

/**
 * RE-AUDIT (signup-flow secret fail-closed).
 *
 * EXACT BYPASS PATH (fail-old by construction): the pre-fix flow-token HMAC
 * key was `process.env.JWT_SECRET ?? ""`. With JWT_SECRET unset, HMAC-SHA256
 * under an EMPTY key is publicly computable by anyone, so the `signup_flow`
 * httpOnly cookie could be FORGED for any known requestId and invariant I3
 * ("the cookie proves which browser submitted the credentials") collapsed —
 * an attacker could attach their own submitted credentials to the victim's
 * verification flow. The fix routes both sign and verify through the
 * canonical `assertUsableSecret` gate: sign THROWS on a missing/weak secret
 * (the route fails closed, 500 — never issues forgeable cookies) and verify
 * accepts NOTHING when the secret is unusable (an attacker-forged cookie
 * under the empty key can never verify).
 */

import { signFlowToken, verifyFlowToken } from "./signup-flow";

const GOOD_SECRET = "0123456789abcdef0123456789abcdef";

describe("signup-flow token secret — fail-closed", () => {
  const original = process.env.JWT_SECRET;

  beforeEach(() => {
    delete process.env.JWT_SECRET;
  });
  afterEach(() => {
    if (original === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = original;
  });

  it("signFlowToken THROWS when JWT_SECRET is unset (never signs under an empty key)", () => {
    expect(() => signFlowToken("req-123")).toThrow();
  });

  it("signFlowToken THROWS on a placeholder/short secret", () => {
    process.env.JWT_SECRET = "short";
    expect(() => signFlowToken("req-123")).toThrow();
  });

  // RE-AUDIT round 2 (32-char floor): the flow cookie binds credentials for
  // account claiming — a higher-value target than a session — so the floor is
  // 32 chars, NOT the 16-char session gate. A secret that passes the session
  // gate (17 chars) must still fail closed here; 32 chars exactly is accepted.
  it("signFlowToken THROWS on a 17-char secret (passes the 16-char session gate, fails the 32-char signup floor)", () => {
    process.env.JWT_SECRET = "a".repeat(17);
    expect(() => signFlowToken("req-123")).toThrow(/min 32/);
  });

  it("signFlowToken ACCEPTS an exactly-32-char secret (boundary)", () => {
    process.env.JWT_SECRET = "b".repeat(32);
    const token = signFlowToken("req-123");
    expect(verifyFlowToken(token)).toBe("req-123");
  });

  it("verifyFlowToken returns null for an EMPTY-KEY forgery when the secret is unset", () => {
    // The exact attacker computation under the pre-fix `?? ""` fallback:
    // an empty-key HMAC over the requestId — publicly computable. The fixed
    // verify path must accept NOTHING while the secret is unusable.
    const forged = `req-123.${createHmac("sha256", "").update("signup_flow:req-123").digest("base64url")}`;
    expect(verifyFlowToken(forged)).toBeNull();
  });

  it("verifyFlowToken returns null for ANY cookie while the secret is unset (fail closed)", () => {
    process.env.JWT_SECRET = GOOD_SECRET;
    const legitimatelySigned = signFlowToken("req-456");
    delete process.env.JWT_SECRET; // secret disappears (misconfig at runtime)
    // Even a LEGITIMATELY signed cookie is rejected when the secret is gone —
    // verification never falls back to an empty key.
    expect(verifyFlowToken(legitimatelySigned)).toBeNull();
  });

  it("round-trip works with a usable secret (sign → verify → same requestId)", () => {
    process.env.JWT_SECRET = GOOD_SECRET;
    const token = signFlowToken("req-789");
    expect(token.startsWith("req-789.")).toBe(true);
    expect(verifyFlowToken(token)).toBe("req-789");
  });

  it("a cookie signed under one secret does not verify under another", () => {
    process.env.JWT_SECRET = GOOD_SECRET;
    const token = signFlowToken("req-xyz");
    process.env.JWT_SECRET = "fedcba9876543210fedcba9876543210";
    expect(verifyFlowToken(token)).toBeNull();
  });
});
