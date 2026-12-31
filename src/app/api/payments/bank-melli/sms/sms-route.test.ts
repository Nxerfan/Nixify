import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Bank Melli SMS WEBHOOK route regression tests (audit fix).
 *
 * The route handler itself was previously untested (only the lib was).
 * Locks in:
 *   - feature flag OFF → 404 (invisible), regardless of auth headers;
 *   - flag configured but a WEAK secret (< 16 chars) → the flag is OFF → 404;
 *   - missing/incorrect secret → 401;
 *   - the secret is accepted via BOTH supported headers;
 *   - per-IP rate limiting kicks in BEFORE secret comparison work;
 *   - a matched amount returns the uniform minimal 200.
 *
 * Pure unit tests — NO database. They run in the generic CI job.
 */

const processIncomingBankSmsMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/payments/bank-melli", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/payments/bank-melli")>();
  return {
    ...real,
    processIncomingBankSms: processIncomingBankSmsMock,
  };
});

// Mock the rate limiter module (NOT its DB internals) — the route's WIRING is
// what this suite locks in (bucket key, limit, window, deny → 429). The
// limiter's own atomicity is covered by its dedicated suites.
const rateLimitMock = vi.hoisted(() =>
  vi.fn(async (_key: string, _limit: number, _windowMs: number) => ({ allowed: true, count: 1, limit: 20, retryAfterSeconds: 0 })),
);

vi.mock("@/lib/ratelimit", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/ratelimit")>();
  return { ...real, rateLimit: rateLimitMock };
});

vi.mock("@/lib/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import { POST } from "@/app/api/payments/bank-melli/sms/route";

const CARD = "6037991234567890";
const SECRET = "a-real-sms-webhook-secret-32bytes!!";
const PRICES = '{"PRO":200000,"MAX":1000000}';

function makeReq(headers: Record<string, string>, body: unknown = { amountMinor: 200123, reference: "R-1" }) {
  return new NextRequest("https://nixify.ir/api/payments/bank-melli/sms", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }) as any;
}

function enable() {
  process.env.BANK_MELLI_PAYMENTS_ENABLED = "true";
  process.env.BANK_MELLI_CARD_NUMBER = CARD;
  process.env.SMS_WEBHOOK_SECRET = SECRET;
  process.env.BANK_MELLI_PRICES_MINOR = PRICES;
}

