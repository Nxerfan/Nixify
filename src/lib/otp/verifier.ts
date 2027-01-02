import { db } from "@/lib/db";
import { logger } from "@/lib/logger";
import { assertUsableSecret } from "@/lib/security/secret-strength";
import {
  generateOtpCode,
  hashOtpCode,
  decideOtp,
  OTP_LOCKOUT_MS,
  OTP_MAX_ATTEMPTS,
  OTP_TTL_MS,
  type OtpPurpose,
  type OtpDecision,
} from "@/lib/otp/generator";
import { createMailTransportForService, assertMailConfig, type MailTransport } from "@/lib/mail/transport";
import { enforceOtpSendLimits, enforceOtpVerifyLimits } from "@/lib/ratelimit";
import {
  checkAccountLock,
  countRecentFailedVerifies,
  lockAccountForBruteForce,
  logEvent,
  SECURITY_CONFIG,
} from "@/lib/security";
import { logOtpEvent } from "@/lib/analytics";
import { enqueueOtpVerifiedJob } from "@/lib/automation";
import { renderOtpEmail, purposeToEmailPurpose, type OtpEmailPurpose } from "@/lib/otp/email-renderer";
import type { Locale } from "@/lib/i18n/locales";

/**
 * OTP verification engine (doc Phase 10 / §6).
 *
 * Two entry points:
 *   - `issueOtp()`: generate a fresh code, store its HMAC, rate-limit, email it.
 *   - `consumeOtp()`: constant-time verify, increment attempts every check, and
 *     atomically mark the code consumed so it can't validate twice — even under
 *     concurrent requests (guarded `UPDATE ... WHERE consumedAt IS NULL`).
 *
 * `decideOtp()` is a pure decision function extracted for unit testing.
 */

export interface IssueOtpOptions {
  email: string;
  purpose: OtpPurpose;
  userId?: number;
  /** Inject a transport for tests (§13.5). Defaults to the app transport. */
  transport?: MailTransport;
  /** Override the display name in the email body. */
  appName?: string;
  /** True when this is a resend (logs "resent" instead of "requested"). */
  isResend?: boolean;
  /** Skip the internal enforceOtpSendLimits call — used when the caller has
   *  already checked per-email rate limits (e.g. v1 API routes). Prevents
   *  double-counting the same request against the rate limit bucket. */
  skipEmailRateLimit?: boolean;
  /** Client IP for analytics + audit. */
  ip?: string | null;
  /** Environment scoping ("development" | "production" | null).
   *  When set, the OTP row is tagged with this value so verify can enforce the
   *  test/live boundary — a `mg_test_` key cannot verify a `mg_live_` OTP and
   *  vice versa. First-party web-auth callers pass `null` explicitly (web-auth
   *  rows have environment IS NULL). v1 API callers pass "development" or
   *  "production". undefined = no filter (legacy/internal callers only). */
  environment?: string | null;
  /**
   * Phase 13 — REQUIRED locale for email rendering.
   *
   * Every production caller MUST pass an explicit locale:
   *   - First-party web auth: `resolveRequestUserLocale({ request, userId })`
   *   - v1 server-to-server API: `"en"` (Phase 13 contract — English unless
   *     an explicit recipient-locale API contract exists)
   *   - Requestless internal callers: `resolveUserLocale(userId)` or
   *     `DEFAULT_LOCALE`
   *
   * There is NO silent English fallback when locale is omitted — the type
   * system enforces that every caller passes it. This prevents the class of
   * bug where a caller (e.g. /api/v1/otp/resend) silently forgets locale and
   * falls back to English.
   */
  locale: Locale;
}

export interface IssueOtpResult {
  requestId: string;
  /** The plaintext code. Returned ONLY so the caller can hand it to the mail
   *  transport. It is never persisted, never logged by production transports. */
  code: string;
  expiresAt: Date;
}

export async function issueOtp(opts: IssueOtpOptions): Promise<IssueOtpResult> {
  const { email, purpose, userId } = opts;

  // Entitlement: check OTP email quota + rate limit (plan-gated).
  // EXEMPTION: account_deletion is never blocked by commercial OTP_EMAILS quota.
  // A user must always be able to delete their account, even if they have
  // exhausted their OTP email quota. Rate limiting and brute-force protection
  // still apply — only the commercial quota gate is skipped.
  if (userId && purpose !== "account_deletion") {
    const { checkUsage } = await import("@/lib/entitlements/engine");
    const { FEATURE_KEYS: FK } = await import("@/lib/entitlements/config");
    const usage = await checkUsage(userId, FK.OTP_EMAILS);
    if (!usage.allowed) {
      // Re-audit F-B2 — the engine's fail-closed OUTAGE signal ("db_error")
      // used to be collapsed into "quota_exceeded": during a DB outage users
      // were told their quota was exhausted (a LIE — nothing was consumed)
      // and operators saw phantom quota errors instead of an outage. A
      // database outage is a SERVICE_UNAVAILABLE, never a commercial gate.
      if (usage.reason === "db_error") {
        throw new Error("service_unavailable");
      }
      const err = new Error(
        usage.reason === "rate_limited" ? "rate_limited" : "quota_exceeded",
      );
      (err as any).retryAfter = usage.resetAt
        ? Math.ceil((usage.resetAt.getTime() - Date.now()) / 1000)
        : undefined;
      throw err;
    }
    // STRICT-RECHECK ITEM 22 — PRECISE deduct-refund: the unit is now consumed.
    // EVERY failure below that prevents the OTP email from being sent (rate
    // limit, complaint, lockout, misconfigured SMTP, render error, transport
    // throw) gives the unit back. The refund runs exactly once — on the single
    // failure path out of the gated section — and never masks the original
    // error. Rate-limit buckets are NOT refunded (failed attempts are real
    // work and must count against abuse limits — documented choice).
    try {
      return await issueOtpAfterQuota(opts);
    } catch (err) {
      await refundOtpQuotaUnit(userId);
      throw err;
    }
  }
  return issueOtpAfterQuota(opts);
}

