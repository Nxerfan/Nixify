import { isLocalDevelopmentRuntime } from "@/lib/dx/runtime";
import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { verifyPassword, hashPassword } from "@/lib/auth/password";
import {
  ADMIN_COOKIE,
  ADMIN_TTL,
  ADMIN_IDLE_TIMEOUT_MS,
  ADMIN_ACTIVE_WRITE_INTERVAL_MS,
  signAdminToken,
  decodeAdminToken,
  getAdminSecret,
  type AdminTokenPayload,
  type AdminIssuancePayload,
} from "@/lib/auth/admin-token";
import { logger } from "@/lib/logger";
import { safeErrorRep } from "@/lib/log-sanitizer";
import { validateAdminPasswordStrength, PLACEHOLDER_ADMIN_EMAILS } from "@/lib/db/seed-guard";
import { DUMMY_PASSWORD_HASH } from "@/lib/auth/login-throttle";

/**
 * Admin authentication (separate from user auth — different cookie, different
 * signing secret so a user session can never be elevated to admin).
 *
 * Admin users are stored in AdminUser with a bcrypt password hash. The admin
 * JWT contract REQUIRES `tokenVersion` (no legacy compatibility path for
 * privileged admin sessions — unlike user sessions, a missing tokenVersion is
 * always rejected).
 *
 * ─── Fail-closed secret ─────────────────────────────────────────────────────
 *
 * If `JWT_SECRET` is missing, empty, or a known placeholder, admin auth is
 * DISABLED — `signInAdmin()` returns false, `getAdmin()` returns null. No
 * fallback secret is ever used.
 */

/** Cookie options shared by set + clear. */
const ADMIN_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: !isLocalDevelopmentRuntime(), // FAIL-CLOSED (M-Auth-2): Secure unless explicit dev/test runtime
  sameSite: "lax" as const,
  path: "/",
  maxAge: ADMIN_TTL,
};

/**
 * Sign in an admin: verify credentials, issue a JWT with the admin's current
 * DB `tokenVersion`, set the admin cookie. Returns true on success, false on
 * any failure (unknown admin, wrong password, secret not configured).
 */
export async function signInAdmin(
  email: string,
  password: string,
): Promise<boolean> {
  // Fail closed: if no valid secret is configured, admin login is disabled.
  if (!getAdminSecret()) return false;
  const admin = await db.adminUser.findUnique({
    where: { email: email.toLowerCase() },
  });
  if (!admin) {
    // RE-AUDIT round 2 (admin login dummy bcrypt): the user login path does a
    // bcrypt compare for unknown accounts (timing parity, login-throttle.ts)
    // but the ADMIN path returned false WITHOUT any hash work — the response
    // time revealed whether the submitted email is a real admin. Do the SAME
    // bcrypt work against the shared dummy hash: the unknown-admin path is
    // now timing-equivalent to the wrong-password path (it can never match —
    // the hash is bcrypt of 32 random bytes).
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
    return false;
  }
  const ok = await verifyPassword(password, admin.passwordHash);
  if (!ok) return false;
  // Issue a JWT with the admin's CURRENT DB tokenVersion (mandatory — the
  // AdminIssuancePayload type requires it at compile time).
  const token = await signAdminToken({
    sub: admin.id.toString(),
    role: "admin",
    email: admin.email,
    tokenVersion: admin.tokenVersion,
  } satisfies AdminIssuancePayload);
  if (!token) return false; // secret became invalid between the check and signing
  // RE-AUDIT round 2 (admin idle timeout): start the idle clock at login.
  // Without this, a legacy admin row with a NULL lastActiveAt would never
  // idle out. The write is part of the login success path (not best-effort):
  // a login that fails to start the clock must not succeed.
  await db.adminUser.update({
    where: { id: admin.id },
    data: { lastActiveAt: new Date() },
    select: { id: true },
  });
  const store = await cookies();
  store.set(ADMIN_COOKIE, token, ADMIN_COOKIE_OPTIONS);
  return true;
}

