/**
 * Runtime-context classification for the DX security gates.
 *
 * "Production-like" = any non-local deployment context:
 *   - NODE_ENV === "production" (Vercel sets this for production AND preview
 *     builds), OR
 *   - VERCEL_ENV ∈ {production, preview} — INDEPENDENT of NODE_ENV, so a
 *     preview deploy that somehow runs with NODE_ENV unset or "development"
 *     is still classified as production-like (strict recheck item 5).
 *
 * Used by:
 *   - verifyApiKey's dev-key rejection gate (src/lib/dx/api-keys.ts)
 *   - the dev-key seeder + startup cleanup (src/lib/dx/seed-dev-key.ts)
 *   - the fail-closed seed guard (src/lib/db/seed-guard.ts has its own copy
 *     with the identical semantics — pure function, no imports, so the seed
 *     script can load it without the Next.js alias)
 */
export function isProductionLikeRuntime(): boolean {
  // ── FAIL-CLOSED runtime classification (deep-audit M-Auth-2) ──────────────
  // Explicit local-development/test runtimes are the ONLY contexts treated as
  // non-production. Anything else — including a self-hosted server with
  // NODE_ENV UNSET (the classic misconfiguration: `node .next/standalone/
  // server.js` with no environment exported) — is production-like, so the
  // dev-key seed/acceptance, the cron-auth dev escape hatch, SSRF's
  // non-HTTPS allowance, and cookie Secure flags all fail CLOSED off Vercel.
  // Vercel platform context wins first: a preview deployment is a public
  // URL even if its build somehow ran with NODE_ENV unset/development.
  const vercelEnv = (process.env.VERCEL_ENV ?? "").trim().toLowerCase();
  if (vercelEnv === "production" || vercelEnv === "preview") return true;
  const nodeEnv = (process.env.NODE_ENV ?? "").trim().toLowerCase();
  if (nodeEnv === "development" || nodeEnv === "test") return false;
  if (nodeEnv === "production") return true;
  // Unknown/missing runtime context (self-hosted, NODE_ENV unset) → assume
  // production (fail closed).
  return true;
}

/**
 * True ONLY for explicit local development/test runtimes — the inverse of
 * isProductionLikeRuntime(). Used for security-relevant behaviors that must
 * be relaxed only when the operator EXPLICITLY opted into local development
 * (e.g. the cookie `Secure` flag: self-hosted production must always get
 * Secure cookies even when NODE_ENV was left unset).
 */
export function isLocalDevelopmentRuntime(): boolean {
  return !isProductionLikeRuntime();
}
