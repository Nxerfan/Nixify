import { db } from "@/lib/db";

export type SchemaCompatibility = "operational" | "incompatible" | "unknown";

export interface SchemaHealth {
  status: SchemaCompatibility;
  detail?: string;
}

/**
 * STRICT-RECHECK ITEM 29 — schema-compatibility health check.
 *
 * A database can be perfectly REACHABLE while the schema does not match
 * what the running code expects: a migration that started but never
 * finished leaves `_prisma_migrations` rows with `finished_at IS NULL` and
 * `rolled_back_at IS NULL` (partially applied — tables/columns missing or
 * half-altered). `SELECT 1` health checks cannot see this; the deployment
 * looks "healthy" while every feature that touches the missing structures
 * is broken.
 *
 *   - unfinished migration rows → "incompatible" (the app must be treated
 *     as NOT healthy / NOT ready — /api/health 503, /api/readyz 503).
 *   - `_prisma_migrations` missing entirely → "unknown" (a development or
 *     test database without migrate history — NOT degraded; health must
 *     not fail local/dev environments).
 *   - anything else unexpected → "unknown" (never fail open to
 *     "operational" on an error, but do not take production down on an
 *     introspection failure either — it is logged by the caller).
 */
export async function checkSchemaCompatibility(): Promise<SchemaHealth> {
  try {
    const rows = await db.$queryRaw<Array<{ count: number }>>`SELECT COUNT(*)::int AS count FROM "_prisma_migrations" WHERE "finished_at" IS NULL AND "rolled_back_at" IS NULL`;
    const unfinished = Number(rows[0]?.count ?? 0);
    if (unfinished > 0) {
      return { status: "incompatible", detail: `unfinished_migrations (${unfinished})` };
    }
    return { status: "operational" };
  } catch {
    // Table missing (dev DB without migrate history) or introspection error.
    return { status: "unknown", detail: "migration_table_unavailable" };
  }
}
