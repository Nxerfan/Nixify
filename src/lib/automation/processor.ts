/**
 * Job processor (Phase 5, sections 4, 7, 8, 10, 11, 12, 13).
 *
 * Processes one orchestration job type: "otp_verified". Executes in order:
 *   1. Check CONTACTS entitlement → if denied, skip Contact sync + event + automation
 *   2. Find-or-create Contact (idempotent, preserves existing fields)
 *   3. Write ContactEvent("otp.verified") — DB-enforced idempotent via dedupeKey unique constraint
 *   4. Check AUTOMATIONS entitlement → if denied, complete job (no send)
 *   5. Check environment safety → if dev OTP in production, complete job (no send)
 *   6. Inspect automation configuration
 *   7. If enabled + compatible, invoke Phase 4 sendTransactionalEmail
 *   8. Complete the job
 *
 * Failure semantics:
 *   - OTP verification remains successful regardless of what happens here.
 *   - Contact sync + ContactEvent are idempotent — retries don't duplicate.
 *   - Messaging idempotency (Phase 4) prevents duplicate email delivery on retry.
 *   - Transient failures (provider errors) → retry with backoff.
 *   - Permanent failures (template missing, incompatible vars) → fail job immediately.
 *   - All persisted errors are safe classifications — raw exception text NEVER stored.
 */
import { db } from "@/lib/db";
import { addContactEvent, normalizeEmail } from "@/lib/contacts";
import { sendTransactionalEmail, getEmailProviderForService, MessagingValidationError, MessagingQuotaError, IdempotencyConflictError } from "@/lib/messaging";
import { canAccess } from "@/lib/entitlements/engine";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import { mintUnsubscribeToken } from "@/lib/consent/token";
import { buildUnsubscribeUrl } from "@/lib/broadcasts/content";
import {
  getAutomationSetting,
  AUTOMATION_TYPE_OTP_VERIFIED_WELCOME,
  BUILT_IN_VARIABLES,
} from "./service";
import {
  completeJob,
  failJob,
  retryJob,
  isTransientError,
  classifyError,
  safeErrorForPersistence,
  type QueuedJob,
} from "./queue";
import { PENDING_TAKEOVER_MS } from "@/lib/messaging/service";

// ---- OtpVerified payload ---------------------------------------------------

export interface OtpVerifiedPayload {
  otpCodeId: number;
  userId: number;
  email: string;
  environment: string | null;
  purpose: string;
}

// ---- Process one job -------------------------------------------------------

