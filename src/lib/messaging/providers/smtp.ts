/**
 * SMTP provider adapter (Phase 4, sections 10-11 — extended in Phase 11).
 *
 * Adapts the existing OTP `MailTransport` to the messaging `EmailProvider`
 * interface. The OTP mail path is untouched — this adapter simply calls the
 * same transport from the messaging side. When `createMailTransport()` returns
 * a `GmailSmtpTransport` (production) or `ConsoleMailTransport` (dev), this
 * adapter delegates to it.
 *
 * Classifies raw nodemailer errors into safe buckets:
 *   - connection/auth errors → configuration_error
 *   - everything else → provider_error
 *
 * Never exposes raw SMTP error text upward — the message is replaced with a
 * safe generic string and only the classification is persisted.
 *
 * ---- Phase 11 — Provider v2 implementation --------------------------------
 *
 * Declares capabilities:
 *   - providerMessageId: true   (nodemailer returns a messageId)
 *   - customHeaders: true        (per-recipient List-Unsubscribe, etc.)
 *   - deliveryWebhooks: false   (SMTP has no upstream feedback loop)
 *   - bounceEvents: false       (no bounce webhook path for SMTP)
 *   - complaintEvents: false     (no FBL webhook path for SMTP)
 *
 * Because `deliveryWebhooks` is false, EmailDelivery rows created via the SMTP
 * path stay in `provider_accepted` after a successful send — there is no
 * webhook to advance them to `delivered` / `bounced` / `complained`. This is
 * documented behavior, not a bug.
 */
import { createMailTransportForService, type MailTransport } from "@/lib/mail/transport";
import type { EmailService } from "./service-types";
import {
  type EmailProvider,
  type ProviderCapabilities,
  type ProviderSendInput,
  type ProviderSendResult,
  type ProviderResponseClassification,
  ProviderError,
} from "./provider";

const SMTP_CAPABILITIES: ProviderCapabilities = {
  providerMessageId: true,
  customHeaders: true,
  deliveryWebhooks: false,
  bounceEvents: false,
  complaintEvents: false,
};

export class SmtpEmailProvider implements EmailProvider {
  readonly name = "smtp";
  readonly capabilities = SMTP_CAPABILITIES;

  /**
   * @param transportOrService Optional injected MailTransport (for tests) OR
   *                  an EmailService string. When a MailTransport is passed,
   *                  it is used directly (test injection). When an EmailService
   *                  is passed (or omitted), the service-aware transport for
   *                  that service is resolved. This preserves backward
   *                  compatibility with existing callers that inject a transport
   *                  for testing while ensuring the factory propagates the
   *                  correct service.
   */
  constructor(
    transportOrService?: MailTransport | EmailService,
  ) {
    if (transportOrService && typeof transportOrService === "object" && "send" in transportOrService) {
      // Injected transport (test path) — use directly.
      this.transport = transportOrService as MailTransport;
    } else {
      // Resolve service-aware transport. Default to "transactional" for
      // backward-compatible construction without arguments.
      const service = (transportOrService as EmailService) ?? "transactional";
      this.transport = createMailTransportForService(service);
    }
  }

  private readonly transport: MailTransport;