/**
 * Runtime disable of legacy DEFAULT/PLACEHOLDER admins (deep-audit M-Auth-3).
 *
 * The seed no longer creates default-credential admins (fail-closed seed
 * guard), but a legacy database can still contain one — e.g. a dev DB
 * promoted to production, or a seed run before the guard existed. A
 * placeholder admin (`admin@mailguard.local` / `admin1234`-style rows) in a
 * PRODUCTION-like runtime is a standing public credential: this function
 * replaces its password hash with a random unusable value (login for that
 * account becomes impossible) and logs a loud, bounded diagnostic. The
 * operator then sets a real ADMIN_EMAIL/ADMIN_PASSWORD and re-seeds (or
 * creates a new admin) — listed as an owner action.
 *
 * Idempotent, best-effort (never throws), and safe to call on every startup.
 */
export async function disablePlaceholderAdminsIfPresent(): Promise<number> {
  try {
    // RE-AUDIT (default admin password disable): the runtime disable used to
    // sweep only a 3-email LOCAL list while the seed guard refuses a
    // 7-email canonical list (src/lib/db/seed-guard.ts) — a legacy row with
    // admin@localhost / user@example.com / test@example.com / admin@admin.com
    // survived every startup with its default credentials intact. The
    // canonical list is now the single source of truth for BOTH gates.
    const placeholderEmails: readonly string[] = PLACEHOLDER_ADMIN_EMAILS;
    let disabled = 0;
    for (const email of placeholderEmails) {
      const admin = await db.adminUser.findUnique({ where: { email } });
      if (!admin) continue;
      // Replace the hash with a random unusable one (hash of random bytes —
      // bcrypt of 32 random bytes, never a guessable value). tokenVersion is
      // bumped too: any outstanding admin sessions for the placeholder die.
      const { randomBytes } = await import("crypto");
      const { hashPassword } = await import("./password");
      const unusable = await hashPassword(randomBytes(32).toString("hex"));
      await db.adminUser.update({
        where: { id: admin.id },
        data: { passwordHash: unusable, tokenVersion: { increment: 1 } },
      });
      disabled += 1;
    }
    if (disabled > 0) {
      console.error(
        `[security] DISABLED ${disabled} placeholder admin account(s) (default credentials must never exist in production). Set ADMIN_EMAIL/ADMIN_PASSWORD to bootstrap a real admin.`,
      );
    }
    return disabled;
  } catch {
    // Best-effort — never break startup.
    return 0;
  }
}

/** Clear the admin cookie. Does NOT increment tokenVersion (ordinary logout). */
export async function signOutAdmin(): Promise<void> {
  const store = await cookies();
  store.set(ADMIN_COOKIE, "", { ...ADMIN_COOKIE_OPTIONS, maxAge: 0 });
}

/**
 * Authoritative admin auth: decode the JWT, then load the AdminUser row from
 * the DB and reject if:
 *   - the token is missing/malformed/expired (decodeAdminToken returns null);
 *   - the admin row no longer exists (deleted);
 *   - the JWT's tokenVersion differs from `AdminUser.tokenVersion` (revoked);
 *   - RE-AUDIT round 2: the session is IDLE past ADMIN_IDLE_TIMEOUT_MS (the
 *     privileged side must not be weaker than the user-session idle window —
 *     an 8h absolute TTL alone let an unattended workstation keep full admin
 *     access for hours). The clock is AdminUser.lastActiveAt: set at login,
 *     refreshed here (throttled to one write per minute). NULL (legacy row
 *     predating the column) is set now and the request proceeds — the window
 *     is enforced from the next request on.
 *
 * `tokenVersion` is MANDATORY for admin tokens — unlike user sessions, there is
 * NO legacy compatibility path. A token without tokenVersion is rejected by
 * `decodeAdminToken` before reaching the DB check.
 */
