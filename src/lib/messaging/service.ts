/**
 * Transactional messaging service (Phase 4, section 18).
 *
 * Owns the full send lifecycle:
 *   1. tenant template resolution (by slug, optional version — cross-tenant = not found)
 *   2. recipient normalization
 *   3. variable validation (scalar only — reuses Phase 3 helper)
 *   4. rendering (Phase 3 renderer — HTML-escapes, structured missing-var error)
 *   5. FINAL HTML sanitization AFTER substitution (section 15 — defense-in-depth
 *      against variables that land inside attributes, e.g. href="{{url}}")
 *   6. subject CRLF rejection (section 16 — REAL send must fail closed on CR/LF)
 *   7. idempotency claim (atomic unique constraint insert — handles concurrent dupes)
 *   8. MESSAGING_EMAILS consumption (only when a real delivery is about to happen)
 *   9. provider call
 *  10. status transition (pending → sent | failed | rejected)
 *  11. EmailMessage persistence (audit metadata only — NO rendered HTML or variable values)
 *  12. Contact timeline event on success (best-effort, no auto-create)
 *
 * NEVER persists: rendered HTML body, variable values, SMTP passwords, raw auth
 * tokens, stack traces, or raw provider error text.
 */
import { db } from "@/lib/db";
import {
  getVersion,
  TemplateNotFoundError,
  validateVariableValues,
  renderTransactionalTemplate,
  sanitizeTemplateHtml,
  RenderedOutputTooLargeError,
  type TemplateDetail,
  type TemplateVersionRow,
} from "@/lib/transactional-templates";
import { normalizeEmail } from "@/lib/contacts";
import { addContactEvent } from "@/lib/contacts";
import { checkUsage, refundUsage } from "@/lib/entitlements/engine";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import {
  hashIdempotencyKey,
  computeRequestFingerprint,
} from "./idempotency";
import { normalizeRecipient, subjectHasLineBreak } from "./validation";
import type { EmailProvider } from "./providers/provider";
import { ProviderError } from "./providers/provider";
import {
  createDelivery,
  acquireDelivery,
  updateDeliveryAfterProviderSend,
  markDeliveryFailed,
  markDeliveryUnknown,
  recordSynchronousSmtpBounce,
  DELIVERY_SOURCES,
  DELIVERY_STATUSES,
  type DeliveryTransitionResult,
} from "@/lib/deliverability/service";
import { __getDeliverabilityTestFault } from "@/lib/deliverability/test-fault";
import {
  appendMarketingSystemFooter,
  appendMarketingSystemTextFooter,
  assertMarketingPostalAddress,
  buildListUnsubscribeHeader,
} from "@/lib/broadcasts/content";
import { getActiveSuppressionByEmail,
  getCrossTenantDeliverabilitySuppression, SUPPRESSION_REASONS } from "@/lib/consent/service";

// ---- Types ----------------------------------------------------------------

export type MessageSource = "api_v1" | "dashboard_test";

export interface SendRequest {
  userId: number;            // tenant owner (User.id, never AdminUser.id / ApiKey.id)
  to: string;                // pre-validation recipient (will be normalized)
  templateSlug: string;
  templateVersion?: number;  // explicit historical version; undefined = current
  variables: Record<string, unknown>;
  idempotencyKey?: string;   // required for api_v1, optional for dashboard
  requestId?: string;
  source: MessageSource;
  environment?: string | null; // "development" | "production" — from API key or session
  /**
   * Mail class — determines suppression + footer policy.
   *
   *   - "service" (default): API/dashboard transactional mail. Blocked only
   *     for deliverability suppressions (hard_bounce, complaint) — a user who
   *     unsubscribed from marketing still receives service mail (receipts,
   *     resets). No marketing footer is appended.
   *   - "marketing": lifecycle/automation mail (e.g. the otp_verified welcome
   *     email). Blocked for EVERY active suppression reason (unsubscribe
   *     included) and gets the system marketing footer (postal address +
   *     unsubscribe link).
   *
   * OTP sends do NOT go through this service at all — OTP mail is never
   * suppression-blocked (documented product rule: authentication mail is
   * critical and must reach the mailbox provider for delivery)
   */
  mailClass?: "service" | "marketing";
  /**
   * For marketing-class sends: absolute unsubscribe URL (built by the caller
   * from a per-contact JWE token). When provided it is embedded in the system
   * marketing footer. Ignored for service-class sends.
   */
  marketingUnsubscribeUrl?: string | null;
  /**
   * STRICT-RECHECK ITEM 19 — the per-contact JWE unsubscribe token. When set
   * on a marketing-class send, the message carries RFC 8058 one-click headers
   * (List-Unsubscribe: <https://…/api/unsubscribe/one-click?token=…> +
   * List-Unsubscribe-Post: List-Unsubscribe=One-Click) exactly like broadcast
   * dispatch does.
   */
  marketingUnsubscribeToken?: string | null;
}

export interface SendResult {
  /** Public message id (UUID) — the only identifier exposed to API clients. */
  messageId: string;
  status: "sent" | "failed" | "rejected" | "pending";
  /** True when this was an idempotent replay (no new send, no new quota consumption). */
  replay: boolean;
  /** True when a NEW message was created (first request, not a replay). */
  created: boolean;
  /** Existing message id when this is a conflict (same key, different body). */
  conflict?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

// ---- Errors ----------------------------------------------------------------

/** Validation failures (400). NEVER consume MESSAGING_EMAILS. */
export class MessagingValidationError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "MessagingValidationError";
  }
}

/** Idempotency conflict (409). No send, no quota consumption. */
export class IdempotencyConflictError extends Error {
  constructor() {
    super("Idempotency-Key was used with a different request body.");
    this.name = "IdempotencyConflictError";
  }
}

/** Quota exhausted / feature not available (402/403 → rejected status). */
export class MessagingQuotaError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "MessagingQuotaError";
  }
}

// ---- Pre-send resolution pipeline (steps 2–7) -----------------------------

interface ResolvedPreSend {
  detail: TemplateDetail;
  versionRow: TemplateVersionRow;
  toEmail: string;
  mailClass: "service" | "marketing";
  rendered: { ok: true; subject: string; html: string; text: string | null };
  finalHtml: string;
  finalText: string;
}

/**
 * Steps 2–7 of the send lifecycle: tenant template resolution, recipient
 * normalization, pre-claim suppression enforcement, variable validation,
 * rendering, post-substitution sanitization + marketing footer, subject
 * CRLF rejection. Extracted verbatim so the ADOPTED-row path (Re-audit M2)
 * can run the identical pipeline inside the recovery net — see the call site
 * in sendTransactionalEmail.
 */
