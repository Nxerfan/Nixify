/**
 * M-SMTP-2 (deep audit) — transport send result carries PER-RECIPIENT
 * outcomes.
 *
 * The old MailTransport.send contract returned only { messageId }: any
 * nodemailer RESOLUTION was treated as full success. Nodemailer can RESOLVE
 * with per-recipient rejections (info.accepted / info.rejected /
 * info.rejectedErrors — pooled sessions and some relays accept the envelope
 * then reject individual RCPT TOs). The unified MailTransportResult surfaces
 * both arrays so callers (the SMTP provider) can classify a rejected
 * recipient through the SAME bounce machinery as a thrown reject.
 *
 * Runs in "Code Quality" — nodemailer is mocked, no network, no DB.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const nodemailerMock = vi.hoisted(() => {
  const sendMail = vi.fn();
  const createTransport = vi.fn().mockReturnValue({ sendMail });
  return { sendMail, createTransport };
});

vi.mock("nodemailer", () => ({
  default: { createTransport: nodemailerMock.createTransport },
}));

import { SmtpMailTransport, ConsoleMailTransport } from "@/lib/mail/transport";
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

describe("M-SMTP-2: MailTransportResult per-recipient outcomes", () => {
  beforeEach(() => {
    nodemailerMock.sendMail.mockReset();
    nodemailerMock.createTransport.mockClear();
  });

  it("accepts every recipient when the relay resolves with accepted only", async () => {
    nodemailerMock.sendMail.mockResolvedValue({
      messageId: "<m1@localhost>",
      accepted: ["Alice <a@example.com>", "b@example.com"],
      rejected: [],
      rejectedErrors: [],
    });
    const transport = new SmtpMailTransport(CONFIG);
    const result = await transport.send({
      to: "a@example.com",
      subject: "s",
      text: "t",
      html: "<p>h</p>",
    });
    expect(result.messageId).toBe("<m1@localhost>");
    // "Name <addr>" forms are stripped to bare lowercase addresses.
    expect(result.accepted).toEqual(["a@example.com", "b@example.com"]);
    expect(result.rejected).toEqual([]);
  });

  it("surfaces rejected recipients with their rejection response text", async () => {
    nodemailerMock.sendMail.mockResolvedValue({
      messageId: "<m2@localhost>",
      accepted: ["b@example.com"],
      rejected: ["a@example.com"],
      rejectedErrors: [{ message: "550 5.1.1 User unknown" }],
    });
    const transport = new SmtpMailTransport(CONFIG);
    const result = await transport.send({
      to: "a@example.com",
      subject: "s",
      text: "t",
      html: "<p>h</p>",
    });
    expect(result.accepted).toEqual(["b@example.com"]);
    expect(result.rejected).toEqual([
      { recipient: "a@example.com", response: "550 5.1.1 User unknown" },
    ]);
  });

  it("normalizes rejected recipients and tolerates missing rejectedErrors entries", async () => {
    nodemailerMock.sendMail.mockResolvedValue({
      messageId: "<m3@localhost>",
      accepted: [],
      rejected: ["MixedCase@Example.COM"],
      rejectedErrors: [],
    });
    const transport = new SmtpMailTransport(CONFIG);
    const result = await transport.send({
      to: "mixedcase@example.com",
      subject: "s",
      text: "t",
      html: "<p>h</p>",
    });
    expect(result.rejected).toEqual([
      { recipient: "mixedcase@example.com", response: undefined },
    ]);
  });

  it("a bare resolve (older nodemailer shapes) yields empty arrays, not a crash", async () => {
    nodemailerMock.sendMail.mockResolvedValue({ messageId: "<m4@localhost>" });
    const transport = new SmtpMailTransport(CONFIG);
    const result = await transport.send({
      to: "a@example.com",
      subject: "s",
      text: "t",
      html: "<p>h</p>",
    });
    expect(result.messageId).toBe("<m4@localhost>");
    expect(result.accepted).toEqual([]);
    expect(result.rejected).toEqual([]);
  });

  it("ConsoleMailTransport reports the single recipient as accepted", async () => {
    const transport = new ConsoleMailTransport();
    const result = await transport.send({
      to: "Dev@Test.Example",
      subject: "s",
      text: "t",
      html: "<p>h</p>",
    });
    expect(result.accepted).toEqual(["dev@test.example"]);
    expect(result.rejected).toEqual([]);
    expect(result.messageId).toBeTruthy();
  });
});
