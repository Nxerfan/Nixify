/**
 * Phase 13 — Localized OTP Messaging tests.
 *
 * Coverage:
 *   - Pure renderer tests: en/fa × sign_up/sign_in/password_reset
 *   - Persian digit correctness (U+06F0–F9, NOT Arabic-Indic U+0660–69)
 *   - OTP digits remain ASCII (never Persian numerals)
 *   - HTML lang/dir correctness
 *   - Production-path locale integration (DB-gated)
 *   - BrandKit preservation (localized + branded appName)
 *   - EmailTheme preservation (custom theme not bypassed)
 *   - Provider call-count: one send = one transport.send
 *   - Render failure → bounded log + system fallback, ONE provider send
 *     (RE-AUDIT CORRECTION — previously expected zero sends/rejection)
 *   - Purpose/resend production-path tests
 *   - Security regressions: HMAC/TTL/attempts/single-use unchanged
 *
 * Gated: requires TEST_DATABASE_URL + RUN_OTP_LOCALIZATION=1 for DB tests.
 * Pure renderer tests run without DB.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import {
  renderOtpEmail,
  purposeToEmailPurpose,
  OTP_EMAIL_COPY,
} from "@/lib/otp/email-renderer";
import {
  OTP_LENGTH,
  OTP_TTL_MS,
  OTP_MAX_ATTEMPTS,
  generateOtpCode,
  hashOtpCode,
  constantTimeVerify,
  decideOtp,
} from "@/lib/otp/generator";
import { issueOtp } from "@/lib/otp/verifier";
import { resolveRequestUserLocale } from "@/lib/i18n/resolve";
import type { MailMessage } from "@/lib/mail/transport";

const RUN = process.env.RUN_OTP_LOCALIZATION === "1";
const CODE = "123456";
const MINS = 10;

// ─── Pure renderer tests (no DB) ──────────────────────────────────────────

describe("OTP email renderer — pure tests", () => {
  describe("en + sign_up", () => {
    it("subject contains 'sign-up verification code'", () => {
      const r = renderOtpEmail({ locale: "en", purpose: "sign_up", code: CODE });
      expect(r.subject).toContain("sign-up verification code");
    });
    it("text contains the code + 'expires in 10 minutes'", () => {
      const r = renderOtpEmail({ locale: "en", purpose: "sign_up", code: CODE, expiresInMinutes: MINS });
      expect(r.text).toContain(CODE);
      expect(r.text).toContain("expires in 10 minutes");
    });
    it("html has lang=en dir=ltr", () => {
      const r = renderOtpEmail({ locale: "en", purpose: "sign_up", code: CODE });
      expect(r.html).toContain('lang="en"');
      expect(r.html).toContain('dir="ltr"');
    });
    it("OTP is ASCII + LTR in HTML", () => {
      const r = renderOtpEmail({ locale: "en", purpose: "sign_up", code: CODE });
      expect(r.html).toContain('dir="ltr"');
      expect(r.html).toContain(CODE);
    });
  });

  describe("fa + sign_up", () => {
    it("subject contains Persian 'ثبت‌نام'", () => {
      const r = renderOtpEmail({ locale: "fa", purpose: "sign_up", code: CODE });
      expect(r.subject).toContain("ثبت‌نام");
    });
    it("text contains the code (ASCII) + Persian expiry", () => {
      const r = renderOtpEmail({ locale: "fa", purpose: "sign_up", code: CODE, expiresInMinutes: MINS });
      expect(r.text).toContain(CODE);
      expect(r.text).toContain("معتبر");
    });
    it("html has lang=fa dir=rtl", () => {
      const r = renderOtpEmail({ locale: "fa", purpose: "sign_up", code: CODE });
      expect(r.html).toContain('lang="fa"');
      expect(r.html).toContain('dir="rtl"');
    });
    it("OTP is ASCII + LTR inside RTL HTML", () => {
      const r = renderOtpEmail({ locale: "fa", purpose: "sign_up", code: CODE });
      expect(r.html).toContain('dir="ltr"');
      expect(r.html).toContain(CODE);
    });
  });

  describe("en + sign_in", () => {
    it("subject contains 'sign-in code'", () => {
      const r = renderOtpEmail({ locale: "en", purpose: "sign_in", code: CODE });
      expect(r.subject).toContain("sign-in code");
    });
    it("text differs from sign_up", () => {
      const signIn = renderOtpEmail({ locale: "en", purpose: "sign_in", code: CODE });
      const signUp = renderOtpEmail({ locale: "en", purpose: "sign_up", code: CODE });
      expect(signIn.text).not.toBe(signUp.text);
    });
  });

  describe("fa + sign_in", () => {
    it("subject contains Persian 'ورود'", () => {
      const r = renderOtpEmail({ locale: "fa", purpose: "sign_in", code: CODE });
      expect(r.subject).toContain("ورود");
    });
    it("text differs from sign_up", () => {
      const signIn = renderOtpEmail({ locale: "fa", purpose: "sign_in", code: CODE });
      const signUp = renderOtpEmail({ locale: "fa", purpose: "sign_up", code: CODE });
      expect(signIn.text).not.toBe(signUp.text);
    });
  });

  describe("password_reset", () => {
    it("en subject contains 'password reset'", () => {
      const r = renderOtpEmail({ locale: "en", purpose: "password_reset", code: CODE });
      expect(r.subject).toContain("password reset");
    });
    it("fa subject contains Persian 'بازنشانی رمز عبور'", () => {
      const r = renderOtpEmail({ locale: "fa", purpose: "password_reset", code: CODE });
      expect(r.subject).toContain("بازنشانی رمز عبور");
    });
  });

  describe("Persian digit correctness", () => {
    it("expiry uses Persian digits (U+06F0–F9), NOT Arabic-Indic (U+0660–69)", () => {
      const r = renderOtpEmail({ locale: "fa", purpose: "sign_up", code: CODE, expiresInMinutes: MINS });
      // Persian digit ۱ is U+06F1
      const hasPersianOne = [...r.text].some(c => c.charCodeAt(0) === 0x06F1);
      expect(hasPersianOne).toBe(true);
      // Arabic-Indic digit ١ is U+0661 — must NOT appear
      const hasArabicIndicOne = [...r.text].some(c => c.charCodeAt(0) === 0x0661);
      expect(hasArabicIndicOne).toBe(false);
    });
    it("Persian '۱۰' (not Arabic-Indic '١٠') appears in fa expiry", () => {
      const r = renderOtpEmail({ locale: "fa", purpose: "sign_up", code: CODE, expiresInMinutes: MINS });
      expect(r.text).toContain("۱۰");
      expect(r.text).not.toContain("١٠");
    });
  });

  describe("OTP digits remain ASCII", () => {
    it("code is never converted to Persian numerals", () => {
      const r = renderOtpEmail({ locale: "fa", purpose: "sign_up", code: CODE });
      expect(r.text).toContain("123456");
      expect(r.html).toContain("123456");
      // Persian digit ۱۲۳۴۵۶ must NOT appear
      expect(r.text).not.toContain("۱۲۳۴۵۶");
    });
  });

  describe("text and HTML agree", () => {
    it("en sign_up: same code, same expiry meaning", () => {
      const r = renderOtpEmail({ locale: "en", purpose: "sign_up", code: CODE, expiresInMinutes: MINS });
      expect(r.text).toContain(CODE);
      expect(r.html).toContain(CODE);
      expect(r.text).toContain("10 minutes");
      expect(r.html).toContain("10 minutes");
    });
    it("fa sign_up: same code, same expiry meaning", () => {
      const r = renderOtpEmail({ locale: "fa", purpose: "sign_up", code: CODE, expiresInMinutes: MINS });
      expect(r.text).toContain(CODE);
      expect(r.html).toContain(CODE);
    });
  });

  describe("purposeToEmailPurpose mapping", () => {
    it("signup → sign_up", () => {
      expect(purposeToEmailPurpose("signup")).toBe("sign_up");
    });
    it("login → sign_in", () => {
      expect(purposeToEmailPurpose("login")).toBe("sign_in");
    });
    it("reset → password_reset", () => {
      expect(purposeToEmailPurpose("reset")).toBe("password_reset");
    });
  });

  describe("copy table is exhaustive", () => {
    it("has entries for all Locale × OtpEmailPurpose combinations", () => {
      const locales = ["en", "fa"] as const;
      const purposes = ["sign_up", "sign_in", "password_reset"] as const;
      for (const loc of locales) {
        for (const purp of purposes) {
          expect(OTP_EMAIL_COPY[loc][purp]).toBeDefined();
          expect(OTP_EMAIL_COPY[loc][purp].subject).toBeTruthy();
          expect(typeof OTP_EMAIL_COPY[loc][purp].text).toBe("function");
          expect(typeof OTP_EMAIL_COPY[loc][purp].html).toBe("function");
        }
      }
    });
  });
});

// ─── Security regression tests (no DB) ────────────────────────────────────

describe("OTP security regressions (Phase 13 did not alter)", () => {
  it("OTP_LENGTH is 6", () => {
    expect(OTP_LENGTH).toBe(6);
  });
  it("OTP_TTL_MS is 10 minutes", () => {
    expect(OTP_TTL_MS).toBe(10 * 60 * 1000);
  });
  it("OTP_MAX_ATTEMPTS is 5", () => {
    expect(OTP_MAX_ATTEMPTS).toBe(5);
  });
  it("generateOtpCode returns 6 ASCII digits", () => {
    const code = generateOtpCode();
    expect(code).toMatch(/^[0-9]{6}$/);
  });
  it("hashOtpCode returns a Buffer (HMAC-SHA256 = 32 bytes)", () => {
    const hash = hashOtpCode("123456", "test-pepper");
    expect(hash).toBeInstanceOf(Buffer);
    expect(hash.length).toBe(32);
  });
  it("constantTimeVerify returns true for matching code", () => {
    const hash = hashOtpCode("123456", "test-pepper");
    expect(constantTimeVerify("123456", hash, "test-pepper")).toBe(true);
  });
  it("constantTimeVerify returns false for mismatched code", () => {
    const hash = hashOtpCode("123456", "test-pepper");
    expect(constantTimeVerify("999999", hash, "test-pepper")).toBe(false);
  });
  it("decideOtp returns 'not_found' for null record", () => {
    expect(decideOtp(null, "123456", "pepper", new Date())).toBe("not_found");
  });
  it("decideOtp returns 'already_used' for consumed code", () => {
    const now = new Date();
    const record = {
      id: 1, requestId: "test", targetEmail: "test@example.com",
      codeHash: Buffer.from(hashOtpCode("123456", "pepper")),
      purpose: "signup" as const, attempts: 0, maxAttempts: 5,
      expiresAt: new Date(now.getTime() + 60000), consumedAt: now,
      userId: null, environment: null, createdAt: now,
    };
    expect(decideOtp(record, "123456", "pepper", now)).toBe("already_used");
  });
  it("decideOtp returns 'expired' for past-expiry code", () => {
    const now = new Date();
    const record = {
      id: 1, requestId: "test", targetEmail: "test@example.com",
      codeHash: Buffer.from(hashOtpCode("123456", "pepper")),
      purpose: "signup" as const, attempts: 0, maxAttempts: 5,
      expiresAt: new Date(now.getTime() - 60000), consumedAt: null,
      userId: null, environment: null, createdAt: now,
    };
    expect(decideOtp(record, "123456", "pepper", now)).toBe("expired");
  });
});

// ─── DB-gated production-path tests ──────────────────────────────────────

describe.skipIf(!RUN)("OTP production-path locale integration (Phase 13)", () => {
  // These tests exercise the REAL issueOtp() function with the locale parameter,
  // REAL resolveRequestUserLocale(), REAL OTP row creation, and a mock transport.
  // They require TEST_DATABASE_URL + RUN_OTP_LOCALIZATION=1.

  let testUserIds: number[] = [];

  /** Build a real NextRequest for locale resolution tests. */
  function makeReq(opts: {
    geoCountry?: string;
    acceptLanguage?: string;
    cookie?: string;
    url?: string;
  }): Request {
    const headers: Record<string, string> = {};
    if (opts.geoCountry) headers["x-vercel-ip-country"] = opts.geoCountry;
    if (opts.acceptLanguage) headers["accept-language"] = opts.acceptLanguage;
    if (opts.cookie) headers["cookie"] = opts.cookie;
    const url = opts.url ?? "http://localhost:3000/";
    return new Request(url, { method: "GET", headers });
  }

  /** Deterministic test transport that records all send calls. */
  function makeTestTransport() {
    const calls: MailMessage[] = [];
    const transport = {
      send: async (msg: MailMessage): Promise<{ messageId: string; accepted: string[]; rejected: Array<{ recipient: string; response?: string }> }> => {
        calls.push(msg);
        return { messageId: "test-" + calls.length, accepted: [String(msg.to ?? '').toLowerCase()], rejected: [] };
      },
    };
    return { transport, calls };
  }

  afterAll(async () => {
    // Cleanup test users + their OTP rows.
    if (testUserIds.length > 0) {
      await db.otpCode.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.brandKit.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.emailTheme.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.usageTracking.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.user.deleteMany({ where: { id: { in: testUserIds } } });
    }
    await db.$disconnect();
  });

  it("signup/no-user + Iran Geo → fa sign_up email", async () => {
    expect.hasAssertions();
    const req = makeReq({ geoCountry: "IR" });
    const locale = await resolveRequestUserLocale({ request: req, userId: null });
    expect(locale).toBe("fa");

    const { transport, calls } = makeTestTransport();
    const email = `otp-test-${Date.now()}-fa@example.com`;
    const result = await issueOtp({
      email,
      purpose: "signup",
      locale,
      transport,
      skipEmailRateLimit: true,
      ip: null,
    });

    expect(result.code).toMatch(/^[0-9]{6}$/);
    expect(calls.length).toBe(1);
    expect(calls[0].subject).toContain("ثبت‌نام");
    expect(calls[0].html).toContain('lang="fa"');
    expect(calls[0].html).toContain('dir="rtl"');
    expect(calls[0].html).toContain(result.code);
    expect(calls[0].text).toContain(result.code);
  });

  it("signup/no-user + fa Accept-Language → fa sign_up email", async () => {
    expect.hasAssertions();
    const req = makeReq({ acceptLanguage: "fa" });
    const locale = await resolveRequestUserLocale({ request: req, userId: null });
    expect(locale).toBe("fa");

    const { transport, calls } = makeTestTransport();
    const email = `otp-test-${Date.now()}-faal@example.com`;
    const result = await issueOtp({
      email, purpose: "signup", locale, transport,
      skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    expect(calls[0].subject).toContain("ثبت‌نام");
  });

  it("signup/no-user + no locale signal → en sign_up email", async () => {
    expect.hasAssertions();
    const req = makeReq({});
    const locale = await resolveRequestUserLocale({ request: req, userId: null });
    expect(locale).toBe("en");

    const { transport, calls } = makeTestTransport();
    const email = `otp-test-${Date.now()}-en@example.com`;
    const result = await issueOtp({
      email, purpose: "signup", locale, transport,
      skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    expect(calls[0].subject).toContain("sign-up verification code");
    expect(calls[0].html).toContain('lang="en"');
    expect(calls[0].html).toContain('dir="ltr"');
  });

  it("signup/no-user + cookie=en + Iran Geo → en sign_up email", async () => {
    expect.hasAssertions();
    const req = makeReq({ cookie: "mg_locale=en", geoCountry: "IR" });
    const locale = await resolveRequestUserLocale({ request: req, userId: null });
    expect(locale).toBe("en");

    const { transport, calls } = makeTestTransport();
    const email = `otp-test-${Date.now()}-cookie-en@example.com`;
    await issueOtp({
      email, purpose: "signup", locale, transport,
      skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    expect(calls[0].subject).toContain("sign-up verification code");
    expect(calls[0].html).toContain('lang="en"');
  });

  it("existing sign-in user pref=en + Iran Geo → en sign_in email", async () => {
    expect.hasAssertions();
    // Create a test user with preferredLocale=en.
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-test-signin-en-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "FREE",
        preferredLocale: "en",
      },
    });
    testUserIds.push(user.id);

    const req = makeReq({ geoCountry: "IR" });
    const locale = await resolveRequestUserLocale({ request: req, userId: user.id });
    expect(locale).toBe("en"); // user preference wins over Geo

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "login", userId: user.id,
      locale, transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    expect(calls[0].subject).toContain("sign-in code");
    expect(calls[0].html).toContain('lang="en"');
  });

  it("existing sign-in user pref=fa + non-Iran Geo → fa sign_in email", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-test-signin-fa-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "FREE",
        preferredLocale: "fa",
      },
    });
    testUserIds.push(user.id);

    const req = makeReq({ geoCountry: "US" });
    const locale = await resolveRequestUserLocale({ request: req, userId: user.id });
    expect(locale).toBe("fa");

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "login", userId: user.id,
      locale, transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    expect(calls[0].subject).toContain("ورود");
    expect(calls[0].html).toContain('lang="fa"');
    expect(calls[0].html).toContain('dir="rtl"');
  });

  it("existing user pref=null + Iran Geo → fa sign_in email", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-test-signin-null-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "FREE",
        preferredLocale: null,
      },
    });
    testUserIds.push(user.id);

    const req = makeReq({ geoCountry: "IR" });
    const locale = await resolveRequestUserLocale({ request: req, userId: user.id });
    expect(locale).toBe("fa");

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "login", userId: user.id,
      locale, transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    expect(calls[0].subject).toContain("ورود");
  });

  it("one OTP send → exactly one transport.send() call", async () => {
    expect.hasAssertions();
    const { transport, calls } = makeTestTransport();
    const email = `otp-test-callcount-${Date.now()}@example.com`;
    await issueOtp({
      email, purpose: "signup", locale: "en", transport,
      skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    expect(calls[0].to).toBe(email);
    expect(calls[0].subject).toBeTruthy();
    expect(calls[0].text).toBeTruthy();
    expect(calls[0].html).toBeTruthy();
  });

  it("OTP row is actually created by issueOtp()", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { transport } = makeTestTransport();
    const email = `otp-test-row-${Date.now()}@example.com`;
    const result = await issueOtp({
      email, purpose: "signup", locale: "en", transport,
      skipEmailRateLimit: true, ip: null,
    });

    const row = await db.otpCode.findFirst({
      where: { requestId: result.requestId },
    });
    expect(row).not.toBeNull();
    expect(row!.targetEmail).toBe(email);
    expect(row!.purpose).toBe("signup");
    expect(row!.attempts).toBe(0);
    expect(row!.consumedAt).toBeNull();
    expect(row!.codeHash).toBeInstanceOf(Uint8Array);
  });
});

