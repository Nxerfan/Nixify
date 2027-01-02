import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * ACCOUNT-ENUMERATION RESISTANCE regression tests (audit fix).
 *
 * The codebase's explicit design goal (implemented by /api/auth/login-otp's
 * byte-identical MISMATCH_RESPONSE and /forgot-password's uniform soft 200)
 * is that UNAUTHENTICATED callers must not learn whether an email has an
 * account. Three routes violated that contract:
 *
 *   - /api/auth/verify-email  → 404 "Account not found" for missing users
 *     (a free existence oracle; paired with /forgot-password's uniform 200 it
 *     fully enumerated emails).
 *   - /api/auth/reset-password → 404 "Account not found" (same pairing).
 *   - /api/auth/resend-otp    → "Your email is already verified. You can log
 *     in." for signup resend on a VERIFIED account (a verified-account oracle,
 *     strictly stronger than existence).
 *
 * These tests invoke the REAL route handlers with mocked dependencies and
 * assert the missing-user and wrong-code responses are IDENTICAL (status +
 * code + message), and that the resend-otp verified path returns the same
 * soft 200 as the nonexistent path. They run in the generic CI job.
 */

const consumeOtpMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/otp/verifier", () => ({
  consumeOtp: consumeOtpMock,
  issueOtp: vi.fn(),
}));

vi.mock("@/lib/security/gate", () => ({
  preflightOtpVerify: vi.fn(async () => null),
  preflightOtpSend: vi.fn(async () => null),
}));

// RE-AUDIT (enumeration parity): the missing-account paths now consume the
// same per-email limiters as the real paths. The parity behavior itself is
// asserted by the new tests below.
const limitState = { verifyAllowed: true, sendAllowed: true };
vi.mock("@/lib/ratelimit", () => ({
  enforceOtpVerifyLimits: vi.fn(async () => ({
    allowed: limitState.verifyAllowed,
    retryAfterSeconds: 60,
  })),
  enforceOtpSendLimits: vi.fn(async () => ({
    allowed: limitState.sendAllowed,
    retryAfterSeconds: 60,
  })),
}));

vi.mock("@/lib/security", () => ({
  getClientIp: vi.fn(() => null),
}));

vi.mock("@/lib/auth/session", () => ({
  setSessionCookie: vi.fn(async () => {}),
  clearSessionCookie: vi.fn(async () => {}),
}));

vi.mock("@/lib/auth/password", () => ({
  hashPassword: vi.fn(async () => "hashed"),
}));

vi.mock("@/lib/i18n/resolve", () => ({
  resolveRequestUserLocale: vi.fn(async () => "en"),
}));