/**
 * STRICT-RECHECK ITEM 22 — best-effort refund of the consumed OTP_EMAILS unit.
 * Never throws: a refund failure is logged (safe structured logging) and the
 * original error/result stands (the unit stays consumed — the safe direction
 * for the platform).
 */
async function refundOtpQuotaUnit(userId: number, requestId?: string): Promise<void> {
  try {
    const { refundUsage } = await import("@/lib/entitlements/engine");
    const { FEATURE_KEYS: FK } = await import("@/lib/entitlements/config");
    const refunded = await refundUsage(
      userId,
      FK.OTP_EMAILS,
      // RE-AUDIT round 2: requestId-scoped idempotency token — replayed
      // verify/failed-send paths can only ever give the unit back once. The
      // issueOtp failure path (no requestId exists yet — the id is minted
      // inside issueOtpAfterQuota) is single-fire by construction and keeps
      // the legacy un-deduped contract.
      requestId !== undefined ? { refundToken: `otp-quota:${requestId}` } : undefined,
    );
    if (!refunded) {
      console.error("[otp] safe_error_code: quota_refund_failed", {
        requestId: requestId ?? null,
      });
    }
  } catch {
    console.error("[otp] safe_error_code: quota_refund_error", {
      requestId: requestId ?? null,
    });
  }
}