// ─── DB-gated BrandKit + EmailTheme preservation tests ───────────────────

describe.skipIf(!RUN)("OTP BrandKit + EmailTheme preservation (Phase 13)", () => {
  let testUserIds: number[] = [];

  function makeTestTransport() {
    const calls: MailMessage[] = [];
    const transport = {
      send: async (msg: MailMessage): Promise<{ messageId: string; accepted: string[]; rejected: Array<{ recipient: string; response?: string }> }> => {
        calls.push(msg);
        return { messageId: "test-" + calls.length, accepted: [String(msg.to ?? '').toLowerCase()], rejected: [] };
      },
    };
    return { transport, calls };
  }

  afterAll(async () => {
    if (testUserIds.length > 0) {
      await db.otpCode.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.brandKit.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.emailTheme.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.usageTracking.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.user.deleteMany({ where: { id: { in: testUserIds } } });
    }
  });

  it("FREE user → system appName 'Nixify' in localized email", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-test-brand-free-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "FREE", preferredLocale: "fa",
      },
    });
    testUserIds.push(user.id);

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "signup", userId: user.id,
      locale: "fa", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    // FREE users always see system appName "Nixify".
    expect(calls[0].text).toContain("Nixify");
  });

  it("PRO user with BrandKit.appName → branded appName in localized email", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-test-brand-pro-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "PRO", preferredLocale: "fa",
      },
    });
    testUserIds.push(user.id);

    // Create a BrandKit with a custom appName.
    await db.brandKit.create({
      data: { userId: user.id, appName: "AcmeCorp" },
    });

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "signup", userId: user.id,
      locale: "fa", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    // The branded appName should appear, not "Nixify".
    expect(calls[0].text).toContain("AcmeCorp");
    expect(calls[0].html).toContain("AcmeCorp");
    // Persian locale should still be applied.
    expect(calls[0].html).toContain('lang="fa"');
    expect(calls[0].html).toContain('dir="rtl"');
  });

  it("active custom EmailTheme → theme renderer used (not bypassed)", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const { getTemplate } = await import("@/lib/email-themes/templates");
    const user = await db.user.create({
      data: {
        email: `otp-test-theme-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "PRO", preferredLocale: "fa",
      },
    });
    testUserIds.push(user.id);

    // Get the real minimal template config.
    const template = getTemplate("minimal");
    expect(template).toBeDefined();

    // Create an active EmailTheme for signup using the template's default config.
    await db.emailTheme.create({
      data: {
        userId: user.id,
        name: "Custom Theme",
        templateId: "minimal",
        purpose: "signup",
        isActive: true,
        config: JSON.stringify(template!.config),
      },
    });

    const { transport, calls } = makeTestTransport();
    const result = await issueOtp({
      email: user.email, purpose: "signup", userId: user.id,
      locale: "fa", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    // The OTP code should appear in the theme's HTML (theme renderer was used).
    expect(calls[0].html).toContain(result.code);
    // POSITIVE theme-specific marker: the theme renderer outputs a "dark-mode"
    // CSS class for dark mode support — this is produced ONLY by the theme
    // renderer, never by the localized system fallback. This proves the theme
    // renderer was used (not the system fallback).
    expect(calls[0].html).toContain("dark-mode");
    // Custom theme content is NOT auto-translated — the Persian system heading
    // "تأیید ایمیل" should NOT appear (that's the system fallback heading).
    expect(calls[0].html).not.toContain("تأیید ایمیل");
  });

  it("no active theme → localized system renderer used", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-test-no-theme-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "FREE", preferredLocale: "fa",
      },
    });
    testUserIds.push(user.id);

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "signup", userId: user.id,
      locale: "fa", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    // No custom theme → localized system renderer.
    expect(calls[0].subject).toContain("ثبت‌نام");
    expect(calls[0].html).toContain('lang="fa"');
    expect(calls[0].html).toContain('dir="rtl"');
  });

  it("selected theme render failure → logged + system fallback, transport.send = 1", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-test-render-fail-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "PRO", preferredLocale: "fa",
      },
    });
    testUserIds.push(user.id);

    // Create an active EmailTheme with a DELIBERATELY MALFORMED config.
    // The theme will be SELECTED (isActive=true, purpose="signup"), but
    // JSON.parse will succeed and the strict schema parse (parseThemeConfig)
    // will FAIL because the config doesn't match the ThemeConfig shape
    // (unknown key + every required section missing).
    await db.emailTheme.create({
      data: {
        userId: user.id,
        name: "Broken Theme",
        templateId: "minimal",
        purpose: "signup",
        isActive: true,
        // Valid JSON but structurally invalid as a ThemeConfig — missing
        // all required fields (background, header, otpCard, etc.).
        config: JSON.stringify({ invalidField: "not a real theme config" }),
      },
    });

    const { transport, calls } = makeTestTransport();

    // RE-AUDIT CORRECTION (old assertion encoded the availability defect):
    // the previous contract expected issueOtp to REJECT when the selected
    // theme failed to render — a corrupt/broken theme BRICKED OTP delivery
    // for the purpose (transport.send = 0, user locked out). A theme render
    // failure is now an availability fail-safe: the failure is logged and
    // the OTP is still delivered via the canonical localized system
    // renderer — exactly ONE provider send.
    const result = await issueOtp({
      email: user.email, purpose: "signup", userId: user.id,
      locale: "fa", transport, skipEmailRateLimit: true, ip: null,
    });

    // The transport MUST have been called — the OTP is delivered.
    expect(calls.length).toBe(1);
    expect(calls[0].html).toContain(result.code);
    // System-rendered content: the localized fallback renderer ran (fa locale).
    expect(calls[0].html).toContain('lang="fa"');
    expect(calls[0].html).toContain('dir="rtl"');
    expect(calls[0].subject).toContain("ثبت‌نام");
    // NO theme markup: the theme renderer (which emits the "dark-mode" CSS
    // class) was NOT used — the broken config was not silently rendered.
    expect(calls[0].html).not.toContain("dark-mode");

    // The OTP row was created and remains unconsumed (unchanged semantics).
    const row = await db.otpCode.findFirst({
      where: { targetEmail: user.email, purpose: "signup" },
      orderBy: { createdAt: "desc" },
    });
    expect(row).not.toBeNull();
    expect(row!.consumedAt).toBeNull(); // never verified
  });
});

// ─── DB-gated purpose + resend tests ─────────────────────────────────────

describe.skipIf(!RUN)("OTP purpose + resend production-path tests (Phase 13)", () => {
  let testUserIds: number[] = [];

  function makeTestTransport() {
    const calls: MailMessage[] = [];
    const transport = {
      send: async (msg: MailMessage): Promise<{ messageId: string; accepted: string[]; rejected: Array<{ recipient: string; response?: string }> }> => {
        calls.push(msg);
        return { messageId: "test-" + calls.length, accepted: [String(msg.to ?? '').toLowerCase()], rejected: [] };
      },
    };
    return { transport, calls };
  }

  afterAll(async () => {
    if (testUserIds.length > 0) {
      await db.otpCode.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.usageTracking.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.user.deleteMany({ where: { id: { in: testUserIds } } });
    }
  });

  it("signup issue → sign_up copy", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-test-purpose-signup-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "FREE", preferredLocale: "en",
      },
    });
    testUserIds.push(user.id);

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "signup", userId: user.id,
      locale: "en", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls[0].subject).toContain("sign-up verification code");
  });

  it("signup resend → sign_up copy (purpose preserved)", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-test-resend-signup-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "FREE", preferredLocale: "en",
      },
    });
    testUserIds.push(user.id);

    const { transport, calls } = makeTestTransport();
    // First send
    await issueOtp({
      email: user.email, purpose: "signup", userId: user.id,
      locale: "en", transport, skipEmailRateLimit: true, ip: null,
    });
    // Resend
    await issueOtp({
      email: user.email, purpose: "signup", userId: user.id,
      locale: "en", transport, isResend: true,
      skipEmailRateLimit: true, ip: null,
    });

    // Both emails should have sign_up copy.
    expect(calls.length).toBe(2);
    expect(calls[0].subject).toContain("sign-up verification code");
    expect(calls[1].subject).toContain("sign-up verification code");
  });

  it("login issue → sign_in copy", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-test-purpose-login-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "FREE", preferredLocale: "en",
      },
    });
    testUserIds.push(user.id);

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "login", userId: user.id,
      locale: "en", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls[0].subject).toContain("sign-in code");
  });

  it("login resend → sign_in copy (purpose preserved)", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-test-resend-login-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "FREE", preferredLocale: "en",
      },
    });
    testUserIds.push(user.id);

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "login", userId: user.id,
      locale: "en", transport, skipEmailRateLimit: true, ip: null,
    });
    await issueOtp({
      email: user.email, purpose: "login", userId: user.id,
      locale: "en", transport, isResend: true,
      skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(2);
    expect(calls[0].subject).toContain("sign-in code");
    expect(calls[1].subject).toContain("sign-in code");
  });

  it("forgot-password → password_reset copy", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-test-purpose-reset-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "FREE", preferredLocale: "en",
      },
    });
    testUserIds.push(user.id);

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "reset", userId: user.id,
      locale: "en", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls[0].subject).toContain("password reset");
  });
});

// ─── DB-gated account-deletion email regression (BLOCKER 2) ───────────────
//
// account_deletion is a DESTRUCTIVE action — the OTP email must ALWAYS be
// unmistakably an account-deletion verification email in the resolved locale,
// regardless of any active custom EmailTheme. These tests prove the
// short-circuit in renderEmailForPurpose() works end-to-end through issueOtp().

describe.skipIf(!RUN)("Account-deletion email never looks like sign-in (BLOCKER 2)", () => {
  let testUserIds: number[] = [];

  function makeTestTransport() {
    const calls: MailMessage[] = [];
    const transport = {
      send: async (msg: MailMessage): Promise<{ messageId: string; accepted: string[]; rejected: Array<{ recipient: string; response?: string }> }> => {
        calls.push(msg);
        return { messageId: "test-" + calls.length, accepted: [String(msg.to ?? '').toLowerCase()], rejected: [] };
      },
    };
    return { transport, calls };
  }

  afterAll(async () => {
    if (testUserIds.length > 0) {
      await db.otpCode.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.brandKit.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.emailTheme.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.usageTracking.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.user.deleteMany({ where: { id: { in: testUserIds } } });
    }
  });

  it("account_deletion + NO custom theme → deletion-specific EN email", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-deletion-en-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "FREE", preferredLocale: "en",
      },
    });
    testUserIds.push(user.id);

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "account_deletion", userId: user.id,
      locale: "en", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    // Subject must be deletion-specific (EN).
    expect(calls[0].subject.toLowerCase()).toContain("deletion");
    expect(calls[0].subject.toLowerCase()).not.toContain("sign-in");
    expect(calls[0].subject.toLowerCase()).not.toContain("sign in");
    expect(calls[0].subject.toLowerCase()).not.toContain("login");
    // Body must contain the deletion-specific copy.
    expect(calls[0].text.toLowerCase()).toContain("deletion");
    expect(calls[0].html).toContain("Delete your account");
  });

  it("account_deletion + NO custom theme → deletion-specific FA email", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-deletion-fa-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "FREE", preferredLocale: "fa",
      },
    });
    testUserIds.push(user.id);

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "account_deletion", userId: user.id,
      locale: "fa", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    // Subject must be deletion-specific (FA): "کد حذف حساب Nixify".
    expect(calls[0].subject).toContain("حذف حساب");
    expect(calls[0].subject).not.toContain("ورود");
    // HTML must use lang="fa" dir="rtl".
    expect(calls[0].html).toContain('lang="fa"');
    expect(calls[0].html).toContain('dir="rtl"');
    // Body must contain the Persian deletion heading.
    expect(calls[0].html).toContain("حذف حساب");
    // OTP must remain ASCII six digits.
    expect(calls[0].text).toMatch(/\b\d{6}\b/);
    expect(calls[0].html).toMatch(/dir="ltr"[^>]*>\s*\d{6}\s*</);
    // Expiry minutes must be Persian digits in the prose.
    expect(calls[0].text).toMatch(/[۰-۹]/);
    expect(calls[0].html).toMatch(/[۰-۹]/);
  });

  it("account_deletion + active `all` EmailTheme does NOT become 'Sign-in code'", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const { getTemplate } = await import("@/lib/email-themes/templates");
    const user = await db.user.create({
      data: {
        email: `otp-deletion-theme-all-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "PRO", preferredLocale: "en",
      },
    });
    testUserIds.push(user.id);

    // Create an active theme with purpose="all" — this is the exact
    // configuration that previously produced "Nixify: Sign-in code".
    const template = getTemplate("minimal");
    expect(template).toBeDefined();
    await db.emailTheme.create({
      data: {
        userId: user.id,
        name: "All-purpose Theme",
        templateId: "minimal",
        purpose: "all",
        isActive: true,
        config: JSON.stringify(template!.config),
      },
    });

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "account_deletion", userId: user.id,
      locale: "en", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    // CRITICAL: subject must NOT be "Sign-in code" — must be deletion-specific.
    expect(calls[0].subject.toLowerCase()).not.toContain("sign-in");
    expect(calls[0].subject.toLowerCase()).not.toContain("sign in");
    expect(calls[0].subject.toLowerCase()).not.toContain("login");
    expect(calls[0].subject.toLowerCase()).toContain("deletion");
    // HTML body must contain the deletion-specific heading.
    expect(calls[0].html).toContain("Delete your account");
    // And must NOT contain the generic theme's "dark-mode" marker (which would
    // prove the theme renderer was used — account_deletion bypasses it).
    expect(calls[0].html).not.toContain("dark-mode");
  });

  it("account_deletion + matching `account_deletion` EmailTheme still remains deletion-specific", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const { getTemplate } = await import("@/lib/email-themes/templates");
    const user = await db.user.create({
      data: {
        email: `otp-deletion-theme-match-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "PRO", preferredLocale: "fa",
      },
    });
    testUserIds.push(user.id);

    // Even a purpose-matching theme must NOT take over the rendering.
    const template = getTemplate("minimal");
    expect(template).toBeDefined();
    await db.emailTheme.create({
      data: {
        userId: user.id,
        name: "Deletion-matching Theme",
        templateId: "minimal",
        purpose: "account_deletion",
        isActive: true,
        config: JSON.stringify(template!.config),
      },
    });

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "account_deletion", userId: user.id,
      locale: "fa", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    // Persian deletion-specific subject.
    expect(calls[0].subject).toContain("حذف حساب");
    expect(calls[0].html).toContain('lang="fa"');
    expect(calls[0].html).toContain('dir="rtl"');
    // The generic theme renderer must NOT have been invoked.
    expect(calls[0].html).not.toContain("dark-mode");
  });

  it("existing signup behavior with a custom theme is unchanged (theme IS used)", async () => {
    // Regression guard: the account_deletion short-circuit must NOT break
    // the existing signup + custom-theme behavior.
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const { getTemplate } = await import("@/lib/email-themes/templates");
    const user = await db.user.create({
      data: {
        email: `otp-signup-theme-regression-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "PRO", preferredLocale: "fa",
      },
    });
    testUserIds.push(user.id);

    const template = getTemplate("minimal");
    expect(template).toBeDefined();
    await db.emailTheme.create({
      data: {
        userId: user.id,
        name: "Signup Theme",
        templateId: "minimal",
        purpose: "signup",
        isActive: true,
        config: JSON.stringify(template!.config),
      },
    });

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "signup", userId: user.id,
      locale: "fa", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    // Signup with a custom theme still uses the theme renderer (not bypassed).
    expect(calls[0].html).toContain("dark-mode");
    // Subject is the theme-style subject (app name + heading).
    expect(calls[0].subject).toContain("Verify your email");
  });

  it("FA HTML footer does not contain the shared English boilerplate sentences", async () => {
    expect.hasAssertions();
    const { db } = await import("@/lib/db");
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-deletion-fa-footer-${Date.now()}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true, plan: "FREE", preferredLocale: "fa",
      },
    });
    testUserIds.push(user.id);

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: user.email, purpose: "account_deletion", userId: user.id,
      locale: "fa", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    const html = calls[0].html;
    // The FA HTML must NOT contain the hardcoded English footer sentences.
    expect(html).not.toContain("This message was sent to");
    expect(html).not.toContain("Add this address to your contacts");
    expect(html).not.toContain("All rights reserved");
    expect(html).not.toContain("Secure verification");
    // It MUST contain the Persian equivalents.
    expect(html).toContain("این پیام به");
    expect(html).toContain("برای اینکه ایمیل‌های آینده در پوشه هرزنامه قرار نگیرند");
    expect(html).toContain("تمامی حقوق محفوظ است");
    expect(html).toContain("تأیید امن");
  });
});


