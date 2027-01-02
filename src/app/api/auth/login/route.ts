import { db } from "@/lib/db";
import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { parseBody } from "@/lib/http";
import { loginSchema } from "@/lib/validation";
import { verifyPassword } from "@/lib/auth/password";
import { setSessionCookie } from "@/lib/auth/session";
import { checkAccountLock, getClientIp } from "@/lib/security";
import { logger } from "@/lib/logger";
import { safeErrorRep } from "@/lib/log-sanitizer";
import {
  enforceLoginIpRateLimit,
  registerLoginFailure,
  resetLoginFailures,
  DUMMY_PASSWORD_HASH,
} from "@/lib/auth/login-throttle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/auth/login — { email, password }
 * Requires emailVerified. On success, (re-)issues the JWT cookie (7-day expiry)
 * with the user's current `sessionVersion` claim.
 *
 * ─── Throttling (strict recheck item 3) ─────────────────────────────────────
 *   1. Per-IP rate limit (burst + hourly, DB-backed) — checked BEFORE the
 *      user lookup so the endpoint cost is bounded for every caller.
 *   2. Per-account failed-attempt lockout with escalating backoff — the
 *      counter lives on the User row (serverless-safe), resets only on a
 *      successful login.
 *   3. Timing parity — when the email does not exist the submitted password
 *      is still verified against a REAL dummy bcrypt hash, so "no such
 *      user" and "wrong password" cost the same bcrypt work. Every failure
 *      responds with the SAME generic error (code, message, status).
 *
 * Account-lock enforcement: lock state is checked AFTER successful password
 * verification (so lock status is not an account-enumeration signal). An
 * active lock denies login with the existing bounded account-lock error
 * contract; an expired temporary lock is auto-unlocked and login proceeds.
 */
export async function POST(req: Request) {
  try {
    const [data, err] = await parseBody(req as any, loginSchema);
    if (err) return err;

    const { email, password } = data;

    // ── Layer 1: per-IP rate limit (both windows) — before any DB lookup. ──
    const ip = getClientIp(req as any);
    const ipDecision = await enforceLoginIpRateLimit(ip);
    if (!ipDecision.allowed) {
      const retryAfter = Math.max(1, ipDecision.retryAfterSeconds ?? 60);
      return NextJsonRateLimited(retryAfter);
    }

    const user = await db.user.findUnique({
      where: { email },
      select: {
        id: true,
        email: true,
        passwordHash: true,
        emailVerified: true,
        profileCompleted: true,
        sessionVersion: true,
      },
    });
    // Use the same message for "no user" and "wrong password" to avoid enumeration.
    const invalid = apiError(
      ERROR_CODES.INVALID_CREDENTIALS,
      "Incorrect email or password.",
      401,
    );

    if (!user) {
      // Timing parity: run the SAME bcrypt verification against a dummy hash
      // so response timing cannot distinguish "unknown email" from "wrong
      // password" (both do one cost-12 bcrypt verify + return the same body).
      await verifyPassword(password, DUMMY_PASSWORD_HASH);
      return invalid;
    }

    const ok = await verifyPassword(password, user.passwordHash);
    if (!ok) {
      // ── Layer 2: per-account failure counting + escalating lockout. ──
      // Never let the lockout itself leak account existence: this branch is
      // only reachable for a KNOWN email, and the response stays identical to
      // the unknown-email response.
      await registerLoginFailure(email);
      return invalid;
    }

    if (!user.emailVerified) {
      return apiError(
        ERROR_CODES.EMAIL_NOT_VERIFIED,
        "Please verify your email before logging in.",
        403,
      );
    }

    // Account-lock enforcement (after credentials are proven). Check lock state
    // only after a successful password verification so an attacker cannot probe
    // lock status without knowing the password. checkAccountLock auto-unlocks
    // an expired temporary lock (clearing the lock fields) — the user may then
    // log in. An active lock denies login with the bounded account-lock error.
    const lockState = await checkAccountLock(email);
    if (lockState.locked) {
      return apiError(
        ERROR_CODES.LOCKED,
        "Your account is locked. Please try again later or contact support if needed.",
        423,
      );
    }

    // Successful login — reset the consecutive-failure counter.
    await resetLoginFailures(user.id);

    // Issue a session with the user's current DB sessionVersion. The
    // authoritative auth check (getAuthenticatedUser) will compare this claim
    // to the DB value on every subsequent protected request.
    // RE-AUDIT: the issued session carries a per-session sid backed by a
    // UserSession row (per-session logout + idle), with bounded issuance
    // metadata for the operator's session list.
    await setSessionCookie(
      {
        sub: user.id.toString(),
        email: user.email,
        emailVerified: true,
        sessionVersion: user.sessionVersion,
      },
      { ip, userAgent: (req as any).headers?.get?.("user-agent") ?? null },
    );

    return apiOk({
      message: "Logged in",
      profileCompleted: user.profileCompleted,
    });

  } catch (err) {
    // Safe logging: use the centralized logger + bounded safeErrorRep — never
    // raw err.message, password, or credential-adjacent text.
    logger.error("auth_login_failed", {
      component: "auth",
      route: "/api/auth/login",
      error: safeErrorRep(err),
    });
    return apiError(ERROR_CODES.INTERNAL, "Something went wrong. Please try again.", 500);
  }
}

/** 429 with a Retry-After header (canonical error shape). */
function NextJsonRateLimited(retryAfterSeconds: number): Response {
  return new Response(
    JSON.stringify({
      error: ERROR_CODES.RATE_LIMITED,
      message: "Too many attempts. Please wait and try again.",
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(retryAfterSeconds),
      },
    },
  );
}
