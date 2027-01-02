/**
 * Canonical secret-strength validation — the ONE source of truth for
 * "is this env-var value safe to use as a cryptographic secret?".
 *
 * Edge-safe: NO Prisma, NO next/headers, NO Node-only APIs. Pure
 * `process.env` + string logic so it can be imported from Edge middleware,
 * server routes, and libraries alike.
 *
 * ─── Why this exists ───────────────────────────────────────────────────────
 *
 * Failing only on a MISSING secret is not enough. If an operator deploys
 * with a `.env.example` placeholder (e.g. `replace-with-32-char-hex-string`)
 * or a trivially short value, sessions are signed with a PUBLICLY KNOWN or
 * BRUTE-FORCEABLE secret — a full authentication bypass.
 *
 * `src/lib/auth/admin-token.ts` already enforced this for the ADMIN signing
 * secret. This module extends the SAME contract to the user-session JWT
 * secret (`JWT_SECRET` via `src/lib/auth/jwt.ts`) and the OTP hashing pepper
 * (`OTP_PEPPER` via `src/lib/otp/generator.ts` + `verifier.ts`), so every
 * cryptographic secret in the platform fails closed on placeholder/weak
 * values.
 *
 * ─── Contract ──────────────────────────────────────────────────────────────
 *
 * A secret value is INSECURE (must fail closed) when any of:
 *   1. missing / empty / whitespace-only;
 *   2. present in KNOWN_INSECURE_SECRETS (committed .env.example placeholders,
 *      historical dev fallbacks, and CI/vitest default JWT value — values that
 *      are public in the repository and therefore predictable);
 *   3. shorter than MIN_SECRET_LENGTH (16 chars) — brute-forceable.
 *
 * Error messages produced by helpers here NEVER include the secret value.
 */

/**
 * Known placeholder/insecure values that MUST NEVER be accepted as a
 * cryptographic secret. Sourced from:
 *   - `.env.example` committed placeholders;
 *   - the historical dev fallback (`insecure`, `insecure-admin-secret`);
 *   - the repository's test-infrastructure default JWT value
 *     (`test-jwt-secret-32-bytes-hex-placeholder!!` — hardcoded in
 *     vitest.config.ts and ci.yml, public in the repo).
 */
export const KNOWN_INSECURE_SECRETS: readonly string[] = [
  "insecure",
  "insecure-admin-secret",
  "replace-with-32-char-hex-string",
  "replace-with-different-32-char-hex-string",
  "test-jwt-secret-32-bytes-hex-placeholder!!",
  "sukhan-dev-secret-DO-NOT-USE-IN-PRODUCTION-a7f3b2c1",
];

/**
 * Minimum acceptable secret length (raw characters, before any encoding).
 * 16 chars is the floor for "not trivially brute-forceable" while still
 * permitting reasonable local/dev values; production guidance remains
 * 32+ hex characters (see .env.example).
 */
export const MIN_SECRET_LENGTH = 16;

/**
 * RE-AUDIT round 2 — signup-flow secret floor. The signup_flow cookie is the
 * credential-binding proof for account claiming (invariant I3): its HMAC key
 * protects NEW ACCOUNT TAKEOVER, a strictly higher-value target than an
 * ordinary session. 16 chars of entropy is acceptable for a session-signing
 * key but leaves the signup HMAC closer to brute-force territory than the
 * documented production guidance (32+). Any secret shorter than 32 chars now
 * fails closed for the signup flow specifically — callers use
 * `assertUsableSecret(name, value, SIGNUP_SECRET_MIN_LENGTH)`.
 */
export const SIGNUP_SECRET_MIN_LENGTH = 32;

/**
 * True if the value is a known placeholder/insecure secret
 * (missing/empty/whitespace-only or on the KNOWN_INSECURE_SECRETS list).
 * Does NOT judge length — see isInsecureSecretValue for the full check.
 */
export function isKnownInsecureSecret(value: string | undefined | null): boolean {
  if (value === undefined || value === null) return true;
  return KNOWN_INSECURE_SECRETS.includes(value);
}

/**
 * True if the value MUST NOT be used as a cryptographic secret:
 * missing/empty, a known insecure placeholder, or too short.
 * This is the complete fail-closed predicate.
 */
export function isInsecureSecretValue(value: string | undefined | null): boolean {
  if (value === undefined || value === null) return true;
  if (value.trim() === "") return true;
  if (KNOWN_INSECURE_SECRETS.includes(value)) return true;
  return value.length < MIN_SECRET_LENGTH;
}

/**
 * Assert that the value is usable as a cryptographic secret. Throws a
 * fail-closed error whose message NEVER contains the secret value — only
 * the env-var NAME and the reason.
 *
 * @param name   env-var name (for the error message; never the value)
 * @param value  the candidate secret value
 * @returns the validated value (typed as string)
 */
export function assertUsableSecret(
  name: string,
  value: string | undefined | null,
  minLength: number = MIN_SECRET_LENGTH,
): string {
  if (value === undefined || value === null || value.trim() === "") {
    throw new Error(`Missing required env var: ${name}`);
  }
  if (KNOWN_INSECURE_SECRETS.includes(value)) {
    throw new Error(
      `${name} is set to a known insecure placeholder value — set a real secret (32+ hex characters recommended).`,
    );
  }
  if (value.length < minLength) {
    throw new Error(
      `${name} is too short (min ${minLength} characters) — set a real secret (32+ hex characters recommended).`,
    );
  }
  return value;
}
