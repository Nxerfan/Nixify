/**
 * Behavioral regression: secret-strength validation for the platform's
 * cryptographic secrets (security/secrets stage).
 *
 * Proves the fail-closed contract for BOTH critical secrets:
 *   - JWT_SECRET (user-session signing — src/lib/auth/jwt.ts getSecret)
 *   - OTP_PEPPER (OTP HMAC hashing — src/lib/otp/generator.ts getPepper
 *     via hashOtpCode, and src/lib/otp/verifier.ts getPepper via consumeOtp)
 *
 * Before this stage, these secrets only failed on MISSING values. A
 * production deployment with the committed `.env.example` placeholder
 * (`replace-with-32-char-hex-string`) or a trivially short value silently
 * signed sessions / hashed OTP codes with a PUBLICLY KNOWN secret — a full
 * authentication bypass. The canonical rejection already existed for the
 * ADMIN signing secret (admin-token.ts); this extends it to the two most
 * critical user-facing secrets.
 *
 * All tests are behavioral: they invoke the REAL exported functions
 * (getSecret, signSession, verifySession, hashOtpCode, consumeOtp) — no
 * source-regex assertions.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";

const STRONG_HEX = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
const STRONG_UTF8 = "a-strong-local-dev-secret-long-enough";
const STRONG_PEPPER = "test-pepper-32-bytes-please-change-in-prod!!";

// Every known-insecure value, including the committed .env.example
// placeholders and the repository's own former test default.
const INSECURE_VALUES = [
  "", // empty
  "insecure",
  "insecure-admin-secret",
  "replace-with-32-char-hex-string",
  "replace-with-different-32-char-hex-string",
  "test-jwt-secret-32-bytes-hex-placeholder!!",
  "sukhan-dev-secret-DO-NOT-USE-IN-PRODUCTION-a7f3b2c1",
  "short", // 5 chars — brute-forceable
  "123456789012345", // 15 chars — just under the minimum
];

const ENV_BACKUP: Record<string, string | undefined> = {};

function setJwt(v: string | undefined) {
  process.env.JWT_SECRET = v;
}
function setPepper(v: string | undefined) {
  process.env.OTP_PEPPER = v;
}

beforeEach(() => {
  ENV_BACKUP.JWT_SECRET = process.env.JWT_SECRET;
  ENV_BACKUP.OTP_PEPPER = process.env.OTP_PEPPER;
});

afterEach(() => {
  for (const [k, v] of Object.entries(ENV_BACKUP)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// ─── Canonical predicate unit tests ────────────────────────────────────────

describe("secret-strength predicate", () => {
  it("flags every known insecure value as insecure", async () => {
    const { isInsecureSecretValue } = await import("@/lib/security/secret-strength");
    for (const v of INSECURE_VALUES) {
      expect(isInsecureSecretValue(v), `value #${v.length} chars should be insecure`).toBe(true);
    }
    expect(isInsecureSecretValue(undefined)).toBe(true);
    expect(isInsecureSecretValue(null)).toBe(true);
    expect(isInsecureSecretValue("   ")).toBe(true); // whitespace-only
  });

  it("accepts strong values", async () => {
    const { isInsecureSecretValue } = await import("@/lib/security/secret-strength");
    expect(isInsecureSecretValue(STRONG_HEX)).toBe(false);
    expect(isInsecureSecretValue(STRONG_UTF8)).toBe(false);
    expect(isInsecureSecretValue("1234567890123456")).toBe(false); // exactly 16 — OK
  });
});

// ─── JWT_SECRET (user-session signing) — behavioral ─────────────────────────

describe("user-session JWT secret fail-closed (getSecret + signSession)", () => {
  it("getSecret() throws for every insecure JWT_SECRET value", async () => {
    const { getSecret } = await import("@/lib/auth/jwt");
    for (const v of INSECURE_VALUES) {
      setJwt(v);
      expect(() => getSecret(), `insecure value (${v.length} chars) must throw`).toThrow();
    }
    setJwt(undefined);
    expect(() => getSecret()).toThrow(/JWT_SECRET/);
  });

  it("getSecret() error messages NEVER contain the secret value", async () => {
    const { getSecret } = await import("@/lib/auth/jwt");
    // Values chosen to NOT be substrings of the error messages themselves
    // (e.g. avoid "short" — "too short" appears in the reason text).
    // (the empty string is trivially a substring of every message — it is
    // covered by the throws-for-every-insecure-value test above)
    for (const v of ["replace-with-32-char-hex-string", "peekaboo123"]) {
      setJwt(v);
      try {
        getSecret();
        expect.fail("should have thrown");
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).not.toContain(v);
        expect(msg).toMatch(/JWT_SECRET/);
      }
    }
  });

  it("getSecret() accepts a strong hex secret and a strong UTF-8 secret", async () => {
    const { getSecret } = await import("@/lib/auth/jwt");
    setJwt(STRONG_HEX);
    expect(() => getSecret()).not.toThrow();
    setJwt(STRONG_UTF8);
    expect(() => getSecret()).not.toThrow();
  });

  it("signSession() throws with an insecure secret; roundtrips with a strong one", async () => {
    const { signSession, verifySession } = await import("@/lib/auth/jwt");
    const payload = { sub: "1", email: "u@example.com", emailVerified: true, sessionVersion: 0 };

    // Insecure → refuses to sign.
    setJwt("replace-with-32-char-hex-string");
    await expect(signSession(payload)).rejects.toThrow();
    setJwt("short");
    await expect(signSession(payload)).rejects.toThrow();

    // Strong → sign + verify roundtrip works.
    setJwt(STRONG_HEX);
    const token = await signSession(payload);
    const decoded = await verifySession(token);
    expect(decoded?.sub).toBe("1");
    expect(decoded?.sessionVersion).toBe(0);
  });
});

// ─── OTP_PEPPER — behavioral (generator path + verifier path) ───────────────

describe("OTP pepper fail-closed (generator + verifier paths)", () => {
  it("hashOtpCode() default-pepper path throws for insecure OTP_PEPPER values", async () => {
    const { hashOtpCode } = await import("@/lib/otp/generator");
    for (const v of ["replace-with-32-char-hex-string", "short", ""]) {
      setPepper(v);
      // No explicit pepper argument → uses getPepper() internally.
      expect(() => hashOtpCode("123456"), `pepper '${v.length} chars' must throw`).toThrow(/OTP_PEPPER/);
    }
    setPepper(undefined);
    expect(() => hashOtpCode("123456")).toThrow(/OTP_PEPPER/);
  });

  it("consumeOtp() (verifier path) throws BEFORE any DB access when the pepper is insecure", async () => {
    const { consumeOtp } = await import("@/lib/otp/verifier");
    // getPepper() is the first statement of consumeOtp — no DB mock needed.
    setPepper("replace-with-32-char-hex-string");
    await expect(
      consumeOtp({ email: "x@example.com", code: "123456", purpose: "login" }),
    ).rejects.toThrow(/OTP_PEPPER/);
    setPepper("short");
    await expect(
      consumeOtp({ email: "x@example.com", code: "123456", purpose: "login" }),
    ).rejects.toThrow(/OTP_PEPPER/);
  });

  it("pepper error messages NEVER contain the pepper value", async () => {
    const { hashOtpCode } = await import("@/lib/otp/generator");
    // 11 chars — too short (insecure) AND not a substring of the messages.
    setPepper("peekaboo123");
    try {
      hashOtpCode("123456");
      expect.fail("should have thrown");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain("peekaboo123");
      expect(msg).toMatch(/OTP_PEPPER/);
    }
  });

  it("strong pepper still hashes + verifies OTP codes", async () => {
    const { hashOtpCode } = await import("@/lib/otp/generator");
    setPepper(STRONG_PEPPER);
    const h1 = hashOtpCode("123456");
    const h2 = hashOtpCode("123456");
    const h3 = hashOtpCode("654321");
    expect(h1.equals(h2)).toBe(true); // deterministic
    expect(h1.equals(h3)).toBe(false); // code-sensitive
  });
});

// ─── Admin secret (unchanged behavior — regression guard) ───────────────────

describe("admin signing secret fail-closed (admin-token, unchanged)", () => {
  it("getAdminSecret() still returns null for insecure values and a secret for strong ones", async () => {
    const { getAdminSecret } = await import("@/lib/auth/admin-token");
    setJwt("replace-with-32-char-hex-string");
    expect(getAdminSecret()).toBeNull();
    setJwt("test-jwt-secret-32-bytes-hex-placeholder!!");
    expect(getAdminSecret()).toBeNull();
    setJwt("insecure");
    expect(getAdminSecret()).toBeNull();
    setJwt(STRONG_HEX);
    expect(getAdminSecret()).not.toBeNull();
  });
});
