/**
 * Header contract tests for the SMTP mail transport.
 *
 * These pin the RFC 8058 fix: OTP/service/transactional mail must NOT carry
 * List-Unsubscribe or List-Unsubscribe-Post headers (a mailto: one-click pair
 * is invalid — one-click POST requires an https: URL), while marketing send
 * paths provide their own explicit per-recipient https headers.
 *
 * Runs in the "Code Quality" CI job — nodemailer is mocked, no network, no DB.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const nodemailerMock = vi.hoisted(() => {
  const sendMail = vi.fn().mockResolvedValue({ messageId: "<test-1@localhost>" });
  const createTransport = vi.fn().mockReturnValue({ sendMail });
  return { sendMail, createTransport };
});

vi.mock("nodemailer", () => ({
  default: { createTransport: nodemailerMock.createTransport },
}));

import { SmtpMailTransport, smtpTimeoutMs } from "@/lib/mail/transport";
import type { SmtpAccountConfig } from "@/lib/messaging/providers/service-types";

const CONFIG: SmtpAccountConfig = {
  host: "smtp.test.example",
  port: 587,
  user: "user@test.example",
  pass: "test-password",
  from: "Nixify <noreply@test.example>",
  replyTo: "support@test.example",
  dkim: null,
};

function lastMailOptions() {
  return nodemailerMock.sendMail.mock.calls[nodemailerMock.sendMail.mock.calls.length - 1][0];
}

describe("SMTP transport header contract (RFC 8058)", () => {
  beforeEach(() => {
    nodemailerMock.sendMail.mockClear();
  });

  it("does NOT set List-Unsubscribe or List-Unsubscribe-Post on service mail", async () => {
    const transport = new SmtpMailTransport(CONFIG);
    await transport.send({
      to: "user@example.com",
      subject: "Your code",
      text: "code",
      html: "<p>code</p>",
    });
    const options = lastMailOptions();
    expect(options.headers["List-Unsubscribe"]).toBeUndefined();
    expect(options.headers["List-Unsubscribe-Post"]).toBeUndefined();
  });

  it("still sets Auto-Submitted and X-Auto-Response-Suppress on service mail", async () => {
    const transport = new SmtpMailTransport(CONFIG);
    await transport.send({
      to: "user@example.com",
      subject: "Your code",
      text: "code",
      html: "<p>code</p>",
    });
    const options = lastMailOptions();
    expect(options.headers["Auto-Submitted"]).toBe("auto-generated");
    expect(options.headers["X-Auto-Response-Suppress"]).toBe("All");
  });

  it("passes through explicit per-recipient List-Unsubscribe headers (marketing sends)", async () => {
    const transport = new SmtpMailTransport(CONFIG);
    await transport.send({
      to: "contact@example.com",
      subject: "Newsletter",
      text: "hello",
      html: "<p>hello</p>",
      headers: {
        "List-Unsubscribe": "<https://app.example.com/api/unsubscribe/one-click?token=abc>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    });
    const options = lastMailOptions();
    expect(options.headers["List-Unsubscribe"]).toBe(
      "<https://app.example.com/api/unsubscribe/one-click?token=abc>",
    );
    expect(options.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });

  it("uses the configured From and Reply-To", async () => {
    const transport = new SmtpMailTransport(CONFIG);
    await transport.send({
      to: "user@example.com",
      subject: "s",
      text: "t",
      html: "<p>h</p>",
    });
    const options = lastMailOptions();
    expect(options.from).toBe(CONFIG.from);
    expect(options.replyTo).toBe(CONFIG.replyTo);
  });

  it("falls back Reply-To to the SMTP user when no replyTo configured", async () => {
    const transport = new SmtpMailTransport({ ...CONFIG, replyTo: undefined });
    await transport.send({
      to: "user@example.com",
      subject: "s",
      text: "t",
      html: "<p>h</p>",
    });
    const options = lastMailOptions();
    expect(options.replyTo).toBe(CONFIG.user);
  });
});

describe("SMTP transport bounded timeouts (audited fix)", () => {
  const ORIGINAL_ENV: Record<string, string | undefined> = {};

  beforeEach(() => {
    nodemailerMock.createTransport.mockClear();
    for (const key of ["SMTP_CONNECTION_TIMEOUT_MS", "SMTP_GREETING_TIMEOUT_MS", "SMTP_SOCKET_TIMEOUT_MS"]) {
      ORIGINAL_ENV[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("passes bounded connection/greeting/socket timeouts to nodemailer", () => {
    const transport = new SmtpMailTransport(CONFIG);
    // The constructor is the wiring point — assert the options include all
    // three timeout fields with the safe defaults.
    const options = nodemailerMock.createTransport.mock.calls[0][0];
    expect(options.connectionTimeout).toBe(20_000);
    expect(options.greetingTimeout).toBe(20_000);
    expect(options.socketTimeout).toBe(60_000);
    expect(transport).toBeDefined();
  });

  it("smtpTimeoutMs honors env overrides", () => {
    process.env.SMTP_SOCKET_TIMEOUT_MS = "90000";
    expect(smtpTimeoutMs("SMTP_SOCKET_TIMEOUT_MS", 60_000)).toBe(90_000);
  });

  it("smtpTimeoutMs falls back to the default on garbage input", () => {
    for (const bad of ["abc", "0", "10", "-5000", ""]) {
      process.env.SMTP_GREETING_TIMEOUT_MS = bad;
      expect(smtpTimeoutMs("SMTP_GREETING_TIMEOUT_MS", 20_000)).toBe(20_000);
    }
  });

  it("smtpTimeoutMs caps the upper bound at 10 minutes (cannot disable the timeout)", () => {
    process.env.SMTP_CONNECTION_TIMEOUT_MS = "86400000"; // 24h
    expect(smtpTimeoutMs("SMTP_CONNECTION_TIMEOUT_MS", 20_000)).toBe(10 * 60 * 1000);
  });
});
