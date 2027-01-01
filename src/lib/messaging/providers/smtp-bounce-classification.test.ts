/**
 * Synchronous SMTP bounce classification tests.
 *
 * The provider must classify nodemailer rejections by RFC 5321 response code:
 *   - 5xx → ProviderError with smtpBounceType "hard" (permanent → suppression)
 *   - 4xx → ProviderError with smtpBounceType "soft" (transient → deferred)
 *   - auth/connection errors → configuration_error with NO bounce type
 *   - network errors without a response code → provider_error, NO bounce type
 *
 * No network — the MailTransport is injected. Runs in "Code Quality".
 */
import { describe, it, expect, vi } from "vitest";
import { SmtpEmailProvider } from "@/lib/messaging/providers/smtp";
import { ProviderError } from "@/lib/messaging/providers/provider";
import type { MailTransport } from "@/lib/mail/transport";

function failingTransport(error: unknown): MailTransport {
  return {
    send: vi.fn().mockImplementation(() => Promise.reject(error)),
  };
}

const INPUT = { to: "a@example.com", subject: "s", html: "<p>h</p>", text: "t" };

describe("SmtpEmailProvider synchronous bounce classification", () => {
  it("5xx responseCode → hard bounce classification", async () => {
    const provider = new SmtpEmailProvider(
      failingTransport(
        Object.assign(new Error("550 5.1.1 User unknown"), {
          code: "EENVELOPE",
          responseCode: 550,
        }),
      ),
    );
    const err = await provider.send(INPUT).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).classification).toBe("provider_error");
    expect((err as ProviderError).smtpBounceType).toBe("hard");
    expect((err as ProviderError).message).not.toContain("550");
    expect((err as ProviderError).message).not.toContain("User unknown");
  });

  it("4xx responseCode → soft bounce classification", async () => {
    const provider = new SmtpEmailProvider(
      failingTransport(
        Object.assign(new Error("450 4.2.1 Mailbox busy"), {
          code: "EENVELOPE",
          responseCode: 450,
        }),
      ),
    );
    const err = await provider.send(INPUT).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).classification).toBe("provider_error");
    expect((err as ProviderError).smtpBounceType).toBe("soft");
  });

  it("auth error with a 5xx responseCode stays configuration_error with NO bounce type", async () => {
    // Even if an SMTP server answers 535 (auth rejected) with a 5xx code,
    // the platform never sent anything — this is a config problem, not a
    // recipient bounce. It must NOT suppress the address.
    const provider = new SmtpEmailProvider(
      failingTransport(
        Object.assign(new Error("535 5.7.8 Authentication credentials invalid"), {
          code: "EAUTH",
          responseCode: 535,
        }),
      ),
    );
    const err = await provider.send(INPUT).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).classification).toBe("configuration_error");
    expect((err as ProviderError).smtpBounceType).toBeUndefined();
  });

  it("connection-refused (no responseCode) → provider/config error, NO bounce type", async () => {
    const provider = new SmtpEmailProvider(
      failingTransport(
        Object.assign(new Error("connect ECONNREFUSED 1.2.3.4:587"), {
          code: "ECONNREFUSED",
        }),
      ),
    );
    const err = await provider.send(INPUT).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).classification).toBe("configuration_error");
    expect((err as ProviderError).smtpBounceType).toBeUndefined();
  });

  it("generic transport error without responseCode → NO bounce type", async () => {
    const provider = new SmtpEmailProvider(
      failingTransport(new Error("socket hang up")),
    );
    const err = await provider.send(INPUT).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).classification).toBe("provider_error");
    expect((err as ProviderError).smtpBounceType).toBeUndefined();
  });
});

// ---- M-SMTP-1 (deep audit): classification by ERROR CODE, not message text --

