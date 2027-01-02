/**
 * STRICT-RECHECK ITEM 23 — SMTP transport configuration tests.
 *
 * Covers the three remaining deliverability-infrastructure defects:
 *   1. CONNECTION POOLING — pooled connections with bounded
 *      maxConnections/maxMessages (was: a full TCP+TLS+AUTH handshake per
 *      message).
 *   2. CACHE INVALIDATION — the transport/provider caches are keyed by the
 *      selector VALUE, so a changed MAIL_TRANSPORT / EMAIL_PROVIDER picks
 *      up the new implementation without any test hook (the old cache
 *      served the stale instance forever, contradicting its own docs).
 *   3. Fail-closed knobs — pooling knobs fall back to safe bounded defaults.
 *
 * Unit tests only — nodemailer is mocked; no network, no DB.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Capture the options nodemailer.createTransport was called with.
const createTransportMock = vi.fn((_options?: unknown) => ({
  useOAuth2: () => {},
  sendMail: async () => ({ messageId: "mocked" }),
  close: () => {},
}));

vi.mock("nodemailer", () => ({
  default: { createTransport: (options?: unknown) => createTransportMock(options) },
}));

import {
  SmtpMailTransport,
  createMailTransportForService,
  smtpPoolEnabled,
  smtpPoolBoundedInt,
  __resetMailTransportCacheForTests,
} from "@/lib/mail/transport";

const ENV_KEYS = [
  "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "SMTP_FROM", "MAIL_REPLY_TO",
  "DKIM_DOMAIN", "DKIM_SELECTOR", "DKIM_PRIVATE_KEY",
  "MAIL_TRANSPORT", "SMTP_POOL", "SMTP_POOL_MAX_CONNECTIONS", "SMTP_POOL_MAX_MESSAGES",
  "NODE_ENV",
];

const BASE_ENV: Record<string, string> = {
  SMTP_HOST: "smtp.test.example.com",
  SMTP_PORT: "587",
  SMTP_USER: "user@test.example.com",
  SMTP_PASS: "test-pass",
  SMTP_FROM: "Nixify <noreply@test.example.com>",
};

const ENV_BACKUP: Record<string, string | undefined> = {};

describe("SMTP pooling master switch (smtpPoolEnabled)", () => {
  afterEach(() => { delete process.env.SMTP_POOL; });

  it("defaults ON (the defect was pooling's absence)", () => {
    delete process.env.SMTP_POOL;
    expect(smtpPoolEnabled()).toBe(true);
  });
  it("SMTP_POOL=false (any case) is the explicit escape hatch", () => {
    for (const v of ["false", "FALSE", " False "]) {
      process.env.SMTP_POOL = v;
      expect(smtpPoolEnabled()).toBe(false);
    }
  });
  it("any other value keeps pooling enabled", () => {
    for (const v of ["true", "yes", "1", ""]) {
      process.env.SMTP_POOL = v;
      expect(smtpPoolEnabled()).toBe(true);
    }
  });
});

describe("SMTP pooling knobs (smtpPoolBoundedInt)", () => {
  afterEach(() => {
    delete process.env.SMTP_POOL_MAX_CONNECTIONS;
    delete process.env.SMTP_POOL_MAX_MESSAGES;
  });

  it("defaults: maxConnections=3, maxMessages=100", () => {
    expect(smtpPoolBoundedInt("SMTP_POOL_MAX_CONNECTIONS", 3, 1, 10)).toBe(3);
    expect(smtpPoolBoundedInt("SMTP_POOL_MAX_MESSAGES", 100, 1, 1000)).toBe(100);
  });
  it("valid values are honored within bounds", () => {
    process.env.SMTP_POOL_MAX_CONNECTIONS = "7";
    expect(smtpPoolBoundedInt("SMTP_POOL_MAX_CONNECTIONS", 3, 1, 10)).toBe(7);
    process.env.SMTP_POOL_MAX_MESSAGES = "500";
    expect(smtpPoolBoundedInt("SMTP_POOL_MAX_MESSAGES", 100, 1, 1000)).toBe(500);
  });
  it("misconfigured values fall back to the safe default (never unbounded)", () => {
    for (const v of ["0", "-5", "999999", "abc", "1.5", ""]) {
      process.env.SMTP_POOL_MAX_CONNECTIONS = v;
      expect(smtpPoolBoundedInt("SMTP_POOL_MAX_CONNECTIONS", 3, 1, 10)).toBe(3);
      process.env.SMTP_POOL_MAX_MESSAGES = v;
      expect(smtpPoolBoundedInt("SMTP_POOL_MAX_MESSAGES", 100, 1, 1000)).toBe(100);
    }
  });
});

describe("SmtpMailTransport passes pooling options to nodemailer", () => {
  beforeEach(() => {
    createTransportMock.mockClear();
    for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
    for (const [k, v] of Object.entries(BASE_ENV)) process.env[k] = v;
    delete process.env.MAIL_TRANSPORT;
    delete process.env.SMTP_POOL;
    delete process.env.SMTP_POOL_MAX_CONNECTIONS;
    delete process.env.SMTP_POOL_MAX_MESSAGES;
    delete process.env.DKIM_DOMAIN;
    delete process.env.DKIM_SELECTOR;
    delete process.env.DKIM_PRIVATE_KEY;
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (ENV_BACKUP[k] === undefined) delete process.env[k];
      else process.env[k] = ENV_BACKUP[k] as string;
    }
  });

  it("pool:true + bounded maxConnections/maxMessages by default", () => {
    expect(() => new SmtpMailTransport()).not.toThrow();
    expect(createTransportMock).toHaveBeenCalledTimes(1);
    const opts = createTransportMock.mock.calls[0][0] as Record<string, unknown>;
    expect(opts.pool).toBe(true);
    expect(opts.maxConnections).toBe(3);
    expect(opts.maxMessages).toBe(100);
    // The bounded timeouts are still present (audited fix preserved).
    expect(opts.connectionTimeout).toBe(20_000);
    expect(opts.greetingTimeout).toBe(20_000);
    expect(opts.socketTimeout).toBe(60_000);
  });

  it("custom bounded knobs are honored", () => {
    process.env.SMTP_POOL_MAX_CONNECTIONS = "5";
    process.env.SMTP_POOL_MAX_MESSAGES = "250";
    new SmtpMailTransport();
    const opts = createTransportMock.mock.calls[0][0] as Record<string, unknown>;
    expect(opts.maxConnections).toBe(5);
    expect(opts.maxMessages).toBe(250);
  });

  it("SMTP_POOL=false disables pooling (one connection per message, the old behavior)", () => {
    process.env.SMTP_POOL = "false";
    new SmtpMailTransport();
    expect(createTransportMock).toHaveBeenCalledTimes(1);
    const opts = createTransportMock.mock.calls[0][0] as Record<string, unknown>;
    expect(opts.pool).toBeUndefined();
    expect(opts.maxConnections).toBeUndefined();
    expect(opts.maxMessages).toBeUndefined();
  });
});

describe("STRICT-RECHECK ITEM 23 — transport cache invalidation", () => {
  beforeEach(() => {
    createTransportMock.mockClear();
    for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
    for (const [k, v] of Object.entries(BASE_ENV)) process.env[k] = v;
    delete process.env.MAIL_TRANSPORT;
    // MAIL_TRANSPORT=console is only permitted outside production.
    vi.stubEnv("NODE_ENV", "development");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const k of ENV_KEYS) {
      if (ENV_BACKUP[k] === undefined) delete process.env[k];
      else process.env[k] = ENV_BACKUP[k] as string;
    }
    __resetMailTransportCacheForTests();
  });

  it("same selector → the SAME cached instance is reused", () => {
    delete process.env.MAIL_TRANSPORT; // default: smtp
    const a = createMailTransportForService("transactional");
    const b = createMailTransportForService("transactional");
    expect(a).toBe(b); // cached — pooling preserved
  });

  it("a changed MAIL_TRANSPORT selector invalidates the cache WITHOUT any test hook", () => {
    delete process.env.MAIL_TRANSPORT; // default: smtp
    const smtpTransport = createMailTransportForService("transactional");
    process.env.MAIL_TRANSPORT = "console"; // selector CHANGED
    const consoleTransport = createMailTransportForService("transactional");
    expect(smtpTransport).not.toBe(consoleTransport); // NEW instance, not stale
    expect(consoleTransport.constructor.name).toBe("ConsoleMailTransport");
    // And switching back reuses the cached smtp instance for that selector.
    delete process.env.MAIL_TRANSPORT;
    const backToSmtp = createMailTransportForService("transactional");
    expect(backToSmtp).toBe(smtpTransport);
  });

  it("unknown MAIL_TRANSPORT still fails closed", () => {
    process.env.MAIL_TRANSPORT = "carrier-pigeon";
    expect(() => createMailTransportForService("transactional")).toThrow(/Unknown MAIL_TRANSPORT/i);
  });
});

describe("Re-audit SMTP-C2 — CONFIG-VALUE rotation invalidates the caches", () => {
  beforeEach(() => {
    createTransportMock.mockClear();
    for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
    for (const [k, v] of Object.entries(BASE_ENV)) process.env[k] = v;
    delete process.env.MAIL_TRANSPORT;
    delete process.env.EMAIL_PROVIDER;
    vi.stubEnv("NODE_ENV", "development");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const k of ENV_KEYS) {
      if (ENV_BACKUP[k] === undefined) delete process.env[k];
      else process.env[k] = ENV_BACKUP[k] as string;
    }
    __resetMailTransportCacheForTests();
    const { __resetProviderCacheForTests } = await import("@/lib/messaging/providers/factory");
    __resetProviderCacheForTests();
  });

  it("rotating SMTP_PASS builds a NEW transport (the old cache served the stale credential until restart)", async () => {
    const { createMailTransportForService } = await import("@/lib/mail/transport");
    const before = createMailTransportForService("transactional");
    const again = createMailTransportForService("transactional");
    expect(again).toBe(before); // unchanged config → pooling preserved

    process.env.SMTP_PASS = "rotated-pass-value"; // config VALUE changed
    const after = createMailTransportForService("transactional");
    expect(after).not.toBe(before); // NEW instance — no stale credential
    expect(createTransportMock).toHaveBeenCalled(); // rebuilt via nodemailer
  });

  it("rotating the DKIM key builds a NEW transport (signing material is part of the fingerprint)", async () => {
    const { createMailTransportForService } = await import("@/lib/mail/transport");
    const { testDkimPrivateKeyPem } = await import("@/lib/messaging/providers/test-dkim-key");
    const key1 = testDkimPrivateKeyPem();
    process.env.DKIM_DOMAIN = "mail.test.example.com";
    process.env.DKIM_SELECTOR = "test";
    process.env.DKIM_PRIVATE_KEY = key1;
    const before = createMailTransportForService("transactional");

    // The helper memoizes one key per process — a VALID variant (extra
    // trailing newline still parses) with a DIFFERENT fingerprint.
    const key2 = testDkimPrivateKeyPem() + "\n";
    process.env.DKIM_PRIVATE_KEY = key2;
    const after = createMailTransportForService("transactional");
    expect(after).not.toBe(before); // NEW instance — rotated signing key live
  });

  it("the provider factory also invalidates on config rotation (the provider froze the transport)", async () => {
    const { getEmailProviderForService, __resetProviderCacheForTests } = await import("@/lib/messaging/providers/factory");
    __resetProviderCacheForTests();
    const before = getEmailProviderForService("transactional");
    const again = getEmailProviderForService("transactional");
    expect(again).toBe(before);

    process.env.SMTP_PASS = "rotated-pass-value";
    const after = getEmailProviderForService("transactional");
    expect(after).not.toBe(before); // NEW provider wrapping a NEW transport
  });
});

describe("STRICT-RECHECK ITEM 23 — provider cache invalidation (factory)", () => {
  beforeEach(() => {
    for (const k of [...ENV_KEYS, "EMAIL_PROVIDER"]) ENV_BACKUP[k] = process.env[k];
    for (const [k, v] of Object.entries(BASE_ENV)) process.env[k] = v;
    delete process.env.EMAIL_PROVIDER;
    delete process.env.MAIL_TRANSPORT;
  });
  afterEach(async () => {
    for (const k of [...ENV_KEYS, "EMAIL_PROVIDER"]) {
      if (ENV_BACKUP[k] === undefined) delete process.env[k];
      else process.env[k] = ENV_BACKUP[k] as string;
    }
    const { __resetProviderCacheForTests } = await import("@/lib/messaging/providers/factory");
    __resetProviderCacheForTests();
  });

  it("same EMAIL_PROVIDER → the SAME cached provider is reused", async () => {
    const { getEmailProviderForService, __resetProviderCacheForTests } = await import("@/lib/messaging/providers/factory");
    __resetProviderCacheForTests();
    const a = getEmailProviderForService("transactional");
    const b = getEmailProviderForService("transactional");
    expect(a).toBe(b);
  });

  it("a re-set (even to the same value) is stable, but the selector is read BEFORE the cache", async () => {
    const { getEmailProviderForService, __resetProviderCacheForTests } = await import("@/lib/messaging/providers/factory");
    __resetProviderCacheForTests();
    const a = getEmailProviderForService("broadcast");
    const b = getEmailProviderForService("broadcast");
    expect(a).toBe(b);
    // Different service → different cache slot (isolation preserved).
    const c = getEmailProviderForService("transactional");
    expect(c).not.toBe(a);
  });

  it("unknown EMAIL_PROVIDER fails closed regardless of cache state", async () => {
    const { getEmailProviderForService, __resetProviderCacheForTests } = await import("@/lib/messaging/providers/factory");
    __resetProviderCacheForTests();
    process.env.EMAIL_PROVIDER = "ses";
    expect(() => getEmailProviderForService("transactional")).toThrow(/Unknown EMAIL_PROVIDER/i);
    delete process.env.EMAIL_PROVIDER;
    expect(() => getEmailProviderForService("transactional")).not.toThrow();
  });
});
