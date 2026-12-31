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
  if ((process.env.NODE_ENV ?? "").trim() === "production") return true;
  const vercelEnv = (process.env.VERCEL_ENV ?? "").trim().toLowerCase();
  return vercelEnv === "production" || vercelEnv === "preview";
}
