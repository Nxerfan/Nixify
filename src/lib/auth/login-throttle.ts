/**
 * Login throttling (strict recheck item 3 — security criticals).
 *
 * Three independent layers on POST /api/auth/login:
 *
 *  1. Per-IP rate limit (enforceLoginIpRateLimit) — DB-backed atomic buckets
 *     (src/lib/ratelimit.ts) so serverless invocations share state. Two
 *     windows: per-minute burst + per-hour ceiling.
 *  2. Per-account failed-attempt lockout with escalating backoff
 *     (registerLoginFailure) — atomic counter on User.failedLoginAttempts;
 *     crossing the threshold locks the account (lockedReason="brute_force")
 *     for an exponentially growing window. Reset ONLY on a successful login.
 *  3. Timing parity for unknown accounts (DUMMY_PASSWORD_HASH) — the login
 *     route runs a REAL bcrypt verification against a dummy hash when the
 *     email does not exist, so response timing does not reveal account
 *     existence. (Used by the route; exported for tests.)
 *
 * Responses stay GENERIC (same code/message for unknown user and wrong
 * password) — never reveal which half failed.
 */

import { db } from "@/lib/db";
import { rateLimit } from "@/lib/ratelimit";
import { logger } from "@/lib/logger";
import { randomBytes } from "crypto";
import { hashSync } from "bcryptjs";

/** Per-IP burst limit: failed OR successful logins count (login endpoint cost). */
export const LOGIN_IP_PER_MINUTE = 10;
/** Per-IP hourly ceiling. */
export const LOGIN_IP_PER_HOUR = 50;
/**
 * Consecutive failed passwords on one account before the account locks.
 * Chosen to tolerate normal human typos (few) while stopping online
 * brute-force (many) — pairs with the per-IP limits above.
 */
export const LOGIN_FAILURE_LOCK_THRESHOLD = 10;

/** Escalating lock windows (ms) — index = how many times the threshold has
 *  been crossed (0-based, derived from the live attempt counter). */
export const LOGIN_LOCK_BACKOFF_STEPS_MS = [
  15 * 60 * 1000, // 1st crossing → 15 minutes
  30 * 60 * 1000, // 2nd crossing → 30 minutes
  60 * 60 * 1000, // 3rd crossing → 1 hour
  24 * 60 * 60 * 1000, // 4th+ crossing → 24 hours (cap)
];

export interface LoginThrottleDecision {
  allowed: boolean;
  retryAfterSeconds?: number;
}

/** Per-IP rate limit for the login endpoint (both windows). */
export async function enforceLoginIpRateLimit(
  ip: string,
): Promise<LoginThrottleDecision> {
  const perMinute = await rateLimit(`login_ip_min:${ip}`, LOGIN_IP_PER_MINUTE, 60_000);
  if (!perMinute.allowed) {
    return { allowed: false, retryAfterSeconds: perMinute.retryAfterSeconds };
  }
  const perHour = await rateLimit(`login_ip_hour:${ip}`, LOGIN_IP_PER_HOUR, 3_600_000);
  if (!perHour.allowed) {
    return { allowed: false, retryAfterSeconds: perHour.retryAfterSeconds };
  }
  return { allowed: true };
}

/**
 * Record a failed password attempt for a KNOWN account (email exists).
 * Atomic increment — concurrent failures cannot lose updates. When the
 * consecutive count crosses LOGIN_FAILURE_LOCK_THRESHOLD the account is
 * locked with escalating backoff via the canonical brute-force lock path
 * (which also bumps sessionVersion, revoking existing sessions).
 *
 * Returns whether the failure crossed the lock threshold (for logging only —
 * the RESPONSE stays generic either way).
 */
