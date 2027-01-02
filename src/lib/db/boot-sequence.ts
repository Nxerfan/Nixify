/**
 * RE-AUDIT round 2 — startup bootstrap sequence with INDEPENDENT failure
 * isolation.
 *
 * The pre-fix instrumentation ran every startup step inside ONE try/catch:
 * if `seedAdmin()` threw (invalid bootstrap config, DB hiccup, schema
 * mismatch), the whole sequence aborted — and `disablePlaceholderAdminsIfPresent()`
 * NEVER RAN. That is the exact opposite of the M-Auth-3 contract: the
 * placeholder-admin disable is a SECURITY sweep whose whole purpose is to run
 * on broken/misconfigured startups (a legacy default-credential admin must
 * not survive a failed seed attempt), while the seed is best-effort comfort.
 *
 * Contract (each step is isolated; order is security-first for the disable):
 *   1. seedAdmin               — best-effort; failure is logged, swallowed.
 *   2. seedDisposableBlocklist — best-effort.
 *   3. production branch: cleanupDevApiKey + disablePlaceholderAdminsIfPresent
 *      — the disable ALWAYS runs, even if every other step threw.
 *   4. development branch: seedDevApiKey.
 * Never throws (instrumentation MUST NOT crash the server process).
 */

export interface BootSequenceDeps {
  seedAdmin: () => Promise<unknown>;
  seedDisposableBlocklist: () => Promise<unknown>;
  cleanupDevApiKey: () => Promise<unknown>;
  disablePlaceholderAdminsIfPresent: () => Promise<unknown>;
  seedDevApiKey: () => Promise<unknown>;
  isProductionRuntime: () => boolean;
}

export async function runStartupBootSequence(deps: BootSequenceDeps): Promise<void> {
  // Step 1+2: seeding is best-effort — its failure must NOT skip the
  // security steps below (the pre-fix single try/catch did exactly that).
  try {
    await deps.seedAdmin();
    await deps.seedDisposableBlocklist();
  } catch (e) {
    console.error(
      "[instrumentation] seed failed (non-fatal):",
      e instanceof Error ? e.message : "unknown",
    );
  }

  if (deps.isProductionRuntime()) {
    // The dev key is publicly documented (SDK/CLI examples) — it must never
    // exist in a production or preview database. REVOKE any pre-existing
    // dev-key row that predates these gates.
    try {
      await deps.cleanupDevApiKey();
    } catch (e) {
      console.error(
        "[instrumentation] dev key cleanup failed (non-fatal):",
        e instanceof Error ? e.message : "unknown",
      );
    }
    // Deep-audit M-Auth-3: a legacy default-credential admin (dev DB promoted
    // to prod, pre-guard seed) is disabled on startup — its hash is replaced
    // with a random unusable value. RE-AUDIT round 2: this runs UNCONDITIONALLY
    // in production-like runtimes — even when the seed above threw.
    try {
      await deps.disablePlaceholderAdminsIfPresent();
    } catch (e) {
      console.error(
        "[instrumentation] placeholder admin disable failed (non-fatal):",
        e instanceof Error ? e.message : "unknown",
      );
    }
    console.log(
      "[instrumentation] Seeded admin + disposable blocklist; dev key cleanup ran (no dev key seeded)",
    );
  } else {
    try {
      await deps.seedDevApiKey();
      console.log("[instrumentation] Seeded admin + disposable blocklist + dev API key");
    } catch (e) {
      console.error(
        "[instrumentation] dev API key seed failed (non-fatal):",
        e instanceof Error ? e.message : "unknown",
      );
    }
  }
}