async function resolveAndRenderPreSend(req: SendRequest): Promise<ResolvedPreSend> {
  // ---- 2. Tenant template resolution --------------------------------------
  // Cross-tenant lookup behaves as "not found" — no existence leakage.
  const detail = await getTemplateBySlug(req.userId, req.templateSlug);
  if (!detail) {
    throw new MessagingValidationError("template_not_found", "Template not found.");
  }

  // Resolve the version: explicit historical version, or current.
  let versionRow: TemplateVersionRow;
  if (req.templateVersion !== undefined) {
    const v = await getVersion(req.userId, detail.id, req.templateVersion);
    if (!v) {
      throw new MessagingValidationError("template_version_not_found", "Template version not found.");
    }
    versionRow = v;
  } else {
    versionRow = detail.current;
  }

  // ---- 3. Recipient normalization -----------------------------------------
  const toEmail = normalizeRecipient(req.to);
  if (!toEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail)) {
    throw new MessagingValidationError("invalid_recipient", "Enter a valid email address.");
  }

  // ---- 3.5 Suppression enforcement (pre-send, pre-claim) --------------------
  // Product rule (documented in docs/EMAIL-DELIVERABILITY.md):
  //   - service-class mail (API v1 / dashboard test send): blocked when the
  //     recipient has an active deliverability suppression (hard_bounce or
  //     complaint) — protecting sender reputation. Unsubscribe/manual
  //     suppressions do NOT block service mail.
  //   - marketing-class mail (automation lifecycle email): blocked when ANY
  //     active suppression exists — an address that unsubscribed must not
  //     receive marketing automation mail.
  // OTP sends bypass this service entirely (authentication-critical mail).
  // This runs AFTER the idempotency claim check so a replay of the original
  // request still returns the original result even if the address got
  // suppressed after the first send.
  const mailClass = req.mailClass ?? "service";
  const suppression = await getActiveSuppressionByEmail(req.userId, toEmail);
  if (suppression.active && suppression.reason) {
    const deliverabilityReason =
      suppression.reason === SUPPRESSION_REASONS.HARD_BOUNCE ||
      suppression.reason === SUPPRESSION_REASONS.COMPLAINT;
    if (mailClass === "marketing" || deliverabilityReason) {
      throw new MessagingValidationError(
        "recipient_suppressed",
        "This recipient is suppressed and cannot receive this email.",
      );
    }
  }
  // STRICT-RECHECK ITEM 18 — shared-From / sending-domain risk: the platform
  // sends from one shared domain, so MARKETING mail is also blocked when ANY
  // tenant recorded an active hard_bounce/complaint for this address (the
  // recipient already demonstrated the mail is unwanted or undeliverable —
  // sending more from the shared domain burns everyone's reputation).
  // Service-class (transactional) mail keeps its documented exemption here
  // except for complaints, which are enforced at the OTP path as well.
  if (mailClass === "marketing") {
    const crossTenant = await getCrossTenantDeliverabilitySuppression(toEmail);
    if (crossTenant && !(suppression.active && suppression.reason === crossTenant)) {
      throw new MessagingValidationError(
        "recipient_suppressed",
        "This recipient is suppressed and cannot receive this email.",
      );
    }
  }

  // ---- 4. Variable validation (scalar only — reuse Phase 3 helper) -------
  const valuesResult = validateVariableValues(req.variables);
  if (!valuesResult.valid) {
    throw new MessagingValidationError("validation_failed", valuesResult.error);
  }

  // ---- 5. Render (Phase 3 renderer — HTML-escapes, structured missing-var) -
  let rendered;
  try {
    rendered = renderTransactionalTemplate({
      subject: versionRow.subject,
      html: versionRow.html,
      text: versionRow.text,
      variables: versionRow.variables,
      values: valuesResult.value,
    });
  } catch (err) {
    // deep-audit M-TCI-2 — bounded render output: an oversized render is a
    // validation failure (400), never a 500 and never an unbounded payload.
    if (err instanceof RenderedOutputTooLargeError) {
      throw new MessagingValidationError(
        "rendered_output_too_large",
        err.message,
      );
    }
    throw err;
  }
  if (!rendered.ok) {
    throw new MessagingValidationError(
      "missing_template_variables",
      `Missing required variables: ${rendered.missing.join(", ")}`,
    );
  }

  // ---- 6. FINAL HTML sanitization AFTER substitution (section 15) ---------
  // The stored template HTML was sanitized at write time, but a variable may
  // land inside an attribute (href="{{url}}"). A safe template + an unsafe
  // variable value (javascript:...) becomes unsafe AFTER substitution. We
  // sanitize the rendered HTML again to catch this.
  let finalHtml = sanitizeTemplateHtml(rendered.html);
  let finalText = rendered.text ?? "";

  // ---- 6.5 Marketing footer (postal address + unsubscribe) -----------------
  // Marketing-class sends (automation lifecycle email) always carry the
  // system-controlled footer: the operator's postal address (when configured)
  // plus a per-recipient unsubscribe link (when the caller supplied one) —
  // independent of what the template author included.
  if (mailClass === "marketing") {
    // STRICT-RECHECK ITEM 19 — fail-closed: without a configured physical
    // postal address, marketing mail is REFUSED (never sent without the
    // CAN-SPAM §5(d) footer).
    assertMarketingPostalAddress();
    // M-Messaging-3 (deep audit) — a working unsubscribe URL is equally
    // mandatory: the footer builder used to silently OMIT the link when the
    // caller supplied none, so a future caller could send marketing mail
    // with a footer that has a postal address but NO way to unsubscribe.
    // Fail closed at the service boundary (the sole current caller — the
    // automation processor — already mints a per-recipient token).
    if (!req.marketingUnsubscribeUrl || !req.marketingUnsubscribeToken) {
      throw new MessagingValidationError(
        "marketing_unsubscribe_required",
        "Marketing mail requires a per-recipient unsubscribe URL and token (fail closed).",
      );
    }
    finalHtml = appendMarketingSystemFooter(finalHtml, {
      unsubscribeUrl: req.marketingUnsubscribeUrl,
    });
    finalText = appendMarketingSystemTextFooter(finalText, {
      unsubscribeUrl: req.marketingUnsubscribeUrl,
    });
  }

  // ---- 7. Subject CRLF rejection (section 16 — REAL send fails closed) ----
  // Phase 3 preview strips CR/LF; Phase 4 REAL send REJECTS them. The check
  // lives in the shared subjectHasLineBreak predicate (validation.ts) so the
  // tests assert the production regex, not a copy of it.
  if (subjectHasLineBreak(rendered.subject)) {
    throw new MessagingValidationError(
      "invalid_subject",
      "Subject contains invalid characters (CR/LF).",
    );
  }

  return { detail, versionRow, toEmail, mailClass, rendered, finalHtml, finalText };
}

// ---- The main send function -----------------------------------------------

/**
 * Pending-takeover window for idempotent sends (audited fix).
 *
 * A request that crashed after creating the EmailMessage(pending) claim row
 * used to return HTTP 202 {status:"pending"} to every replay FOREVER — no
 * reconciliation ever resumed it. Now: a replay arriving while the pending
 * row is older than this window ADOPTS the row (atomic CAS on
 * status=pending) and performs the send itself. The window far exceeds any
 * real SMTP timeout (bounded socket timeouts in the transport), so a double
 * send requires the original worker to survive silently past it.
 */
export const PENDING_TAKEOVER_MS = 10 * 60 * 1000; // 10 minutes

/**
 * STRICT-RECHECK ITEM 22 — the absolute cap on provider send attempts for a
 * single idempotent message row (first attempt + bounded re-attempts). The
 * automation welcome job's job-level retries drive retries into this cap;
 * once the cap is reached the row replays its terminal failure forever and
 * the JOB-side retry stops re-sending (bounded, no infinite loop).
 */
export const MAX_SEND_ATTEMPTS = 5;

/**
 * STRICT-RECHECK ITEM 22 — error codes persisted on a FAILED EmailMessage row
 * that are eligible for a bounded re-attempt. These are exactly the
 * "provably not sent" failures (see ProviderError.retryable): the SMTP
 * provider maps them to the dedicated persisted code "provider_retryable"
 * (connection never established / envelope or message explicitly refused) or
 * a 4xx soft bounce (bounce_soft). Re-audit M1 adds "pipeline_retryable": the
 * claimed-send recovery net finalizes a row that was abandoned by an
 * unexpected exception STRICTLY BEFORE the provider call (quota check,
 * delivery-row acquire, suppression recheck) — the send provably never
 * started, so the existing single-flight re-claim machinery recovers it
 * (bounded by MAX_SEND_ATTEMPTS, quota refunded on finalize, re-consumed on
 * the genuine re-attempt). Ambiguous failures (provider_error: mid-session
 * socket death), hard bounces, provider rejections, configuration_error
 * terminal outcomes and persistence_error (mail may have been delivered) are
 * NEVER re-attempted.
 */
export const REATTEMPTABLE_ERROR_CODES = new Set([
  "provider_retryable",
  "bounce_soft",
  "pipeline_retryable",
]);

/**
 * Row-level predicate for the re-attempt eligibility above.
 *
 * Re-audit A8a — a quota/rate-REJECTED row is also re-attemptable: the
 * rejection was a commercial gate (nothing was sent, nothing was lost), so a
 * later retry after the quota window resets must genuinely re-send. The old
 * predicate required status="failed", so a rejected row replayed its
 * rejection forever and the automation welcome was permanently lost even
 * after quota recovered. Provider-refused rows (status="rejected" with a
 * provider classification code) stay terminal — only the two commercial
 * gate codes are eligible.
 */
function isReattemptableFailure(row: { status: string; errorCode: string | null; attempts: number }): boolean {
  if (row.attempts >= MAX_SEND_ATTEMPTS) return false;
  if (row.status === "failed") {
    return row.errorCode !== null && REATTEMPTABLE_ERROR_CODES.has(row.errorCode);
  }
  if (row.status === "rejected") {
    return row.errorCode === "quota_exhausted" || row.errorCode === "rate_limited";
  }
  return false;
}

/**
 * STRICT-RECHECK ITEM 22 — atomically re-claim a provably-not-sent FAILED row
 * for a new attempt (single-flight). The CAS (failed -> pending, attempts+1)
 * means exactly ONE concurrent retryer proceeds to a real re-send; every
 * loser falls back to replaying the canonical row state. The re-attempt runs
 * on the SAME row identity — same message_id, same idempotency key — so the
 * client still gets exactly one logical message.
 */
