/**
 * Next.js instrumentation hook — runs once on server startup. Used to seed the
 * admin user + disposable blocklist so the security dashboard works out of the
 * box with ADMIN_EMAIL/ADMIN_PASSWORD env vars. Also seeds a well-known dev
 * API key so the SDK + CLI examples "just work" against the local dev server
 * (NEVER in production/preview — see src/lib/dx/seed-dev-key.ts).
 */
export async function register() {
  // Only run on the server (not the Edge runtime).
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { seedAdmin } = await import("@/lib/auth/admin");
    const { seedDisposableBlocklist } = await import("@/lib/security");
    const { seedDevApiKey, cleanupDevApiKey, isProductionRuntime } = await import("@/lib/dx/seed-dev-key");
    await seedAdmin();
    await seedDisposableBlocklist();
    if (isProductionRuntime()) {
      // The dev key is publicly documented (SDK/CLI examples) — it must never
      // exist in a production or preview database. NEW (strict recheck item 5):
      // also REVOKE any pre-existing dev-key row that predates these gates
      // (stale seed, DB import, older deployment).
      await cleanupDevApiKey();
      // Deep-audit M-Auth-3: a legacy default-credential admin (dev DB
      // promoted to prod, pre-guard seed) is disabled on startup — its hash
      // is replaced with a random unusable value.
      const { disablePlaceholderAdminsIfPresent } = await import("@/lib/auth/admin");
      await disablePlaceholderAdminsIfPresent();
      console.log("[instrumentation] Seeded admin + disposable blocklist; dev key cleanup ran (no dev key seeded)");
    } else {
      await seedDevApiKey();
      console.log("[instrumentation] Seeded admin + disposable blocklist + dev API key");
    }
  } catch (e) {
    // Swallow the error — instrumentation MUST NOT crash the server process.
    // The seed functions are best-effort: if the DB is unreachable (e.g. a
    // preview deploy without DATABASE_URL, or a schema mismatch), the server
    // should still start and serve requests. The seed will retry on the next
    // successful startup.
    console.error("[instrumentation] seed failed (non-fatal):", e instanceof Error ? e.message : "unknown");
  }
}