export async function registerLoginFailure(email: string): Promise<boolean> {
  const updated = await db.user.update({
    where: { email },
    data: {
      failedLoginAttempts: { increment: 1 },
      lastFailedLoginAt: new Date(),
    },
    select: { failedLoginAttempts: true },
  });

  const count = updated.failedLoginAttempts;
  if (count >= LOGIN_FAILURE_LOCK_THRESHOLD) {
    const step = Math.min(
      Math.floor(count / LOGIN_FAILURE_LOCK_THRESHOLD) - 1,
      LOGIN_LOCK_BACKOFF_STEPS_MS.length - 1,
    );
    const lockMs = LOGIN_LOCK_BACKOFF_STEPS_MS[Math.max(0, step)];
    // Escalating lock. updateMany keeps it race-safe (no read-modify-write);
    // a parallel successful login resets failedLoginAttempts first and the
    // where-clause then no longer matches, so a legit login can never be
    // clobbered by a concurrent lock write.
    //
    // NO-DOWNGRADE GUARD (deep-audit H2): a brute-force lock must NEVER
    // convert a PERMANENT admin lock (lockedReason="admin", lockedUntil=null)
    // into a temporary brute-force lock — an unauthenticated attacker must
    // not be able to burn 10 wrong passwords and thereby make an admin's
    // permanent lock auto-expire after 15 minutes.
    //
    // RE-AUDIT FIX (NULL arm): the clause below used to be
    //   OR: [{ lockedReason: { not: "admin" } }, { lockedUntil: { not: null } }]
    // SQL `<>` semantics exclude NULL, so a user with NULL lock fields — i.e.
    // EVERY normal account — matched NEITHER arm and the lock updated ZERO
    // rows: the first-ever password-path lockout silently failed open (the
    // same latent bug class fixed as M-OTP-4 in lockAccountForBruteForce,
    // src/lib/security/index.ts). The positive-inclusion arm
    // { lockedReason: null } makes normal accounts match arm 1; the other two
    // arms keep expiring brute-force locks re-lockable while excluding the
    // permanent admin lock. The {count} result is now checked: a 0-row update
    // (admin-locked row) is logged as SUPPRESSED, never reported as a lockout.
    const lockResult = await db.user.updateMany({
      where: {
        email,
        failedLoginAttempts: { gte: LOGIN_FAILURE_LOCK_THRESHOLD },
        OR: [
          { lockedReason: null },
          { lockedReason: { not: "admin" } },
          { lockedUntil: { not: null } },
        ],
      },
      data: {
        lockedReason: "brute_force",
        lockedUntil: new Date(Date.now() + lockMs),
        lockedAt: new Date(),
        // Revoke existing sessions on lock (canonical brute-force lock
        // semantics — matches lockAccountForBruteForce).
        sessionVersion: { increment: 1 },
      },
    });
    if (lockResult.count === 0) {
      // The row is permanently admin-locked (H2 guard matched nothing) or a
      // parallel successful login reset the counter — NEVER report a lockout
      // that did not happen (the pre-fix code logged `true` unconditionally).
      logger.info("login_failure_lockout_suppressed", {
        component: "auth",
        route: "/api/auth/login",
        attemptCount: count,
        lockMs,
      });
      return false;
    }
    logger.warn("login_failure_lockout", {
      component: "auth",
      route: "/api/auth/login",
      attemptCount: count,
      lockMs,
    });
    return true;
  }
  return false;
}

/** Reset the consecutive-failure counter after a SUCCESSFUL login. */
export async function resetLoginFailures(userId: number): Promise<void> {
  await db.user
    .update({
      where: { id: userId },
      data: { failedLoginAttempts: 0, lastFailedLoginAt: null },
      select: { id: true },
    })
    .catch(() => {});
}

/**
 * A real bcrypt hash of a random value (computed once at module load).
 * Verifying a submitted password against it does the SAME bcrypt work as a
 * real verification, so the unknown-email path is timing-equivalent to the
 * known-email path. The hash is NOT a credential — it can never match a
 * guess in practice (bcrypt of 32 random bytes at cost 12).
 */
export const DUMMY_PASSWORD_HASH: string = hashSync(
  randomBytes(32).toString("hex"),
  12,
);