export async function getAdmin(): Promise<AdminTokenPayload | null> {
  const store = await cookies();
  const token = store.get(ADMIN_COOKIE)?.value;
  // decodeAdminToken validates signature, role, sub, AND tokenVersion presence
  // + integer/non-negative. It returns null if the secret is not configured.
  const payload = await decodeAdminToken(token);
  if (!payload) return null;

  // Authoritative DB check: compare the JWT's tokenVersion to the current DB
  // value. A mismatch means the admin's password was changed or sessions were
  // revoked — the token is invalid.
  const admin = await db.adminUser.findUnique({
    where: { id: Number(payload.sub) },
    select: { tokenVersion: true, lastActiveAt: true },
  });
  if (!admin) return null; // admin deleted
  if (admin.tokenVersion !== payload.tokenVersion) return null; // revoked

  // Idle timeout (round 2). NULL = never clocked yet (legacy row): start the
  // clock now and allow this request — refusing would lock every pre-migration
  // admin out with no way to log in again (login also starts the clock).
  const now = Date.now();
  if (!admin.lastActiveAt) {
    db.adminUser
      .update({ where: { id: Number(payload.sub) }, data: { lastActiveAt: new Date() }, select: { id: true } })
      .catch(() => {});
  } else {
    const idleFor = now - admin.lastActiveAt.getTime();
    if (idleFor > ADMIN_IDLE_TIMEOUT_MS) return null; // idle past the window
    if (idleFor > ADMIN_ACTIVE_WRITE_INTERVAL_MS) {
      // Throttled refresh (at most one write per minute per admin session).
      db.adminUser
        .update({ where: { id: Number(payload.sub) }, data: { lastActiveAt: new Date() }, select: { id: true } })
        .catch(() => {});
    }
  }

  return payload;
}

/**
 * Known repository placeholder/example values that MUST NEVER be accepted as
 * production bootstrap credentials. The EMAIL list is the seed-guard's
 * canonical PLACEHOLDER_ADMIN_EMAILS (single source of truth — the runtime
 * disable sweep and the seed refusal can no longer drift). These match
 * `.env.example` and seed.ts.
 */
const KNOWN_PLACEHOLDER_PASSWORDS: readonly string[] = [
  "change-this-strong-password",
  "admin1234",
  "password",
  "password123",
];

/**
 * Validate the bootstrap admin config (ADMIN_EMAIL + ADMIN_PASSWORD). Returns
 * `null` if the config is safe to create an admin, or a bounded diagnostic
 * string explaining why it was rejected. Does NOT log or expose the rejected
 * values.
 *
 * State matrix:
 *   - BOTH absent (undefined)      → "missing" (silent skip — bootstrap disabled)
 *   - ADMIN_EMAIL absent, password set → "missing_admin_email" (fail closed)
 *   - ADMIN_EMAIL set, password absent  → "missing_admin_password" (fail closed)
 *   - empty/whitespace             → "empty" (fail closed)
 *   - known placeholder email      → "placeholder_email" (fail closed)
 *   - known placeholder password   → "placeholder_password" (fail closed)
 *   - weak password (short/common/one-class/derived) → "weak_password" (fail closed)
 *   - valid complete config        → null (proceed to create)
 *
 * Only the BOTH-absent state is a silent skip. Every partial config is treated
 * as a misconfiguration that must fail closed.
 */
/**
 * Password policy for admin credential changes (deep-audit L11). Returns
 * null when acceptable, or a bounded diagnostic. Mirrors the bootstrap gate:
 * min 12 chars, not a known placeholder/common password, at least two
 * character classes, not equal to the (trimmed) email.
 */
export function rejectWeakAdminPassword(
  password: string,
  email?: string,
): string | null {
  const pw = password.trim();
  if (pw.length < 12) return "too_short";
  if (KNOWN_PLACEHOLDER_PASSWORDS.includes(pw)) return "placeholder_password";
  const classes =
    (/[a-z]/.test(pw) ? 1 : 0) +
    (/[A-Z]/.test(pw) ? 1 : 0) +
    (/\d/.test(pw) ? 1 : 0) +
    (/[^A-Za-z0-9]/.test(pw) ? 1 : 0);
  if (classes < 2) return "single_class";
  if (email && pw.toLowerCase() === email.trim().toLowerCase()) return "derived_from_email";
  return null;
}

