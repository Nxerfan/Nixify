import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { safeDbDiagnostic, safePrismaCode } from "@/lib/log-sanitizer";
import { checkRedisHealth } from "@/lib/deployment/redis-health";
import { checkSchemaCompatibility } from "@/lib/deployment/schema-health";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/health — production health check.
 * Checks: database, SMTP config, Redis (if configured — optional).
 * Returns 200 if operational or degraded, 503 if any CRITICAL service is down.
 *
 * ─── Critical vs non-critical ──────────────────────────────────────────────
 *
 *   - Database:   CRITICAL. DB down → overall "down", HTTP 503.
 *   - SMTP:       NON-critical (config-only check). Degraded → HTTP 200.
 *   - Redis:      NON-critical (optional dependency). Not configured →
 *                 does NOT degrade health. Degraded → HTTP 200.
 *                 Nixify's rate limiting is DB-backed; Redis is optional.
 *
 * ─── Security ──────────────────────────────────────────────────────────────
 *
 * Public health responses use bounded, safe diagnostics ONLY. Raw exception
 * text, upstream response bodies, tokens, Authorization headers, hostnames,
 * and stack traces are NEVER in the public response OR the logger metadata.
 */

interface ServiceStatus {
  status: "operational" | "degraded" | "down";
  latencyMs?: number;
  detail?: string;
}

/** Known placeholder/example SMTP password values from .env.example. */
const KNOWN_PLACEHOLDER_SMTP_PASSWORDS: readonly string[] = [
  "your_16_char_app_password",
  "your-16-char-app-password",
  "your_16-char-app-password",
];

/** Known placeholder/example SMTP user values from .env.example. */
const KNOWN_PLACEHOLDER_SMTP_USERS: readonly string[] = [
  "your-email@gmail.com",
  "your-email@example.com",
];

export async function GET() {
  const start = Date.now();
  const services: Record<string, ServiceStatus> = {};

  // ---- Database (CRITICAL) ----
  // Re-audit B1 — the probe is raced against a hard 3s deadline: a
  // black-holed TCP connection or a locked Postgres used to hang the health
  // endpoint until the serverless function was killed (monitors saw a HANG
  // instead of a fast degraded response). The Redis probe was already
  // bounded (AbortSignal.timeout(2000)); the DB probe now is too.
  try {
    const dbStart = Date.now();
    const DB_PROBE_TIMEOUT_MS = 3_000;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      db.$queryRaw`SELECT 1`,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error("db_probe_timeout")), DB_PROBE_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timeoutId));
    services.database = { status: "operational", latencyMs: Date.now() - dbStart };
  } catch (err) {
    const detail = safeDbDiagnostic(err) ?? "database_error";
    const prismaCode = safePrismaCode(err);
    services.database = { status: "down", detail };
    logger.error("Health: DB down", {
      component: "health",
      route: "/api/health",
      diagnostic: detail,
      ...(prismaCode ? { prismaCode } : {}),
    });
  }

  // ---- Schema compatibility (CRITICAL — STRICT-RECHECK ITEM 29 + H19) ----
  // A reachable DB with a half-applied or rolled-back migration set is NOT a
  // healthy app: every feature touching the missing structures fails while
  // SELECT 1 keeps passing. Unfinished OR rolled-back-never-re-applied
  // _prisma_migrations rows → incompatible → HTTP 503. A schema state that
  // CANNOT be proven (probe failure) is likewise NOT healthy (H19 fail-
  // closed). Only a missing _prisma_migrations table (dev/test DB) is
  // "unknown" and does NOT degrade health.
  const schemaHealth = await checkSchemaCompatibility();
  const schemaNotHealthy =
    schemaHealth.status === "incompatible" ||
    (schemaHealth.status === "unknown" && schemaHealth.probeFailed === true);
  if (schemaHealth.status !== "unknown" || schemaNotHealthy) {
    services.schema = {
      status: schemaHealth.status === "operational" ? "operational" : "degraded",
      detail: schemaHealth.detail,
    };
  }

  // ---- SMTP (NON-critical — config-only check, no SMTP transaction) ----
  const smtpUser = process.env.SMTP_USER;
  const smtpPass = process.env.SMTP_PASS;
  const smtpUserIsPlaceholder = smtpUser && KNOWN_PLACEHOLDER_SMTP_USERS.includes(smtpUser);
  const smtpPassIsPlaceholder = smtpPass && KNOWN_PLACEHOLDER_SMTP_PASSWORDS.includes(smtpPass);
  const smtpConfigured = smtpUser && smtpPass && !smtpUserIsPlaceholder && !smtpPassIsPlaceholder;
  services.smtp = {
    status: smtpConfigured ? "operational" : "degraded",
    detail: !smtpUser ? "SMTP_USER not set" : !smtpPass ? "SMTP_PASS not set"
      : smtpUserIsPlaceholder ? "SMTP_USER placeholder"
      : smtpPassIsPlaceholder ? "SMTP_PASS placeholder"
      : undefined,
  };

  // ---- Redis (NON-critical — optional dependency) ----
  const redisHealth = await checkRedisHealth();
  if (redisHealth.status !== "not_configured") {
    services.redis = {
      status: redisHealth.status,
      latencyMs: redisHealth.latencyMs,
      detail: redisHealth.detail,
    };
    // Log Redis degradation with bounded diagnostics (no token/URL/body).
    if (redisHealth.status === "degraded") {
      logger.warn("Health: Redis degraded", {
        component: "health",
        route: "/api/health",
        diagnostic: redisHealth.detail ?? "redis_error",
        ...(redisHealth.latencyMs !== undefined ? { latencyMs: redisHealth.latencyMs } : {}),
      });
    }
  }
  // If Redis is not_configured, we OMIT services.redis entirely (preserve
  // existing omission behavior — absent Redis does NOT degrade health).

  // ---- Overall status ----
  // DB down → overall "down" (503). Redis/SMTP degraded → overall "degraded"
  // (200 — documented non-critical degradation that must not pull the
  // deployment out of rotation). SCHEMA incompatible → "degraded" but
  // HTTP 503 (STRICT-RECHECK ITEM 29): a half-applied schema is a broken
  // deployment for every feature it touches — monitors and load balancers
  // must see a non-200, unlike the softer config-only degradations.
  const allDown = Object.values(services).some((s) => s.status === "down");
  const anyDegraded = Object.values(services).some((s) => s.status === "degraded");
  const schemaIncompatible = services.schema?.status === "degraded";
  const overall = allDown ? "down" : anyDegraded ? "degraded" : "operational";

  return NextResponse.json(
    {
      success: overall !== "down",
      data: { status: overall, services, uptime: process.uptime(), timestamp: new Date().toISOString() },
      error: null,
      timestamp: new Date().toISOString(),
    },
    { status: overall === "down" || schemaIncompatible ? 503 : 200, headers: { "Cache-Control": "no-store" } },
  );
}