async function tryReclaimFailedRow(
  rowId: number,
): Promise<boolean> {
  // NOTE: the literal codes below MUST stay in sync with
  // REATTEMPTABLE_ERROR_CODES + isReattemptableFailure — guarded by the unit
  // test "REATTEMPTABLE_ERROR_CODES matches the re-claim SQL contract" and
  // the A8a sync test (rejected quota/rate arm).
  // RE-AUDIT round 2: the re-attempt starts CLEAN — errorCode/errorMessage
  // describe the PREVIOUS attempt and must not survive into the pending state
  // (a row that later SENT would otherwise still carry the stale failure code
  // — a lie in the admin view and in replay outcomes).
  const updated = await db.$executeRaw`UPDATE "EmailMessage" SET "status" = 'pending', "errorCode" = NULL, "errorMessage" = NULL, "attempts" = "attempts" + 1, "updatedAt" = NOW() WHERE "id" = ${rowId} AND "attempts" < ${MAX_SEND_ATTEMPTS} AND (
    ("status" = 'failed' AND "errorCode" IN ('provider_retryable', 'bounce_soft', 'pipeline_retryable'))
    OR
    ("status" = 'rejected' AND "errorCode" IN ('quota_exhausted', 'rate_limited'))
  )`;
  return updated === 1;
}

/** Is a pending EmailMessage row older than the takeover window? */
function isStalePending(row: { status: string; updatedAt: Date }): boolean {
  return (
    row.status === "pending" &&
    Date.now() - row.updatedAt.getTime() > PENDING_TAKEOVER_MS
  );
}

/**
 * Atomically adopt a stale pending claim row (single-flight).
 *
 * The UPDATE is guarded by status=pending AND updatedAt < takeover cutoff —
 * the first adopter refreshes `updatedAt`, so a concurrent replay's guard
 * fails and it falls back to the 202-pending replay path instead of
 * double-adopting. Raw SQL because `updatedAt` is Prisma-managed (@updatedAt)
 * and cannot be written through the typed client.
 *
 * Returns false when another replay adopted it first (or it already left
 * pending / is fresh again).
 */
async function tryAdoptPendingRow(rowId: number): Promise<boolean> {
  // STRICT-RECHECK ITEM 22 — adoption is a re-attempt: it consumes one of the
  // MAX_SEND_ATTEMPTS slots and is refused once the cap is exhausted (the row
  // then replays its pending state — operator intervention, never an
  // unbounded auto-retry loop).
  const cutoff = new Date(Date.now() - PENDING_TAKEOVER_MS);
  const updated = await db.$executeRaw`UPDATE "EmailMessage" SET "updatedAt" = NOW(), "attempts" = "attempts" + 1 WHERE "id" = ${rowId} AND "status" = 'pending' AND "updatedAt" < ${cutoff} AND "attempts" < ${MAX_SEND_ATTEMPTS}`;
  return updated === 1;
}

// ---- Re-audit M3 — SEND HEARTBEAT (lease renewal without schema changes) ----

/**
 * The adopt cutoff is `now - PENDING_TAKEOVER_MS` (10 min), and the provider
 * call is bounded by socket timeouts up to 10 minutes — a slow-but-alive
 * sender could previously outlive the window and have its in-flight pending
 * row ADOPTED by a concurrent replay (a real double provider send). The
 * heartbeat renews the lease using the SAME column the adopter already
 * guards on (`updatedAt`, touched via raw SQL exactly like the adoption
 * CAS): while a send is in flight, `updatedAt` is refreshed every
 * MESSAGE_HEARTBEAT_INTERVAL_MS, so the row is adoptable only when the
 * sender is genuinely dead (no heartbeat for the full takeover window).
 * The interval (60s) is far smaller than PENDING_TAKEOVER_MS (10 min), so
 * the adopt-cutoff computation and the heartbeat cadence are consistent by
 * construction: a live sender can never look stale.
 */
export const MESSAGE_HEARTBEAT_INTERVAL_MS = 60_000;

/** TEST-ONLY hook: shrink the heartbeat cadence so integration tests can
 *  observe lease renewal without waiting 60s. Never called in production. */
let heartbeatIntervalOverrideMs: number | null = null;
export function __setMessagingHeartbeatIntervalForTests(ms: number): void {
  heartbeatIntervalOverrideMs = ms;
}
export function __clearMessagingHeartbeatIntervalForTests(): void {
  heartbeatIntervalOverrideMs = null;
}

/**
 * Best-effort lease renewal: touch `updatedAt` ONLY while the row is still
 * `pending` (CAS — a heartbeat can never resurrect or alter a terminal row).
 * Raw SQL because `updatedAt` is Prisma-managed (@updatedAt) and cannot be
 * written through the typed client (same constraint as the adoption CAS).
 */
async function touchPendingRowHeartbeat(rowId: number): Promise<void> {
  await db.$executeRaw`UPDATE "EmailMessage" SET "updatedAt" = NOW() WHERE "id" = ${rowId} AND "status" = 'pending'`;
}

/** Start the in-send heartbeat; the caller MUST call stop() when the provider
 *  call settles (startSendHeartbeat is scoped to the provider call only). */
function startSendHeartbeat(rowId: number): { stop: () => void } {
  const intervalMs = heartbeatIntervalOverrideMs ?? MESSAGE_HEARTBEAT_INTERVAL_MS;
  const timer = setInterval(() => {
    // The heartbeat is best-effort — a failed touch leaves the lease to age
    // out (the pre-existing stale-takeover machinery remains the backstop).
    touchPendingRowHeartbeat(rowId).catch(() => {});
  }, intervalMs);
  // Never keep the process alive just for the heartbeat.
  (timer as unknown as { unref?: () => void }).unref?.();
  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}

/**
 * Re-audit M1 — TELEMETRY-TRACKED CLAIMED-SEND RECOVERY.
 *
 * The post-claim pipeline's last-resort net. Historically, an unexpected
 * exception between the idempotency claim (EmailMessage created pending,
 * quota unit consumed) and the provider call escaped `sendTransactionalEmail`
 * and left the claimed row stuck in `pending` forever: replays returned
 * 202-pending until the 10-minute stale takeover, the consumed
 * MESSAGING_EMAILS unit was leaked, and nothing recorded WHY the send was
 * abandoned. This recovery:
 *
 *   1. CAS-finalizes the claimed row pending→failed. The CAS means a zombie
 *      worker or webhook that already finalized the row wins and our write
 *      matches zero rows (no duplicate finalize, no terminal-state
 *      corruption). The persisted code is stage-derived truth:
 *        - pre-send exception  → "pipeline_retryable" (provably not sent;
 *          the ITEM 21/22 single-flight re-claim machinery genuinely re-sends
 *          on a bounded retry, quota refunded here, re-consumed there);
 *        - provider rejected   → the provider's responseClassification
 *          (nothing was sent; refunded; never re-attempted);
 *        - provider accepted   → "persistence_error" (mail MAY have been
 *          delivered; NOT refunded; NEVER re-attempted — same terminal
 *          contract as Phase B's own persistence-failure handling).
 *   2. Refunds the consumed unit when nothing was sent (best-effort;
 *      refundUsage's guarded decrement makes a refund safe even when the
 *      consumption state is unknowable — it can only return a unit that was
 *      actually consumed this period, never fabricate quota).
 *   3. Contains the acquired delivery row for pre-send failures (the queued
 *      delivery would otherwise dangle; best-effort — the delivery CAS
 *      consumes the evidence itself).
 *   4. Emits ONE structured telemetry line per recovery —
 *      "[messaging] safe_error_code: claimed_send_recovered" with the message
 *      id, stage and finalize code (no raw error text) — so operators can
 *      alert on claimed-send abandonments and measure the recovery path.
 */