// ─── H12 (deep audit): OTP subject injection + entitlement gate ------------
//
// The BrandKit appName is interpolated into the OTP email subject
// (`${appName}: ${heading}`) on the custom-theme path. Legacy DB rows (or
// other write paths) can carry control characters the save-boundary schema
 // rejects today — the renderer must sanitize at the RENDER boundary
// (defense in depth), and the branding gate must be the CANONICAL
// BRAND_KIT entitlement (canAccess), never the raw plan string.

describe.skipIf(!RUN)("OTP appName sanitization + entitlement gate (H12)", () => {
  const testUserIds: number[] = [];

  function makeTestTransport() {
    const calls: MailMessage[] = [];
    const transport = {
      send: async (msg: MailMessage): Promise<{ messageId: string; accepted: string[]; rejected: Array<{ recipient: string; response?: string }> }> => {
        calls.push(msg);
        return { messageId: "test-" + (calls.length + 1), accepted: [String(msg.to ?? "").toLowerCase()], rejected: [] };
      },
    };
    return { transport, calls };
  }

  async function makeUser(prefix: string, plan: "FREE" | "PRO"): Promise<number> {
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-h12-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan,
        preferredLocale: "en",
      },
    });
    testUserIds.push(user.id);
    return user.id;
  }

  afterAll(async () => {
    if (testUserIds.length > 0) {
      await db.otpCode.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.brandKit.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.emailTheme.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.usageTracking.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.user.deleteMany({ where: { id: { in: testUserIds } } });
    }
    await db.$disconnect();
  });

  it("H12: a legacy BrandKit appName with CR/LF cannot inject into the OTP subject (render-boundary sanitization)", async () => {
    const userId = await makeUser("inject", "PRO");
    // Written DIRECTLY to the DB — bypasses the brand-kit API's save-boundary
    // validation (legacy row / other write path).
    await db.brandKit.create({
      data: { userId, appName: "Evil Brand\r\nBCC: victim@evil.example" },
    });

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: `otp-h12-inject-${Date.now()}@example.com`, purpose: "login",
      userId, locale: "en", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    const subject = calls[0].subject ?? "";
    // The subject is a single line with NO control characters, and the
    // injection payload never reaches the transport.
    expect(subject).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(calls[0].text ?? "").not.toContain("victim@evil.example\r");
    expect(calls[0].text ?? "").not.toMatch(/[\r]/);
    // The sanitized name (control chars collapsed to spaces) is displayed.
    expect(calls[0].text).toContain("Evil Brand");
    // 100-char bound.
    expect(calls[0].text!.split("\n")[0].length).toBeLessThanOrEqual(110);
  });

  it("H12: a FREE user with a legacy BrandKit row does NOT get tenant branding (canonical BRAND_KIT entitlement gate)", async () => {
    const userId = await makeUser("free", "FREE");
    // A legacy BrandKit row exists (saved while the user was PRO, or via an
    // ungated path). The OLD render gate read the plan STRING — this test
    // pins the gate to canAccess(BRAND_KIT), which FREE fails.
    await db.brandKit.create({
      data: { userId, appName: "FreeUserBrand" },
    });

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: `otp-h12-free-${Date.now()}@example.com`, purpose: "login",
      userId, locale: "en", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    expect(calls[0].text).not.toContain("FreeUserBrand");
    expect(calls[0].text).toContain("Nixify");
  });

  it("H12: a PRO user with a LEGITIMATE appName still gets branded email (no false positive)", async () => {
    const userId = await makeUser("pro", "PRO");
    await db.brandKit.create({
      data: { userId, appName: "AcmeCorp" },
    });

    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: `otp-h12-pro-${Date.now()}@example.com`, purpose: "login",
      userId, locale: "en", transport, skipEmailRateLimit: true, ip: null,
    });

    expect(calls.length).toBe(1);
    expect(calls[0].text).toContain("AcmeCorp");
    expect(calls[0].subject ?? "").not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  it("H12: a non-string appName passed by an internal caller is coerced to the system name (no '[object Object]')", async () => {
    const userId = await makeUser("nonstring", "PRO");
    const { transport, calls } = makeTestTransport();
    await issueOtp({
      email: `otp-h12-nonstring-${Date.now()}@example.com`, purpose: "login",
      userId, locale: "en", transport, skipEmailRateLimit: true, ip: null,
      // Old code interpolated the raw value: an object would render
      // "[object Object]" into the subject/body.
      appName: { evil: true } as unknown as string,
    });

    expect(calls.length).toBe(1);
    expect(calls[0].text).not.toContain("object Object");
    expect(calls[0].text).toContain("Nixify");
  });
});