/** The full issueOtp flow AFTER the quota unit was consumed (or exempted). */
async function issueOtpAfterQuota(opts: IssueOtpOptions): Promise<IssueOtpResult> {
  const { email, purpose, userId } = opts;


  // Rate limit before doing any work (skip if the caller already checked).
  // Re-audit OTP-L2 — purpose-qualified buckets (purpose fairness).
  if (!opts.skipEmailRateLimit) {
    const limit = await enforceOtpSendLimits(email, purpose);
    if (!limit.allowed) {
      const err = new Error("rate_limited");
      (err as any).retryAfter = limit.retryAfterSeconds;
      throw err;
    }
  }

  // STRICT-RECHECK ITEM 18 — a spam COMPLAINT blocks ALL mail to the
  // address, including OTP (the recipient's mailbox provider explicitly told
  // us to stop sending; ignoring that risks CAN-SPAM/anti-spam penalties).
  //
  // DOCUMENTED TRANSACTIONAL EXEMPTION: hard_bounce and unsubscribe do NOT
  // block OTP — authentication mail is critical (password resets, login) and
  // a marketing unsubscribe must never lock the user out of their account.
  // Only the complaint signal (a legal stop) is enforced here.
  //
  // M-DOTP-3 (deep audit): the old lookup was (a) skipped entirely for
  // userId-less sends (signup/login OTP — the most exposed surface), and
  // (b) tenant-scoped, so a complaint recorded by ANOTHER tenant on the
  // shared sending domain did not block OTP. The gate is now EMAIL-scoped
  // and tenant-agnostic (cross-tenant complaints count — the same rationale
  // the messaging path applies for the shared From domain).
  {
    const { getCrossTenantDeliverabilitySuppression } = await import(
      "@/lib/consent/service"
    );
    const cross = await getCrossTenantDeliverabilitySuppression(email);
    if (cross === "complaint") {
      throw new Error("recipient_complained");
    }
  }

  // Lockout: if the most recent code for this email+purpose hit max attempts
  // within the lockout window, refuse to issue a new one.
  // §Env + owner scoping: when `environment`/`userId` are set, lockout is
  // scoped to EXACTLY that environment + owner. No null fallback. A dev
  // lockout does NOT block production and vice versa. A tenant's lockout
  // does NOT block another tenant. Web-auth (undefined) matches any row.
  const lockRemaining = await lockoutRemainingMs(email, purpose, opts.environment, opts.userId);
  if (lockRemaining > 0) {
    const err = new Error("locked");
    (err as any).retryAfter = Math.ceil(lockRemaining / 1000);
    throw err;
  }

  // Validate ALL required mail config BEFORE any DB writes or code generation.
  // This ensures SMTP_HOST/PORT/USER/PASS/FROM are checked early — before
  // hashOtpCode() (which needs OTP_PEPPER) and before db.otpCode.create().
  // If any env var is missing, the error is thrown here with a clear message.
  if (!opts.transport) {
    assertMailConfig();
  }

  const code = generateOtpCode();
  const codeHash = hashOtpCode(code);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + OTP_TTL_MS);

  // Create the mail transport BEFORE persisting the OTP row.
  // Resolve the OTP service transport (service-aware). An injected test
  // transport takes precedence for deterministic testing.
  const transport = opts.transport ?? createMailTransportForService("otp");

  const created = await db.otpCode.create({
    data: {
      targetEmail: email,
      codeHash: Uint8Array.from(codeHash),
      purpose,
      attempts: 0,
      maxAttempts: OTP_MAX_ATTEMPTS,
      expiresAt,
      userId: userId ?? null,
      environment: opts.environment ?? null,
    },
  });
  const appName = sanitizeAppNameForEmail(opts.appName);

  // Phase 13: ONE canonical rendering pipeline.
  //
  // The locale is passed INTO `renderEmailForPurpose` (not used to bypass it).
  // The pipeline resolves BrandKit appName + active EmailTheme exactly as
  // before, then:
  //   - If a custom EmailTheme exists → render using that theme (user content
  //     is NOT auto-translated — it's user-generated content).
  //   - If NO custom theme → fall back to the localized system renderer
  //     (`renderOtpEmail`) which produces Persian or English copy based on
  //     the locale + purpose.
  //
  // This preserves branding/theme behavior while adding localization to the
  // system fallback copy.
  const { subject, text, html } = await renderEmailForPurpose({
    appName,
    code,
    purpose,
    expiresAt,
    email,
    userId: userId ?? null,
    locale: opts.locale,
  });

  // Log "requested" (or "resent") event — include userId for analytics scoping.
  await logOtpEvent({
    requestId: created.requestId,
    email,
    eventType: opts.isResend ? "resent" : "requested",
    status: "success",
    purpose,
    ip: opts.ip ?? null,
    userId: userId ?? null,
  });

  // M-DOTP-3 (deep audit): record this OTP send in the delivery state
  // machine (sourceType 'otp', sourceId = the OTP requestId) so OTP
  // bounces/complaints flow through the SAME provider-event + suppression
  // machinery as broadcast/transactional mail. Best-effort: an OTP must
  // still be deliverable even if delivery-row bookkeeping fails.
  let otpDelivery: { id: number; deliveryId: string } | null = null;
  if (userId) {
    // Ownerless (signup) OTP sends have no tenant row to own a delivery —
    // they stay observable via OtpEvent rows.
    try {
      const { createDelivery, DELIVERY_SOURCES } = await import(
        "@/lib/deliverability/service"
      );
      otpDelivery = await createDelivery({
        userId,
        sourceType: DELIVERY_SOURCES.OTP,
        sourceId: created.requestId,
        provider: "smtp",
      });
    } catch {
      otpDelivery = null;
    }
  }

  try {
    const sent = await transport.send({ to: email, subject, text, html });
    // Re-audit OTP-A3 — PER-RECIPIENT REJECTION IS NOT SUCCESS (M-SMTP-2 on
    // the OTP path). nodemailer resolves with per-recipient outcomes; a relay
    // that rejected our single recipient used to be persisted as
    // provider_accepted + a success OtpEvent — the caller believed the OTP
    // was delivered while it never left the relay. A resolved rejection is
    // routed through the SAME synchronous-bounce machinery as a thrown one.
    const rejectedEntry = (sent?.rejected ?? []).find(
      (r) => String(r?.recipient ?? "").trim().toLowerCase() === email,
    );
    if (rejectedEntry) {
      throw buildOtpRejectionError(rejectedEntry.response);
    }
    // Re-audit OTP-A3b — ACCEPTED-LIST VERIFY (M4 on the OTP path): success
    // requires the recipient to appear in the transport's ACCEPTED list. A
    // bare resolve (recipient in NEITHER accepted[] nor rejected[]) has an
    // UNKNOWN outcome — the old code persisted it as sent. It is now a
    // truthful failure: no bounce semantics (an unknown outcome must never
    // suppress an address), the OTP row is killed, the OtpEvent records the
    // safe classification, and the consumed quota unit is refunded by
    // issueOtp's single refund point.
    const acceptedForRecipient = (sent?.accepted ?? []).some(
      (r) => String(r ?? "").trim().toLowerCase() === email,
    );
    if (!acceptedForRecipient) {
      throw buildOtpUnverifiedSendError();
    }
    if (otpDelivery) {
      try {
        const { updateDeliveryAfterProviderSend } = await import(
          "@/lib/deliverability/service"
        );
        await updateDeliveryAfterProviderSend(
          userId as number, // narrowed: otpDelivery only exists for owned sends
          otpDelivery.id,
          {
            accepted: true,
            messageId: sent?.messageId ?? null,
            responseClassification: "accepted",
          },
        );
      } catch {
        // Bookkeeping only — the OTP WAS sent.
      }
    }
    await logOtpEvent({
      requestId: created.requestId,
      email,
      eventType: "sent",
      status: "success",
      purpose,
      ip: opts.ip ?? null,
      userId: userId ?? null,
    });
  } catch (sendErr) {
    // Re-audit OTP-A1 — SYNCHRONOUS BOUNCE MACHINERY (parity with the
    // transactional/broadcast paths). A hard 5xx reject now drives the SAME
    // suppression machinery an async provider bounce webhook would: the
    // delivery transitions queued→bounced and the address gets a hard_bounce
    // suppression (previously the OTP path called markDeliveryFailed only —
    // no bounce event, no suppression, so the OTP class never stopped
    // burning sender reputation on a dead address). Soft 4xx rejects are
    // recorded as deferrals without suppression. Configuration/transport
    // failures (no bounce semantics) keep the markDeliveryFailed fallback.
    const otpBounceType = extractOtpBounceType(sendErr);
    // The shared recordSynchronousSmtpBounce machinery derives the bounce
    // type from the error's `smtpBounceType` field (SmtpEmailProvider's
    // contract). Normalize the raw OTP transport error onto that contract
    // before delegating — without this, a hard 5xx reject recorded no bounce
    // event at all.
    if (otpBounceType && (sendErr as { smtpBounceType?: unknown }).smtpBounceType === undefined) {
      (sendErr as { smtpBounceType?: string }).smtpBounceType = otpBounceType;
    }
    if (otpDelivery) {
      try {
        const { recordSynchronousSmtpBounce, markDeliveryFailed } = await import(
          "@/lib/deliverability/service"
        );
        const bounced = await recordSynchronousSmtpBounce(
          userId as number, // narrowed: otpDelivery only exists for owned sends
          otpDelivery,
          sendErr,
        );
        if (!bounced.recorded) {
          // No bounce semantics (configuration/transport error) or the event
          // machinery failed — keep the coarse queued→failed fallback.
          await markDeliveryFailed(
            userId as number, // narrowed: otpDelivery only exists for owned sends
            otpDelivery.id,
            classifyOtpSendError(sendErr),
          );
        }
      } catch {
        // Bookkeeping only — the original transport error is rethrown below.
      }
    }
    await logOtpEvent({
      requestId: created.requestId,
      email,
      eventType: "sent",
      status: "error",
      purpose,
      ip: opts.ip ?? null,
      // Safe classification only — NEVER the raw transport error text (it can
      // contain SMTP host/greeting/response fragments and credentials-adjacent
      // data). Mirrors the SmtpEmailProvider classification contract.
      detail: otpBounceType === "hard" ? "otp_bounce_hard" : otpBounceType === "soft" ? "otp_bounce_soft" : classifyOtpSendError(sendErr),
      userId: userId ?? null,
    });
    // Re-audit OTP-A4 — the code NEVER reached the mailbox. Kill the row
    // (consumedAt) so it can never be verified by anyone who learns it; the
    // failure is already observable via the OtpEvent + delivery rows.
    try {
      await db.otpCode.update({
        where: { id: created.id },
        data: { consumedAt: new Date() },
      });
    } catch {
      // Bookkeeping only.
    }
    // The consumed OTP_EMAILS unit is refunded by issueOtp's single refund
    // point (STRICT-RECHECK ITEM 22) — no refund here to keep it exactly-once.
    throw sendErr;
  }

  return { requestId: created.requestId, code, expiresAt };
}