async function recoverClaimedSend(args: {
  userId: number;
  row: EmailMessageRow;
  stage: "pre_send" | "post_send";
  providerAccepted: boolean | null;
  providerErrorCode: string | null;
  quotaConsumed: boolean;
  deliveryId: number | null;
}): Promise<void> {
  const { userId, row, stage, providerAccepted, providerErrorCode, quotaConsumed, deliveryId } = args;
  const finalizeCode =
    stage === "pre_send"
      ? "pipeline_retryable"
      : providerAccepted === false
        ? (providerErrorCode ?? "provider_rejected")
        : "persistence_error";
  const refundUnit = stage === "pre_send" || providerAccepted === false;
  // Re-audit M1-2 — the refund decision needs the FINALIZE CAS outcome: the
  // refund must only run when THIS call won the pending→failed CAS. The old
  // code refunded unconditionally, so a CAS LOSER (the row already finalized
  // by the concurrent winner, who did its own accounting) refunded a SECOND
  // unit — a double refund on every recovery race.
  let finalizeWon = false;
  try {
    const finalized = await db.emailMessage.updateMany({
      where: { id: row.id, status: "pending" },
      data: {
        status: "failed",
        failedAt: new Date(),
        errorCode: finalizeCode,
        errorMessage:
          stage === "pre_send"
            ? "Claimed send abandoned by an unexpected pre-provider pipeline exception; finalized by recovery."
            : providerAccepted === false
              ? "Provider rejected the message; finalized by recovery after a persistence exception."
              : "Delivery outcome unknown — provider returned but persistence failed; finalized by recovery.",
      },
    });
    finalizeWon = finalized.count === 1;
    if (!finalizeWon) {
      // CAS lost — the row already left pending (a concurrent worker or the
      // webhook state machine finalized it first). The winner owns the row's
      // accounting from here; this loser must NOT refund.
      console.error("[messaging] safe_error_code: claimed_send_recovery_cas_lost", {
        messageId: row.messageId,
        stage,
      });
    }
  } catch {
    // Finalize itself failed (e.g. DB outage — the likely cause of the
    // pipeline exception). The row stays pending; the 10-minute stale-takeover
    // machinery is the second recovery layer. Log, never mask the original error.
    console.error("[messaging] safe_error_code: claimed_send_finalize_failed", {
      messageId: row.messageId,
      stage,
    });
  }
  if (refundUnit && quotaConsumed && finalizeWon) {
    try {
      // RE-AUDIT round 2: period-of-consumption (the unit was consumed when
      // the ORIGINAL claimed send ran — row.createdAt) + idempotency token
      // (row-scoped: a retried recovery, stale takeover or racing path
      // cannot double-refund the same consumed unit).
      const refunded = await refundUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS, {
        consumedAt: row.createdAt,
        refundToken: `m1-recovery:${row.id}`,
      });
      if (!refunded) {
        console.error("[messaging] safe_error_code: quota_refund_failed", {
          messageId: row.messageId,
          errorCode: finalizeCode,
        });
      }
    } catch {
      console.error("[messaging] safe_error_code: quota_refund_error", {
        messageId: row.messageId,
        errorCode: finalizeCode,
      });
    }
  }
  if (deliveryId !== null && stage === "pre_send") {
    try {
      const evidence = await markDeliveryFailed(userId, deliveryId, finalizeCode);
      if (evidence && !evidence.changed) {
        console.error("[messaging] safe_error_code: delivery_cas_lost", {
          deliveryId,
          canonicalStatus: evidence.currentStatus,
        });
      }
    } catch {
      console.error("[messaging] safe_error_code: delivery_mark_failed_error", {
        deliveryId,
        errorCode: finalizeCode,
      });
    }
  }
  console.error("[messaging] safe_error_code: claimed_send_recovered", {
    messageId: row.messageId,
    stage,
    finalizeCode,
  });
}

/**
 * Re-audit M2 — ADOPTED-ROW PRE-SEND RECOVERY.
 *
 * On the bounded-takeover path the pre-send steps (template resolution,
 * recipient normalization, suppression, render, subject safety) run AFTER the
 * row was already claimed by a previous process. An exception there used to
 * escape with the adopted row still `pending` (stuck until the next 10-minute
 * takeover window) and the unit consumed by the ORIGINAL attempt leaked —
 * exactly the claimed-send defect the M1 net fixes for the post-claim steps,
 * but one scope earlier. This containment finalizes the adopted row (CAS
 * pending→failed, no duplicate finalize) and refunds the possibly-consumed
 * unit.
 *
 * Finalize code selection:
 *   - deliberate MessagingValidationError (template deleted, recipient
 *     suppressed, …) → the error's own safe code. These are permanent
 *     validation outcomes — the send can never proceed on this identity, so
 *     the row must NOT be re-claimable (the code is outside
 *     REATTEMPTABLE_ERROR_CODES).
 *   - any other exception → the M1 recovery net (pipeline_retryable, the
 *     existing bounded re-claim machinery genuinely retries).
 *
 * The refund uses the guarded decrement (refundUsage can only return a unit
 * actually consumed this period) because the ORIGINAL attempt's consumption
 * state is unknowable from a new process — either it consumed and crashed
 * (refund is owed) or it never consumed (refund no-ops). The refund runs
 * only when this call won the finalize CAS (same M1-2 rule — the winner owns
 * the accounting).
 */
async function recoverAdoptedSend(userId: number, row: EmailMessageRow, err: unknown): Promise<void> {
  if (err instanceof MessagingValidationError) {
    let finalizeWon = false;
    try {
      const finalized = await db.emailMessage.updateMany({
        where: { id: row.id, status: "pending" },
        data: {
          status: "failed",
          failedAt: new Date(),
          errorCode: err.code,
          errorMessage: "Adopted send failed a permanent pre-send validation; finalized by recovery.",
        },
      });
      finalizeWon = finalized.count === 1;
      if (!finalizeWon) {
        console.error("[messaging] safe_error_code: claimed_send_recovery_cas_lost", {
          messageId: row.messageId,
          stage: "pre_send",
        });
      }
    } catch {
      console.error("[messaging] safe_error_code: claimed_send_finalize_failed", {
        messageId: row.messageId,
        stage: "pre_send",
      });
    }
    if (finalizeWon) {
      try {
        // RE-AUDIT round 2: consumedAt = the adopted row's consumption time;
        // row-scoped token (see site 1) — exactly-once refunds.
        const refunded = await refundUsage(userId, FEATURE_KEYS.MESSAGING_EMAILS, {
          consumedAt: row.createdAt,
          refundToken: `m1-adopted:${row.id}`,
        });
        if (!refunded) {
          console.error("[messaging] safe_error_code: quota_refund_failed", {
            messageId: row.messageId,
            errorCode: err.code,
          });
        }
      } catch {
        console.error("[messaging] safe_error_code: quota_refund_error", {
          messageId: row.messageId,
          errorCode: err.code,
        });
      }
      console.error("[messaging] safe_error_code: claimed_send_recovered", {
        messageId: row.messageId,
        stage: "pre_send",
        finalizeCode: err.code,
      });
    }
    return;
  }
  // Unexpected exception — the M1 net's pre_send contract applies verbatim
  // (pipeline_retryable finalize + guarded refund, both CAS-gated). The
  // delivery row from the ORIGINAL attempt cannot be looked up from here (a
  // new process); acquireDelivery re-arms it on the genuine retry, so no
  // delivery containment is needed.
  await recoverClaimedSend({
    userId,
    row,
    stage: "pre_send",
    providerAccepted: null,
    providerErrorCode: null,
    // Conservative: the original attempt probably consumed the unit before
    // crashing pending. The guarded decrement makes an unnecessary attempt
    // safe (it can never fabricate quota).
    quotaConsumed: true,
    deliveryId: null,
  });
}

type EmailMessageRow = {
  id: number;
  messageId: string;
  status: string;
  errorCode: string | null;
  attempts: number;
  updatedAt: Date;
  // RE-AUDIT round 2: consumption timestamp for period-of-consumption
  // refunds (every construction site returns the full Prisma row).
  createdAt: Date;
};

// ---- The main send function -----------------------------------------------