// ─── Import db for afterAll cleanup ──────────────────────────────────────
import { db } from "@/lib/db";

// ─── M-DOTP-3 (deep audit): OTP in the delivery state machine --------------
//
// OTP sends are recorded as EmailDelivery rows (sourceType 'otp') so OTP
// bounces/complaints flow through the SAME provider-event + suppression
// machinery as broadcast/transactional mail, and the complaint gate is
// EMAIL-scoped (cross-tenant complaints on the shared sending domain block
// OTP too — the old lookup was tenant-scoped AND skipped ownerless sends).

describe.skipIf(!RUN)("OTP delivery-state-machine integration (M-DOTP-3)", () => {
  const testUserIds: number[] = [];

  function makeTestTransport(opts: { fail?: boolean } = {}) {
    const calls: MailMessage[] = [];
    const transport = {
      send: async (msg: MailMessage): Promise<{ messageId: string; accepted: string[]; rejected: Array<{ recipient: string; response?: string }> }> => {
        if (opts.fail) {
          throw Object.assign(new Error("550 5.1.1 User unknown"), {
            code: "EENVELOPE",
            responseCode: 550,
          });
        }
        calls.push(msg);
        return { messageId: "test-" + (calls.length + 1), accepted: [String(msg.to ?? "").toLowerCase()], rejected: [] };
      },
    };
    return { transport, calls };
  }

  async function makeUser(prefix: string): Promise<number> {
    const { hashPassword } = await import("@/lib/auth/password");
    const user = await db.user.create({
      data: {
        email: `otp-dotp3-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`,
        passwordHash: await hashPassword("testpass123"),
        emailVerified: true,
        plan: "FREE",
        preferredLocale: "en",
      },
    });
    testUserIds.push(user.id);
    return user.id;
  }

  afterAll(async () => {
    if (testUserIds.length > 0) {
      await db.emailDeliveryEvent.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.emailDelivery.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.otpCode.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.otpEvent.deleteMany({ where: { userId: { in: testUserIds } } }).catch(() => {});
      await db.usageTracking.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.suppressionEvent.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.suppressionEntry.deleteMany({ where: { userId: { in: testUserIds } } });
      await db.user.deleteMany({ where: { id: { in: testUserIds } } });
    }
    await db.$disconnect();
  });

  it("M-DOTP-3: an owned OTP send records an EmailDelivery row (sourceType 'otp') and advances it to provider_accepted", async () => {
    const userId = await makeUser("row");
    const { transport } = makeTestTransport();
    const email = `otp-dotp3-row-${Date.now()}@example.com`;

    const result = await issueOtp({
      email, purpose: "login", userId, locale: "en",
      transport, skipEmailRateLimit: true, ip: null,
    });

    const row = await db.emailDelivery.findFirst({
      where: { userId, sourceType: "otp", sourceId: result.requestId },
    });
    expect(row).not.toBeNull();
    expect(row!.currentStatus).toBe("provider_accepted");
    expect(row!.providerMessageId).toBeTruthy();
    expect(row!.acceptedAt).not.toBeNull();
    // The row is still delivered-to-state-machine observable even though OTP
    // is authentication mail (never gated by marketing suppression).
  });

  it("M-DOTP-3: an OTP transport failure is recorded on the delivery row (failed, safe classification)", async () => {
    // Re-audit OTP-A1 — CORRECTED CONTRACT (the old assertion encoded the
    // defect): a synchronous 5xx reject is a REAL BOUNCE, not a neutral
    // "failed" row. The OTP path now drives the SAME synchronous-bounce
    // machinery as the transactional/broadcast paths — the delivery
    // transitions queued→bounced AND the address gets a hard_bounce
    // suppression (previously: no bounce event, no suppression — the OTP
    // class never stopped burning sender reputation on a dead address).
    const userId = await makeUser("fail");
    const { transport } = makeTestTransport({ fail: true });
    const email = `otp-dotp3-fail-${Date.now()}@example.com`;

    await expect(
      issueOtp({
        email, purpose: "login", userId, locale: "en",
        transport, skipEmailRateLimit: true, ip: null,
      }),
    ).rejects.toThrow();

    const row = await db.emailDelivery.findFirst({
      where: { userId, sourceType: "otp" },
    });
    expect(row).not.toBeNull();
    expect(row!.currentStatus).toBe("bounced"); // hard 5xx reject — bounced
    expect(row!.bouncedAt).not.toBeNull();
    expect(row!.lastErrorCode).toBe("bounce_hard");

    // The hard bounce produced a real suppression for the address.
    const suppression = await db.suppressionEntry.findFirst({
      where: { userId, email },
    });
    expect(suppression).not.toBeNull();
    expect(suppression!.reason).toBe("hard_bounce");

    // Re-audit OTP-A4 — the code never reached the mailbox: the row is dead
    // (consumed) and can never be verified by anyone who learns it.
    const otpRow = await db.otpCode.findFirst({ where: { userId, targetEmail: email } });
    expect(otpRow).not.toBeNull();
    expect(otpRow!.consumedAt).not.toBeNull();

    // The OtpEvent audit trail carries the safe bounce classification
    // (never the raw SMTP response text).
    const event = await db.otpEvent.findFirst({
      where: { requestId: otpRow!.requestId, eventType: "sent", status: "error" },
    });
    expect(event).not.toBeNull();
    expect(event!.detail).toBe("otp_bounce_hard");
  });

  it("re-audit OTP-A3: a transport that RESOLVES with the recipient rejected[] is NOT success — same bounce + suppression machinery", async () => {
    const userId = await makeUser("resolvedreject");
    const email = `otp-dotp3-resolved-${Date.now()}@example.com`;
    const transport = {
      send: async (msg: MailMessage) => ({
        messageId: "test-resolved",
        accepted: [],
        rejected: [
          { recipient: String(msg.to ?? "").toLowerCase(), response: "550 5.1.1 User unknown" },
        ],
      }),
    };

    await expect(
      issueOtp({
        email, purpose: "login", userId, locale: "en",
        transport, skipEmailRateLimit: true, ip: null,
      }),
    ).rejects.toThrow("otp_recipient_rejected");

    // Same contract as a thrown 5xx: bounced + suppressed + dead code.
    const row = await db.emailDelivery.findFirst({ where: { userId, sourceType: "otp" } });
    expect(row!.currentStatus).toBe("bounced");
    const suppression = await db.suppressionEntry.findFirst({ where: { userId, email } });
    expect(suppression!.reason).toBe("hard_bounce");
    const otpRow = await db.otpCode.findFirst({ where: { userId, targetEmail: email } });
    expect(otpRow!.consumedAt).not.toBeNull();
  });

  it("re-audit OTP-A1: a transport CONFIGURATION failure (EAUTH) does NOT suppress — delivery failed, no bounce event", async () => {
    const userId = await makeUser("eauth");
    const email = `otp-dotp3-eauth-${Date.now()}@example.com`;
    const transport = {
      send: async () => {
        throw Object.assign(new Error("535 Authentication failed"), {
          code: "EAUTH",
        });
      },
    };

    await expect(
      issueOtp({
        email, purpose: "login", userId, locale: "en",
        transport, skipEmailRateLimit: true, ip: null,
      }),
    ).rejects.toThrow();

    const row = await db.emailDelivery.findFirst({ where: { userId, sourceType: "otp" } });
    expect(row!.currentStatus).toBe("failed"); // config error — no bounce semantics
    const suppression = await db.suppressionEntry.findFirst({ where: { userId, email } });
    expect(suppression).toBeNull(); // never suppress on a configuration error
    const otpRow = await db.otpCode.findFirst({ where: { userId, targetEmail: email } });
    expect(otpRow!.consumedAt).not.toBeNull();
  });

  it("M-DOTP-3: a COMPLAINT recorded by ANOTHER tenant blocks OTP issue for the same email (the old gate was tenant-scoped + ownerless-skipping)", async () => {
    const complainantId = await makeUser("complainant");
    const otpUserId = await makeUser("otp-user");
    const sharedEmail = `otp-dotp3-shared-${Date.now()}@example.com`;

    // Tenant B records a complaint against the shared address.
    const { suppressEmail } = await import("@/lib/consent/service");
    await suppressEmail({
      userId: complainantId,
      email: sharedEmail,
      reason: "complaint",
      source: "system",
    });

    const { transport, calls } = makeTestTransport();
    // Tenant A (a DIFFERENT user) tries to OTP the same email — signup/login
    // OTP used to be issued (the old lookup only saw tenant A's own rows,
    // and ownerless signup sends skipped the check entirely).
    await expect(
      issueOtp({
        email: sharedEmail, purpose: "login", userId: otpUserId, locale: "en",
        transport, skipEmailRateLimit: true, ip: null,
      }),
    ).rejects.toThrow("recipient_complained");

    // Nothing was sent, and NO delivery row was created.
    expect(calls.length).toBe(0);
    expect(
      await db.emailDelivery.count({ where: { userId: otpUserId, sourceType: "otp" } }),
    ).toBe(0);
  });

  // ---- Re-audit OTP-B1/B2 — platform-wide OTP quota + sandbox limits ------

  it("re-audit OTP-B1: the platform-wide hourly OTP ceiling denies sends when the system bucket is exhausted", async () => {
    const { RATE_LIMITS, enforceOtpSendLimits } = await import("@/lib/ratelimit");
    // Pre-exhaust the GLOBAL hourly bucket (single platform-wide key).
    await db.$executeRaw`
      INSERT INTO "RateLimitBucket" ("key", "count", "windowStart")
      VALUES ('otp_send_global_hour', ${RATE_LIMITS.OTP_GLOBAL_PER_HOUR}, NOW())
      ON CONFLICT ("key") DO UPDATE SET "count" = ${RATE_LIMITS.OTP_GLOBAL_PER_HOUR}, "windowStart" = NOW()
    `;
    try {
      const result = await enforceOtpSendLimits(`otp-global-${Date.now()}@example.com`);
      expect(result.allowed).toBe(false);
      expect(result.limit).toBe(RATE_LIMITS.OTP_GLOBAL_PER_HOUR);
    } finally {
      await db.rateLimitBucket.deleteMany({ where: { key: "otp_send_global_hour" } });
    }
  });

  it("re-audit OTP-B1: the platform-wide daily ceiling denies sends when the day bucket is exhausted (hour OK)", async () => {
    const { RATE_LIMITS, enforceOtpSendLimits } = await import("@/lib/ratelimit");
    await db.$executeRaw`
      INSERT INTO "RateLimitBucket" ("key", "count", "windowStart")
      VALUES ('otp_send_global_day', ${RATE_LIMITS.OTP_GLOBAL_PER_DAY}, NOW())
      ON CONFLICT ("key") DO UPDATE SET "count" = ${RATE_LIMITS.OTP_GLOBAL_PER_DAY}, "windowStart" = NOW()
    `;
    try {
      const result = await enforceOtpSendLimits(`otp-global-day-${Date.now()}@example.com`);
      expect(result.allowed).toBe(false);
      expect(result.limit).toBe(RATE_LIMITS.OTP_GLOBAL_PER_DAY);
    } finally {
      await db.rateLimitBucket.deleteMany({ where: { key: "otp_send_global_day" } });
    }
  });

  it("re-audit OTP-B1: a normal send is still allowed when the system buckets have headroom", async () => {
    const { enforceOtpSendLimits } = await import("@/lib/ratelimit");
    const result = await enforceOtpSendLimits(`otp-global-ok-${Date.now()}@example.com`);
    expect(result.allowed).toBe(true);
  });

  it("re-audit OTP-B2: the sandbox per-email issuance limit trips after the 5th request", async () => {
    const { enforceOtpSandboxLimits, OtpSandboxRateLimitError } = await import("@/lib/ratelimit");
    const email = `otp-sandbox-peremail-${Date.now()}@example.com`;
    for (let i = 0; i < 5; i++) {
      await enforceOtpSandboxLimits(email); // within the per-minute cap
    }
    await expect(enforceOtpSandboxLimits(email)).rejects.toBeInstanceOf(OtpSandboxRateLimitError);
  });

  it("re-audit OTP-B2: the sandbox platform-wide daily cap denies a fresh email when the day bucket is exhausted", async () => {
    const { OTP_SANDBOX_LIMITS, enforceOtpSandboxLimits, OtpSandboxRateLimitError } = await import("@/lib/ratelimit");
    await db.$executeRaw`
      INSERT INTO "RateLimitBucket" ("key", "count", "windowStart")
      VALUES ('otp_sandbox_global_day', ${OTP_SANDBOX_LIMITS.GLOBAL_PER_DAY}, NOW())
      ON CONFLICT ("key") DO UPDATE SET "count" = ${OTP_SANDBOX_LIMITS.GLOBAL_PER_DAY}, "windowStart" = NOW()
    `;
    try {
      await expect(
        enforceOtpSandboxLimits(`otp-sandbox-day-${Date.now()}@example.com`),
      ).rejects.toBeInstanceOf(OtpSandboxRateLimitError);
    } finally {
      await db.rateLimitBucket.deleteMany({ where: { key: "otp_sandbox_global_day" } });
    }
  });
});