/**
 * Re-audit OTP-A1/A3 — derive the synchronous bounce type from a raw SMTP
 * transport error (mirrors SmtpEmailProvider's contract so the OTP path can
 * share the recordSynchronousSmtpBounce machinery): 5xx post-connection
 * envelope/message reject → "hard"; 4xx → "soft"; pre-connection/config
 * failures (EAUTH, DNS, timeouts) → null (no bounce semantics — these must
 * never suppress an address).
 */
function extractOtpBounceType(err: unknown): "hard" | "soft" | null {
  const code = (err as { code?: string } | null)?.code ?? "";
  const responseCode = (err as { responseCode?: number | string } | null)?.responseCode;
  const numeric =
    typeof responseCode === "number"
      ? responseCode
      : Number.parseInt(String(responseCode ?? ""), 10);
  const postConnection = code.startsWith("EENVELOPE") || code.startsWith("EMESSAGE") || (Number.isFinite(numeric) && numeric >= 400);
  if (!postConnection || !Number.isFinite(numeric)) return null;
  if (numeric >= 500) return "hard";
  if (numeric >= 400) return "soft";
  return null;
}

/**
 * Re-audit OTP-A3 — normalize a per-recipient relay rejection (the transport
 * RESOLVED with rejected[] containing our recipient) into the same error
 * shape a thrown 5xx reject produces, so both flow through the identical
 * bounce/suppression/finalization machinery. The raw response text is
 * attached ONLY as the bounded responseCode fragment the classifier uses;
 * it never reaches persistence (logOtpEvent stores the safe classification).
 */
function buildOtpRejectionError(response: string | undefined): Error {
  const responseCode = response ? Number.parseInt(response.slice(0, 3), 10) : NaN;
  const err = new Error("otp_recipient_rejected");
  (err as { code?: string }).code = "EENVELOPE";
  if (Number.isFinite(responseCode)) {
    (err as { responseCode?: number }).responseCode = responseCode;
  }
  return err;
}

/**
 * Re-audit OTP-A3b — a neither-list transport resolve (recipient in NEITHER
 * accepted[] nor rejected[]): the delivery outcome is UNKNOWN. No error code,
 * no responseCode — deliberately NOT a bounce (extractOtpBounceType returns
 * null so the address is never suppressed on an unknowable signal), and
 * classifyOtpSendError files it in the safe smtp_error bucket.
 */
function buildOtpUnverifiedSendError(): Error {
  const err = new Error("otp_send_unverified");
  return err;
}

/**
 * Classify an OTP send error into a SAFE, bounded detail string for the
 * OtpEvent audit trail (and admin error reports). Never returns raw error
 * text — the message may include SMTP host/greeting/response fragments.
 * Mirrors the classification buckets used by SmtpEmailProvider.
 *
 * Re-audit OTP-C1 — the free-text `/auth|credential|login/i` rule is GONE
 * (the M-SMTP-1 anti-pattern): a recipient-side 5xx "…Authentication
 * Required" was misfiled as smtp_configuration_error. Pre-connection codes
 * (EAUTH, DNS, timeouts) are the ONLY configuration bucket now; a response
 * code decides envelope vs delivery.
 */
function classifyOtpSendError(err: unknown): string {
  const code = (err as { code?: string } | null)?.code ?? "";
  const responseCode = (err as { responseCode?: number | string } | null)?.responseCode;
  const numeric =
    typeof responseCode === "number"
      ? responseCode
      : Number.parseInt(String(responseCode ?? ""), 10);
  if (
    code.startsWith("EAUTH") ||
    code === "ECONNTIMEOUT" ||
    code === "ENOTFOUND" ||
    code === "ECONNREFUSED"
  ) {
    return "smtp_configuration_error";
  }
  if (Number.isFinite(numeric) && numeric >= 500) {
    return "smtp_envelope_error";
  }
  if (code.startsWith("EENVELOPE") || code.startsWith("EMESSAGE") || code.startsWith("EDNS")) {
    return "smtp_envelope_error";
  }
  return "smtp_delivery_error";
}

export interface ConsumeOtpOptions {
  email: string;
  code: string;
  purpose: OtpPurpose;
  /** Inject for tests. */
  pepperOverride?: string;
  /** Client IP for analytics + audit. */
  ip?: string | null;
  /**
   * Environment scoping. Semantics:
   *   undefined → no environment filter (legacy/internal callers only)
   *   "development" → exact match
   *   "production" → exact match
   *   null → exact match on NULL (web-auth rows)
   */
  environment?: string | null;
  /**
   * Owner scoping. When defined, ONLY OTP rows whose userId EXACTLY matches
   * are eligible. undefined = no owner filter (legacy only).
   */
  userId?: number | null;
  /**
   * Explicit call context. Determines whether first-party account-security
   * mechanisms (checkAccountLock, countRecentFailedVerifies,
   * lockAccountForBruteForce) apply.
   *   "web_auth" → account-lock mechanisms apply
   *   "v1_api" → account-lock mechanisms do NOT apply
   *   undefined → treated as "web_auth" for backward compatibility
   */
  context?: "web_auth" | "v1_api";
}

