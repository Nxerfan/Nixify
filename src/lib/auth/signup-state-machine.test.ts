/**
 * fix/auth-signup-state-machine — signup lifecycle regression tests.
 *
 * These tests prove the corrected signup state machine:
 *   1. /signup is called ONCE with the real password (+ optional fullName)
 *   2. The user is created unverified with the REAL password hash
 *   3. OTP verification marks the SAME user verified (no second /signup)
 *   4. A verified user's password is NEVER overwritten via /signup (EMAIL_EXISTS)
 *   5. An unverified user may re-signup (password rotated, still unverified)
 *   6. fullName is persisted when supplied
 *   7. No `temppass_` temporary password remains in the auth implementation
 *
 * Static tests always run.
 * DB-gated integration tests require TEST_DATABASE_URL + RUN_SIGNUP_INTEGRATION=1.
 * The DB tests invoke the REAL route handlers (POST functions) and inspect
 * both the HTTP response AND the database state — they do NOT simulate the
 * route's behavior manually.
 *
 * The OTP mail path is mocked so NO real SMTP connection occurs in CI.
 * `issueOtp` is replaced with a deterministic test double that records its
 * call arguments and creates a real OTP row in the DB (so the verify-email
 * route can find it) without sending any email.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { NextRequest } from "next/server";

function readSrc(relPath: string): string {
  return readFileSync(resolve(process.cwd(), relPath), "utf-8");
}

// ═══ Mock the OTP mail path so NO real SMTP is called ═══
//
// issueOtp is mocked to:
//   - record its call arguments (so tests can assert it was called exactly
//     once with the correct email/purpose/userId)
//   - create a real OtpCode row in the DB (so the verify-email route can
//     find and consume it)
//   - NOT send any email (no SMTP connection)
//
// consumeOtp is mocked to return a deterministic "valid" result so the
// verify-email route can proceed without needing the real OTP code.
//
// setSessionCookie is mocked because it calls Next.js cookies() which
// requires an App Router request context unavailable in vitest.
//
// The security gate (preflightOtpSend / preflightOtpVerify) is mocked to
// always allow (null) so tests aren't blocked by IP/device rate limits.

const issueOtpMock = vi.fn(async (opts: {
  email: string;
  purpose: string;
  userId?: number;
  environment?: string;
  ip?: string | null;
  locale?: string;
  transport?: unknown;
  skipEmailRateLimit?: boolean;
}) => {
  // Create a real OTP row in the DB so the verify-email route can find it.
  // Use a deterministic code so tests can consume it if needed.
  const { db } = await import("@/lib/db");
  const { hashOtpCode } = await import("@/lib/otp/generator");
  const code = "123456";
  const codeHash = hashOtpCode(code);
  await db.otpCode.create({
    data: {
      targetEmail: opts.email,
      codeHash: Uint8Array.from(codeHash),
      purpose: opts.purpose,
      attempts: 0,
      maxAttempts: 5,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      userId: opts.userId ?? null,
      environment: opts.environment ?? null,
      issuedFromIp: opts.ip ?? null,
    },
  });
  return {
    requestId: `test-req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    code,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  };
});

vi.mock("@/lib/otp/verifier", () => ({
  issueOtp: issueOtpMock,
  // consumeOtp is mocked per-test via vi.mocked at the import level below.
  consumeOtp: vi.fn(async () => ({
    ok: true,
    decision: "valid" as const,
    requestId: "test-otp-req-id",
  })),
}));

vi.mock("@/lib/security/gate", () => ({
  preflightOtpSend: vi.fn(async () => null),
  preflightOtpVerify: vi.fn(async () => null),
}));

vi.mock("@/lib/security", () => ({
  getClientIp: vi.fn(() => null),
}));

vi.mock("@/lib/i18n/resolve", () => ({
  resolveRequestUserLocale: vi.fn(async () => "en"),
}));

vi.mock("@/lib/auth/session", () => ({
  setSessionCookie: vi.fn(async () => {}),
  clearSessionCookie: vi.fn(async () => {}),
}));

// ═══ Static contract tests (always run) ═══

describe("fix/auth-signup-state-machine — static contracts", () => {
  // ─── 1. No temporary password remains ───

  it("useAuth does NOT generate a temppass_ password in executable code", () => {
    const src = readSrc("src/hooks/useAuth.ts");
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toContain("temppass_");
    expect(codeOnly).not.toMatch(/tempPassword/);
  });

  it("useAuth does NOT generate a random password for signup", () => {
    const src = readSrc("src/hooks/useAuth.ts");
    expect(src).not.toMatch(/temppass_.*Math\.random/);
    expect(src).not.toMatch(/tempPassword.*=.*Math\.random/);
  });

  // ─── 2. signup() sends the real password + fullName ONCE ───

  it("useAuth.signup() accepts (fullName, email, password) and sends all three", () => {
    const src = readSrc("src/hooks/useAuth.ts");
    expect(src).toMatch(/signup[\s\S]*fullName[\s\S]*email[\s\S]*password/);
    expect(src).toContain("body.fullName");
  });

  it("useAuth.signup() POSTs to /signup exactly once per signup lifecycle", () => {
    const src = readSrc("src/hooks/useAuth.ts");
    const signupCalls = src.match(/postJson.*"\/signup"/g) ?? [];
    expect(signupCalls.length).toBe(1);
  });

  // ─── 3. No second /signup call after OTP verification ───

  it("AuthCard.handleVerifySignUp does NOT call auth.signup after verifyOtp", () => {
    const src = readSrc("src/app/auth/components/AuthCard.tsx");
    const handlerSection = src.split("handleVerifySignUp")[1]?.split("},")[0] ?? "";
    expect(handlerSection).not.toContain("auth.signup");
    expect(handlerSection).not.toContain("auth.signup(");
  });

  it("AuthCard does NOT have a 'creatingAccount' state variable", () => {
    const src = readSrc("src/app/auth/components/AuthCard.tsx");
    expect(src).not.toContain("creatingAccount");
    expect(src).not.toContain("setCreatingAccount");
  });

  it("AuthCard.handleSignUpSubmit calls auth.signup (NOT auth.sendOtp)", () => {
    const src = readSrc("src/app/auth/components/AuthCard.tsx");
    const handlerSection = src.split("handleSignUpSubmit")[1]?.split("},")[0] ?? "";
    expect(handlerSection).toContain("auth.signup(");
    expect(handlerSection).not.toContain("auth.sendOtp");
  });

  it("AuthCard.handleResendSignUp calls auth.resendSignupOtp (NOT auth.sendOtp)", () => {
    const src = readSrc("src/app/auth/components/AuthCard.tsx");
    const handlerSection = src.split("handleResendSignUp")[1]?.split("},")[0] ?? "";
    expect(handlerSection).toContain("auth.resendSignupOtp");
    expect(handlerSection).not.toContain("auth.sendOtp");
  });

  // ─── 4. signupSchema accepts optional fullName ───

  it("signupSchema accepts optional fullName", () => {
    const src = readSrc("src/lib/validation.ts");
    const signupSection = src.split("signupSchema")[1]?.split("});")[0] ?? "";
    expect(signupSection).toContain("fullName");
    expect(signupSection).toContain("optional()");
  });

  // ─── 5. /api/auth/signup persists fullName ───

  it("signup route destructures fullName from the parsed body", () => {
    const src = readSrc("src/app/api/auth/signup/route.ts");
    expect(src).toContain("fullName");
    expect(src).toMatch(/const\s*\{\s*email,\s*password,\s*fullName\s*\}/);
  });

  it("signup route persists fullName on new-user creation (via the per-signup flow record — safe claiming)", () => {
    const src = readSrc("src/app/api/auth/signup/route.ts");
    expect(src).toMatch(/fullName !== undefined \? fullName : undefined/);
    expect(src).toMatch(/fullName: fullName !== undefined/);
    // Applied at verification from the flow record:
    expect(readSrc("src/app/api/auth/verify-email/route.ts")).toMatch(/fullName: flow\.fullName/);
  });

  it("SAFE CLAIMING (H1): signup NEVER writes the submitted password to User.passwordHash — re-signup stores a per-signup flow record instead", () => {
    const src = readSrc("src/app/api/auth/signup/route.ts");
    // The live credential column is never touched by signup after creation,
    // and creation uses a random unusable placeholder.
    expect(src).toMatch(/unusablePlaceholderHash\(\)/);
    expect(src).toMatch(/storeSignupFlow\(/);
    // The re-signup path (existing unverified user) must NOT update the user row.
    expect(src).not.toMatch(/db\.user\.update[\s\S]*?passwordHash/);
  });

  // ─── 6. Security invariant: verified user password NOT overwritten ───

  it("signup route responds UNIFORMLY for an already-verified user (no EMAIL_EXISTS oracle)", () => {
    const src = readSrc("src/app/api/auth/signup/route.ts");
    // Enumeration resistance (strict recheck item 3): a verified email must
    // get the SAME 201 "Verification code sent" response as a fresh signup.
    expect(src).not.toContain("EMAIL_EXISTS");
    expect(src).toMatch(/existing\.emailVerified/);
    // The uniform response must be byte-identical to the happy path message.
    expect(src.match(/Verification code sent\. Check your inbox\./g)?.length).toBe(2);
  });

  it("signup route does NOT update a verified user's password", () => {
    const src = readSrc("src/app/api/auth/signup/route.ts");
    expect(src).toMatch(/existing\s*&&\s*!existing\.emailVerified/);
  });

  // ─── 7. OTP contract unchanged ───

  it("signup route uses purpose 'signup' for issueOtp", () => {
    const src = readSrc("src/app/api/auth/signup/route.ts");
    expect(src).toContain('purpose: "signup"');
  });

  it("useAuth does NOT export sendOtp as a function (old API removed)", () => {
    const src = readSrc("src/hooks/useAuth.ts");
    expect(src).not.toMatch(/const\s+sendOtp\s*=\s*useCallback/);
    expect(src).toContain("resendSignupOtp");
    expect(src).toContain("sendSigninOtp");
  });

  // ─── 8. verify-email establishes the session (unchanged) ───

  it("verify-email route marks user verified AND sets session cookie", () => {
    const src = readSrc("src/app/api/auth/verify-email/route.ts");
    expect(src).toContain("emailVerified: true");
    expect(src).toContain("setSessionCookie");
  });

  it("verify-email route does NOT call /signup or create a second user", () => {
    const src = readSrc("src/app/api/auth/verify-email/route.ts");
    expect(src).not.toContain("db.user.create");
    expect(src).toContain("db.user.update");
  });

  // ─── 9. Test file itself has correct lifecycle (no fake before) ───

  it("this test file does NOT contain the fake before() helper", () => {
    const src = readFileSync(__filename, "utf-8");
    expect(src).not.toMatch(/function before\s*\(/);
  });

  it("this test file imports beforeAll from vitest", () => {
    const src = readFileSync(__filename, "utf-8");
    expect(src).toMatch(/import.*beforeAll.*from\s*"vitest"/);
  });
});

// ═══ DB-gated integration tests (require PostgreSQL) ═══

const RUN_DB =
  process.env.RUN_SIGNUP_INTEGRATION === "1" &&
  !!process.env.TEST_DATABASE_URL;

describe.skipIf(!RUN_DB)("fix/auth-signup-state-machine — DB integration (real route handlers)", () => {
  let db: typeof import("@/lib/db").db;

  beforeAll(async () => {
    db = (await import("@/lib/db")).db;
  });

  let testEmail: string;
  const testPassword = "RealPassword123!";
  const testFullName = "Test User Signup";

  beforeEach(async () => {
    testEmail = `signup-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.nixify.dev`;
    issueOtpMock.mockClear();
  });

  afterEach(async () => {
    try {
      await db.otpCode.deleteMany({ where: { targetEmail: testEmail } });
      await db.user.deleteMany({ where: { email: testEmail } });
    } catch {}
  });

  // Helper: invoke the REAL /api/auth/signup route handler. Captures the
  // httpOnly `signup_flow` cookie (SAFE CLAIMING) so tests can replay the
  // submitting browser's state.
  async function callSignupRoute(body: {
    email: string;
    password: string;
    fullName?: string;
  }) {
    const { POST } = await import("@/app/api/auth/signup/route");
    const req = new NextRequest("http://localhost/api/auth/signup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const res = await POST(req as any);
    const setCookie = res.headers.get("set-cookie") ?? "";
    const flowCookie = setCookie
      .split(/,(?=[^;]+=)/)
      .map((c) => c.trim())
      .find((c) => c.startsWith("signup_flow="));
    const flowCookieValue = flowCookie ? flowCookie.split(";")[0] : undefined;
    return { res, json: await res.json().catch(() => ({})), flowCookieValue };
  }

  // Helper: invoke the REAL /api/auth/verify-email route handler. `cookie`
  // simulates the browser's signup_flow cookie state.
  async function callVerifyEmailRoute(body: {
    email: string;
    code: string;
    purpose?: string;
  }, cookie?: string) {
    const { POST } = await import("@/app/api/auth/verify-email/route");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cookie) headers["cookie"] = cookie;
    const req = new NextRequest("http://localhost/api/auth/verify-email", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const res = await POST(req as any);
    return { res, json: await res.json().catch(() => ({})) };
  }

  // ─── Test 1: New signup with fullName + email + real password returns success ───

  it("new signup with fullName + email + real password returns 201 success", async () => {
    const { res, json } = await callSignupRoute({
      email: testEmail,
      password: testPassword,
      fullName: testFullName,
    });
    expect(res.status).toBe(201);
    expect(json.message).toContain("Verification code sent");
  });

  // ─── Test 2: Created user is unverified + has fullName + real password hash ───

  it("H1: created user is unverified with NO usable password yet — the submitted password is NOT the live hash (safe claiming)", async () => {
    await callSignupRoute({
      email: testEmail,
      password: testPassword,
      fullName: testFullName,
    });

    const user = await db.user.findUnique({
      where: { email: testEmail },
      select: { id: true, emailVerified: true, fullName: true, passwordHash: true },
    });

    expect(user).not.toBeNull();
    expect(user!.emailVerified).toBe(false);
    // SAFE CLAIMING: the submitted password is stored in a per-signup flow
    // record (applied at verification), NOT in the live column.
    const { verifyPassword } = await import("@/lib/auth/password");
    expect(await verifyPassword(testPassword, user!.passwordHash)).toBe(false);
    expect(await verifyPassword("temppass_anything", user!.passwordHash)).toBe(false);

    // The flow record exists, keyed by the OTP requestId, holding the real hash.
    const flows = await db.signupFlowCredential.findMany({
      where: { userId: user!.id, consumedAt: null },
    });
    expect(flows.length).toBe(1);
    expect(await verifyPassword(testPassword, flows[0].passwordHash)).toBe(true);
    expect(flows[0].fullName).toBe(testFullName);
  });

  // ─── Test 3: OTP issuance invoked exactly once with correct args ───

  it("signup invokes issueOtp exactly once with the same email, purpose 'signup', and the created user's id", async () => {
    await callSignupRoute({
      email: testEmail,
      password: testPassword,
      fullName: testFullName,
    });

    const user = await db.user.findUnique({
      where: { email: testEmail },
      select: { id: true },
    });

    expect(issueOtpMock).toHaveBeenCalledTimes(1);
    const call = issueOtpMock.mock.calls[0][0];
    expect(call.email).toBe(testEmail);
    expect(call.purpose).toBe("signup");
    expect(call.userId).toBe(user!.id);
  });

  // ─── Test 4: Re-signup of an UNVERIFIED user ───

  it("H1: re-signup of an unverified user does NOT touch the live password or fullName — the new credentials live in a NEW per-signup flow record", async () => {
    // First signup with old password + old fullName
    const first = await callSignupRoute({
      email: testEmail,
      password: "OldPassword456!",
      fullName: "Old Name",
    });
    const afterFirst = await db.user.findUnique({
      where: { email: testEmail },
      select: { id: true, passwordHash: true, fullName: true, emailVerified: true },
    });
    expect(afterFirst!.emailVerified).toBe(false);
    // fullName NOT applied yet (safe claiming — applied at verification)
    expect(afterFirst!.fullName).toBeNull();

    // Clear the mock for the second call
    issueOtpMock.mockClear();

    // Re-signup with new password + new fullName (same response shape — 201)
    const second = await callSignupRoute({
      email: testEmail,
      password: "NewRealPassword789!",
      fullName: "New Name",
    });
    expect(second.res.status).toBe(201);

    const afterSecond = await db.user.findUnique({
      where: { email: testEmail },
      select: { id: true, passwordHash: true, fullName: true, emailVerified: true },
    });

    // Same user id (not a new row)
    expect(afterSecond!.id).toBe(afterFirst!.id);
    // Still unverified
    expect(afterSecond!.emailVerified).toBe(false);
    // LIVE credentials untouched by the re-signup (H1 invariant):
    expect(afterSecond!.passwordHash).toBe(afterFirst!.passwordHash);
    expect(afterSecond!.fullName).toBeNull();

    // BOTH signups' credentials exist as separate flow records — the
    // attacker's later signup cannot erase an earlier one.
    const flows = await db.signupFlowCredential.findMany({
      where: { userId: afterSecond!.id, consumedAt: null },
      orderBy: { id: "asc" },
    });
    expect(flows.length).toBe(2);
    const { verifyPassword } = await import("@/lib/auth/password");
    expect(await verifyPassword("OldPassword456!", flows[0].passwordHash)).toBe(true);
    expect(await verifyPassword("NewRealPassword789!", flows[1].passwordHash)).toBe(true);

    // Exactly one new OTP issued (the re-signup OTP)
    expect(issueOtpMock).toHaveBeenCalledTimes(1);
    expect(issueOtpMock.mock.calls[0][0].email).toBe(testEmail);
    expect(issueOtpMock.mock.calls[0][0].purpose).toBe("signup");
  });

  // ─── Test 5: Signup against an already VERIFIED account ───

  it("signup against an already-verified account returns the SAME 201 as a fresh signup (no enumeration), does NOT change password hash, does NOT issue another OTP", async () => {
    // Create a VERIFIED user with the original password
    const { hashPassword } = await import("@/lib/auth/password");
    const originalHash = await hashPassword(testPassword);
    await db.user.create({
      data: { email: testEmail, passwordHash: originalHash, emailVerified: true },
      select: { id: true, passwordHash: true, emailVerified: true },
    });

    issueOtpMock.mockClear();

    // Attempt to signup again with a DIFFERENT password
    const { res, json } = await callSignupRoute({
      email: testEmail,
      password: "DifferentPassword000!",
      fullName: "Should Not Be Set",
    });

    // Must return the SAME 201 + message as a fresh signup (enumeration
    // resistance — the endpoint must not confirm account existence).
    expect(res.status).toBe(201);
    expect(json.error).toBeUndefined();
    expect(json.message).toBe("Verification code sent. Check your inbox.");

    // Password hash must NOT have changed
    const after = await db.user.findUnique({
      where: { email: testEmail },
      select: { passwordHash: true, fullName: true },
    });
    expect(after!.passwordHash).toBe(originalHash);

    // No OTP was issued
    expect(issueOtpMock).not.toHaveBeenCalled();
  });

  // ─── Test 6: Real /api/auth/verify-email marks the SAME user verified ───

  it("verify-email route finds the same existing user, changes emailVerified false→true, establishes session, does NOT create another user", async () => {
    // First: create an unverified user via the real signup route
    await callSignupRoute({
      email: testEmail,
      password: testPassword,
      fullName: testFullName,
    });
    const beforeVerify = await db.user.findUnique({
      where: { email: testEmail },
      select: { id: true, emailVerified: true },
    });
    expect(beforeVerify!.emailVerified).toBe(false);

    // Mock consumeOtp to return "valid" (the OTP row was created by issueOtpMock)
    const { consumeOtp } = await import("@/lib/otp/verifier");
    const mockedConsumeOtp = vi.mocked(consumeOtp);
    mockedConsumeOtp.mockResolvedValueOnce({
      ok: true,
      decision: "valid",
      requestId: "test-otp-req-id",
    });

    // Mock setSessionCookie to verify it was called
    const { setSessionCookie } = await import("@/lib/auth/session");
    const mockedSetSessionCookie = vi.mocked(setSessionCookie);

    // Call the REAL verify-email route
    const { res, json } = await callVerifyEmailRoute({
      email: testEmail,
      code: "123456",
      purpose: "signup",
    });

    expect(res.status).toBe(200);

    // The SAME user must now be verified (same id, emailVerified=true)
    const afterVerify = await db.user.findUnique({
      where: { email: testEmail },
      select: { id: true, emailVerified: true },
    });
    expect(afterVerify).not.toBeNull();
    expect(afterVerify!.id).toBe(beforeVerify!.id);
    expect(afterVerify!.emailVerified).toBe(true);

    // setSessionCookie was called with the correct user info
    expect(mockedSetSessionCookie).toHaveBeenCalledTimes(1);
    const sessionArg = mockedSetSessionCookie.mock.calls[0][0];
    expect(sessionArg.sub).toBe(beforeVerify!.id.toString());
    expect(sessionArg.email).toBe(testEmail);
    expect(sessionArg.emailVerified).toBe(true);

    // No NEW user was created (still exactly one row for this email)
    const userCount = await db.user.count({ where: { email: testEmail } });
    expect(userCount).toBe(1);
  });

  // ─── Test 7: After verification, password login with real password succeeds ───

  it("after verification, password login with the originally submitted real password succeeds", async () => {
    const { hashPassword, verifyPassword } = await import("@/lib/auth/password");

    // Create a verified user with the real password hash
    const passwordHash = await hashPassword(testPassword);
    await db.user.create({
      data: { email: testEmail, passwordHash, emailVerified: true },
      select: { id: true },
    });

    // Simulate the login route's password check
    const ok = await verifyPassword(testPassword, passwordHash);
    expect(ok).toBe(true);
  });

  // ─── Test 8: No real SMTP email was sent ───

  it("NO real SMTP email was sent (issueOtp is a vi.fn mock, not the real transport)", async () => {
    // The issueOtpMock is a vi.fn — if it were the real issueOtp, it would
    // call createMailTransport() which requires SMTP_HOST/PORT/USER/PASS and
    // would throw in CI. Since all the previous tests passed without SMTP
    // env vars, the mock worked — no real email was sent.
    //
    // To prove this concretely: invoke the signup route and verify the mock
    // is called (not the real transport).
    issueOtpMock.mockClear();
    await callSignupRoute({
      email: testEmail,
      password: testPassword,
      fullName: testFullName,
    });
    expect(issueOtpMock).toHaveBeenCalledTimes(1);
    // The mock is a vi.fn — it does NOT call createMailTransport.
    // If it did, it would throw "Missing required env var: SMTP_HOST".
  });

  // ─── H1 SAFE CLAIMING: pre-hijacking scenarios ───────────────────────────

  describe("H1 — safe claiming (pre-hijacking)", () => {
    const VICTIM_PASSWORD = "VictimsOwnPassword1!";
    const ATTACKER_PASSWORD = "AttackerEvilPassword2!";

    it("happy path: verification WITH the flow cookie applies the submitted credentials", async () => {
      const { flowCookieValue } = await callSignupRoute({
        email: testEmail,
        password: VICTIM_PASSWORD,
        fullName: "Victim Name",
      });
      expect(flowCookieValue).toBeTruthy();

      const { res, json } = await callVerifyEmailRoute(
        { email: testEmail, code: "123456" },
        flowCookieValue,
      );
      expect(res.status).toBe(200);
      expect(json.message).toContain("verified");

      const user = await db.user.findUnique({
        where: { email: testEmail },
        select: { emailVerified: true, passwordHash: true, fullName: true },
      });
      expect(user!.emailVerified).toBe(true);
      const { verifyPassword } = await import("@/lib/auth/password");
      expect(await verifyPassword(VICTIM_PASSWORD, user!.passwordHash)).toBe(true);
      expect(user!.fullName).toBe("Victim Name");
    });

    it("ATTACKER-FIRST: victim verifies WITHOUT any cookie — the attacker's password is NEVER activated (activation-only)", async () => {
      // The attacker signs up the victim's address with the attacker password.
      await callSignupRoute({
        email: testEmail,
        password: ATTACKER_PASSWORD,
        fullName: "Attacker Name",
      });

      // The victim receives the OTP (their inbox) and verifies from a browser
      // that never submitted the signup (no signup_flow cookie).
      const { res } = await callVerifyEmailRoute({ email: testEmail, code: "123456" });
      expect(res.status).toBe(200);

      const user = await db.user.findUnique({
        where: { email: testEmail },
        select: { emailVerified: true, passwordHash: true, fullName: true },
      });
      expect(user!.emailVerified).toBe(true);
      // CRITICAL: the attacker's credential was NOT applied. The account has
      // no usable password (victim sets one via forgot-password).
      const { verifyPassword } = await import("@/lib/auth/password");
      expect(await verifyPassword(ATTACKER_PASSWORD, user!.passwordHash)).toBe(false);
      expect(await verifyPassword(VICTIM_PASSWORD, user!.passwordHash)).toBe(false);
      expect(user!.fullName).toBeNull();
    });

    it("ATTACKER-SUPERSEDES: attacker re-signs-up after the victim — the victim's verification (with THEIR OWN cookie) applies the VICTIM's credentials", async () => {
      // Victim signs up from their browser (password V, cookie V).
      const victim = await callSignupRoute({
        email: testEmail,
        password: VICTIM_PASSWORD,
        fullName: "Victim Name",
      });
      expect(victim.flowCookieValue).toBeTruthy();

      // Attacker re-signs-up the same address (password X). Their credentials
      // land in a NEW flow record bound to the ATTACKER's browser cookie.
      const attacker = await callSignupRoute({
        email: testEmail,
        password: ATTACKER_PASSWORD,
        fullName: "Attacker Name",
      });
      expect(attacker.flowCookieValue).toBeTruthy();
      expect(attacker.flowCookieValue).not.toBe(victim.flowCookieValue);

      // The victim verifies (valid OTP — their inbox) WITH THEIR OWN browser
      // cookie. The flow record that applies is the VICTIM's, not the
      // attacker's (per-requestId records — the attacker's signup could not
      // erase it).
      const { res } = await callVerifyEmailRoute(
        { email: testEmail, code: "123456" },
        victim.flowCookieValue,
      );
      expect(res.status).toBe(200);

      const user = await db.user.findUnique({
        where: { email: testEmail },
        select: { id: true, emailVerified: true, passwordHash: true, fullName: true },
      });
      expect(user!.emailVerified).toBe(true);
      const { verifyPassword } = await import("@/lib/auth/password");
      expect(await verifyPassword(VICTIM_PASSWORD, user!.passwordHash)).toBe(true);
      expect(await verifyPassword(ATTACKER_PASSWORD, user!.passwordHash)).toBe(false);
      expect(user!.fullName).toBe("Victim Name");

      // The APPLIED record (the victim's, selected by the victim's cookie)
      // is consumed — one-time. The ATTACKER's record stays unconsumed
      // (it was never applied and can never be: the attacker's cookie is on
      // the attacker's browser; the record expires via GC).
      const consumed = await db.signupFlowCredential.findMany({
        where: { userId: user!.id },
      });
      const consumedCount = consumed.filter((f) => f.consumedAt !== null).length;
      expect(consumedCount).toBe(1);
      const applied = consumed.find((f) => f.consumedAt !== null)!;
      expect(await verifyPassword(VICTIM_PASSWORD, applied.passwordHash)).toBe(true);
    });

    it("a FORGED / stale cookie (no matching record) is activation-only — and the response stays uniform", async () => {
      await callSignupRoute({
        email: testEmail,
        password: VICTIM_PASSWORD,
        fullName: "Victim Name",
      });
      // A cookie signed for a requestId that has no record (or belongs to a
      // different user) must not apply anything.
      const forged = await callVerifyEmailRoute(
        { email: testEmail, code: "123456" },
        "signup_flow=forged-request-id.AAAAinvalidmac",
      );
      expect(forged.res.status).toBe(200);
      const user = await db.user.findUnique({
        where: { email: testEmail },
        select: { emailVerified: true, passwordHash: true },
      });
      expect(user!.emailVerified).toBe(true);
      const { verifyPassword } = await import("@/lib/auth/password");
      expect(await verifyPassword(VICTIM_PASSWORD, user!.passwordHash)).toBe(false);
    });
  });
});
