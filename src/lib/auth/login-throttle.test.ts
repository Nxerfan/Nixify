import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "fs";

/**
 * Login throttling + timing-parity tests (strict recheck item 3).
 *
 * The login route must:
 *   1. rate-limit per IP (burst + hourly) BEFORE the user lookup;
 *   2. count per-account consecutive failures in the DB (atomic increment)
 *      and lock with escalating backoff at the threshold;
 *   3. run a REAL bcrypt verify against a dummy hash for UNKNOWN emails
 *      (timing parity with the known-email path);
 *   4. respond with the IDENTICAL generic error for unknown email vs wrong
 *      password;
 *   5. reset the failure counter on success.
 *
 * These tests assert the BEHAVIOR (call order, call arguments, atomic
 * increment shape, response identity) — not just status codes.
 */

const ROUTE = "src/app/api/auth/login/route.ts";

function readRouteSrc(): string {
  return readFileSync(ROUTE, "utf-8");
}

describe("login route: throttling wiring (structural, DB-free)", () => {
  it("enforces the per-IP rate limit BEFORE the user lookup", () => {
    const src = readRouteSrc();
    const ipLimit = src.indexOf("enforceLoginIpRateLimit");
    const lookup = src.indexOf("db.user.findUnique");
    expect(ipLimit).toBeGreaterThan(-1);
    expect(lookup).toBeGreaterThan(-1);
    expect(ipLimit).toBeLessThan(lookup);
  });

  it("returns 429 with Retry-After when the IP limit trips", () => {
    const src = readRouteSrc();
    expect(src).toContain("429");
    expect(src).toContain("Retry-After");
    expect(src).toContain("ERROR_CODES.RATE_LIMITED");
  });

  it("verifies against DUMMY_PASSWORD_HASH when the user does not exist", () => {
    const src = readRouteSrc();
    expect(src).toMatch(/verifyPassword\(password,\s*DUMMY_PASSWORD_HASH\)/);
  });

  it("registers a failure for a KNOWN account (never for unknown emails)", () => {
    const src = readRouteSrc();
    expect(src).toContain("registerLoginFailure(email)");
    // the registerLoginFailure call must be inside the wrong-password branch
    // (after the real verifyPassword), not on the unknown-email branch.
    const unknownBranch = src.split("if (!user)")[1]?.split("if (!ok)")[0] ?? "";
    expect(unknownBranch).not.toContain("registerLoginFailure");
  });

  it("resets the failure counter on successful login", () => {
    const src = readRouteSrc();
    expect(src).toContain("resetLoginFailures(user.id)");
  });
});

