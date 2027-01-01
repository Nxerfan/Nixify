import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { ConsoleMailTransport } from "@/lib/mail/transport";

/**
 * deep-audit M-SMTP-3 — the dev-only ConsoleMailTransport must NEVER print
 * the message body (text or html) to stdout. OTP mail bodies contain the
 * one-time code itself; dev-server stdout lands in CI logs / terminal
 * history / shared tooling with far weaker access control than the mailbox.
 *
 * The transport logs ONLY a bounded summary: to, subject, body lengths and
 * a messageId-ish token. Pure unit test — no network, no DB.
 */
describe("ConsoleMailTransport — bounded summary logging (M-SMTP-3)", () => {
  let logs: string[] = [];
  let spy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logs = [];
    spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
  });

  afterEach(() => {
    spy.mockRestore();
  });

  it("does NOT log the OTP code / body text when sending an OTP-like message", async () => {
    const transport = new ConsoleMailTransport();
    await transport.send({
      to: "user@example.com",
      subject: "Your Nixify verification code",
      text: "Your code is 123456. It expires in 5 minutes.",
      html: "<p>Your code is <b>123456</b>. It expires in 5 minutes.</p>",
    });

    expect(logs.length).toBe(1);
    const out = logs[0];
    // The OTP code and the body text must NEVER appear.
    expect(out).not.toContain("123456");
    expect(out).not.toContain("Your code is");
    expect(out).not.toContain("expires in 5 minutes");
    // The HTML body is never printed either.
    expect(out).not.toContain("<p>");
    expect(out).not.toContain("<b>");
    // No multi-line body dump: the summary is a single bounded line.
    expect(out).not.toContain("\n");
  });

  it("logs a bounded summary line: to, subject, body lengths, messageId-ish token", async () => {
    const transport = new ConsoleMailTransport();
    const result = await transport.send({
      to: "user@example.com",
      subject: "Your Nixify verification code",
      text: "Your code is 123456.",
      html: "<p>Your code is 123456.</p>",
    });

    const out = logs[0];
    expect(out).toContain("To: user@example.com");
    expect(out).toContain("Subject: Your Nixify verification code");
    // Body LENGTHS are logged, not bodies.
    expect(out).toContain("Text: 20 chars");
    expect(out).toContain("Html: 27 chars");
    // messageId-ish token present in BOTH the log and the return value.
    expect(out).toContain("MessageId: console-");
    expect(result.messageId).toMatch(/^console-\d+$/);
    expect(out).toContain(result.messageId);
  });

  it("the positional-args (MailSender) call form is equally bounded", async () => {
    const transport = new ConsoleMailTransport();
    await transport.send("user@example.com", "Your Nixify verification code", "Your code is 654321.", "<p>654321</p>");

    const out = logs[0];
    expect(out).not.toContain("654321");
    expect(out).not.toContain("Your code is");
    expect(out).not.toContain("<p>");
    expect(out).toContain("To: user@example.com");
    expect(out).toContain("Subject: Your Nixify verification code");
  });

  it("truncates oversized fields so even a hostile dev payload cannot blow up the log", async () => {
    const transport = new ConsoleMailTransport();
    const huge = "X".repeat(5_000);
    await transport.send({
      to: `user+${huge}@example.com`,
      subject: huge,
      text: huge,
      html: huge,
    });

    const out = logs[0];
    expect(out.length).toBeLessThan(1_000); // bounded summary line
    expect(out).not.toContain(huge.slice(0, 300)); // no bulk body/field dump
  });

  it("does not log the body across MULTIPLE sends", async () => {
    const transport = new ConsoleMailTransport();
    await transport.send({
      to: "a@example.com",
      subject: "Your Nixify verification code",
      text: "Your code is 111111.",
      html: "<p>111111</p>",
    });
    await transport.send({
      to: "b@example.com",
      subject: "Your Nixify verification code",
      text: "Your code is 222222.",
      html: "<p>222222</p>",
    });

    expect(logs.length).toBe(2);
    for (const line of logs) {
      expect(line).not.toContain("111111");
      expect(line).not.toContain("222222");
      expect(line).not.toContain("Your code is");
    }
    expect(logs[1]).toContain("To: b@example.com");
  });

  it("returns a messageId without throwing on empty bodies", async () => {
    const transport = new ConsoleMailTransport();
    const result = await transport.send({
      to: "empty@example.com",
      subject: "",
      text: "",
      html: "",
    });
    expect(result.messageId).toMatch(/^console-\d+$/);
    expect(logs[0]).toContain("Text: 0 chars");
    expect(logs[0]).toContain("Html: 0 chars");
  });
});