export interface ConsumeOtpResult {
  ok: boolean;
  decision: OtpDecision;
  userId?: number;
  /** Seconds to wait before retrying, when rate-limited/locked. */
  retryAfterSeconds?: number;
  /**
   * The `requestId` (OTP correlation ID) of the exact OTP row that was
   * evaluated/consumed. This is the SAME row used for the decision — NOT a
   * separate lookup. Returns `undefined` when no OTP row was found
   * (`decision === "not_found"` with no row) or when the decision was made
   * before any OTP row was loaded (e.g. account lock).
   *
   * Route handlers MUST use this value for `otp_request_id` in the response
   * and for webhook correlation — NEVER a second independent DB lookup.
   */
  requestId?: string;
}

export async function consumeOtp(
  opts: ConsumeOtpOptions,
): Promise<ConsumeOtpResult> {
  const { email, code, purpose } = opts;
  const pepper = opts.pepperOverride ?? getPepper();

  // Distinguish v1 API-key flow from first-party web-auth flow.
  // When userId is supplied (v1 API context), first-party account-security
  // mechanisms (checkAccountLock, countRecentFailedVerifies,
  // lockAccountForBruteForce) are NOT applied to the recipient email.
  // A customer's API key must never cause a Nixify dashboard User account
  // to become locked — the recipient email may belong to a Nixify user.
  // The OTP row's own attempts/maxAttempts + lockoutRemainingMs provides
  // tenant-scoped brute-force protection for v1 flows.
  const isApiContext = (opts.context ?? "web_auth") === "v1_api";

  // §9 — temporary account lock: only for web-auth flow.
  // v1 API flow does NOT check/lock the recipient's Nixify User account.
  if (!isApiContext) {
    const lock = await checkAccountLock(email);
    if (lock.locked) {
      const retryAfter = lock.until
        ? Math.ceil((lock.until.getTime() - Date.now()) / 1000)
        : undefined;
      return { ok: false, decision: "locked", retryAfterSeconds: retryAfter };
    }
  }

  // Rate limit verify attempts — per-email recipient protection policy.
  // This is global across tenants (documented behavior). It does NOT
  // cause a Nixify User account lock — it only rate-limits the verify
  // endpoint for that email.
  const limit = await enforceOtpVerifyLimits(email);
  if (!limit.allowed) {
    return {
      ok: false,
      decision: "not_found",
      retryAfterSeconds: limit.retryAfterSeconds,
    };
  }

  // Fetch the latest unconsumed code for this email+purpose.
  // Strict scoping for v1 API-key context:
  //   • environment: when set, ONLY rows whose environment EXACTLY matches
  //     are eligible. No null fallback — legacy web-auth rows (environment
  //     IS NULL) are never eligible for API-key-scoped verification.
  //   • userId: when set, ONLY rows whose userId EXACTLY matches are
  //     eligible. No null fallback — legacy null-owner rows are never
  //     eligible. This prevents one tenant's API key from evaluating,
  //     incrementing attempts on, consuming, or mutating another tenant's
  //     OTP row.
  // Web-auth flows (environment/userId undefined) match any row for backward
  // compatibility.
  const where: Record<string, unknown> = { targetEmail: email, purpose };
  if (opts.environment !== undefined) {
    where.environment = opts.environment;
  }
  if (opts.userId !== undefined) {
    where.userId = opts.userId;
  }
  const latest = await db.otpCode.findFirst({
    where,
    orderBy: { createdAt: "desc" },
  });

  const now = new Date();
  const decision = decideOtp(latest, code, pepper, now);

  if (
    decision === "not_found" ||
    decision === "already_used" ||
    decision === "expired"
  ) {
    // No state change needed (no matching live code / already dead).
    if (decision === "expired" && latest) {
      await logOtpEvent({
        requestId: latest.requestId,
        email,
        eventType: "expired",
        status: "error",
        purpose,
        ip: opts.ip ?? null,
        detail: "Code expired before verification",
        userId: latest.userId ?? null,
      });
    }
    return { ok: false, decision, requestId: latest?.requestId };
  }

  if (decision === "locked") {
    const retryAfter = await lockoutRemainingMs(email, purpose, opts.environment, opts.userId);
    return {
      ok: false,
      decision: "locked",
      retryAfterSeconds: Math.ceil(retryAfter / 1000),
      requestId: latest?.requestId,
    };
  }

  // `mismatch` or `valid`: increment attempts (§6 — increment on every check).
  await db.otpCode.update({
    where: { id: latest!.id },
    data: { attempts: { increment: 1 } },
  });

  if (decision === "mismatch") {
    // Log the failed attempt.
    await logOtpEvent({
      requestId: latest!.requestId,
      email,
      eventType: "failed",
      status: "error",
      purpose,
      ip: opts.ip ?? null,
      detail: "Incorrect code entered",
      userId: latest!.userId ?? null,
    });
    // Re-check lockout after the increment so the client gets a clear signal.
    const refreshed = await db.otpCode.findUnique({
      where: { id: latest!.id },
    });
    if (refreshed && refreshed.attempts >= refreshed.maxAttempts) {
      return {
        ok: false,
        decision: "locked",
        retryAfterSeconds: Math.ceil(OTP_LOCKOUT_MS / 1000),
        requestId: latest!.requestId,
      };
    }
    // ---- Brute-force protection (§8) + temporary account lock (§9) ----
    // ONLY for web-auth flow. v1 API-key flow does NOT lock the recipient's
    // Nixify User account — the OTP row's own maxAttempts/lockout provides
    // tenant-scoped brute-force protection.
    if (!isApiContext) {
      const totalFails = await countRecentFailedVerifies(email, opts.userId, opts.environment);
      if (totalFails >= SECURITY_CONFIG.BRUTE_FORCE_MAX_FAILS) {
        await lockAccountForBruteForce(email);
        return {
          ok: false,
          decision: "locked",
          retryAfterSeconds: Math.ceil(SECURITY_CONFIG.ACCOUNT_LOCK_MS / 1000),
          requestId: latest!.requestId,
        };
      }
    }
    return { ok: false, decision: "mismatch", requestId: latest!.requestId };
  }

  // decision === "valid": atomically mark consumed ONLY if still unconsumed.
  const consumed = await db.otpCode.updateMany({
    where: { id: latest!.id, consumedAt: null },
    data: { consumedAt: now },
  });

  if (consumed.count === 0) {
    return { ok: false, decision: "already_used", requestId: latest!.requestId };
  }

  // Log successful verification with duration (issue→verify latency).
  const durationMs = latest!.createdAt
    ? now.getTime() - latest!.createdAt.getTime()
    : null;
  await logOtpEvent({
    requestId: latest!.requestId,
    email,
    eventType: "verified",
    status: "success",
    purpose,
    ip: opts.ip ?? null,
    durationMs,
    userId: latest!.userId ?? null,
  });

  // ---- Phase 5 hook: enqueue otp_verified orchestration job ----
  // Fire-and-forget. OTP verification success MUST NOT depend on this.
  // The enqueue is idempotent (dedupeKey = otp_verified:<otpCodeId>).
  // Contact sync, ContactEvent, and automation send happen asynchronously
  // in the job processor — never inside the OTP verification transaction.
  // Skip orchestration for account_deletion purpose — it must NOT trigger
  // the normal otp_verified automation/contact-sync/welcome-email flow.
  if (latest!.userId && purpose !== "account_deletion") {
    try {
      await enqueueOtpVerifiedJob({
        otpCodeId: latest!.id,
        userId: latest!.userId,
        email,
        environment: opts.environment ?? null,
        purpose,
      });
    } catch {
      // Fire-and-forget — OTP success is unaffected by downstream failures.
    }
  }

  return { ok: true, decision: "valid", userId: latest!.userId ?? undefined, requestId: latest!.requestId };
}