export async function processOtpVerifiedJob(job: QueuedJob): Promise<void> {
  const payload = job.payload as OtpVerifiedPayload;
  const { userId, email, environment } = payload;

  try {
    // ---- 1. Check CONTACTS entitlement (non-consuming) ----
    // If Contacts access is unavailable, skip Contact sync + event + automation
    // entirely. OTP remains successful. Job completes safely.
    const contactsAccess = await canAccess(userId, FEATURE_KEYS.CONTACTS);
    if (!contactsAccess.allowed) {
      // No Contact, no ContactEvent, no welcome automation. Safe completion.
      await completeJob(job.jobId, job.lockedBy);
      return;
    }

    // ---- 2. Find-or-create Contact (idempotent, preserves existing fields) ----
    const contactResult = await findOrCreateContact(userId, email);

    // ---- 3. Write ContactEvent("otp.verified") — DB-enforced idempotent ----
    // Uses a unique dedupeKey column. P2002 means the event already exists.
    await addOtpVerifiedEventIdempotent(
      userId,
      contactResult.contact.id,
      payload.otpCodeId,
      environment,
    );

    // ---- 4. Check AUTOMATIONS entitlement at execution time (non-consuming) ----
    // A user may have enabled automation and later lost/downgraded the entitlement.
    const automationsAccess = await canAccess(userId, FEATURE_KEYS.AUTOMATIONS);
    if (!automationsAccess.allowed) {
      // No send, no MESSAGING_EMAILS consumption. Contact sync + event remain.
      await completeJob(job.jobId, job.lockedBy);
      return;
    }

    // ---- 5. Environment safety (section 1 of the fix spec) ----
    // In production, a development/test OTP must NEVER cause a real internet email.
    // environment === null (legacy/web-auth) is preserved as-is (allowed).
    if (
      process.env.NODE_ENV === "production" &&
      environment === "development"
    ) {
      // Contact sync + ContactEvent already done (permitted). No send.
      // Do NOT call sendTransactionalEmail, do NOT instantiate SmtpEmailProvider,
      // do NOT create an EmailMessage, do NOT consume MESSAGING_EMAILS.
      await completeJob(job.jobId, job.lockedBy);
      return;
    }

    // ---- 6. Inspect automation configuration ----
    const setting = await getAutomationSetting(
      userId,
      AUTOMATION_TYPE_OTP_VERIFIED_WELCOME,
    );

    // If automation is missing or disabled → job completes successfully
    // after Contact synchronization. No email sent.
    if (!setting || !setting.enabled) {
      await completeJob(job.jobId, job.lockedBy);
      return;
    }

    // If no template configured → permanent config failure.
    if (setting.templateId == null) {
      await failJob(job.jobId, "configuration_error [automation enabled but no template configured]", job.lockedBy);
      return;
    }

    // If the selected template requires variables the automation cannot
    // provide → permanent config failure (do NOT send malformed email).
    if (setting.compatible === false) {
      await failJob(
        job.jobId,
        "automation_incompatible [template requires variables the automation cannot provide]",
        job.lockedBy,
      );
      return;
    }

    // ---- 6b. H9 (deep audit): MARKETING CONSENT GATE ----
    // The welcome automation is marketing-class lifecycle mail. Contacts are
    // created with marketingStatus "unknown" — previously ANY verified OTP
    // (even a signup/login code the recipient never opted in with) triggered
    // a marketing welcome. Marketing mail now requires POSITIVE consent:
    // marketingStatus must be "subscribed" before the send.
    {
      const contact = await db.contact.findUnique({
        where: { userId_id: { userId, id: contactResult.contact.id } },
        select: { marketingStatus: true },
      });
      if (!contact || contact.marketingStatus !== "subscribed") {
        // Not positively opted in — complete the job (contact sync +
        // ContactEvent still happened) without sending marketing mail.
        await completeJob(job.jobId, job.lockedBy);
        return;
      }
    }

    // ---- 6c. H9 (deep audit): PER-CONTACT WELCOME DEDUPE ----
    // Each new OTP purpose used to enqueue another welcome (dedupe was per
    // otpCodeId). The welcome is a ONE-PER-CONTACT message: a deterministic
    // idempotency key bound to the CONTACT makes repeated-purpose triggers
    // (login → signup → reset, each verified) send at most ONE welcome.
    const welcomeDedupeKey = `automation:welcome:contact:${contactResult.contact.id}`;

    // 6c.1 — deterministic dedupe pre-check. If a welcome message row for
    // this contact ALREADY exists (sent, or a pending claim owned by another
    // in-flight attempt), this job completes WITHOUT a send. Without this,
    // a second purpose whose variables differ (e.g. the contact gained a
    // name between attempts) would hit the messaging layer's
    // same-key-different-fingerprint conflict and FAIL the job — safe (no
    // duplicate email) but noisy and untruthful. A `failed`/`rejected` row
    // deliberately falls through: the messaging layer's bounded re-claim
    // machinery owns genuine re-sends of provably-not-sent failures
    // (STRICT-RECHECK ITEM 21 — skipping a failed row here would silently
    // lose the welcome).
    //
    // Re-audit M1 — the `pending` arm is STALENESS-GATED. A pending claim
    // is only "owned by another in-flight attempt" while it is FRESH
    // (within PENDING_TAKEOVER_MS). A crash (or persistent DB failure)
    // between the messaging claim and the provider call used to leave the
    // welcome row pending forever: every job retry saw `pending`, completed
    // WITHOUT a send, the messaging layer's purpose-built stale-pending
    // adoption (bounded by MAX_SEND_ATTEMPTS) was unreachable, the consumed
    // MESSAGING_EMAILS unit leaked, and the welcome was permanently lost.
    // Now a STALE pending row falls through to sendTransactionalEmail,
    // whose single-flight adoption CAS genuinely recovers the send on the
    // SAME row identity (no duplicate welcome, bounded attempts). A capped
    // stale row (attempts >= MAX_SEND_ATTEMPTS) replays its pending state
    // and the job still completes — operator intervention, never an
    // unbounded auto-retry loop.
    {
      const { hashIdempotencyKey } = await import("@/lib/messaging/idempotency");
      const { PENDING_TAKEOVER_MS } = await import("@/lib/messaging/service");
      const existingWelcome = await db.emailMessage.findFirst({
        where: {
          userId,
          idempotencyKeyHash: hashIdempotencyKey(welcomeDedupeKey),
        },
        select: { status: true, updatedAt: true },
      });
      if (existingWelcome) {
        if (existingWelcome.status === "sent") {
          await completeJob(job.jobId, job.lockedBy);
          return;
        }
        if (
          existingWelcome.status === "pending" &&
          Date.now() - existingWelcome.updatedAt.getTime() <= PENDING_TAKEOVER_MS
        ) {
          // Fresh pending claim — an in-flight attempt owns the send.
          await completeJob(job.jobId, job.lockedBy);
          return;
        }
        // failed/rejected always fall through (ITEM 21). Stale pending now
        // falls through too — the messaging layer's adoption CAS owns the
        // recovery, single-flight and bounded.
      }
    }

    // ---- 7. Invoke Phase 4 messaging service ----
    // H9: the idempotency key is the PER-CONTACT welcome key (see 6c) —
    // repeated verified OTP purposes cannot trigger additional marketing
    // welcomes for the same contact. The key is namespaced away from any
    // user-provided key space.
    const idempotencyKey = welcomeDedupeKey;

    // Build the built-in variables. Re-audit A8b — VALUE-BASED COMPATIBILITY:
    // `name` is ALWAYS provided. The old code omitted `name` for a nameless
    // contact (variable-LIST-based compatibility), so a {{name}} template
    // permanently failed every nameless contact with
    // missing_template_variables even though the renderer's missing check is
    // KEY-presence-based — an empty string satisfies {{name}} (renders as an
    // empty value). A genuinely absent variable with no default still fails
    // (unchanged); templates requiring non-built-in variables are refused
    // earlier by the automation compatibility gate (automation_incompatible).
    const variables: Record<string, unknown> = {
      email,
      name: contactResult.contact.name ?? "",
    };

    // The welcome automation is MARKETING-class lifecycle mail:
    //   - suppressed for EVERY active suppression reason (unsubscribe
    //     included) — enforced inside sendTransactionalEmail;
    //   - always carries the system marketing footer: the operator's postal
    //     address (when configured) + a per-contact unsubscribe link.
    // The unsubscribe URL build is best-effort with a safe fallback — if the
    // app origin is not configured the send still goes out (postal footer
    // still appended) and a structured warning is logged.
    // STRICT-RECHECK ITEM 19 — the unsubscribe token is REQUIRED for a
    // marketing send (RFC 8058 one-click header + footer link): a marketing
    // email without a working unsubscribe mechanism must never be sent.
    let marketingUnsubscribeUrl: string | null = null;
    let marketingUnsubscribeToken: string | null = null;
    try {
      const token = await mintUnsubscribeToken({
        userId,
        contactId: contactResult.contact.id,
        email: contactResult.contact.email,
      });
      marketingUnsubscribeToken = token;
      marketingUnsubscribeUrl = buildUnsubscribeUrl(token);
    } catch {
      console.error("[automation] safe_error_code: unsubscribe_url_build_failed", {
        jobId: job.jobId,
      });
      await failJob(
        job.jobId,
        "validation_error [unsubscribe_url_build_failed]",
        job.lockedBy,
      );
      return;
    }

    // Reuse Phase 4's sendTransactionalEmail — it handles template/version
    // resolution, sanitization, subject safety, suppression enforcement,
    // MESSAGING_EMAILS quota, provider call, EmailMessage persistence, and
    // messaging idempotency.
    const sendResult = await sendTransactionalEmail(
      {
        userId,
        to: email,
        templateSlug: await getTemplateSlug(userId, setting.templateId),
        variables,
        idempotencyKey,
        source: "api_v1",
        environment: environment ?? undefined,
        mailClass: "marketing",
        marketingUnsubscribeUrl,
        marketingUnsubscribeToken,
      },
      getEmailProviderForService("transactional"),
    );

    // The send succeeded (fresh send, OR an idempotent replay of an ALREADY
    // SENT message), or another worker owns the in-flight row (replay of a
    // pending claim — the row, not this job, owns the outcome). Complete.
    //
    // STRICT-RECHECK ITEM 21 — a replay of a FAILED outcome must NOT complete
    // the job. Previously ANY replay (including a replay of a transiently
    // failed send) completed the job, so the welcome email was silently lost:
    // the job "retried" but the messaging layer replayed the failure and the
    // processor treated that as success. Now a failed outcome (replayed or
    // fresh) drives retry/fail below — and with the messaging re-claim
    // (bounded, single-flight), a retried job GENUINELY re-sends.
    if (
      sendResult.status === "sent" ||
      (sendResult.replay && sendResult.status === "pending")
    ) {
      // Re-audit A8c — a `replay && pending` outcome is only a safe completion
      // when the pending row is FRESH (an in-flight attempt owns it). The
      // messaging layer returns replay/pending ALSO when it tried to ADOPT a
      // stale pending row and the adoption CAS refused it (attempts cap
      // exhausted, MAX_SEND_ATTEMPTS) — the old code completed the job there,
      // so a capped stale-pending welcome was silently lost forever: the job
      // "completed" without a send and nothing ever resumed the row. Re-read
      // the row: a STALE pending row (no live sender refreshed it within the
      // takeover window) means the send cannot proceed — fail the job
      // truthfully (operator intervention, mirroring the messaging layer's
      // "cap refusal replays pending state" contract) instead of claiming
      // success. A FRESH pending row still completes (genuine in-flight).
      const replayedRow = await db.emailMessage.findFirst({
        where: { userId, messageId: sendResult.messageId },
        select: { status: true, updatedAt: true },
      });
      const stalePendingReplay =
        sendResult.replay &&
        sendResult.status === "pending" &&
        replayedRow?.status === "pending" &&
        Date.now() - replayedRow.updatedAt.getTime() > PENDING_TAKEOVER_MS;
      if (!stalePendingReplay) {
        await completeJob(job.jobId, job.lockedBy);
        return;
      }
      await failJob(
        job.jobId,
        "welcome_send_stalled [stale pending claim cannot be adopted: send attempts exhausted — operator intervention required]",
        job.lockedBy,
      );
      return;
    }

    // Send failed (fresh or replayed) — classify the error using safe
    // classifications. Re-attemptable codes → job retry (the job's own
    // maxAttempts=5 bounds this; the messaging row's attempts cap bounds the
    // actual re-sends — a job retry against an attempts-exhausted row
    // replays the failure and eventually fails the job, no infinite loop).
    const errorCode = sendResult.errorCode ?? "provider_error";
    const safeError = safeErrorForPersistence(new Error(errorCode), `messaging ${errorCode}`);

    // Permanent failures (configuration) → fail the job immediately.
    // Transient failures (provably-not-sent provider errors, soft bounces,
    // quota/rate limits) → retry with backoff.
    if (isTransientMessagingError(errorCode)) {
      await retryJob(job.jobId, safeError, job.lockedBy);
    } else {
      await failJob(job.jobId, safeError, job.lockedBy);
    }
  } catch (err) {
    // Classify the thrown error using safe classifications — NEVER persist raw text.
    const safe = safeErrorForPersistence(err, "processor");
    const transient = isTransientError(err);

    if (err instanceof MessagingValidationError) {
      // Permanent — validation failures don't retry. (Includes
      // recipient_suppressed: retrying will not lift the suppression.)
      await failJob(job.jobId, `validation_error [${err.code}]`, job.lockedBy);
    } else if (err instanceof MessagingQuotaError) {
      // Quota exhaustion is transient (resets next billing period) → retry.
      await retryJob(job.jobId, `quota_exhausted [${err.code}]`, job.lockedBy);
    } else if (err instanceof IdempotencyConflictError) {
      // Same idempotency key with different body — permanent config issue.
      await failJob(job.jobId, "configuration_error [idempotency conflict]", job.lockedBy);
    } else if (transient) {
      await retryJob(job.jobId, safe, job.lockedBy);
    } else {
      await failJob(job.jobId, safe, job.lockedBy);
    }
  }
}