function validateBootstrapConfig(email: string | undefined, password: string | undefined): string | null {
  // BOTH absent → bootstrap is intentionally not configured → silent skip.
  if (email === undefined && password === undefined) return "missing";
  // Partial config: exactly one is set. This is a misconfiguration — fail closed.
  if (email === undefined) return "missing_admin_email";
  if (password === undefined) return "missing_admin_password";
  // Both are set (defined). Check for empty/whitespace.
  const trimmedEmail = email.trim().toLowerCase();
  const trimmedPassword = password.trim();
  if (trimmedEmail === "" || trimmedPassword === "") return "empty";
  // Check for known placeholder/example values (canonical seed-guard list —
  // the same 7 emails the runtime disable sweep covers).
  if (PLACEHOLDER_ADMIN_EMAILS.includes(trimmedEmail)) return "placeholder_email";
  if (KNOWN_PLACEHOLDER_PASSWORDS.includes(trimmedPassword)) return "placeholder_password";
  // Strength gate (strict recheck item 2): the runtime bootstrap admin must
  // satisfy the SAME canonical strength policy as prisma/seed.ts — a known
  // placeholder list alone misses short/common/one-class passwords.
  const strength = validateAdminPasswordStrength(trimmedEmail, password);
  if (!strength.ok) return "weak_password";
  return null;
}

/**
 * Seed the admin user from env on first run (idempotent). Only seeds if BOTH
 * `ADMIN_EMAIL` and `ADMIN_PASSWORD` are configured AND are NOT known
 * placeholder/example values. Does NOT overwrite an existing admin's password.
 *
 * If bootstrap config is present but unsafe/placeholder:
 *   - does NOT create an AdminUser;
 *   - emits one bounded safe diagnostic through the canonical logger;
 *   - throws a controlled internal bootstrap failure.
 *
 * Safe logging: does NOT emit the raw admin email, password, or hash.
 */
export async function seedAdmin(): Promise<void> {
  const email = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;

  // Validate before any DB work — reject placeholders fail-closed.
  const rejection = validateBootstrapConfig(email, password);
  if (rejection) {
    if (rejection !== "missing") {
      // Config is present but unsafe — fail closed with a bounded diagnostic.
      // Do NOT log the rejected values.
      logger.error("admin_bootstrap_config_invalid", {
        component: "auth",
        diagnostic: rejection,
      });
      throw new Error("admin_bootstrap_config_invalid");
    }
    // "missing" is silent — no bootstrap config, skip.
    return;
  }

  const normalizedEmail = email!.toLowerCase().trim();
  const existing = await db.adminUser.findUnique({
    where: { email: normalizedEmail },
  });
  if (existing) return; // idempotent — never overwrite an existing admin's password
  const passwordHash = await hashPassword(password!);
  const created = await db.adminUser.create({
    data: { email: normalizedEmail, passwordHash, tokenVersion: 0 },
    select: { id: true },
  });
  // Safe logging: bounded metadata only — never the raw admin email, password,
  // or hash. The admin ID is a safe operational identifier.
  logger.info("admin_seeded", {
    component: "auth",
    adminId: created.id,
  });
}

/**
 * Update an admin's password and atomically increment `tokenVersion` to
 * invalidate all existing sessions. Returns true if the update succeeded.
 *
 * The password hash update + tokenVersion increment happen in the SAME
 * `db.adminUser.update` mutation (atomic). `tokenVersion` is NEVER reset —
 * security revocation is forward-only.
 */
export async function updateAdminPassword(
  adminId: number,
  currentPassword: string,
  newPassword: string,
): Promise<boolean> {
  const admin = await db.adminUser.findUnique({ where: { id: adminId } });
  if (!admin) return false;
  const ok = await verifyPassword(currentPassword, admin.passwordHash);
  if (!ok) return false;
  // L11 (deep audit): the admin password change previously accepted ANY
  // string. Enforce the SAME policy bar as the bootstrap gate: length,
  // common/placeholder denylist, and character-class requirements.
  const reject = rejectWeakAdminPassword(newPassword);
  if (reject) return false;
  const newHash = await hashPassword(newPassword);
  // ATOMIC: update passwordHash AND increment tokenVersion in the SAME
  // mutation. Old sessions become invalid (tokenVersion mismatch).
  await db.adminUser.update({
    where: { id: adminId },
    data: { passwordHash: newHash, tokenVersion: { increment: 1 } },
  });
  return true;
}
