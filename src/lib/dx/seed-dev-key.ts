import { createHash } from "crypto";
import { db } from "@/lib/db";
import { API_KEY_MAX_TENURE_DAYS } from "@/lib/dx/api-keys";
import { isProductionLikeRuntime } from "@/lib/dx/runtime";

/**
 * Seed a known dev-environment API key so the SDK + CLI examples "just work"
 * against the local dev server. Idempotent: only inserts if no dev key exists.
 *
 * The seeded key is: mg_test_devkey_0000000000000000000000  (well-known, dev-only)
 * — never use in production. It is documented in the SDK + CLI examples and is
 * the default key the test suites use for happy-path assertions.
 *
 * ─── PRODUCTION SAFETY (audit fix + strict recheck item 5) ──────────────────
 *
 * This function MUST NEVER run in production. The key string is public
 * (SDK/CLI docs, Postman collection, repository) — seeding it in production
 * would hand every reader a full-scope credential. Three layers gate:
 *   1. `instrumentation.register()` skips the call in production-like
 *      runtimes AND calls `cleanupDevApiKey()`.
 *   2. This function itself returns early (defense in depth — even a future
 *      new call site cannot seed it).
 *   3. `verifyApiKey` REJECTS any development-environment key on a
 *      production-like runtime — so even a stale seeded row is unusable
 *      (NODE_ENV=production OR VERCEL_ENV=preview, independent of each other).
 *
 * ─── STARTUP CLEANUP (strict recheck item 5) ────────────────────────────────
 *
 * `cleanupDevApiKey()` runs at startup on production-like runtimes and
 * revokes any pre-existing dev-key row (by the well-known key hash, or any
 * instrumentation-seeded development key) — a key that predates these gates
 * (imported DB, manual seed, old deployment) cannot survive a restart.
 *
 * This module is dynamically imported by instrumentation.ts only in the Node.js
 * runtime (not the Edge runtime) so the `crypto` import doesn't trigger an
 * Edge-runtime warning.
 */

/** The well-known, publicly documented dev key (never a secret). */
export const WELL_KNOWN_DEV_KEY = "mg_test_devkey_0000000000000000000000";

/** SHA-256 of the well-known dev key — the row lookup key. */
export function wellKnownDevKeyHash(): string {
  return createHash("sha256").update(WELL_KNOWN_DEV_KEY).digest("hex");
}

export async function seedDevApiKey(): Promise<void> {
  if (isProductionLikeRuntime()) {
    // Fail closed: a publicly-known key must never exist in a production DB.
    console.log(
      "[instrumentation] Dev API key seeding skipped (production-like runtime detected)",
    );
    return;
  }
  const keyHash = wellKnownDevKeyHash();
  const existing = await db.apiKey.findUnique({ where: { keyHash } });
  if (existing) return;
  await db.apiKey.create({
    data: {
      keyHash,
      prefix: WELL_KNOWN_DEV_KEY.slice(0, 12),
      name: "Dev SDK key (seeded)",
      environment: "development",
      scopes: "full",
      createdBy: "instrumentation",
      // RE-AUDIT round 2 (mandatory max expiry): even the well-known dev key
      // gets the bounded tenure — no creation path mints a never-expiring key
      // (it is re-seeded on the next startup after expiry in dev runtimes).
      expiresAt: new Date(Date.now() + API_KEY_MAX_TENURE_DAYS * 24 * 60 * 60 * 1000),
    },
  });
  console.log("[instrumentation] Seeded dev API key: " + WELL_KNOWN_DEV_KEY);
}

/**
 * Startup cleanup (strict recheck item 5): revoke any pre-existing dev-key row
 * when running on a production-like runtime. Covers rows that pre-date the
 * verify-time gate (stale seed, DB import, older deployment). Revocation (not
 * deletion) preserves the audit trail while making the key permanently
 * unusable. Idempotent; never throws (startup must not crash).
 */
export async function cleanupDevApiKey(): Promise<void> {
  try {
    const result = await db.apiKey.updateMany({
      where: {
        revokedAt: null,
        OR: [
          { keyHash: wellKnownDevKeyHash() },
          // Any instrumentation-seeded development key (historical spellings
          // of the well-known key, or future rotations of it).
          {
            createdBy: "instrumentation",
            environment: "development",
          },
        ],
      },
      data: { revokedAt: new Date() },
    });
    if (result.count > 0) {
      console.log(
        `[instrumentation] Revoked ${result.count} pre-existing dev API key row(s) (production-like runtime)`,
      );
    }
  } catch (e) {
    // Non-fatal (DB unreachable at startup must not crash the server), but
    // never silent.
    console.error(
      "[instrumentation] Dev API key cleanup failed (non-fatal):",
      e instanceof Error ? e.name : "unknown",
    );
  }
}

/**
 * Backward-compatible export: the canonical implementation lives in
 * src/lib/dx/runtime.ts (shared with verifyApiKey's gate).
 */
export { isProductionLikeRuntime as isProductionRuntime };