describe("SMS webhook route", () => {
  beforeEach(() => {
    for (const k of ["BANK_MELLI_PAYMENTS_ENABLED", "BANK_MELLI_CARD_NUMBER", "SMS_WEBHOOK_SECRET", "BANK_MELLI_PRICES_MINOR"]) {
      delete process.env[k];
    }
    vi.stubEnv("NODE_ENV", "test");
    rateLimitMock.mockReset();
    rateLimitMock.mockResolvedValue({ allowed: true, count: 1, limit: 20, retryAfterSeconds: 0 });
    process.env.OTP_PEPPER = process.env.OTP_PEPPER ?? "ci-vitest-otp-pepper-a1b2c3d4e5f6-not-for-production";
    process.env.JWT_SECRET = process.env.JWT_SECRET ?? "ci-vitest-jwt-secret-a1b2c3d4e5f6-not-for-production";
    processIncomingBankSmsMock.mockReset();
  });

  it("feature flag OFF → 404 WITHOUT consuming a rate-limit slot or doing secret work", async () => {
    const res = await POST(makeReq({ Authorization: `Bearer ${SECRET}` }));
    expect(res.status).toBe(404);
    expect(rateLimitMock).not.toHaveBeenCalled();
    expect(processIncomingBankSmsMock).not.toHaveBeenCalled();
  });

  it("weak secret (< 16 chars) → the flag fails closed → 404", async () => {
    process.env.BANK_MELLI_PAYMENTS_ENABLED = "true";
    process.env.BANK_MELLI_CARD_NUMBER = CARD;
    process.env.SMS_WEBHOOK_SECRET = "bank-secret";
    process.env.BANK_MELLI_PRICES_MINOR = PRICES;
    const res = await POST(makeReq({ Authorization: "Bearer bank-secret" }));
    expect(res.status).toBe(404);
  });

  it("missing secret header → 401", async () => {
    enable();
    const res = await POST(makeReq({}));
    expect(res.status).toBe(401);
    expect(processIncomingBankSmsMock).not.toHaveBeenCalled();
  });

  it("wrong secret → 401", async () => {
    enable();
    const res = await POST(makeReq({ Authorization: "Bearer totally-wrong-secret-value" }));
    expect(res.status).toBe(401);
    expect(processIncomingBankSmsMock).not.toHaveBeenCalled();
  });

  it("correct secret via Authorization: Bearer → 200 with the minimal matched payload", async () => {
    enable();
    processIncomingBankSmsMock.mockResolvedValue({
      ok: true,
      matched: { paymentId: 5, userId: 1, plan: "PRO" },
    });
    const res = await POST(makeReq({ Authorization: `Bearer ${SECRET}` }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.matched).toBe(true);
    expect(body.paymentId).toBe(5);
    expect(processIncomingBankSmsMock).toHaveBeenCalledWith(200123, "R-1");
  });

  it("correct secret via x-sms-secret header → 200", async () => {
    enable();
    processIncomingBankSmsMock.mockResolvedValue({ ok: false, reason: "no_pending_match" });
    const res = await POST(makeReq({ "x-sms-secret": SECRET }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.matched).toBe(false);
    expect(body.paymentId).toBeNull();
  });

  it("amount above the max generatable total is rejected with 400 (validation)", async () => {
    enable();
    const res = await POST(makeReq({ Authorization: `Bearer ${SECRET}` }, { amountMinor: 3_000_000_000 }));
    expect(res.status).toBe(400);
    expect(processIncomingBankSmsMock).not.toHaveBeenCalled();
  });

  it("rate limiting runs BEFORE secret comparison, keyed per IP at 20/min", async () => {
    enable();
    processIncomingBankSmsMock.mockResolvedValue({ ok: false, reason: "no_pending_match" });
    const res = await POST(makeReq({ Authorization: `Bearer ${SECRET}` }));
    expect(res.status).toBe(200);
    expect(rateLimitMock).toHaveBeenCalledTimes(1);
    const [key, limit, windowMs] = rateLimitMock.mock.calls[0];
    expect(String(key)).toMatch(/^sms_webhook:/);
    expect(limit).toBe(20);
    expect(windowMs).toBe(60_000);
  });

  it("a denied rate-limit decision → 429 before any secret work", async () => {
    enable();
    rateLimitMock.mockResolvedValue({ allowed: false, count: 21, limit: 20, retryAfterSeconds: 37 });
    const res = await POST(makeReq({ Authorization: `Bearer ${SECRET}` }));
    expect(res.status).toBe(429);
    expect(processIncomingBankSmsMock).not.toHaveBeenCalled();
  });
});

import { readFileSync } from "fs";
import { resolve } from "path";

describe("SMS webhook route — reference REQUIRED (strict recheck item 8)", () => {
  beforeEach(() => {
    for (const k of ["BANK_MELLI_PAYMENTS_ENABLED", "BANK_MELLI_CARD_NUMBER", "SMS_WEBHOOK_SECRET", "BANK_MELLI_PRICES_MINOR"]) {
      delete process.env[k];
    }
    vi.stubEnv("NODE_ENV", "test");
    rateLimitMock.mockReset();
    rateLimitMock.mockResolvedValue({ allowed: true, count: 1, limit: 20, retryAfterSeconds: 0 });
    process.env.OTP_PEPPER = process.env.OTP_PEPPER ?? "ci-vitest-otp-pepper-a1b2c3d4e5f6-not-for-production";
    process.env.JWT_SECRET = process.env.JWT_SECRET ?? "ci-vitest-jwt-secret-a1b2c3d4e5f6-not-for-production";
    processIncomingBankSmsMock.mockReset();
    enable();
  });

  it("a body WITHOUT a reference is rejected 400 — a credit that cannot be deduped is never attempted", async () => {
    const res = await POST(
      makeReq({ Authorization: `Bearer ${SECRET}` }, { amountMinor: 200123 }),
    );
    expect(res.status).toBe(400);
    expect(processIncomingBankSmsMock).not.toHaveBeenCalled();
  });

  it("an EMPTY reference is rejected 400", async () => {
    const res = await POST(
      makeReq({ Authorization: `Bearer ${SECRET}` }, { amountMinor: 200123, reference: "" }),
    );
    expect(res.status).toBe(400);
    expect(processIncomingBankSmsMock).not.toHaveBeenCalled();
  });
});
