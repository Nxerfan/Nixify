import { isLocalDevelopmentRuntime } from "@/lib/dx/runtime";
import { cookies } from "next/headers";
import { randomUUID } from "crypto";
import { db } from "@/lib/db";
import { signSession, verifySession, getSessionVersion, SESSION_COOKIE, SESSION_MAX_AGE, type SessionPayload, type IssuancePayload } from "@/lib/auth/jwt";

/**
 * Session cookie management (§13.2) + authoritative server-side auth.
 *
 * Cookie flags:
 *   httpOnly: true  — not readable by JS (XSS protection)
 *   secure:   true  — only sent over HTTPS (localhost is a secure context)
 *   sameSite: "lax" — CSRF protection
 *   path:     "/"   — available app-wide
 *
 * Max age: 7 days. Re-issued (rotated) on each login.
 *
 * ─── Authoritative server-side auth (session-revocation security) ──────────
 *
 * `getAuthenticatedUser()` is the authoritative server-side auth check. It
 * does NOT trust a valid JWT signature alone — after JWT verification it:
 *   1. loads the actual User row from the DB;
 *   2. compares the JWT's sessionVersion claim to `User.sessionVersion`;
 *   3. rejects if the versions differ (revoked session);
 *   4. rejects if the account is actively locked;
 *   5. rejects if the user no longer exists.
 *
 * Current DB account state is authoritative for mutable account-security
 * state. The JWT identifies the user + session generation; it is NOT a
 * seven-day database snapshot of mutable authorization claims.
 *
 * `middleware.ts` (Edge runtime, no DB access) remains a coarse page-redirect
 * guard that verifies the JWT signature only — it is NOT a revocation
 * enforcement point. Authoritative revocation enforcement belongs in
 * server/API data paths (this function).
 */

/**
 * SESSION IDLE TIMEOUT (deep-audit L12) — a session whose owner has made NO
 * authenticated request for this long is rejected, even though the JWT's
 * 7-day absolute TTL has not elapsed. Env-tunable; default 12h.
 */
export const SESSION_IDLE_TIMEOUT_MS = (() => {
  const raw = Number(process.env.SESSION_IDLE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : 12 * 60 * 60 * 1000;
})();
/** lastActiveAt writes are throttled to at most once per this interval. */
const LAST_ACTIVE_WRITE_INTERVAL_MS = 60_000;

const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: !isLocalDevelopmentRuntime(), // FAIL-CLOSED (M-Auth-2): Secure unless explicit dev/test runtime
  sameSite: "lax" as const,
  path: "/",
  maxAge: SESSION_MAX_AGE,
};

export async function setSessionCookie(
  payload: IssuancePayload,
  meta?: { ip?: string | null; userAgent?: string | null },
): Promise<void> {
  // RE-AUDIT (logout / session idle PER SESSION): every issued session gets
  // a per-session identity (`sid`) embedded in the JWT AND a UserSession row
  // — the registry that lets logout revoke exactly THIS session, logout-all
  // revoke every row, and the idle timeout run per session instead of per
  // user. The row write is intentionally NOT best-effort: a JWT whose sid
  // row is missing would be rejected by the authoritative check, so a failed
  // write must fail the login (500) rather than mint an immediately-dead
  // session.
  const sid = randomUUID();
  await db.userSession.create({
    data: {
      userId: Number(payload.sub),
      sid,
      ip: meta?.ip ?? null,
      userAgent: meta?.userAgent ? meta.userAgent.slice(0, 300) : null,
    },
  });
  const token = await signSession({ ...payload, sid });
  const store = await cookies();
  store.set(SESSION_COOKIE, token, COOKIE_OPTIONS);
  // Lazy GC: drop this user's dead sessions (revoked, or created longer ago
  // than the absolute JWT TTL). Best-effort — never blocks the login.
  db.userSession
    .deleteMany({
      where: {
        userId: Number(payload.sub),
        OR: [
          { revokedAt: { not: null } },
          { createdAt: { lt: new Date(Date.now() - (SESSION_MAX_AGE + 86_400) * 1000) } },
        ],
      },
    })
    .catch(() => {});
}

export async function clearSessionCookie(): Promise<void> {
  const store = await cookies();
  store.set(SESSION_COOKIE, "", { ...COOKIE_OPTIONS, maxAge: 0 });
}

export async function getSession(): Promise<SessionPayload | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  return verifySession(token);
}

/**
 * Returns the authenticated user row, or null if no valid session.
 *
 * Authoritative server-side auth: after JWT verification, loads the actual
 * User row and rejects if:
 *   - the user no longer exists (deleted);
 *   - the JWT's sessionVersion differs from `User.sessionVersion` (revoked);
 *   - the account is actively locked (brute-force or admin lock).
 *
 * Use in API route handlers to enforce auth server-side. The JWT signature
 * layer is retained, but DB account state is authoritative for protected
 * server/API operations.
 */
