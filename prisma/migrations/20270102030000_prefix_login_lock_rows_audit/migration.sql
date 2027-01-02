-- RE-AUDIT (M1 pre-fix rows audit): make the damage of the silent
-- fail-open lockout VISIBLE.
--
-- The password-path escalating lock (registerLoginFailure in
-- src/lib/auth/login-throttle.ts) carried a WHERE clause whose OR-arms used
-- SQL `<>` semantics: `lockedReason <> 'admin'` evaluates to NULL for a
-- NULL lockedReason and `lockedUntil IS NOT NULL` is false for NULL — so
-- EVERY normal account (lockedReason = NULL, lockedUntil = NULL) matched
-- NEITHER arm and the first-ever password-path lockout updated ZERO rows
-- silently (the same bug class fixed as M-OTP-4 on the OTP path). The fix
-- adds the { lockedReason: null } arm and checks the update count.
--
-- Consequence to audit: any User whose failedLoginAttempts crossed the
-- threshold (>= 10) but who was NEVER locked carries evidence of that
-- silent fail-open — brute-force attempts landed on an unlocked account.
-- This migration records one SecurityEvent row per such pre-fix account so
-- the operator can review them (NOT a lock — locking real users from a
-- migration would be an unreviewable destructive action; it is an audit
-- trail only, exactly once, keyed by the event type + email).

INSERT INTO "SecurityEvent" ("type", "email", "detail")
SELECT
  'prefix_login_lock_audit',
  u."email",
  'failedLoginAttempts=' || u."failedLoginAttempts"::text ||
  '; lastFailedLoginAt=' || COALESCE(to_char(u."lastFailedLoginAt", 'YYYY-MM-DD"T"HH24:MI:SSOF'), 'null') ||
  '; source=pre-fix login-throttle NULL-arm lockout never landed (threshold=10)'
FROM "User" u
WHERE u."failedLoginAttempts" >= 10
  AND u."lockedReason" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "SecurityEvent" se
    WHERE se."type" = 'prefix_login_lock_audit'
      AND se."email" = u."email"
  );
