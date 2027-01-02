import { NextResponse } from "next/server";
import { processImports } from "@/lib/imports";
import { verifyCronSecret } from "@/lib/security/cron-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/internal/imports/process
 *
 * Bounded contact-import processor. Claims one queued import per
 * invocation, processes a bounded batch of staged rows (100 by default),
 * and finalizes the import when all rows reach a terminal state.
 *
 * Protected by the CANONICAL CRON_SECRET helper (`verifyCronSecret` — the
 * same constant-time, placeholder-rejecting, fail-closed check used by the
 * webhook + broadcast queue processors). Intended to be called by an external
 * cron service (e.g. cron-job.org, Vercel Cron) every 1-2 minutes. NOT
 * publicly accessible.
 *
 * Bounded:
 *   - One import claimed per invocation (atomic compare-and-swap).
 *   - 100 rows processed per batch (PROCESSOR_BATCH_SIZE).
 *   - Stale-lock recovery: imports stuck in `processing` for more than
 *     IMPORT_STALE_LOCK_TIMEOUT_MS (5 min) are reset to `queued`.
 *   - P2002-safe Contact creation (try-create, on-conflict fetch existing).
 *   - Idempotent group membership (P2002 → skip).
 *
 * Response shape mirrors /api/internal/jobs/process for consistency.
 */
export async function POST(req: Request) {
  // ---- CRON_SECRET verification (canonical helper: constant-time compare,
  // rejects known placeholders, fails closed in production). ----
  const auth = await verifyCronSecret(req);
  if (!auth.ok) return auth.response;

  try {
    const result = await processImports();

    return NextResponse.json({
      success: true,
      processed: result.processed,
      completed: result.completed,
      failed: result.failed,
      recovered_stale: result.recovered,
    });
  } catch (err) {
    console.error(
      "[import-processor] error:",
      err instanceof Error ? err.message : "unknown",
    );
    return NextResponse.json(
      { success: false, error: "Processor invocation failed." },
      { status: 500 },
    );
  }
}

// Audit item 4d — Vercel Cron issues GET requests (it injects
// `Authorization: Bearer CRON_SECRET` automatically when CRON_SECRET is
// configured). Same authenticated handler — no auth bypass.
export async function GET(req: Request) {
  return POST(req);
}