export async function sendTransactionalEmail(
  req: SendRequest,
  provider: EmailProvider,
): Promise<SendResult> {
  // ---- 1. Idempotency claim check (BEFORE any work) -----------------------
  // If an idempotency key is supplied, hash it and try to find an existing
  // claim. We compute the request fingerprint to detect same-key-different-body.
  let idempotencyKeyHash: string | null = null;
  let requestFingerprint: string | null = null;
  // Bounded takeover (see PENDING_TAKEOVER_MS): set when this request adopts
  // a stale pending claim row — the send continues on THAT row (same message
  // identity) instead of returning 202-pending forever.
  let adoptedRow: EmailMessageRow | null = null;
  if (req.idempotencyKey) {
    idempotencyKeyHash = hashIdempotencyKey(req.idempotencyKey);
    requestFingerprint = computeRequestFingerprint({
      to: req.to,
      templateSlug: req.templateSlug,
      templateVersion: req.templateVersion,
      variables: req.variables,
      // Environment scoping: same key across dev/live keys is a CONFLICT,
      // never a silent cross-environment replay.
      environment: req.environment ?? null,
      // deep-audit M-Messaging-5 — mailClass + source scoping: the same key
      // used for a service-class and a marketing-class send (or an api_v1
      // vs dashboard_test send) is a CONFLICT (409), never a silent replay
      // of the first send for the materially different second request.
      mailClass: req.mailClass ?? null,
      source: req.source ?? null,
    });

    const existing = await db.emailMessage.findUnique({
      where: { userId_idempotencyKeyHash: { userId: req.userId, idempotencyKeyHash } },
    });
    if (existing) {
      // Same key + different fingerprint → 409 conflict (no send, no quota).
      if (existing.requestFingerprint !== requestFingerprint) {
        throw new IdempotencyConflictError();
      }
      // STRICT-RECHECK ITEM 21 — provably-not-sent FAILED rows are
      // re-attemptable (bounded, single-flight). A retry after a transient
      // failure — e.g. the automation welcome job's job-level retry — used
      // to land in the replay branch below and silently return the FAILED
      // outcome, so the welcome email was NEVER genuinely re-sent. Now the
      // row is re-claimed (failed → pending, attempts+1, CAS) and the send
      // really runs again on the same message identity. Environment stays in
      // scope: the fingerprint (checked above) includes the environment, so
      // a re-attempt can never cross the dev/live boundary.
      if (isReattemptableFailure(existing)) {
        if (await tryReclaimFailedRow(existing.id)) {
          adoptedRow = existing;
        } else {
          // Another retryer won the re-claim CAS — replay the canonical state.
          const fresh = await db.emailMessage.findUnique({
            where: { userId_idempotencyKeyHash: { userId: req.userId, idempotencyKeyHash } },
          });
          return {
            messageId: (fresh ?? existing).messageId,
            status: ((fresh ?? existing).status) as SendResult["status"],
            replay: true,
            created: false,
            // A8a — surface the persisted safe errorCode on replays: callers
            // (the automation processor) classify the transient-reattemptable
            // codes instead of defaulting an error-less replay to
            // "provider_error" (which misfiles a quota rejection as permanent).
            errorCode: (fresh ?? existing).errorCode ?? undefined,
          };
        }
      } else if (existing.status === "pending" && isStalePending(existing)) {
      // Stale pending claim → bounded takeover: ADOPT the row and fall
      // through to the normal send pipeline (template resolution, validation,
      // suppression, provider call) on the SAME message identity.
        if (await tryAdoptPendingRow(existing.id)) {
          adoptedRow = existing;
        } else {
          // Another replay adopted it first / it left pending — replay the
          // canonical state instead of double-sending.
          const fresh = await db.emailMessage.findUnique({
            where: { userId_idempotencyKeyHash: { userId: req.userId, idempotencyKeyHash } },
          });
          return {
            messageId: (fresh ?? existing).messageId,
            status: ((fresh ?? existing).status) as SendResult["status"],
            replay: true,
            created: false,
            errorCode: (fresh ?? existing).errorCode ?? undefined,
          };
        }
      } else {
        // Same key + same fingerprint → replay. Return existing status, no new send.
        return {
          messageId: existing.messageId,
          status: existing.status as SendResult["status"],
          replay: true,
          created: false,
          errorCode: existing.errorCode ?? undefined,
        };
      }
    }
  }

  // ---- 2-7: PRE-SEND RESOLUTION PIPELINE ------------------------------------
  // Re-audit M2 — on the ADOPTED-row path (bounded takeover of a stale
  // pending claim), these steps run AFTER the claim: the row is already
  // pending and the ORIGINAL attempt's quota unit may already be consumed.
  // An exception here used to escape and leave the adopted row `pending`
  // forever with the unit leaked (the M1 recovery net only covered the
  // POST-claim steps below). When a row was adopted, the whole pre-send
  // pipeline runs inside the same recovery net; on the FRESH path nothing is
  // claimed yet, so deliberate validation errors surface untouched (the
  // unchanged 400 contract — no row exists to finalize).
  let pre: ResolvedPreSend;
  if (adoptedRow) {
    try {
      pre = await resolveAndRenderPreSend(req);
    } catch (err) {
      await recoverAdoptedSend(req.userId, adoptedRow, err);
      throw err;
    }
  } else {
    pre = await resolveAndRenderPreSend(req);
  }
  const { detail, versionRow, toEmail, mailClass, rendered, finalHtml, finalText } = pre;

  // ---- 8. Create-or-adopt EmailMessage(pending) — atomic idempotency claim --
  // Insert with the unique (userId, idempotencyKeyHash) constraint. A concurrent
  // duplicate will hit the unique violation here — we treat that as a replay,
  // or (stale pending) a bounded takeover on the existing row.
  let messageRow: EmailMessageRow;
  if (adoptedRow) {
    // Bounded takeover (step 1 adopted a stale pending claim): continue the
    // send on the ORIGINAL row — same message identity for the client, no
    // second claim row. The terminal sent-transition below is CAS-guarded on
    // status=pending so a zombie original worker cannot be double-counted.
    messageRow = adoptedRow;
  } else {
    try {
      messageRow = await db.emailMessage.create({
        data: {
          userId: req.userId,
          templateId: detail.id,
          templateVersion: versionRow.version,
          toEmail,
          subject: rendered.subject,
          status: "pending",
          source: req.source,
          environment: req.environment ?? null,
          requestId: req.requestId ?? null,
          idempotencyKeyHash,
          requestFingerprint,
          // STRICT-RECHECK ITEM 22 — attempt #1 starts now (bounded by
          // MAX_SEND_ATTEMPTS on re-claims/adoption).
          attempts: 1,
        },
      });
    } catch (e: any) {
      // P2002 = unique constraint violation on (userId, idempotencyKeyHash).
      // A concurrent duplicate request won the claim. Fetch the existing row:
      // fingerprint mismatch → conflict; stale pending → bounded takeover;
      // otherwise replay.
      if (e?.code === "P2002" && idempotencyKeyHash) {
        const existing = await db.emailMessage.findUnique({
          where: { userId_idempotencyKeyHash: { userId: req.userId, idempotencyKeyHash } },
        });
        if (existing) {
          if (existing.requestFingerprint !== requestFingerprint) {
            throw new IdempotencyConflictError();
          }
          // STRICT-RECHECK ITEM 21 — provably-not-sent failed rows can be
          // re-claimed here too (a concurrent duplicate raced the insert and
          // the winner already failed transiently).
          if (isReattemptableFailure(existing) && await tryReclaimFailedRow(existing.id)) {
            messageRow = existing;
          } else if (existing.status === "pending" && isStalePending(existing) && await tryAdoptPendingRow(existing.id)) {
            messageRow = existing;
          } else {
            return {
              messageId: existing.messageId,
              status: existing.status as SendResult["status"],
              replay: true,
              created: false,
              // A8a — surface the persisted safe errorCode on replays.
              errorCode: existing.errorCode ?? undefined,
            };
          }
        } else {
          throw e;
        }
      } else {
        throw e;
      }
    }
  }

  // ---- 9-12: POST-CLAIM PIPELINE — re-audit M1 telemetry-tracked claimed-send recovery net ----
  // Everything after the idempotency claim (quota consumption, delivery-row
  // acquire, suppression TOCTOU recheck, provider call, terminal transition)
  // runs inside a last-resort safety net. The two delimited scopes below
  // (provider-call catch, Phase-B persistence catch) already finalize their
  // own outcomes; the net catches any OTHER unexpected exception, which used
  // to escape and leave the claimed EmailMessage row stuck in `pending`
  // forever (202-pending replays until the 10-minute stale takeover), with
  // the consumed MESSAGING_EMAILS unit leaked and no telemetry of the
  // abandonment. The net finalizes the claimed row (CAS pending→failed — no
  // duplicate finalize: a zombie worker or webhook that already finalized
  // wins the CAS), refunds the consumed unit when the send provably never
  // started (guarded decrement — safe when consumption state is unknown),
  // contains the acquired delivery row, emits a structured recovery log, and
  // re-throws the original error. Deliberate outcome errors (validation /
  // quota / conflict) pass through untouched — they finalize themselves.
  let quotaConsumed = false; // set when checkUsage consumed a finite unit
  let acquiredDeliveryId: number | null = null; // set once the delivery row exists
  let pipelineStage: "pre_send" | "post_send" = "pre_send"; // provider.send returned?
  let providerAccepted: boolean | null = null; // null until the provider returns
  let providerResult: Awaited<ReturnType<EmailProvider["send"]>> | null = null;
  try {
    // ---- 9. MESSAGING_EMAILS consumption (delivery attempt is about to happen) -
    // checkUsage atomically increments the counter. If quota is exhausted, we
    // transition the message to "rejected" (NOT failed — rejection is deliberate).
    const usage = await checkUsage(req.userId, FEATURE_KEYS.MESSAGING_EMAILS);
    if (!usage.allowed) {
      // Re-audit F-B2 — the engine's fail-closed OUTAGE signal ("db_error")
      // used to be collapsed into quota_exhausted: the claimed row was
      // marked rejected/quota_exhausted (a LIE — nothing was consumed) and
      // the caller saw a commercial gate instead of an outage. A database
      // outage finalizes the row truthfully as failed/db_error and surfaces
      // as a service-unavailable error.
      if (usage.reason === "db_error") {
        // Re-audit M3b — CAS-guarded terminal transition (a zombie loser can
        // never overwrite the winner's terminal state).
        await db.emailMessage.updateMany({
          where: { id: messageRow.id, status: "pending" },
          data: {
            status: "failed",
            failedAt: new Date(),
            errorCode: "db_error",
            errorMessage: "Entitlement service unavailable — the send was not attempted.",
          },
        });
        throw new MessagingQuotaError(
          "db_error",
          "Entitlement service unavailable. Please retry shortly.",
        );
      }
      // Re-audit M3b — CAS-guarded terminal transition. Note this rejection is
      // RE-ATTEMPTABLE (A8a): the tryReclaimFailedRow SQL re-claims a
      // rejected row whose errorCode is quota_exhausted/rate_limited.
      await db.emailMessage.updateMany({
        where: { id: messageRow.id, status: "pending" },
        data: {
          status: "rejected",
          failedAt: new Date(),
          errorCode: usage.reason === "rate_limited" ? "rate_limited" : "quota_exhausted",
          errorMessage: "Messaging quota exhausted.",
        },
      });
      throw new MessagingQuotaError(
        usage.reason === "rate_limited" ? "rate_limited" : "quota_exhausted",
        usage.reason === "rate_limited"
          ? "Messaging rate limit exceeded."
          : "Monthly messaging quota exceeded.",
      );
    }
      // M1 — the finite unit is consumed exactly here (consumeQuota only
      // increments when allowed). Recorded for the recovery net's refund
      // decision; refundUsage's guarded decrement makes a refund safe even
      // when the consumption state later proves unknowable.
      quotaConsumed = usage.allowed;

    // ---- 10. Provider call --------------------------------------------------
    //
    // Phase 11: create an EmailDelivery row BEFORE the provider call. This row
    // is the durable record of the attempt and is updated after the provider
    // call returns. The idempotency check at step 1 already returned for replays,
    // so we are guaranteed to be on the first-time send path here — no duplicate
    // EmailDelivery row is created on replay. BLOCKER #3 requires idempotent
    // Send replay to check if a delivery already exists before calling provider
    // again — the EmailMessage idempotency check at step 1 already enforces this
    // (if an EmailMessage row exists for the idempotency key, we return BEFORE
    // reaching createDelivery, so no second provider call and no second
    // EmailDelivery row).
    //
    // sourceType="transactional" + emailMessageId correlation lets future
    // provider webhooks (when a webhook-capable provider is configured) resolve
    // the delivery row by (provider, providerMessageId). For SMTP, no webhooks.
    //
    // STRICT-RECHECK ITEM 21/22 — a re-claimed (provably-not-sent FAILED) or
    // adopted (stale pending) row re-enters this creation step on its genuine
    // re-send: acquireDelivery() REUSES + RE-ARMS the existing delivery row
    // (the DB's partial unique index allows only ONE row per
    // (userId, emailMessageId)) instead of inserting a second one.
    const delivery = await acquireDelivery({
      userId: req.userId,
      sourceType: DELIVERY_SOURCES.TRANSACTIONAL,
      emailMessageId: messageRow.messageId,
      provider: provider.name,
    });
      acquiredDeliveryId = delivery.id;

    // M-Messaging-4 (deep audit) — suppression TOCTOU recheck. The step-3.5
    // check ran BEFORE the idempotency claim, quota consumption, and delivery
    // row creation; a complaint/hard-bounce webhook that committed in that
    // window would be ignored for this send. Re-run the SAME suppression
    // gate here (inside the message's claimed single-flight — no concurrent
    // replay can slip past), shrinking the race to the provider call itself.
    {
      const recheck = await getActiveSuppressionByEmail(req.userId, toEmail);
      const recheckReason = recheck.active && recheck.reason ? recheck.reason : null;
      // Service mail: only the legal-stop deliverability reasons block.
      // Marketing mail: EVERY active reason blocks (unsubscribe included).
      const tenantBlocked =
        recheckReason !== null &&
        (mailClass === "marketing" ||
          recheckReason === SUPPRESSION_REASONS.HARD_BOUNCE ||
          recheckReason === SUPPRESSION_REASONS.COMPLAINT);
      let crossReason: string | null = null;
      if (mailClass === "marketing" && !tenantBlocked) {
        const crossRecheck = await getCrossTenantDeliverabilitySuppression(toEmail);
        if (crossRecheck) crossReason = crossRecheck;
      }
      if (tenantBlocked || crossReason) {
        // Fail closed — and do NOT leak the claimed row: the EmailMessage was
        // already created (pending), the quota unit consumed, and the delivery
        // row queued. Finalize them EXACTLY like a pre-acceptance provider
        // failure (failed row + delivery failed + quota refund) so a later
        // re-claim can't resurrect a send the suppression forbids and the
        // quota accounting stays precise. Best-effort bookkeeping — the
        // MessagingValidationError below is the outcome callers rely on.
        try {
          // Re-audit M3b — CAS-guarded terminal transition.
          const suppressedFinalized = await db.emailMessage.updateMany({
            where: { id: messageRow.id, status: "pending" },
            data: {
              status: "failed",
              failedAt: new Date(),
              errorCode: "recipient_suppressed",
              errorMessage: "Recipient is suppressed (post-claim recheck).",
            },
          });
          if (suppressedFinalized.count === 0) {
            console.error("[messaging] safe_error_code: suppressed_finalize_cas_lost", {
              messageId: messageRow.messageId,
            });
          }
        } catch (e) {
          console.error("[messaging] safe_error_code: suppressed_finalize_failed", {
            messageId: messageRow.messageId,
          });
        }
        try {
          await markDeliveryFailed(req.userId, delivery.id, "recipient_suppressed");
        } catch (e) {
          console.error("[messaging] safe_error_code: suppressed_delivery_fail_failed", {
            deliveryId: delivery.id,
          });
        }
        // RE-AUDIT round 2: delivery-scoped idempotency token — the suppressed
        // recipient can be replayed by several paths; exactly one refund.
        // Consumption happened in THIS request (default period).
        const refunded = await refundUsage(req.userId, FEATURE_KEYS.MESSAGING_EMAILS, {
          refundToken: `m1-suppressed:${delivery.id}`,
        });
        if (!refunded) {
          console.error("[messaging] safe_error_code: quota_refund_failed", {
            messageId: messageRow.messageId,
            errorCode: "recipient_suppressed",
          });
        }
        throw new MessagingValidationError(
          "recipient_suppressed",
          "This recipient is suppressed and cannot receive this email.",
        );
      }
    }

    // Phase A: Provider call (separate catch scope — BLOCKER #2).
    // Only actual provider/network errors reach this catch. Post-provider
    // DB persistence failures are handled separately below.
    //
    // Re-audit M3 — the SEND HEARTBEAT is scoped exactly to the provider
    // call: while the (possibly slow) provider call is in flight, the
    // claimed row's `updatedAt` is refreshed every
    // MESSAGE_HEARTBEAT_INTERVAL_MS so the adopt cutoff (now −
    // PENDING_TAKEOVER_MS) never overtakes a LIVE sender. Without this, a
    // provider call outliving the takeover window could have its pending
    // row stolen mid-send by another replay (a genuine double provider
    // send). The heartbeat is released no matter how the call settles —
    // success path (right after the await), provider throw (top of the
    // catch), or the catch's finalize below.
    const sendHeartbeat = startSendHeartbeat(messageRow.id);
    try {
      // STRICT-RECHECK ITEM 19 — marketing-class sends carry RFC 8058 one-click
      // List-Unsubscribe headers (exactly like broadcast dispatch).
      const marketingHeaders: Record<string, string> | undefined =
        mailClass === "marketing" && req.marketingUnsubscribeToken
          ? {
              "List-Unsubscribe": buildListUnsubscribeHeader(req.marketingUnsubscribeToken),
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            }
          : undefined;
      providerResult = await provider.send({
        to: toEmail,
        subject: rendered.subject,
        html: finalHtml,
        text: finalText,
        ...(marketingHeaders ? { headers: marketingHeaders } : {}),
      });
      // The provider call settled successfully — release the lease heartbeat
      // immediately (the post-send persistence below is fast DB work, not a
      // slow provider call; stop() is idempotent and also runs in the catch).
      sendHeartbeat.stop();
    } catch (err) {
      sendHeartbeat.stop();
      // The provider threw BEFORE any acceptance. The email was not sent.
      let errorCode = "provider_error";
      let errorMessage = "Provider delivery failed.";
      let refundQuotaUnit = false;
      if (err instanceof ProviderError) {
        errorCode = err.classification;
        errorMessage = err.classification === "configuration_error"
          ? "Email provider configuration error."
          : "Email provider delivery failed.";
        // STRICT-RECHECK ITEM 22 — provably-not-sent provider failures get the
        // dedicated re-attemptable code (bounded re-claim later) and refund
        // the consumed MESSAGING_EMAILS unit. Soft bounces (4xx) are
        // re-attemptable but NOT refunded — the recipient's server did real
        // delivery work refusing them.
        if (err.retryable === true && err.smtpBounceType !== "soft") {
          errorCode = "provider_retryable";
          refundQuotaUnit = true;
        }
      }
      // Synchronous SMTP bounce (RFC 5321 5xx/4xx reject): record a real bounce
      // event on the delivery state machine. A hard (5xx) reject drives the
      // same suppression as an async provider bounce webhook would. When the
      // event is recorded, the EmailDelivery is `bounced`/`deferred` and the
      // address is suppressed (hard) — markDeliveryFailed is skipped (it would
      // lose the CAS on the already-transitioned row).
      const smtpBounceRecorded = await recordSynchronousSmtpBounce(
        req.userId,
        delivery,
        err,
      );
      let deliveryFailEvidence: DeliveryTransitionResult | null = null;
      if (!smtpBounceRecorded.recorded) {
        // Phase 11 audit — CAS EVIDENCE (no empty catch):
        // Attempt the queued → failed transition and consume the evidence. If
        // the CAS lost (another worker/webhook advanced the state), do NOT
        // pretend the delivery was marked failed — log the canonical state. If
        // the DB write itself threw, log a safe structured error (no raw DB
        // text) and continue — the EmailMessage is still recorded as failed
        // because the provider threw, but the EmailDelivery row state is
        // observably unknown.
        try {
          deliveryFailEvidence = await markDeliveryFailed(req.userId, delivery.id, errorCode);
        } catch (dbErr) {
          // Safe structured logging — no raw DB error text, no swallow.
          console.error("[messaging] safe_error_code: delivery_mark_failed_error", {
            deliveryId: delivery.id,
            errorCode,
          });
        }
        if (deliveryFailEvidence && !deliveryFailEvidence.changed) {
          // CAS lost — another worker/webhook already advanced the delivery.
          // Do NOT overwrite. Log the canonical state for observability.
          console.error("[messaging] safe_error_code: delivery_cas_lost", {
            deliveryId: delivery.id,
            canonicalStatus: deliveryFailEvidence.currentStatus,
          });
        }
      }
      if (smtpBounceRecorded.bounceType) {
        errorCode = smtpBounceRecorded.bounceType === "hard" ? "bounce_hard" : "bounce_soft";
        errorMessage =
          smtpBounceRecorded.bounceType === "hard"
            ? "Recipient mail server permanently rejected the message (hard bounce)."
            : "Recipient mail server temporarily rejected the message (soft bounce).";
        // A server-side refusal (4xx/5xx) is a real delivery attempt — the
        // consumed quota unit is NOT refunded.
        refundQuotaUnit = false;
      }
      // Re-audit M3b — the failure-path finalize is CAS-GUARDED on status
      // =pending. The old write was UNGUARDED: a zombie worker whose provider
      // call was stolen mid-send (then heartbeats made adoption impossible,
      // but the zombie may predate the heartbeat and/or the winner may have
      // raced ahead) could flip the WINNER's terminal `sent` row to `failed`
      // — corrupting truthful state. Now a finalize that loses the CAS (the
      // row already left pending — e.g. the winner marked it `sent`) is a
      // NO-OP, and the caller gets the canonical row state instead of a
      // fabricated failure.
      const finalizeFailed = await db.emailMessage.updateMany({
        where: { id: messageRow.id, status: "pending" },
        data: { status: "failed", failedAt: new Date(), errorCode, errorMessage },
      });
      if (finalizeFailed.count === 0) {
        // CAS lost — the row was finalized by someone else (typically the
        // winner that legitimately completed the send). Return the canonical
        // state; never fabricate a failure and never refund (the winner owns
        // the accounting — same rule as recoverClaimedSend's M1-2 gate).
        const fresh = await db.emailMessage.findUnique({
          where: { id: messageRow.id },
          select: { status: true },
        });
        return {
          messageId: messageRow.messageId,
          status: (fresh?.status ?? "failed") as SendResult["status"],
          replay: true,
          created: false,
        };
      }
      // STRICT-RECHECK ITEM 22 — precise quota accounting: the attempt consumed
      // one MESSAGING_EMAILS unit at step 9; a provably-not-sent failure gives
      // it back. Best-effort: a refund failure is logged but never masks the
      // send outcome (the unit stays consumed — the safe direction). Gated on
      // winning the finalize CAS (M1-2 rule — a CAS loser never refunds).
      if (refundQuotaUnit) {
        // RE-AUDIT round 2: delivery-scoped token (the attempts-cap loop
        // cannot double-refund); consumption is THIS request (default period).
        const refunded = await refundUsage(req.userId, FEATURE_KEYS.MESSAGING_EMAILS, {
          refundToken: `m1-attempt:${delivery.id}`,
        });
        if (!refunded) {
          console.error("[messaging] safe_error_code: quota_refund_failed", {
            messageId: messageRow.messageId,
            errorCode,
          });
        }
      }
      return {
        messageId: messageRow.messageId,
        status: "failed",
        replay: false,
        created: true,
        errorCode,
        errorMessage,
      };
    }

      // M1 — the provider call scope completed WITHOUT throwing: the
      // provider returned a definitive answer, so everything after
      // this point is post-send (ambiguous-persistence territory).
      pipelineStage = "post_send";
      providerAccepted = providerResult.accepted;
    // Phase B: Post-provider DB persistence (provider ALREADY returned — may be
    // accepted OR rejected). Any DB failure here is persistence ambiguity, NOT a
    // provider failure. The provider side effect is known/possibly committed —
    // do NOT resend.
    let deliveryTransition: DeliveryTransitionResult;
    try {
      deliveryTransition = await updateDeliveryAfterProviderSend(req.userId, delivery.id, {
        accepted: providerResult.accepted,
        messageId: providerResult.messageId,
        responseClassification: providerResult.responseClassification,
      });
    } catch (deliveryPersistErr) {
      // Provider returned but DB persistence of the delivery state threw.
      // This is persistence ambiguity — mark the delivery `unknown` (CAS
      // evidence consumed). Do NOT fall through to `failed` (the provider did
      // not throw). The EmailMessage is NOT marked `sent`.
      console.error("[messaging] safe_error_code: delivery_persistence_error", {
        deliveryId: delivery.id,
      });
      let unknownEvidence: DeliveryTransitionResult | null = null;
      try {
        unknownEvidence = await markDeliveryUnknown(req.userId, delivery.id, "persistence_error");
      } catch (dbErr) {
        console.error("[messaging] safe_error_code: mark_unknown_failed", { deliveryId: delivery.id });
      }
      if (unknownEvidence && !unknownEvidence.changed) {
        // CAS lost — a webhook already advanced the delivery. Log canonical state.
        console.error("[messaging] safe_error_code: unknown_cas_lost", {
          deliveryId: delivery.id,
          canonicalStatus: unknownEvidence.currentStatus,
        });
      }
      // EmailMessage stays non-sent. Record it as failed with a safe error code
      // so the caller sees the ambiguous outcome. Do NOT mark `sent`.
      // Re-audit M3b — CAS-guarded like every other terminal transition: a
      // zombie worker must never overwrite the winner's terminal state.
      const persistenceFinalized = await db.emailMessage.updateMany({
        where: { id: messageRow.id, status: "pending" },
        data: {
          status: "failed",
          failedAt: new Date(),
          errorCode: "persistence_error",
          errorMessage: "Delivery outcome unknown — provider returned but persistence failed.",
        },
      });
      if (persistenceFinalized.count === 0) {
        const fresh = await db.emailMessage.findUnique({
          where: { id: messageRow.id },
          select: { status: true },
        });
        return {
          messageId: messageRow.messageId,
          status: (fresh?.status ?? "failed") as SendResult["status"],
          replay: true,
          created: false,
        };
      }
      return {
        messageId: messageRow.messageId,
        status: "failed",
        replay: false,
        created: true,
        errorCode: "persistence_error",
        errorMessage: "Delivery outcome unknown — provider returned but persistence failed.",
      };
    }

    // Phase 11 audit — accepted=false must NOT be persisted as sent.
    // A resolved provider promise is NOT the same as provider acceptance.
    // The provider returned a normalized rejection (accepted=false) — the
    // EmailDelivery is already `rejected` (via updateDeliveryAfterProviderSend).
    // Record EmailMessage as `rejected` to match. Do NOT enter the exception
    // path (this is a normalized rejection, not an error). No duplicate call.
    if (providerResult.accepted === false) {
      // Re-audit M3b — CAS-guarded terminal transition (never overwrite the
      // winner's terminal state), with the refund gated on winning the CAS
      // (M1-2 rule).
      const rejectedFinalized = await db.emailMessage.updateMany({
        where: { id: messageRow.id, status: "pending" },
        data: {
          status: "rejected",
          failedAt: new Date(),
          provider: providerResult.provider,
          providerMessageId: providerResult.messageId,
          errorCode: providerResult.responseClassification,
          errorMessage: "Provider rejected the message.",
        },
      });
      if (rejectedFinalized.count === 0) {
        const fresh = await db.emailMessage.findUnique({
          where: { id: messageRow.id },
          select: { status: true },
        });
        return {
          messageId: messageRow.messageId,
          status: (fresh?.status ?? "rejected") as SendResult["status"],
          replay: true,
          created: false,
        };
      }
      // STRICT-RECHECK ITEM 22 — the provider explicitly refused the message:
      // nothing was sent, so the consumed MESSAGING_EMAILS unit is refunded
      // (best-effort; a failed refund is logged, never masks the outcome).
      // RE-AUDIT round 2: delivery-scoped token — exactly-once refunds across
      // replayed requests; consumption is THIS request (default period).
      const refunded = await refundUsage(req.userId, FEATURE_KEYS.MESSAGING_EMAILS, {
        refundToken: `m1-rejected:${delivery.id}`,
      });
      if (!refunded) {
        console.error("[messaging] safe_error_code: quota_refund_failed", {
          messageId: messageRow.messageId,
          errorCode: providerResult.responseClassification,
        });
      }
      return {
        messageId: messageRow.messageId,
        status: "rejected",
        replay: false,
        created: true,
        errorCode: providerResult.responseClassification,
        errorMessage: "Provider rejected the message.",
      };
    }

    // accepted=true — provider accepted the envelope. EmailMessage → sent.
    // The EmailDelivery is already `provider_accepted` (or a webhook advanced it
    // — deliveryTransition.changed tells us which).
    if (!deliveryTransition.changed) {
      // CAS lost — a webhook already advanced the delivery past `queued`.
      // Log the canonical state. The EmailMessage can still be marked sent
      // because the provider DID accept.
      console.error("[messaging] safe_error_code: delivery_cas_lost_on_accept", {
        deliveryId: delivery.id,
        canonicalStatus: deliveryTransition.currentStatus,
      });
    }

    // Phase 11 audit — TEST-ONLY fault injection (see test-fault.ts). Fires
    // AFTER provider acceptance + EmailDelivery persistence, but BEFORE the
    // EmailMessage→sent update. Proves idempotent replay does NOT re-call the
    // provider. Structurally unreachable in production (NODE_ENV guard).
    const fault = __getDeliverabilityTestFault();
    if (fault === "post-provider-emailmessage-persist-fail") {
      throw new Error("test fault: post-provider-emailmessage-persist-fail");
    }

    // Terminal transition CAS-guarded on status=pending. On the normal path the
    // row was just created pending → the CAS always matches. On the bounded
    // takeover path this protects against a zombie original worker finishing
    // first: our CAS matches zero rows and we return the canonical state
    // instead of double-counting a send.
    const terminal = await db.emailMessage.updateMany({
      where: { id: messageRow.id, status: "pending" },
      data: {
        status: "sent",
        provider: providerResult.provider,
        providerMessageId: providerResult.messageId,
        sentAt: new Date(),
      },
    });
    if (terminal.count === 0) {
      // A zombie takeover loser — another worker already completed this row.
      const fresh = await db.emailMessage.findUnique({
        where: { id: messageRow.id },
        select: { status: true },
      });
      return {
        messageId: messageRow.messageId,
        status: (fresh?.status ?? "sent") as SendResult["status"],
        replay: true,
        created: false,
      };
    }

    // Contact timeline (best-effort telemetry).
    await recordContactEvent(req.userId, toEmail, {
      templateId: detail.id,
      templateVersion: versionRow.version,
      messageId: messageRow.messageId,
    }).catch(() => {
      // Acceptable per reliability protocol §4.1 (telemetry, not correctness).
    });

    return {
      messageId: messageRow.messageId,
      status: "sent",
      replay: false,
      created: true,
    };
  } catch (pipelineErr) {
    // Re-audit M1 — recovery net (see the opener comment above).
    if (
      pipelineErr instanceof MessagingValidationError ||
      pipelineErr instanceof MessagingQuotaError ||
      pipelineErr instanceof IdempotencyConflictError
    ) {
      throw pipelineErr; // deliberate outcome — it already finalized its own row
    }
    await recoverClaimedSend({
      userId: req.userId,
      row: messageRow,
      stage: pipelineStage,
      providerAccepted,
      providerErrorCode:
        pipelineStage === "post_send" && providerResult
          ? providerResult.responseClassification
          : null,
      quotaConsumed,
      deliveryId: acquiredDeliveryId,
    });
    throw pipelineErr;
  }
}
// ---- Helpers ---------------------------------------------------------------

