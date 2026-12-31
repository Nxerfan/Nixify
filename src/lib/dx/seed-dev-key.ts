import { createHash } from "crypto";
import { db } from "@/lib/db";

/**
 * Seed a known dev-environment API key so the SDK + CLI examples "just work"
 * against the local dev server. Idempotent: only inserts if no dev key exists.
 *
 * The seeded key is: mg_test_devkey_0000000000000000000000  (well-known, dev-only)
 * — never use in production. It is documented in the SDK + CLI examples and is
 * the default key the test suites use for happy-path assertions.
 *
 * ─── PRODUCTION SAFETY (audit fix) ──────────────────────────────────────────
 *
 * This function MUST NEVER run in production. The key string is public
 * (SDK/CLI docs, Postman collection, repository) — seeding it in production
 * would hand every reader a full-scope credential. Both layers gate:
 *   1. `instrumentation.register()` skips the call in production.
 *   2. This function itself returns early (defense in depth — even a future
 *      new call site cannot seed it).
 *
 * "Production" means NODE_ENV=production (Vercel sets this for BOTH production
 * and preview deployments) or VERCEL_ENV in {production, preview}.
 *
 * This module is dynamically imported by instrumentation.ts only in the Node.js
 * runtime (not the Edge runtime) so the `crypto` import doesn't trigger an
 * Edge-runtime warning.
 */
export async function seedDevApiKey(): Promise<void> {
  if (isProductionRuntime()) {
    // Fail closed: a publicly-known key must never exist in a production DB.
    console.log(
      "[instrumentation] Dev API key seeding skipped (production runtime detected)",
    );
    return;
  }
  const fullKey = "mg_test_devkey_0000000000000000000000";
  const keyHash = createHash("sha256").update(fullKey).digest("hex");
  const existing = await db.apiKey.findUnique({ where: { keyHash } });
  if (existing) return;
  await db.apiKey.create({
    data: {
      keyHash,
      prefix: fullKey.slice(0, 12),
      name: "Dev SDK key (seeded)",
      environment: "development",
      scopes: "full",
      createdBy: "instrumentation",
    },
  });
  console.log("[instrumentation] Seeded dev API key: mg_test_devkey_0000000000000000000000");
}

/** True when running in any non-local deployment context. */
export function isProductionRuntime(): boolean {
  if (process.env.NODE_ENV === "production") return true;
  const vercelEnv = process.env.VERCEL_ENV;
  return vercelEnv === "production" || vercelEnv === "preview";
}
