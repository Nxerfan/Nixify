import { db } from "@/lib/db";
import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { safeDbDiagnostic, safePrismaCode } from "@/lib/log-sanitizer";
import { logger } from "@/lib/logger";
import { checkSchemaCompatibility } from "@/lib/deployment/schema-health";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 200 only if the DB is reachable AND the schema is provably compatible
// (STRICT-RECHECK ITEM 29 + DEEP-AUDIT H19): a half-applied migration set —
// or a schema whose state CANNOT be proven (probe failure) — must never get
// a SELECT-1 green light. Only the documented dev case (migration ledger
// table absent) is tolerated as "unknown".
export async function GET() {
  try {
    // Re-audit B1 — bounded probe (see /api/health): a hung connection
    // must yield a fast 503, not a hanging health check.
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      db.$queryRaw`SELECT 1`,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("db_probe_timeout")), 3_000);
      }),
    ]).finally(() => clearTimeout(timeoutId));
    const schema = await checkSchemaCompatibility();
    if (schema.status === "incompatible") {
      logger.error("readyz schema incompatible", {
        component: "readyz",
        route: "/api/readyz",
        diagnostic: schema.detail ?? "schema_incompatible",
      });
      const res = apiError(ERROR_CODES.INTERNAL, "Schema incompatible (unfinished migrations)", 503);
      res.headers.set("Cache-Control", "no-store");
      return res;
    }
    // H19 fail-closed: an unproven schema state (probe error) is NOT ready.
    if (schema.status === "unknown" && schema.probeFailed) {
      logger.error("readyz schema probe failed", {
        component: "readyz",
        route: "/api/readyz",
        diagnostic: schema.detail ?? "schema_probe_failed",
      });
      const res = apiError(ERROR_CODES.INTERNAL, "Schema status unavailable", 503);
      res.headers.set("Cache-Control", "no-store");
      return res;
    }
    // Re-audit B2 — no-store: a shared reverse proxy caching a ready/503
    // verdict would serve stale health state to other visitors.
    const res = apiOk({ status: "ready", database: "ok", schema: schema.status });
    res.headers.set("Cache-Control", "no-store");
    return res;
  } catch (err) {
    // SECURITY: do NOT log the raw err.message — it can contain hostnames,
    // connection-string fragments, or credential-adjacent text. Log only a
    // bounded diagnostic category + the route via the canonical logger
    // (shared utilities in src/lib/log-sanitizer.ts). This is a known DB
    // operation — an unclassified failure here IS a database_error.
    const detail = safeDbDiagnostic(err) ?? "database_error";
    const prismaCode = safePrismaCode(err);
    logger.error("readyz DB check failed", {
      component: "readyz",
      route: "/api/readyz",
      diagnostic: detail,
      ...(prismaCode ? { prismaCode } : {}),
    });
    const res = apiError(ERROR_CODES.INTERNAL, "Database not reachable", 503);
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
}