// ---- Helpers ---------------------------------------------------------------

/**
 * Find or create a Contact (section 7).
 * If the Contact already exists, reuse it WITHOUT modifying any fields —
 * do NOT erase name, do NOT overwrite attributes, do NOT alter marketing
 * consent, do NOT change source.
 *
 * If absent, create a new Contact with source="otp".
 * Concurrent creation is handled via P2002 → fetch existing.
 */
async function findOrCreateContact(
  userId: number,
  email: string,
) {
  const normalized = normalizeEmail(email);
  const existing = await db.contact.findUnique({
    where: { userId_email: { userId, email: normalized } },
  });
  if (existing) {
    return {
      contact: {
        id: existing.id,
        userId: existing.userId,
        email: existing.email,
        name: existing.name,
        attributes: existing.attributes,
        source: existing.source,
        marketingStatus: existing.marketingStatus,
        marketingConsentSource: existing.marketingConsentSource,
        marketingConsentAt: existing.marketingConsentAt,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt,
      },
      created: false,
      changed: false,
    };
  }
  try {
    const created = await db.contact.create({
      data: { userId, email: normalized, source: "otp" },
    });
    return {
      contact: {
        id: created.id,
        userId: created.userId,
        email: created.email,
        name: created.name,
        attributes: created.attributes,
        source: created.source,
        marketingStatus: created.marketingStatus,
        marketingConsentSource: created.marketingConsentSource,
        marketingConsentAt: created.marketingConsentAt,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      },
      created: true,
      changed: true,
    };
  } catch (e: any) {
    if (e?.code === "P2002") {
      const race = await db.contact.findUnique({
        where: { userId_email: { userId, email: normalized } },
      });
      if (race) {
        return {
          contact: {
            id: race.id,
            userId: race.userId,
            email: race.email,
            name: race.name,
            attributes: race.attributes,
            source: race.source,
            marketingStatus: race.marketingStatus,
            marketingConsentSource: race.marketingConsentSource,
            marketingConsentAt: race.marketingConsentAt,
            createdAt: race.createdAt,
            updatedAt: race.updatedAt,
          },
          created: false,
          changed: false,
        };
      }
    }
    throw e;
  }
}