/**
 * Milliseconds remaining in the lockout window for the latest code of this
 * email+purpose. Returns 0 if not locked.
 *
 * §Env + owner scoping: when `environment`/`userId` are provided, the lockout
 * query is scoped to EXACTLY that environment + owner. No null fallback for
 * either. This prevents a development OTP lockout from blocking production
 * issuance/verification and vice versa, and prevents one tenant's lockout
 * from blocking another tenant. When `environment`/`userId` are undefined
 * (web-auth flow), the query matches any row — backward compatible.
 *
 * Tenant + environment isolation (v1 API context): when `userId` is provided,
 * the lockout query is scoped to EXACTLY that owner + environment. No null
 * fallback for either. A tenant's lockout state cannot block or alter
 * another tenant's send/verify behavior.
 */
export async function lockoutRemainingMs(
  email: string,
  purpose: OtpPurpose,
  environment?: string | null,
  userId?: number | null,
): Promise<number> {
  const where: Record<string, unknown> = { targetEmail: email, purpose };
  if (environment !== undefined) {
    where.environment = environment;
  }
  if (userId !== undefined) {
    where.userId = userId;
  }
  const latest = await db.otpCode.findFirst({
    where,
    orderBy: { createdAt: "desc" },
  });
  if (!latest) return 0;
  if (latest.attempts < latest.maxAttempts) return 0;
  if (latest.consumedAt) return 0; // a consumed (used) code is not a lockout
  const lockUntil = new Date(latest.createdAt.getTime() + OTP_LOCKOUT_MS);
  const remaining = lockUntil.getTime() - Date.now();
  return remaining > 0 ? remaining : 0;
}

/**
 * Fail-closed on insecure values (canonical `assertUsableSecret`) — mirrors
 * `getPepper()` in generator.ts. The error message NEVER includes the value.
 */
function getPepper(): string {
  return assertUsableSecret("OTP_PEPPER", process.env.OTP_PEPPER);
}

// ---- Email rendering ------------------------------------------------------
//
// The email is the single biggest deliverability lever we control from the
// application. This renderer produces:
//   - A clean subject WITHOUT the code (industry norm; avoids spammy
//     "...is 123456" subject patterns and keeps the code off lock-screen
//     previews).
//   - A complete plain-text body (some filters penalize HTML-only mail).
//   - A professional, table-based HTML layout with inline CSS (email-client
//     compatible), a branded header, a prominent code box, and a footer with
//     the "why you received this" + "not you? ignore" notes.
//
// See docs/EMAIL-DELIVERABILITY.md for the full strategy.

/**
 * H12 (deep audit) — sanitize the BrandKit/app-name string AT THE RENDER
 * BOUNDARY. The brand-kit API validates control characters at the SAVE
 * boundary, but the DB may still hold legacy rows written before that
 * validation (or rows written by other paths), and internal callers may pass
 * non-string values. The appName is interpolated into the EMAIL SUBJECT
 * (`${appName}: ${heading}`) and the body — a legacy value containing CR/LF
 * or other control characters must never reach the transport, regardless of
 * what the save boundary does (defense in depth, fail closed to the system
 * name).
 */
export function sanitizeAppNameForEmail(value: unknown): string {
  const fallback = process.env.APP_NAME ?? "Nixify";
  if (typeof value !== "string") return fallback;
  // Strip ALL control characters (CR/LF/TAB/NUL…), collapse whitespace, bound.
  const stripped = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return fallback;
  return stripped.slice(0, 100);
}

