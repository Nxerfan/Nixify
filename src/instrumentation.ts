/**
 * Next.js instrumentation hook — runs once on server startup. Used to seed the
 * admin user + disposable blocklist so the security dashboard works out of the
 * box with ADMIN_EMAIL/ADMIN_PASSWORD env vars. Also seeds a well-known dev
 * API key so the SDK + CLI examples "just work" against the local dev server
 * (NEVER in production/preview — see src/lib/dx/seed-dev-key.ts).
 *
 * RE-AUDIT round 2: the startup steps moved to runStartupBootSequence
 * (src/lib/db/boot-sequence.ts) with PER-STEP failure isolation. The pre-fix
 * single try/catch meant `seedAdmin()` throwing (invalid bootstrap config, DB
 * hiccup) also SKIPPED disablePlaceholderAdminsIfPresent() — the
 * placeholder-admin security sweep must run exactly on broken startups, not
 * only on clean ones. The production-branch steps run unconditionally now;
 * nothing here can crash the server process.
 */
export async function register() {
  // Only run on the server (not the Edge runtime).
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const [{ seedAdmin }, { seedDisposableBlocklist }, { seedDevApiKey, cleanupDevApiKey, isProductionRuntime }, { disablePlaceholderAdminsIfPresent }] =
      await Promise.all([
        import("@/lib/auth/admin"),
        import("@/lib/security"),
        import("@/lib/dx/seed-dev-key"),
        import("@/lib/auth/admin"),
      ]);
    const { runStartupBootSequence } = await import("@/lib/db/boot-sequence");
    await runStartupBootSequence({
      seedAdmin,
      seedDisposableBlocklist,
      cleanupDevApiKey,
      disablePlaceholderAdminsIfPresent,
      seedDevApiKey,
      isProductionRuntime,
    });
  } catch (e) {
    // Swallow the error — instrumentation MUST NOT crash the server process.
    // (Only a dynamic-import failure itself can land here — every step inside
    // the sequence is individually isolated.)
    console.error("[instrumentation] bootstrap failed (non-fatal):", e instanceof Error ? e.message : "unknown");
  }
}
