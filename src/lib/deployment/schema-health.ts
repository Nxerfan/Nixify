import { db } from "@/lib/db";

export type SchemaCompatibility = "operational" | "incompatible" | "unknown";

export interface SchemaHealth {
  status: SchemaCompatibility;
  detail?: string;
  /**
   * True when the probe itself could not run (permissions, driver error,
   * transient failure) — distinct from the missing-ledger dev case. H19
   * fail-closed: readiness checks MUST NOT report ready when the schema
   * state cannot be proven, so callers treat probeFailed "unknown" as
   * NOT ready (503), while the documented dev case (ledger table absent)
   * stays non-degraded so local/test databases keep working.
   */
  probeFailed?: boolean;
}

/**
 * STRICT-RECHECK ITEM 29 + DEEP-AUDIT H19 — schema-compatibility health check.
 *
 * A database can be perfectly REACHABLE while the schema does not match
 * what the running code expects:
 *
 *   - a migration that started but never finished leaves `_prisma_migrations`
 *     rows with `finished_at IS NULL` and `rolled_back_at IS NULL`
 *     (partially applied — tables/columns missing or half-altered);
 *   - a ROLLED-BACK migration that was never successfully re-applied leaves
 *     rows with `rolled_back_at IS NOT NULL` and no later successful row for
 *     the same migration_name — the schema quietly REGRESSED (H19: this
 *     state was previously invisible to the probe);
 *   - the migration ledger itself can be missing (development/test databases
 *     without migrate history — NOT degraded; health must not fail local/dev
 *     environments).
 *
 * `SELECT 1` health checks cannot see any of this; the deployment looks
 * "healthy" while every feature that touches the missing structures is
 * broken.
 *
 *   - unfinished migration rows → "incompatible" (the app must be treated
 *     as NOT healthy / NOT ready — /api/health 503, /api/readyz 503).
 *   - rolled-back-and-never-re-applied rows → "incompatible" (H19).
 *   - `_prisma_migrations` missing entirely → "unknown" (a development or
 *     test database without migrate history — NOT degraded; health must
 *     not fail local/dev environments).
 *   - probe failure (anything else) → "unknown" with probeFailed=true —
 *     NEVER silently treated as ready (H19 fail-closed; callers must gate
 *     readiness on it).
 */
export async function checkSchemaCompatibility(): Promise<SchemaHealth> {
  try {
    const rows = await db.$queryRaw<Array<{ unfinished: number; unresolved_rollbacks: number }>>`
      SELECT
        (SELECT COUNT(*)::int FROM "_prisma_migrations"
          WHERE "finished_at" IS NULL AND "rolled_back_at" IS NULL) AS unfinished,
        (SELECT COUNT(*)::int FROM "_prisma_migrations" m
          WHERE m."rolled_back_at" IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM "_prisma_migrations" m2
              WHERE m2."migration_name" = m."migration_name"
                AND m2."id" <> m."id"
                AND m2."finished_at" IS NOT NULL
                AND m2."rolled_back_at" IS NULL
            )) AS unresolved_rollbacks
    `;
    const unfinished = Number(rows[0]?.unfinished ?? 0);
    const unresolvedRollbacks = Number(rows[0]?.unresolved_rollbacks ?? 0);
    if (unfinished > 0) {
      return { status: "incompatible", detail: `unfinished_migrations (${unfinished})` };
    }
    if (unresolvedRollbacks > 0) {
      return { status: "incompatible", detail: `unresolved_rolled_back_migrations (${unresolvedRollbacks})` };
    }
    return { status: "operational" };
  } catch (err) {
    // Table missing (dev DB without migrate history) — a documented,
    // distinguishable state. Everything else is an unproven schema state:
    // probeFailed=true, and readiness must fail closed (H19).
    const code = (err as { code?: string })?.code;
    const message = (err as { message?: string })?.message;
    const ledgerMissing =
      code === "P2021" ||
      (typeof message === "string" && message.includes("_prisma_migrations") && message.includes("does not exist"));
    if (ledgerMissing) {
      return { status: "unknown", detail: "migration_table_unavailable" };
    }
    return { status: "unknown", detail: "schema_probe_failed", probeFailed: true };
  }
}