function renderDefaultOtpEmail(opts: {
  appName: string;
  code: string;
  purpose: OtpPurpose;
  expiresAt: Date;
  email: string;
}): { subject: string; text: string; html: string } {
  const { appName, code, purpose, expiresAt, email } = opts;

  const actionLabel =
    purpose === "signup"
      ? "verify your email address"
      : purpose === "reset"
        ? "reset your password"
        : "sign in to your account";

  const heading =
    purpose === "signup"
      ? "Verify your email"
      : purpose === "reset"
        ? "Reset your password"
        : "Sign-in code";

  // Clean subject — no code in the subject line.
  const subject = `${appName}: ${heading}`;

  // ---- Plain text (complete, with footer) ----
  const expiresFriendly = formatExpiry(expiresAt);
  const text = [
    `${appName}`,
    "",
    `${heading}`,
    "",
    `Use this 6-digit code to ${actionLabel}:`,
    "",
    `    ${code}`,
    "",
    `This code expires in 10 minutes (${expiresFriendly}).`,
    "",
    `If you didn't request this code, you can safely ignore this email —`,
    `no one has logged in to your account.`,
    "",
    `This message was sent to ${email} because someone entered this address`,
    `on ${appName}.`,
  ].join("\n");

  // ---- HTML (professional, email-client compatible) ----
  const html = renderOtpHtml({
    appName,
    heading,
    actionLabel,
    code,
    expiresFriendly,
    email,
  });

  return { subject, text, html };
}

