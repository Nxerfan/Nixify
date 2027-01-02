import { NextResponse } from "next/server";
import { claimJobs, recoverStaleLocks, failJob, type QueuedJob } from "@/lib/automation";
import { processOtpVerifiedJob } from "@/lib/automation";
import { verifyCronSecret } from "@/lib/security/cron-auth";
import { recoverStaleQueuedDeliveries } from "@/lib/deliverability/service";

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
 * POST /api/internal/jobs/process
 *
 * Bounded job queue processor for Phase 5 automation. Processes pending
 * otp_verified jobs: Contact upsert → ContactEvent → welcome email send.
 *
 * Protected by the CANONICAL CRON_SECRET helper (`verifyCronSecret` — the
 * same constant-time, placeholder-rejecting, fail-closed check used by the
 * webhook + broadcast queue processors). Intended to be called by an external
 * cron service (e.g. cron-job.org) every 1-2 minutes. NOT publicly accessible.
 *
 * Bounded: max 10 jobs per invocation, stale-lock recovery, no double execution.
 */
export async function POST(req: Request) {
  // ---- CRON_SECRET verification (canonical helper). ----
  const auth = await verifyCronSecret(req);
  if (!auth.ok) return auth.response;

  // ---- Recover stale locks first ----
  const recovered = await recoverStaleLocks();

  // ---- M-DOTP-2: finalize crashed queued EmailDelivery rows (durable
  // recovery — a `queued` row older than the 10-minute bound is provably
  // not in flight; the messaging layer's re-claim machinery owns retries). ----
  const recoveredQueuedDeliveries = await recoverStaleQueuedDeliveries().catch(() => 0);

  // ---- Claim + process a bounded batch ----
  const jobs = await claimJobs(10);
  const results: { jobId: string; status: string; error?: string }[] = [];

  for (const job of jobs) {
    try {
      if (job.type === "otp_verified") {
        await processOtpVerifiedJob(job as QueuedJob);
        results.push({ jobId: job.jobId, status: "processed" });
      } else {
        // Unknown job type — FAIL the job permanently, immediately (owner-CAS
        // guarded). Previously the job was left in `processing`: nothing
        // completed or failed it, so stale-lock recovery burned one attempt
        // per ~5-minute cycle until the generic max-attempts error — the
        // true cause (unknown type) was never surfaced.
        await failJob(
          job.jobId,
          `unknown_job_type [${job.type}]`,
          job.lockedBy,
        );
        results.push({ jobId: job.jobId, status: "failed_unknown_type", error: job.type });
      }
    } catch (err) {
      // Catch-all: if the processor throws unexpectedly, retry (transient).
      // Error classes only — never raw error text in the response body.
      const errorClass = err instanceof Error ? err.constructor.name : "unknown";
      results.push({
        jobId: job.jobId,
        status: "error",
        error: errorClass,
      });
    }
  }

  // ─── RE-AUDIT round 2 (imports drain piggyback) ──────────────────────────
  // The imports queue previously had TWO schedulers: vercel.json crons (REMOVED
  // — the every-2-minute schedule exceeds the Vercel Hobby plan's daily-only
  // cron limits and rejected EVERY deployment at config validation, previews
  // included) and nothing else. The in-repo scheduled contract now rides the
  // scheduler that ALREADY runs: this route is invoked by the external cron
  // service every 1-2 minutes (documented in DEPLOY.md), so a bounded imports
  // drain here gives the staged-rows queue the same tick discipline as the
  // automation/webhook/broadcast queues — in-repo logic, no plan-dependent
  // config. Best-effort: an imports outage must never fail the automation
  // tick (the queue above is the primary contract of this endpoint). The
  // daily PII purge stays a vercel.json cron (daily is Hobby-compatible).
  let importsProcessed: number | string = 0;
  try {
    const { processImports } = await import("@/lib/imports");
    const drained = await processImports();
    importsProcessed = typeof drained === "number" ? drained : (drained as { processed?: number })?.processed ?? 0;
  } catch (err) {
    // Truthful bounded diagnostic — never raw error text.
    importsProcessed = "error";
    console.error("[jobs-process] safe_error_code: imports_drain_failed", {
      error: err instanceof Error ? err.constructor.name : "unknown",
    });
  }

  return NextResponse.json({
    success: true,
    recovered_stale: recovered,
    recovered_stale_queued_deliveries: recoveredQueuedDeliveries,
    imports_processed: importsProcessed,
    processed: results.length,
    results,
  });
}