/**
 * Add ContactEvent("otp.verified") with DB-enforced idempotency (section 4 of fix spec).
 *
 * Uses the unique `dedupeKey` column. The insert is atomic — a P2002 unique
 * constraint violation means the event already exists (a stale worker or
 * replacement worker already recorded it). On P2002, treat as already-recorded
 * and continue. NO findFirst existence check before the insert.
 *
 * dedupeKey = "otp_verified:<userId>:<otpCodeId>" — deterministic per OTP verification.
 */
async function addOtpVerifiedEventIdempotent(
  userId: number,
  contactId: number,
  otpCodeId: number,
  environment: string | null,
): Promise<void> {
  const dedupeKey = `otp_verified:${userId}:${otpCodeId}`;
  try {
    // Atomic insert. If a stale/concurrent worker already inserted, P2002 fires.
    await db.contactEvent.create({
      data: {
        contactId,
        type: "otp.verified",
        detail: { environment } as any,
        requestId: `otp_verified:${otpCodeId}`,
        dedupeKey,
      },
    });
  } catch (e: any) {
    if (e?.code === "P2002") {
      // Event already recorded by a concurrent/stale worker — idempotent success.
      return;
    }
    throw e;
  }
}

/** Resolve the slug for a template by id (tenant-scoped). */
async function getTemplateSlug(userId: number, templateId: number): Promise<string> {
  const tmpl = await db.transactionalTemplate.findFirst({
    where: { id: templateId, userId },
    select: { slug: true },
  });
  if (!tmpl) throw new Error("template_not_found");
  return tmpl.slug;
}

/** Classify a messaging error code as transient or permanent. */
function isTransientMessagingError(errorCode: string): boolean {
  // STRICT-RECHECK ITEM 21/22 — provably-not-sent provider failures and soft
  // bounces are re-attemptable (the messaging layer re-claims the failed row,
  // bounded by MAX_SEND_ATTEMPTS); quota/rate limits reset over time.
  if (errorCode === "provider_retryable") return true;
  if (errorCode === "provider_error") return false; // ambiguous mid-session failure — NEVER auto-re-sent
  if (errorCode === "bounce_soft") return true;
  if (errorCode === "bounce_hard") return false;
  if (errorCode === "quota_exhausted") return true;
  if (errorCode === "rate_limited") return true;
  return false;
}
