/**
 * DKIM alignment validation tests (audited fix).
 *
 * A misaligned From/d= pair (e.g. From alice@sendgrid.net signed with
 * d=example.com) fails DMARC at EVERY receiver — the signature is useless,
 * so shipping it is a config error. loadSmtpConfig now fails closed on
 * misalignment (relaxed alignment: equal or subdomain).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  extractFromDomain,
  isDkimAligned,
  assertDkimAlignment,
  loadSmtpConfig,
} from "@/lib/messaging/providers/service-types";
// STRICT-RECHECK ITEM 23 — DKIM keys are parse-validated at config load now,
// so tests that enable DKIM must use a REAL PEM (not a dummy string).
import { testDkimPrivateKeyPem } from "@/lib/messaging/providers/test-dkim-key";

describe("extractFromDomain", () => {
  it("parses Name <user@domain>", () => {
    expect(extractFromDomain("Nixify <noreply@example.com>")).toBe("example.com");
  });
  it("parses a bare address", () => {
    expect(extractFromDomain("noreply@example.com")).toBe("example.com");
  });
  it("lowercases the domain", () => {
    expect(extractFromDomain("X <a@EXAMPLE.com>")).toBe("example.com");
  });
  it("returns null for unparseable values", () => {
    expect(extractFromDomain("no-at-sign")).toBeNull();
    expect(extractFromDomain("")).toBeNull();
    expect(extractFromDomain("@")).toBeNull();
  });
});

describe("isDkimAligned (DMARC relaxed alignment)", () => {
  it("equal domains are aligned", () => {
    expect(isDkimAligned("example.com", "example.com")).toBe(true);
  });
  it("subdomain of DKIM domain is aligned (relaxed)", () => {
    expect(isDkimAligned("mail.example.com", "example.com")).toBe(true);
  });
  it("DKIM domain as subdomain of From domain is aligned (relaxed)", () => {
    expect(isDkimAligned("example.com", "mail.example.com")).toBe(true);
  });
  it("unrelated domains are NOT aligned", () => {
    expect(isDkimAligned("sendgrid.net", "example.com")).toBe(false);
    expect(isDkimAligned("evil-example.com", "example.com")).toBe(false);
  });
});

describe("assertDkimAlignment (fail-closed)", () => {
  it("no DKIM configured → no-op (DKIM is optional)", () => {
    expect(() =>
      assertDkimAlignment({
        host: "h", port: 465, user: "u", pass: "p",
        from: "Anyone <a@anywhere.com>", replyTo: undefined, dkim: null,
      }),
    ).not.toThrow();
  });

  it("aligned DKIM → passes", () => {
    expect(() =>
      assertDkimAlignment({
        host: "h", port: 465, user: "u", pass: "p",
        from: "Nixify <noreply@example.com>", replyTo: undefined,
        dkim: { domainName: "example.com", keySelector: "s", privateKey: "k" },
      }),
    ).not.toThrow();
  });

  it("MISALIGNED DKIM → throws naming both domains (no secrets)", () => {
    expect(() =>
      assertDkimAlignment({
        host: "h", port: 465, user: "u", pass: "p",
        from: "Nixify <noreply@sendgrid.net>", replyTo: undefined,
        dkim: { domainName: "example.com", keySelector: "s", privateKey: "SECRET-KEY" },
      }),
    ).toThrow(/sendgrid.net[\s\S]*example\.com/);
  });

  it("unparseable From → throws (cannot validate alignment)", () => {
    expect(() =>
      assertDkimAlignment({
        host: "h", port: 465, user: "u", pass: "p",
        from: "garbage", replyTo: undefined,
        dkim: { domainName: "example.com", keySelector: "s", privateKey: "k" },
      }),
    ).toThrow(/SMTP_FROM/);
  });
});

describe("loadSmtpConfig enforces alignment (legacy + service-specific)", () => {
  beforeEach(() => {
    process.env.SMTP_HOST = "smtp.example.com";
    process.env.SMTP_PORT = "465";
    process.env.SMTP_USER = "u";
    process.env.SMTP_PASS = "p";
    process.env.SMTP_FROM = "Nixify <noreply@from.com>";
  });
  afterEach(() => {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.SMTP_FROM;
    delete process.env.DKIM_DOMAIN;
    delete process.env.DKIM_SELECTOR;
    delete process.env.DKIM_PRIVATE_KEY;
  });

  it("legacy misaligned DKIM fails closed", () => {
    process.env.DKIM_DOMAIN = "other-domain.com";
    process.env.DKIM_SELECTOR = "s";
    process.env.DKIM_PRIVATE_KEY = testDkimPrivateKeyPem();
    expect(() => loadSmtpConfig("otp")).toThrow(/misalignment/i);
  });

  it("legacy aligned DKIM resolves", () => {
    process.env.DKIM_DOMAIN = "from.com";
    process.env.DKIM_SELECTOR = "s";
    process.env.DKIM_PRIVATE_KEY = testDkimPrivateKeyPem();
    expect(() => loadSmtpConfig("otp")).not.toThrow();
  });

  it("STRICT-RECHECK ITEM 23: an unparseable DKIM key fails at CONFIG time (key error, not misalignment)", () => {
    // Key-parse validation runs inside resolveLegacyDkim BEFORE the
    // alignment check — a broken key must fail loudly with the KEY error,
    // not the (misleading) alignment error, and never reach a send.
    process.env.DKIM_DOMAIN = "other-domain.com";
    process.env.DKIM_SELECTOR = "s";
    process.env.DKIM_PRIVATE_KEY = "k"; // dummy — not a PEM
    expect(() => loadSmtpConfig("otp")).toThrow(/not a parseable private key/i);
  });
});