describe("M-SMTP-1: auth classification by nodemailer error code (never raw text)", () => {
  it("a recipient-stage 5xx reject whose text mentions 'Authentication Required' is a HARD BOUNCE (old code: configuration_error, no suppression)", async () => {
    // The exact bypass: "550 5.7.1 Recipient address rejected:
    // Authentication Required" is a POST-CONNECTION RCPT TO reject (EENVELOPE
    // + 5xx) — a real delivery bounce against this address that MUST create
    // a hard-bounce event + suppression. The old free-text rule
    // (/auth|credential|login/i.test(raw)) saw "Authentication" in the
    // message and misfiled it as a CONFIGURATION error with NO bounce type:
    // the address kept receiving mail forever.
    const provider = new SmtpEmailProvider(
      failingTransport(
        Object.assign(
          new Error("550 5.7.1 Recipient address rejected: Authentication Required"),
          { code: "EENVELOPE", responseCode: 550 },
        ),
      ),
    );
    const err = await provider.send(INPUT).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).classification).toBe("provider_error");
    expect((err as ProviderError).smtpBounceType).toBe("hard");
    // Never auto-retried, never refunded (real delivery work happened).
    expect((err as ProviderError).retryable).toBe(false);
    // Raw SMTP text must not leak into the safe error surface.
    expect((err as ProviderError).message).not.toContain("Authentication Required");
    expect((err as ProviderError).message).not.toContain("550");
  });

  it("an EAUTH code error stays configuration_error even when the text mentions nothing auth-like", async () => {
    // The mirror-invariant of the fix: the CODE decides. EAUTH → config
    // error, no bounce type, no suppression — regardless of the text.
    const provider = new SmtpEmailProvider(
      failingTransport(
        Object.assign(new Error("relay said no"), { code: "EAUTH" }),
      ),
    );
    const err = await provider.send(INPUT).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).classification).toBe("configuration_error");
    expect((err as ProviderError).smtpBounceType).toBeUndefined();
  });

  it("EMESSAGE DATA-stage 5xx reject is a delivery bounce regardless of text", async () => {
    const provider = new SmtpEmailProvider(
      failingTransport(
        Object.assign(new Error("554 5.7.1 delivery not authorized"), {
          code: "EMESSAGE",
          responseCode: 554,
        }),
      ),
    );
    const err = await provider.send(INPUT).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).smtpBounceType).toBe("hard");
    expect((err as ProviderError).retryable).toBe(false);
  });
});

// ---- M-SMTP-2 (deep audit): per-recipient rejection in a RESOLVED envelope --

describe("M-SMTP-2: resolved-with-per-recipient-rejection is a real bounce", () => {
  it("a rejected RCPT in a resolved send result is classified as a hard bounce through the SAME machinery", async () => {
    // OLD behavior: the transport resolved {messageId} and the provider
    // returned accepted:true — the bounce was invisible (no event, no
    // suppression, delivery stuck provider_accepted/sent).
    const transport: MailTransport = {
      send: vi.fn().mockResolvedValue({
        messageId: "<resolved-1@localhost>",
        accepted: [],
        rejected: [{ recipient: "a@example.com", response: "550 5.1.1 User unknown" }],
      }),
    };
    const provider = new SmtpEmailProvider(transport);
    const err = await provider.send(INPUT).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).smtpBounceType).toBe("hard");
    expect((err as ProviderError).retryable).toBe(false);
    // The raw relay response never reaches the safe error surface.
    expect((err as ProviderError).message).not.toContain("User unknown");
    expect((err as ProviderError).message).not.toContain("550");
  });

  it("a 4xx per-recipient rejection is classified as a soft bounce (retryable)", async () => {
    const transport: MailTransport = {
      send: vi.fn().mockResolvedValue({
        messageId: "<resolved-2@localhost>",
        accepted: [],
        rejected: [{ recipient: "a@example.com", response: "450 4.2.1 Mailbox busy" }],
      }),
    };
    const provider = new SmtpEmailProvider(transport);
    const err = await provider.send(INPUT).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).smtpBounceType).toBe("soft");
    expect((err as ProviderError).retryable).toBe(true);
  });

  it("a rejection for a DIFFERENT recipient does not fail our send (multi-recipient envelopes)", async () => {
    const transport: MailTransport = {
      send: vi.fn().mockResolvedValue({
        messageId: "<resolved-3@localhost>",
        accepted: ["a@example.com"],
        rejected: [{ recipient: "other@example.com", response: "550 5.1.1 User unknown" }],
      }),
    };
    const provider = new SmtpEmailProvider(transport);
    const result = await provider.send(INPUT);
    expect(result.accepted).toBe(true);
    expect(result.messageId).toBe("<resolved-3@localhost>");
  });

  it("a rejection with no numeric response code is provably-not-sent (retryable, no bounce type)", async () => {
    const transport: MailTransport = {
      send: vi.fn().mockResolvedValue({
        messageId: "<resolved-4@localhost>",
        accepted: [],
        rejected: [{ recipient: "a@example.com", response: "no reason given" }],
      }),
    };
    const provider = new SmtpEmailProvider(transport);
    const err = await provider.send(INPUT).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).smtpBounceType).toBeUndefined();
    expect((err as ProviderError).retryable).toBe(true);
  });
});