  async send(input: ProviderSendInput): Promise<ProviderSendResult> {
    try {
      const result = await this.transport.send({
        to: input.to,
        subject: input.subject,
        // Phase 4 section 17: null text becomes "" — no HTML-to-text system.
        text: input.text ?? "",
        html: input.html,
        // Pass through custom headers (e.g. per-recipient List-Unsubscribe
        // for marketing broadcasts). Default transport headers are merged.
        headers: input.headers,
      });
      // M-SMTP-2 (deep audit): nodemailer can RESOLVE with per-recipient
      // rejections (info.rejected / rejectedErrors — pooled sessions and
      // some relays accept the envelope then reject individual RCPT TOs).
      // A resolve is NOT full success: if OUR recipient was rejected, this
      // is a real per-recipient failure — classify it through the SAME
      // bounce machinery as a thrown reject so the delivery state machine
      // and suppression apply. The raw response text is NEVER leaked
      // verbatim into API responses.
      //
      // Re-audit M4 — ACCEPTED-LIST VERIFY: acceptance requires the
      // recipient to appear in the provider's ACCEPTED list. The old check
      // decided success from the `rejected[]` array ONLY, so a bare resolve
      // (the recipient in NEITHER array — older nodemailer shapes, or a
      // relay that answers 250-only on the envelope and stays silent about
      // per-recipient outcomes) was persisted accepted/sent with ZERO
      // evidence the relay ever queued the message. A recipient in neither
      // list has an UNKNOWN outcome — classified as a truthful non-success
      // (provider_error, ambiguous semantics: no bounce type — the address
      // must NOT be suppressed on an unknowable signal — and never
      // retryable: re-sending when the first attempt may have been queued
      // risks a duplicate).
      const normalizedTo = input.to.trim().toLowerCase();
      const rejectedForRecipient = (result.rejected ?? []).find(
        (r) => r.recipient === normalizedTo,
      );
      if (rejectedForRecipient) {
        const responseText = rejectedForRecipient.response ?? "";
        const codeMatch = /\b([45]\d\d)\b/.exec(responseText);
        const responseCode = codeMatch ? Number(codeMatch[1]) : undefined;
        const err = new ProviderError(
          "provider_error",
          `Recipient rejected by relay: ${responseText.slice(0, 120) || "no reason given"}`,
        ) as ProviderError & { code?: string; responseCode?: number };
        // Envelope-stage rejection with a 5xx/4xx response code.
        err.code = "EENVELOPE";
        if (responseCode !== undefined) err.responseCode = responseCode;
        throw err;
      }
      const acceptedForRecipient = (result.accepted ?? []).some(
        (r) => r === normalizedTo,
      );
      if (!acceptedForRecipient) {
        // Re-audit M4 — neither-list resolve: the provider gave NO verdict
        // for this recipient. NOT counted as accepted/sent.
        throw new ProviderError(
          "provider_error",
          "Provider did not confirm acceptance for the recipient.",
          // no smtpBounceType — an unknown outcome is never a bounce
          undefined,
          false, // NOT retryable — the attempt may have been queued upstream
        );
      }
      return {
        provider: "smtp",
        messageId: result.messageId ?? null,
        accepted: true,
        responseClassification: "accepted" as ProviderResponseClassification,
      };
    } catch (err) {
      // Classify the error WITHOUT leaking the raw message. Nodemailer error
      // codes starting with EAUTHE/EAUTH/ECONNTIMEOUT/ENOTFOUND indicate
      // configuration problems; everything else is a provider error.
      //
      // Synchronous SMTP rejection (RFC 5321): nodemailer rejects the send
      // at RCPT/DATA time with `responseCode` 5xx (permanent) or 4xx
      // (transient). We carry the coarse hard/soft bucket on the classified
      // error so the delivery pipeline can record a real bounce event — a 5xx
      // hard reject suppresses the address just like an async provider
      // bounce webhook would. Config errors (auth/connection) get no bounce
      // classification (the message never reached the rejection stage).
      //
      // STRICT-RECHECK ITEMS 20 + 22 (amended by Re-audit M5a) — RETRYABLE =
      // provably not sent AND worth re-attempting. The pipeline uses
      // `retryable` to decide (a) bounded re-attempt eligibility and (b)
      // whether the consumed quota unit is refunded. The safe set is errors
      // where the message provably never reached the recipient's server AND
      // a retry can genuinely succeed:
      //   - envelope rejected (EENVELOPE: MAIL FROM / RCPT TO refused) — the
      //     server accepted nothing;
      //   - message rejected (EMESSAGE: DATA rejected by the server);
      //   - 4xx soft reject (smtpBounceType "soft") — explicit refusal.
      // Re-audit M5a — PERMANENT CONFIG/AUTH ERRORS ARE NON-RETRYABLE.
      // EAUTH*/ECONNREFUSED/ENOTFOUND/ECONNTIMEOUT/EGREETING* (the whole
      // configuration_error bucket) used to map to retryable=true, so every
      // send against a misconfigured relay was auto re-attempted up to 5×
      // and persisted as provider_retryable — burning quota and attempts on
      // an error no retry can fix (bad credentials/DNS/host do not heal
      // between attempts). They are terminal now: classification stays
      // configuration_error and retryable=false. Genuinely transient socket
      // timeouts (ECONNECTION / ETIMEDOUT mid-session) keep their pinned
      // ambiguous contract: NOT retryable (re-sending could duplicate the
      // message), never a bounce, never refunded.
      const code = (err as { code?: string } | null)?.code ?? "";
      const responseCode = (err as { responseCode?: number } | null)?.responseCode;
      const connectionNeverEstablished =
        code.startsWith("EAUTH") ||
        code === "ECONNTIMEOUT" ||
        code === "ENOTFOUND" ||
        code === "ECONNREFUSED" ||
        code.startsWith("EGREETING");
      const envelopeOrMessageRejected =
        code.startsWith("EENVELOPE") || code.startsWith("EMESSAGE");
      // M-SMTP-1 (deep audit): authentication failures are classified by the
      // nodemailer ERROR CODE (EAUTH*), NEVER by free-text matching the raw
      // message — a recipient-stage 5xx reject whose text happens to contain
      // "Authentication Required" (e.g. "550 5.7.1 Recipient address
      // rejected: Authentication Required") was misclassified as a
      // configuration error with NO bounce type: no hard-bounce event, no
      // suppression. Post-connection stages (EENVELOPE/EMESSAGE) with a 5xx
      // responseCode are ALWAYS delivery bounces regardless of message text.
      const authRejected = code.startsWith("EAUTH");
      // Mid-session socket death / timeout AFTER the connection was
      // established: DATA may already have been transmitted — the outcome is
      // ambiguous and must never be auto-retried or refunded.
      const ambiguousMidSession =
        code === "ECONNECTION" || code.startsWith("ETIMEDOUT");
      const isConfig = connectionNeverEstablished || authRejected;
      const smtpBounceType: "hard" | "soft" | undefined =
        !isConfig && typeof responseCode === "number" && responseCode >= 500
          ? "hard"
          : !isConfig && typeof responseCode === "number" && responseCode >= 400
            ? "soft"
            : undefined;
      // Re-audit M5a — provably-not-sent AND re-attempt-worthy: envelope/
      // message rejections and soft 4xx refusals. Config/auth/connection
      // errors (isConfig) are EXCLUDED — terminal (M5a). A 5xx hard reject
      // is a real delivery attempt against a bad address — provably refused,
      // but NOT retryable (retrying can never succeed) and NOT refundable
      // (real send work was performed).
      const provablyNotSent =
        !ambiguousMidSession &&
        !isConfig &&
        smtpBounceType !== "hard" &&
        (envelopeOrMessageRejected || smtpBounceType === "soft");
      const retryable = provablyNotSent;
      const classification: "provider_error" | "configuration_error" =
        isConfig ? "configuration_error" : "provider_error";
      throw new ProviderError(
        classification,
        isConfig ? "SMTP configuration error" : "SMTP delivery failed",
        smtpBounceType,
        retryable,
      );
    }
  }
}
