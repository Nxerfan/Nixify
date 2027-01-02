import { NextRequest, NextResponse } from "next/server";
import { processBroadcast, selectDueBroadcastIds } from "@/lib/broadcasts/service";
import { verifyCronSecret } from "@/lib/security/cron-auth";
import { logger } from "@/lib/logger";
import { safeErrorRep } from "@/lib/log-sanitizer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Re-audit WH-A3 — the worker batch is bounded by count (25 webhook jobs x
// 10s HTTP timeout worst case ~ 250s + DB overhead), which can exceed the
// serverless default cap: a killed tick's claimed rows then wait out the
// 5-minute stale-lock recovery instead of progressing. Declaring the
// platform-maximum duration keeps the whole batch inside one invocation.
// Recovery for a still-killed worker is unchanged (recoverStaleLocks).
export const maxDuration = 300;

/**
 * POST /api/broadcasts/process-queue
 *
 * Cron processor for broadcasts. Uses the canonical cron-auth helper shared
 * with /api/webhooks/process-queue.
 *
 *   1. Recover stale processing recipients + abandoned dispatches.
 *   2. Select due approved campaigns (queued or paused_quota or sending) via
 *      `selectDueBroadcastIds` — deterministic FIFO ordering (createdAt, id),
 *      future-scheduled campaigns excluded, and quota-paused campaigns with a
 *      future `quotaResumeAt` excluded (stable paused state — no churn).
 *   3. Process each campaign (claim batch, send, finalize).
 *
 * Bounded and serverless-safe — processes a limited number of campaigns per
 * invocation. No sleeps.
 */
export async function POST(req: NextRequest) {
  const auth = await verifyCronSecret(req);
  if (!auth.ok) return auth.response;

  try {
    let processed = 0;
    let campaignsProcessed = 0;
    let campaignsCompleted = 0;
    let campaignsFailed = 0;

    // Select due approved campaigns (deterministic, quota-pause-aware).
    const campaignIds = await selectDueBroadcastIds(10);

    for (const campaignId of campaignIds) {
      // STRICT-RECHECK ITEM 20 — ERROR ISOLATION: one campaign's unexpected
      // exception must NEVER abort the remaining campaigns for this tick
      // (previously the loop threw out to the outer catch and every later
      // campaign waited for the next cron invocation). Isolate per campaign:
      // log a safe structured error (no raw exception text) and continue.
      try {
        const result = await processBroadcast(campaignId);
        processed += result.processed;
        campaignsProcessed++;
        if (result.finalized) campaignsCompleted++;
      } catch {
        campaignsFailed++;
        campaignsProcessed++;
        logger.error("broadcast_campaign_processing_failed", {
          component: "broadcast-queue",
          route: "/api/broadcasts/process-queue",
          campaignId,
        });
      }
    }

    return NextResponse.json({
      ok: true,
      campaignsProcessed,
      recipientsProcessed: processed,
      campaignsCompleted,
      campaignsFailed,
    });
  } catch (err) {
    logger.error("broadcast_queue_processing_failed", {
      component: "broadcast-queue",
      route: "/api/broadcasts/process-queue",
      error: safeErrorRep(err),
    });
    return NextResponse.json(
      { ok: false, error: "Broadcast processing failed" },
      { status: 500 },
    );
  }
}

// GET alias — same canonical CRON_SECRET authentication.
export async function GET(req: NextRequest) {
  return POST(req);
}
