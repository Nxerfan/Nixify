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