export async function getAuthenticatedUser() {
  const session = await getSession();
  if (!session) return null;

  const user = await db.user.findUnique({
    where: { id: Number(session.sub) },
    select: {
      id: true,
      email: true,
      passwordHash: true,
      emailVerified: true,
      profileCompleted: true,
      plan: true,
      planExpiresAt: true,
      fullName: true,
      phoneNumber: true,
      createdAt: true,
      trialStartedAt: true,
      trialExpiresAt: true,
      lockedReason: true,
      lockedUntil: true,
      lockedAt: true,
      preferredLocale: true,
      sessionVersion: true,
      lastActiveAt: true,
    },
  });

  // 1. User no longer exists → session invalid.
  if (!user) return null;

  // 1b. LAZY PLAN EXPIRY: a paid plan past its term (`planExpiresAt`, set by
  // card-to-card payment confirmation) is effectively FREE. Downgrade (guarded
  // so a concurrent legitimate plan change is never clobbered) and surface the
  // effective plan to every session-authenticated route. Entitlement checks
  // additionally enforce this in getUserPlan (API-key paths).
  if (
    user.plan !== "FREE" &&
    user.planExpiresAt &&
    user.planExpiresAt.getTime() <= Date.now()
  ) {
    await db.user.updateMany({
      where: { id: user.id, plan: user.plan, planExpiresAt: user.planExpiresAt },
      data: { plan: "FREE", planExpiresAt: null },
    });
    user.plan = "FREE";
    user.planExpiresAt = null;
  }

  // 2. Session-version mismatch → revoked session. Treat a missing legacy JWT
  //    claim as 0 (compatibility). Once the DB version is bumped above 0, any
  //    legacy JWT (version 0) or any older JWT fails this check.
  const jwtVersion = getSessionVersion(session);
  if (jwtVersion !== user.sessionVersion) return null;

  // 3. Account actively locked → reject. checkAccountLock semantics: a lock
  //    with an expired lockedUntil is treated as unlocked (auto-unlock), but
  //    that auto-unlock does NOT restore old sessions — the sessionVersion was
  //    already bumped when the lock was applied. A permanent admin lock
  //    (lockedUntil is null but lockedReason is set) is always active.
  if (user.lockedReason) {
    const permanentlyLocked = !user.lockedUntil;
    const temporarilyLocked = user.lockedUntil && user.lockedUntil.getTime() > Date.now();
    if (permanentlyLocked || temporarilyLocked) return null;
    // The temporary lock has expired — the authoritative check treats it as
    // unlocked here. (checkAccountLock() performs the actual auto-unlock field
    // clearing on next login/lock-check; we don't mutate state in this read
    // path.) Old sessions remain invalid because sessionVersion already
    // changed when the lock was applied.
  }

  // 4. SESSION IDLE TIMEOUT (deep-audit L12; RE-AUDIT: per session).
  //    - sid-bearing sessions (all new logins): the idle clock is the
  //      session's OWN lastSeenAt — one active device no longer refreshes
  //      every other device's window, and logout revokes exactly this row.
  //      A missing/revoked/stale row rejects the session.
  //    - Legacy JWTs (no sid claim): the pre-re-audit global semantics —
  //      User.lastActiveAt with NULL treated as active until first write.
  const now = Date.now();
  if (session.sid) {
    const row = await db.userSession.findUnique({ where: { sid: session.sid } });
    if (!row || row.userId !== user.id || row.revokedAt) return null;
    if (now - row.lastSeenAt.getTime() > SESSION_IDLE_TIMEOUT_MS) {
      // Idle past the window: reject AND mark the row revoked (best-effort)
      // so it cannot be resurrected by a clock change and is GC'd promptly.
      db.userSession
        .updateMany({ where: { sid: session.sid, revokedAt: null }, data: { revokedAt: new Date() } })
        .catch(() => {});
      return null;
    }
    if (now - row.lastSeenAt.getTime() > LAST_ACTIVE_WRITE_INTERVAL_MS) {
      // Throttled per-session refresh (at most one write per minute).
      db.userSession
        .update({ where: { sid: session.sid }, data: { lastSeenAt: new Date() }, select: { id: true } })
        .catch(() => {});
      // Keep the user-level marker fresh as well (legacy tokens and any
      // consumers of lastActiveAt still read it).
      db.user
        .update({ where: { id: user.id }, data: { lastActiveAt: new Date() }, select: { id: true } })
        .catch(() => {});
    }
  } else if (
    user.lastActiveAt &&
    now - user.lastActiveAt.getTime() > SESSION_IDLE_TIMEOUT_MS
  ) {
    return null;
  } else if (!user.lastActiveAt || now - user.lastActiveAt.getTime() > LAST_ACTIVE_WRITE_INTERVAL_MS) {
    // Throttled best-effort refresh (at most one write per minute per user).
    db.user
      .update({
        where: { id: user.id },
        data: { lastActiveAt: new Date() },
        select: { id: true },
      })
      .catch(() => {});
  }

  return user;
}

/**
 * RE-AUDIT: revoke ONE session by sid (ordinary logout). Returns whether a
 * live row was revoked. Per-session by design — other devices stay logged
 * in; generation-wide revocation (logout-all / security bumps) still uses
 * the User.sessionVersion counter.
 */
export async function revokeSessionBySid(userId: number, sid: string): Promise<boolean> {
  const res = await db.userSession.updateMany({
    where: { sid, userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return res.count > 0;
}

/** RE-AUDIT: revoke EVERY live session row of a user (logout-all). */
export async function revokeAllUserSessions(userId: number): Promise<number> {
  const res = await db.userSession.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return res.count;
}
