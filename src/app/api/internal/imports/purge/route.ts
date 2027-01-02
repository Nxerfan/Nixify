import { NextResponse } from "next/server";
import { purgeStaleImportRows } from "@/lib/imports";
import { verifyCronSecret } from "@/lib/security/cron-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST|GET /api/internal/imports/purge
 *
 * Scheduled stale staged-PII purge (deep-audit M-TCI-5, audit item 4d).
 *
 * Before this route existed, purgeStaleImportRows() ran ONLY via the manual
 * admin cleanup route — nothing scheduled it, so abandoned staged import
 * PII (email/name/attributes per uploaded row) lived in the database until
 * an admin remembered to press the button. This cron route makes the purge
 * a scheduled, bounded, authenticated job:
 *
 *   - protected by the CANONICAL CRON_SECRET helper (verifyCronSecret — the
 *     same constant-time, placeholder-rejecting, fail-closed check used by
 *     /api/internal/imports/process and the queue processors),
 *   - GET is accepted because Vercel Cron issues GET requests (it injects
 *     `Authorization: Bearer CRON_SECRET` automatically when CRON_SECRET is
 *     configured); POST remains the canonical external-cron verb,
 *   - the purge itself is age-based and idempotent (see
 *     purgeStaleImportRows in src/lib/imports/service.ts).
 */
async function handle(req: Request) {
  // ---- CRON_SECRET verification (canonical helper: constant-time compare,
  // rejects known placeholders, fails closed in production). ----
  const auth = await verifyCronSecret(req);
  if (!auth.ok) return auth.response;

  try {
    const result = await purgeStaleImportRows();
    return NextResponse.json({
      success: true,
      rows_deleted: result.rowsDeleted,
      stale_non_terminal_rows: result.staleNonTerminalRows,
      terminal_rows: result.terminalRows,
      imports_expired: result.importsExpired,
    });
  } catch (err) {
    console.error(
      "[import-purge] error:",
      err instanceof Error ? err.message : "unknown",
    );
    return NextResponse.json(
      { success: false, error: "Purge invocation failed." },
      { status: 500 },
    );
  }
}

export async function POST(req: Request) {
  return handle(req);
}

// Vercel Cron issues GET requests — same authenticated handler.
export async function GET(req: Request) {
  return handle(req);
}