/** Format the expiry as a friendly, timezone-aware-ish string. */
function formatExpiry(expiresAt: Date): string {
  try {
    return expiresAt.toUTCString();
  } catch {
    return expiresAt.toISOString();
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderOtpHtml(opts: {
  appName: string;
  heading: string;
  actionLabel: string;
  code: string;
  expiresFriendly: string;
  email: string;
}): string {
  const { appName, heading, actionLabel, code, expiresFriendly, email } = opts;
  const codeHtml = escapeHtml(code);
  const appNameHtml = escapeHtml(appName);
  const headingHtml = escapeHtml(heading);
  const emailHtml = escapeHtml(email);

  // Table-based layout (email clients still need tables for reliable layout).
  // All CSS is inline (many clients strip <style> blocks).
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><meta name="x-app" content="${appNameHtml}"/><title>${headingHtml}</title></head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f1f5f9;padding:24px 0;">
<tr><td align="center">
<table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;background-color:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,0.06);">
<tr><td style="background-color:#059669;padding:20px 28px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="font-size:18px;font-weight:700;color:#ffffff;letter-spacing:0.3px;">${appNameHtml}</td>
<td align="right" style="font-size:12px;color:#d1fae5;">Secure verification</td>
</tr></table>
</td></tr>
<tr><td style="padding:32px 28px 8px 28px;">
<h1 style="margin:0 0 8px 0;font-size:22px;font-weight:700;color:#0f172a;">${headingHtml}</h1>
<p style="margin:0 0 24px 0;font-size:15px;line-height:1.6;color:#475569;">Use the code below to ${escapeHtml(actionLabel)}. It expires in 10 minutes.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px 0;">
<tr><td style="background-color:#f8fafc;border:1px dashed #cbd5e1;border-radius:12px;padding:20px;text-align:center;">
<span style="font-size:34px;font-weight:700;letter-spacing:10px;color:#059669;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;">${codeHtml}</span>
</td></tr>
</table>
<p style="margin:0 0 6px 0;font-size:13px;color:#64748b;">Expires: ${escapeHtml(expiresFriendly)}</p>
</td></tr>
<tr><td style="padding:0 28px 28px 28px;">
<p style="margin:0;font-size:14px;line-height:1.6;color:#475569;">If you didn't request this code, you can safely ignore this email. No one has logged in to your account.</p>
</td></tr>
<tr><td style="padding:18px 28px;background-color:#f8fafc;border-top:1px solid #e2e8f0;">
<p style="margin:0 0 4px 0;font-size:12px;color:#64748b;line-height:1.5;">This message was sent to <strong>${emailHtml}</strong> because someone entered this address on ${appNameHtml}.</p>
<p style="margin:0;font-size:12px;color:#94a3b8;line-height:1.5;">Add this address to your contacts to keep future codes out of spam.</p>
</td></tr>
</table>
<p style="margin:16px 0 0 0;font-size:11px;color:#94a3b8;text-align:center;">&copy; ${new Date().getFullYear()} ${appNameHtml}. All rights reserved.</p>
</td></tr>
</table>
</body>
</html>`;
}

// ---- Email Customization integration --------------------------------------
/**
 * Resolve the active theme for the given purpose and render the email. If no
 * custom theme is active, falls back to the default `renderOtpEmail`.
 *
 * This is the bridge between the Email Customization System and the OTP engine.
 * The theme lookup is best-effort — if it fails, the default renderer runs.
 */
async function renderEmailForPurpose(opts: {
  appName: string;
  code: string;
  purpose: string;
  expiresAt: Date;
  email: string;
  userId?: number | null;
  /** Phase 13: locale for the system fallback renderer. Required. */
  locale: Locale;
}): Promise<{ subject: string; text: string; html: string }> {
  // ---- 1. Resolve effective appName based on the user's ENTITLEMENT ----
  // H12 (deep audit): the gate is the CANONICAL BRAND_KIT entitlement — the
  // SAME key the brand-kit SAVE route enforces via canAccess — never the raw
  // User.plan string. Reading the plan string directly let the render gate
  // and the entitlement config drift apart (a plan-string change or a legacy
  // row would leak tenant branding to plans that must not have it — the
  // "FREE bypass"). canAccess is the single source of truth and fails
  // CLOSED (system name) when the entitlement layer is unavailable.
  let effectiveAppName = sanitizeAppNameForEmail(opts.appName);
  if (opts.userId) {
    try {
      const { canAccess } = await import("@/lib/entitlements/engine");
      const { FEATURE_KEYS: FK } = await import("@/lib/entitlements/config");
      const branding = await canAccess(opts.userId, FK.BRAND_KIT);
      if (branding.allowed) {
        const { db } = await import("@/lib/db");
        const brandKit = await db.brandKit.findUnique({
          where: { userId: opts.userId },
        });
        if (brandKit?.appName && brandKit.appName.trim() !== "") {
          effectiveAppName = sanitizeAppNameForEmail(brandKit.appName);
        }
      }
    } catch {
      // best-effort: keep the (already sanitized) passed/system appName
    }
  }

  // ============================================================================
  // DESTRUCTIVE-ACTION SAFETY: account_deletion MUST NEVER be rendered through
  // the generic user/system EmailTheme pipeline.
  //
  // The generic theme renderer resolves an English heading via a switch that
  // only knows signup/reset/everything-else→"Sign-in code" — so a custom
  // `all`-purpose theme (or a matching `account_deletion`-purpose theme)
  // would produce a subject like "Nixify: Sign-in code" and bypass the
  // canonical localized account-deletion copy entirely. That is unacceptable
  // for a destructive account action — the recipient must always see an
  // unmistakable ACCOUNT DELETION verification email in their resolved locale.
  //
  // We therefore short-circuit `account_deletion` to the canonical localized
  // renderer (`renderOtpEmail`) using the resolved appName for branding.
  // Existing signup/login/reset theme behavior is unchanged.
  // ============================================================================
  if (opts.purpose === "account_deletion") {
    const emailPurpose = purposeToEmailPurpose(opts.purpose as OtpPurpose);
    return renderOtpEmail({
      locale: opts.locale,
      purpose: emailPurpose,
      code: opts.code,
      expiresInMinutes: Math.round(OTP_TTL_MS / 60000),
      appName: effectiveAppName,
      email: opts.email,
    });
  }

  // Subject is resolved AFTER the theme lookup — if no custom theme,
  // the localized renderer provides the subject. If a custom theme exists,
  // we use the theme's subject (from the English heading — themes are
  // user-generated content and are NOT auto-translated).
  let subject = "";

  // Phase 13 audit: SEPARATE theme lookup (best-effort) from theme rendering.
  //
  // If the theme LOOKUP fails (DB unavailable, query error), we fall through
  // to the localized system fallback — this is the existing intended contract.
  //
  // RE-AUDIT CORRECTION (availability fail-safe): previously, once a theme was
  // SELECTED, any rendering failure (bad JSON config, schema-invalid config,
  // renderer throw) PROPAGATED and rejected issueOtp() — a corrupt or
  // schema-invalid stored theme bricked OTP delivery for that purpose (the
  // OTP was never sent; the user was locked out even though the rate-limit
  // quota unit was refunded). OTP mail is critical transactional delivery:
  // a selected theme that fails to parse/render is now treated as
  // THEME-UNAVAILABLE — the failure is logged (bounded, no raw config/error
  // dump) and the send proceeds through the canonical localized system
  // renderer below. The OTP must still be delivered.

  let theme: { config: string } | null = null;

  // ---- Theme LOOKUP (best-effort — failure falls through to fallback) ----
  try {
    const { db } = await import("@/lib/db");
    const ownerFilter = opts.userId
      ? { OR: [{ userId: opts.userId }, { userId: null }] }
      : { userId: null };

    theme = await db.emailTheme.findFirst({
      where: {
        isActive: true,
        purpose: opts.purpose,
        ...ownerFilter,
      },
      orderBy: [{ userId: "desc" }, { createdAt: "desc" }],
    });

    if (!theme) {
      // Fall back to user's (or system's) "all" theme.
      theme = await db.emailTheme.findFirst({
        where: {
          isActive: true,
          purpose: "all",
          ...ownerFilter,
        },
        orderBy: [{ userId: "desc" }, { createdAt: "desc" }],
      });
    }
  } catch {
    // Lookup failure (DB unavailable) — fall through to system fallback.
    // This is the existing best-effort contract for theme availability.
    theme = null;
  }

  // ---- Theme RENDERING (fail-safe: parse/render failure → system renderer) ----
  if (theme) {
    // A theme was SELECTED. JSON.parse + strict schema parse + render are all
    // guarded: ANY failure logs a bounded warning and falls through to the
    // localized system renderer — availability beats theme fidelity here.
    try {
      const { renderThemeHtml, renderThemeText } =
        await import("@/lib/email-themes/renderer");
      const { parseThemeConfig } = await import("@/lib/email-themes/schema");
      // Strict schema gate at render time: legacy/invalid stored configs are
      // treated as theme-unavailable (see parseThemeConfig contract).
      const config = parseThemeConfig(JSON.parse(theme.config));
      const html = renderThemeHtml(config, {
        code: opts.code,
        email: opts.email,
        expiresAt: opts.expiresAt,
        appName: effectiveAppName,
        mode: "auto",
      });
      const text = renderThemeText(config, {
        code: opts.code,
        email: opts.email,
        expiresAt: opts.expiresAt,
        appName: effectiveAppName,
      });
      const heading =
        opts.purpose === "signup"
          ? "Verify your email"
          : opts.purpose === "reset"
            ? "Reset your password"
            : "Sign-in code";
      return { subject: `${effectiveAppName}: ${heading}`, text, html };
    } catch (renderErr) {
      // Bounded warn (logger redacts/serializes the error safely) — then the
      // system renderer below delivers the OTP. NO propagation, NO rejection.
      logger.warn("otp_theme_render_failed", {
        purpose: opts.purpose,
        userId: opts.userId ?? null,
        error: renderErr,
      });
      // fall through — the OTP must still be delivered
    }
  }

  // No custom theme → use the localized system renderer.
  // The locale controls the language (en/fa) of the system fallback copy.
  // The effectiveAppName (from BrandKit or system default) is passed through.
  const emailPurpose = purposeToEmailPurpose(opts.purpose as OtpPurpose);
  const fallback = renderOtpEmail({
    locale: opts.locale,
    purpose: emailPurpose,
    code: opts.code,
    expiresInMinutes: Math.round(OTP_TTL_MS / 60000),
    appName: effectiveAppName,
    email: opts.email,
  });
  return fallback;
}