/**
 * Find a template by slug for a specific user. Tenant-scoped — returns null
 * if the template belongs to another user (no existence leakage).
 *
 * deep-audit M-Messaging-7 — the SEND path consumes ONLY `current` (the
 * latest version; the explicit-historical-version path resolves through
 * getVersion separately). This previously delegated to getTemplate(), which
 * loaded EVERY version row of the template on EVERY send. Now exactly ONE
 * version row is fetched (orderBy version desc, take 1) — the send path's
 * per-send template cost no longer grows with the template's edit history.
 */
async function getTemplateBySlug(
  userId: number,
  slug: string,
): Promise<TemplateDetail | null> {
  const t = await db.transactionalTemplate.findUnique({
    where: { userId_slug: { userId, slug } },
  });
  if (!t) return null;

  // Fetch exactly the current version row (single-row query).
  let currentRow = await db.transactionalTemplateVersion.findUnique({
    where: { templateId_version: { templateId: t.id, version: t.currentVersion } },
  });
  if (!currentRow) {
    // Integrity fallback (mirrors getTemplate): if the currentVersion row is
    // somehow missing, use the newest existing version.
    currentRow = await db.transactionalTemplateVersion.findFirst({
      where: { templateId: t.id },
      orderBy: { version: "desc" },
      take: 1,
    });
  }
  if (!currentRow) return null;

  const current: TemplateVersionRow = {
    id: currentRow.id,
    templateId: currentRow.templateId,
    version: currentRow.version,
    subject: currentRow.subject,
    html: currentRow.html,
    text: currentRow.text,
    variables: Array.isArray(currentRow.variables)
      ? currentRow.variables.filter((x): x is string => typeof x === "string")
      : [],
    createdAt: currentRow.createdAt,
  };

  return {
    id: t.id,
    userId: t.userId,
    name: t.name,
    slug: t.slug,
    description: t.description,
    currentVersion: t.currentVersion,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    current,
    // The send path never reads the version history — only the current
    // version is exposed here (see the deep-audit note above).
    versions: [
      {
        version: current.version,
        createdAt: current.createdAt,
        subject: current.subject,
        variables: current.variables,
      },
    ],
  };
}

/**
 * Record a ContactEvent("email.sent") on the recipient's Contact row, if one
 * exists. Does NOT auto-create a Contact (section 21). Best-effort.
 */
async function recordContactEvent(
  userId: number,
  recipientEmail: string,
  detail: { templateId: number; templateVersion: number; messageId: string },
): Promise<void> {
  const normalized = normalizeEmail(recipientEmail);
  const contact = await db.contact.findUnique({
    where: { userId_email: { userId, email: normalized } },
    select: { id: true },
  });
  if (!contact) return; // no Contact — do NOT auto-create
  await addContactEvent(userId, contact.id, "email.sent", {
    templateId: detail.templateId,
    templateVersion: detail.templateVersion,
  }, detail.messageId);
}