describe("login-throttle module behavior (mocked db + rateLimit)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("enforceLoginIpRateLimit checks burst then hourly buckets and surfaces retryAfter", async () => {
    const calls: Array<[string, number, number]> = [];
    vi.doMock("@/lib/ratelimit", () => ({
      rateLimit: vi.fn(async (key: string, limit: number, windowMs: number) => {
        calls.push([key, limit, windowMs]);
        return {
          allowed: key.endsWith("_min"),
          count: limit + 1,
          limit,
          retryAfterSeconds: 42,
        };
      }),
    }));
    const { enforceLoginIpRateLimit } = await import("@/lib/auth/login-throttle");
    const decision = await enforceLoginIpRateLimit("1.2.3.4");
    expect(decision.allowed).toBe(false);
    expect(decision.retryAfterSeconds).toBe(42);
    // per-minute window first — the hourly bucket must NOT be hit once burst fails
    expect(calls.length).toBe(1);
    expect(calls[0][0]).toBe("login_ip_min:1.2.3.4");
    expect(calls[0][1]).toBe(10);
    expect(calls[0][2]).toBe(60_000);
  });

  it("enforceLoginIpRateLimit admits when both windows allow (exact bucket shapes)", async () => {
    const calls: Array<[string, number, number]> = [];
    vi.doMock("@/lib/ratelimit", () => ({
      rateLimit: vi.fn(async (key: string, limit: number, windowMs: number) => {
        calls.push([key, limit, windowMs]);
        return { allowed: true, count: 1, limit, retryAfterSeconds: 0 };
      }),
    }));
    const { enforceLoginIpRateLimit } = await import("@/lib/auth/login-throttle");
    const decision = await enforceLoginIpRateLimit("9.9.9.9");
    expect(decision.allowed).toBe(true);
    expect(calls.map((c) => c[0])).toEqual([
      "login_ip_min:9.9.9.9",
      "login_ip_hour:9.9.9.9",
    ]);
    expect(calls[1][1]).toBe(50);
    expect(calls[1][2]).toBe(3_600_000);
  });

  it("registerLoginFailure uses an ATOMIC increment (no read-modify-write)", async () => {
    const update = vi.fn(async (_where: unknown) => ({ failedLoginAttempts: 3 }));
    vi.doMock("@/lib/db", () => ({ db: { user: { update, updateMany: vi.fn() } } }));
    const { registerLoginFailure } = await import("@/lib/auth/login-throttle");
    await registerLoginFailure("a@b.co");
    expect(update).toHaveBeenCalledTimes(1);
    const arg = update.mock.calls[0][0] as { where: unknown; data: { failedLoginAttempts: unknown } };
    // Atomic counter shape — concurrent failures cannot lose updates.
    expect(arg.data.failedLoginAttempts).toEqual({ increment: 1 });
    expect(arg.where).toEqual({ email: "a@b.co" });
  });

  it("registerLoginFailure locks with 15min at the first threshold crossing and escalates", async () => {
    const updateMany = vi.fn(async (..._args: unknown[]) => ({ count: 1 }));
    const counts = [9, 10, 20, 30, 40, 50, 100];
    let i = 0;
    vi.doMock("@/lib/db", () => ({
      db: {
        user: {
          update: vi.fn(async (_where: unknown) => ({ failedLoginAttempts: counts[i++] })),
          updateMany,
        },
      },
    }));
    vi.doMock("@/lib/logger", () => ({
      logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    }));
    const { registerLoginFailure } = await import("@/lib/auth/login-throttle");

    // count 9 → below threshold → no lock
    expect(await registerLoginFailure("x@y.z")).toBe(false);
    expect(updateMany).not.toHaveBeenCalled();

    // count 10 → first crossing → 15 min lock, brute_force reason
    expect(await registerLoginFailure("x@y.z")).toBe(true);
    let arg = updateMany.mock.calls[0]?.[0] as any;
    expect(arg.where.email).toBe("x@y.z");
    expect(arg.where.failedLoginAttempts).toEqual({ gte: 10 });
    expect(arg.data.lockedReason).toBe("brute_force");
    const fifteenMin = arg.data.lockedUntil.getTime() - Date.now();
    expect(fifteenMin).toBeGreaterThan(14 * 60 * 1000);
    expect(fifteenMin).toBeLessThan(16 * 60 * 1000);

    // count 20 → second crossing → 30 min
    expect(await registerLoginFailure("x@y.z")).toBe(true);
    let thirty = (updateMany.mock.calls[1]?.[0] as any).data.lockedUntil.getTime() - Date.now();
    expect(thirty).toBeGreaterThan(29 * 60 * 1000);

    // count 30 → third crossing → 60 min
    expect(await registerLoginFailure("x@y.z")).toBe(true);
    let sixty = (updateMany.mock.calls[2]?.[0] as any).data.lockedUntil.getTime() - Date.now();
    expect(sixty).toBeGreaterThan(59 * 60 * 1000);

    // count 40, 50, 100 → capped at 24h
    await registerLoginFailure("x@y.z");
    await registerLoginFailure("x@y.z");
    await registerLoginFailure("x@y.z");
    const last = (updateMany.mock.calls[5]?.[0] as any).data.lockedUntil.getTime() - Date.now();
    expect(last).toBeGreaterThan(23 * 60 * 60 * 1000);
    expect(last).toBeLessThan(25 * 60 * 60 * 1000);
  });

  it("RE-AUDIT HIGH: the escalating-lock WHERE clause includes the { lockedReason: null } arm (NULL-semantics bypass path)", async () => {
    // EXACT BYPASS PATH (fail-old by construction): the pre-fix clause was
    //   OR: [{ lockedReason: { not: "admin" } }, { lockedUntil: { not: null } }]
    // SQL `<>` excludes NULL, so EVERY normal account (lockedReason = NULL,
    // lockedUntil = NULL) matched NEITHER arm → updateMany matched 0 rows →
    // the first-ever password-path lockout silently failed open. The clause
    // must carry the positive-inclusion arm { lockedReason: null } so normal
    // accounts match arm 1, while the remaining arms keep expiring locks
    // re-lockable and keep excluding the permanent admin lock (H2).
    const updateMany = vi.fn(async (..._args: unknown[]) => ({ count: 1 }));
    vi.doMock("@/lib/db", () => ({
      db: {
        user: {
          update: vi.fn(async () => ({ failedLoginAttempts: 10 })),
          updateMany,
        },
      },
    }));
    vi.doMock("@/lib/logger", () => ({
      logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
    }));
    const { registerLoginFailure } = await import("@/lib/auth/login-throttle");
    await registerLoginFailure("null-arms@test.com");
    const arg = updateMany.mock.calls[0]?.[0] as any;
    expect(arg).toBeDefined();
    // SQL three-valued-logic proof, row (lockedReason=NULL, lockedUntil=NULL):
    //   arm1 `lockedReason = NULL`  → MATCHES (positive inclusion — was missing)
    //   arm2 `lockedReason <> 'admin'` → NULL → not true
    //   arm3 `lockedUntil IS NOT NULL` → false
    // Old OR: (NULL, false) → no match → 0 rows → no lock. New OR: match.
    expect(arg.where.OR).toContainEqual({ lockedReason: null });
    expect(arg.where.OR).toContainEqual({ lockedReason: { not: "admin" } });
    expect(arg.where.OR).toContainEqual({ lockedUntil: { not: null } });
  });

  it("RE-AUDIT HIGH: a 0-row lock update is reported as SUPPRESSED (false success removed)", async () => {
    // The pre-fix code logged `login_failure_lockout` and returned true
    // UNCONDITIONALLY — even when the update matched 0 rows (admin-locked
    // row, or a parallel successful login that reset the counter). The fix
    // checks the {count} result: suppressed lockout → `false` + a distinct
    // `login_failure_lockout_suppressed` info log, never a fake lockout.
    const updateMany = vi.fn(async (..._args: unknown[]) => ({ count: 0 }));
    const warn = vi.fn();
    const info = vi.fn();
    vi.doMock("@/lib/db", () => ({
      db: {
        user: {
          update: vi.fn(async () => ({ failedLoginAttempts: 10 })),
          updateMany,
        },
      },
    }));
    vi.doMock("@/lib/logger", () => ({ logger: { warn, error: vi.fn(), info } }));
    const { registerLoginFailure } = await import("@/lib/auth/login-throttle");
    expect(await registerLoginFailure("admin-locked@test.com")).toBe(false);
    expect(warn).not.toHaveBeenCalledWith(
      "login_failure_lockout",
      expect.objectContaining({ attemptCount: 10 }),
    );
    expect(info).toHaveBeenCalledWith(
      "login_failure_lockout_suppressed",
      expect.objectContaining({ attemptCount: 10 }),
    );
  });

  it("DUMMY_PASSWORD_HASH is a real cost-12 bcrypt hash that never verifies a guess", async () => {
    const { DUMMY_PASSWORD_HASH } = await import("@/lib/auth/login-throttle");
    expect(DUMMY_PASSWORD_HASH.startsWith("$2")).toBe(true);
    expect(DUMMY_PASSWORD_HASH).toMatch(/\$12\$/);
    const { verifyPassword } = await import("@/lib/auth/password");
    // The dummy hash must NOT authenticate any plausible submitted password.
    await expect(verifyPassword("password123", DUMMY_PASSWORD_HASH)).resolves.toBe(false);
    await expect(verifyPassword("CorrectHorse9", DUMMY_PASSWORD_HASH)).resolves.toBe(false);
  });

  it("lockout responses never differ from the generic invalid-credentials response", () => {
    // Structural: the wrong-password branch returns the SAME `invalid` error
    // object as the unknown-email branch — no separate lockout response on
    // the failure path (account lock denial only happens AFTER a correct
    // password, which does not leak existence).
    const src = readRouteSrc();
    const failBranch = src.split("if (!ok) {")[1]?.split("if (!user.emailVerified)")[0] ?? "";
    expect(failBranch).toContain("return invalid");
  });
});

describe("signup enumeration resistance (structural)", () => {
  it("signup route no longer leaks verified emails via EMAIL_EXISTS", () => {
    const src = readFileSync("src/app/api/auth/signup/route.ts", "utf-8");
    expect(src).not.toContain("apiError(\n        ERROR_CODES.EMAIL_EXISTS");
    expect(src).not.toMatch(/ERROR_CODES\.EMAIL_EXISTS,\s*\n\s*"An account with this email already exists/);
    // Uniform 201 for verified accounts.
    // RE-AUDIT round 2: the uniform-201 branch now ALSO mints the same
    // signup_flow Set-Cookie as the fresh path (the missing Set-Cookie header
    // was itself an enumeration channel), so the structural window widened to
    // cover the decoy-cookie mint.
    const branch = src.split("if (existing && existing.emailVerified)")[1]?.split("let user")[0] ?? "";
    expect(branch).toContain('apiOk({ message: "Verification code sent. Check your inbox." }, 201)');
    // Cookie parity: the verified branch binds the browser exactly like the
    // fresh path (with a decoy requestId — no flow record, nothing claimable).
    expect(branch).toContain("applySignupFlowCookie(");
  });
});