vi.mock("@/lib/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

const dbState = {
  user: null as null | { id: number; email: string; emailVerified: boolean },
};

vi.mock("@/lib/db", () => ({
  db: {
    user: {
      findUnique: vi.fn(async () => dbState.user),
      update: vi.fn(),
    },
  },
}));

// The routes import parseBody → apiError from these modules; keep them real.
import { POST as verifyEmailPost } from "@/app/api/auth/verify-email/route";
import { POST as resetPasswordPost } from "@/app/api/auth/reset-password/route";
import { POST as resendOtpPost } from "@/app/api/auth/resend-otp/route";

function makeRequest(url: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("enumeration resistance: /api/auth/verify-email", () => {
  beforeEach(() => {
    dbState.user = null;
    limitState.verifyAllowed = true;
    limitState.sendAllowed = true;
    consumeOtpMock.mockReset();
  });

  it("missing account and wrong code produce IDENTICAL responses (status + code + message)", async () => {
    // Case A: no account.
    const resA = await verifyEmailPost(
      makeRequest("https://example.com/api/auth/verify-email", {
        email: "ghost@example.com",
        code: "123456",
      }) as any,
    );
    const bodyA = await resA.json();

    // Case B: account exists, wrong code.
    dbState.user = { id: 1, email: "real@example.com", emailVerified: false };
    consumeOtpMock.mockResolvedValue({
      ok: false,
      decision: "mismatch",
      email: "real@example.com",
      purpose: "signup",
    });
    const resB = await verifyEmailPost(
      makeRequest("https://example.com/api/auth/verify-email", {
        email: "real@example.com",
        code: "123456",
      }) as any,
    );
    const bodyB = await resB.json();

    expect(resA.status).toBe(400);
    expect(resB.status).toBe(400);
    expect(bodyA).toEqual(bodyB);
  });

  it("consumeOtp is NEVER called for a missing account (no OTP row touched)", async () => {
    await verifyEmailPost(
      makeRequest("https://example.com/api/auth/verify-email", {
        email: "ghost@example.com",
        code: "123456",
      }) as any,
    );
    expect(consumeOtpMock).not.toHaveBeenCalled();
  });

  // RE-AUDIT (enumeration parity — exact bypass path): the pre-fix
  // missing-account path never consumed the per-email verify limiter, so
  // hammering a fake address answered 400 forever while a real account began
  // answering 429 after the same number of probes — an existence oracle
  // through rate-limit behavior. The fixed path consumes the SAME bucket and
  // returns the SAME 429 body as the real path when the bucket trips.
  it("RE-AUDIT: limiter tripped + missing account → the SAME 429 as a real account", async () => {
    limitState.verifyAllowed = false;
    const res = await verifyEmailPost(
      makeRequest("https://example.com/api/auth/verify-email", {
        email: "ghost@example.com",
        code: "123456",
      }) as any,
    );
    const body = await res.json();
    expect(res.status).toBe(429);
    expect(body.error).toBe("rate_limited");
    expect(body.message).toBe("Too many attempts. Please wait a minute and try again.");
    expect(consumeOtpMock).not.toHaveBeenCalled();
  });
});

describe("enumeration resistance: /api/auth/reset-password", () => {
  beforeEach(() => {
    dbState.user = null;
    limitState.verifyAllowed = true;
    limitState.sendAllowed = true;
    consumeOtpMock.mockReset();
  });

  it("missing account and wrong code produce IDENTICAL responses (status + code + message)", async () => {
    const resA = await resetPasswordPost(
      makeRequest("https://example.com/api/auth/reset-password", {
        email: "ghost@example.com",
        code: "123456",
        newPassword: "new-Strong-Pass-1",
      }) as any,
    );
    const bodyA = await resA.json();

    dbState.user = { id: 1, email: "real@example.com", emailVerified: true };
    consumeOtpMock.mockResolvedValue({
      ok: false,
      decision: "mismatch",
      email: "real@example.com",
      purpose: "reset",
    });
    const resB = await resetPasswordPost(
      makeRequest("https://example.com/api/auth/reset-password", {
        email: "real@example.com",
        code: "123456",
        newPassword: "new-Strong-Pass-1",
      }) as any,
    );
    const bodyB = await resB.json();

    expect(resA.status).toBe(400);
    expect(resB.status).toBe(400);
    expect(bodyA).toEqual(bodyB);
  });

  it("consumeOtp is NEVER called for a missing account", async () => {
    await resetPasswordPost(
      makeRequest("https://example.com/api/auth/reset-password", {
        email: "ghost@example.com",
        code: "123456",
        newPassword: "new-Strong-Pass-1",
      }) as any,
    );
    expect(consumeOtpMock).not.toHaveBeenCalled();
  });

  // RE-AUDIT (enumeration parity — exact bypass path): see verify-email.
  it("RE-AUDIT: limiter tripped + missing account → the SAME 429 as a real account", async () => {
    limitState.verifyAllowed = false;
    const res = await resetPasswordPost(
      makeRequest("https://example.com/api/auth/reset-password", {
        email: "ghost@example.com",
        code: "123456",
        newPassword: "new-Strong-Pass-1",
      }) as any,
    );
    const body = await res.json();
    expect(res.status).toBe(429);
    expect(body.error).toBe("rate_limited");
    expect(body.message).toBe("Too many attempts. Please wait a minute and try again.");
    expect(consumeOtpMock).not.toHaveBeenCalled();
  });
});

describe("enumeration resistance: /api/auth/resend-otp", () => {
  beforeEach(() => {
    dbState.user = null;
    limitState.verifyAllowed = true;
    limitState.sendAllowed = true;
    consumeOtpMock.mockReset();
  });

  it("verified account (signup resend) returns the SAME soft 200 as a nonexistent account", async () => {
    // Case A: no account.
    const resA = await resendOtpPost(
      makeRequest("https://example.com/api/auth/resend-otp", {
        email: "ghost@example.com",
        purpose: "signup",
      }) as any,
    );
    const bodyA = await resA.json();

    // Case B: VERIFIED account (the old code revealed "already verified").
    dbState.user = { id: 1, email: "real@example.com", emailVerified: true };
    const resB = await resendOtpPost(
      makeRequest("https://example.com/api/auth/resend-otp", {
        email: "real@example.com",
        purpose: "signup",
      }) as any,
    );
    const bodyB = await resB.json();

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(bodyA).toEqual(bodyB);
    expect(bodyB.message).not.toContain("already verified");
    expect(bodyB.message).toBe("If an account exists, a new code was sent.");
  });

  it("ELIGIBLE account (the actual send path) returns the SAME soft 200 as a nonexistent account", async () => {
    // The audited leak: the success path used a different message
    // ("A new code was sent to your inbox.") than the soft-200 paths, so
    // purpose=reset with any existing account / purpose=signup with an
    // existing unverified account / purpose=login with a verified account
    // leaked existence by response text. All paths must be byte-identical.
    const { issueOtp } = await import("@/lib/otp/verifier");
    vi.mocked(issueOtp).mockResolvedValue({} as any);

    // Case A: no account.
    dbState.user = null;
    const resA = await resendOtpPost(
      makeRequest("https://example.com/api/auth/resend-otp", {
        email: "ghost@example.com",
        purpose: "reset",
      }) as any,
    );
    const bodyA = await resA.json();

    // Case B: existing UNVERIFIED account + signup resend → REAL send happens.
    dbState.user = { id: 9, email: "unverified2@example.com", emailVerified: false };
    const resB = await resendOtpPost(
      makeRequest("https://example.com/api/auth/resend-otp", {
        email: "unverified2@example.com",
        purpose: "signup",
      }) as any,
    );
    const bodyB = await resB.json();

    // Case C: existing VERIFIED account + login resend → REAL send happens.
    dbState.user = { id: 10, email: "verified2@example.com", emailVerified: true };
    const resC = await resendOtpPost(
      makeRequest("https://example.com/api/auth/resend-otp", {
        email: "verified2@example.com",
        purpose: "login",
      }) as any,
    );
    const bodyC = await resC.json();

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resC.status).toBe(200);
    // The OTP WAS actually issued for B and C (the send path ran)…
    expect(vi.mocked(issueOtp)).toHaveBeenCalledTimes(2);
    // …yet all three responses are byte-identical (no existence oracle).
    expect(bodyA).toEqual(bodyB);
    expect(bodyB).toEqual(bodyC);
    expect(bodyC.message).toBe("If an account exists, a new code was sent.");
  });

  it("unverified account (login resend) still returns the uniform soft 200", async () => {
    dbState.user = { id: 1, email: "real@example.com", emailVerified: false };
    const res = await resendOtpPost(
      makeRequest("https://example.com/api/auth/resend-otp", {
        email: "real@example.com",
        purpose: "login",
      }) as any,
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.message).toBe("If an account exists, a new code was sent.");
  });

  // RE-AUDIT (exact bypass path): the complaint branch used to return a
  // distinct 403 — reachable ONLY when the account exists (the missing-user
  // path soft-200s before issueOtp), a free existence oracle. It now returns
  // the SAME uniform soft 200 as every other path (mirroring
  // /forgot-password), with the complaint logged internally.
  it("RE-AUDIT: complaint-suppressed address returns the uniform soft 200 (403 oracle removed)", async () => {
    dbState.user = { id: 5, email: "complained@example.com", emailVerified: true };
    const { issueOtp } = await import("@/lib/otp/verifier");
    vi.mocked(issueOtp).mockRejectedValue(new Error("recipient_complained"));
    const res = await resendOtpPost(
      makeRequest("https://example.com/api/auth/resend-otp", {
        email: "complained@example.com",
        purpose: "login",
      }) as any,
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.message).toBe("If an account exists, a new code was sent.");
  });

  // RE-AUDIT (enumeration parity): the missing path consumes the SAME
  // per-email send limiter bucket issueOtp uses, so hammering a fake address
  // starts answering the SAME 429 at the same request count as a real one.
  it("RE-AUDIT: limiter tripped + missing account → the SAME 429 as a real account", async () => {
    limitState.sendAllowed = false;
    const res = await resendOtpPost(
      makeRequest("https://example.com/api/auth/resend-otp", {
        email: "ghost@example.com",
        purpose: "signup",
      }) as any,
    );
    const body = await res.json();
    expect(res.status).toBe(429);
    expect(body.error).toBe("rate_limited");
    expect(body.message).toBe("Too many codes requested. Please wait a minute and try again.");
  });
});
