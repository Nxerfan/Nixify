import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/password";
import {
  createCardPaymentRequest,
  processIncomingBankSms,
  confirmCardPayment,
  isBankMelliPaymentsEnabled,
} from "@/lib/payments/bank-melli";
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";

const RUN = process.env.RUN_BILLING_INTEGRATION === "1";

/**
 * STRICT-RECHECK ITEM 8 — REAL-database concurrency proof.
 *
 * The mocked-DB suite proves the LOGIC; this suite proves the DATABASE
 * guarantee: under a REAL PostgreSQL unique constraint, concurrent replays of
 * the same bank SMS notification (same reference, same amount) produce
 * EXACTLY ONE credit — one BankSmsReceipt row, one matched CardPayment, one
 * applied plan on confirm.
 *
 * Runs in the CI "Plans & Billing Integration Tests" job (RUN_BILLING_INTEGRATION
 * + TEST_DATABASE_URL). The feature flag is enabled per-test via env.
 */

describe.skipIf(!RUN)("Bank Melli SMS — exactly-once under real concurrency", () => {
  let userId: number;
  let setupOk = false;
  const ENV_BACKUP: Record<string, string | undefined> = {};
  const CARD = "6037991234567890";

  beforeAll(async () => {
    await db.$queryRaw`SELECT 1`;
    for (const k of [
      "BANK_MELLI_PAYMENTS_ENABLED",
      "BANK_MELLI_CARD_NUMBER",
      "SMS_WEBHOOK_SECRET",
      "BANK_MELLI_PRICES_MINOR",
    ]) {
      ENV_BACKUP[k] = process.env[k];
      delete process.env[k];
    }
    process.env.BANK_MELLI_PAYMENTS_ENABLED = "true";
    process.env.BANK_MELLI_CARD_NUMBER = CARD;
    process.env.SMS_WEBHOOK_SECRET = "concurrent-replay-proof-secret-32-bytes!";
    process.env.BANK_MELLI_PRICES_MINOR = '{"PRO":200000,"MAX":1000000}';
    expect(isBankMelliPaymentsEnabled()).toBe(true);

    const email = `bank-melli-concurrency-${Date.now()}@nixify-test.com`;
    const user = await db.user.create({
      data: { email, passwordHash: await hashPassword("testpass123"), emailVerified: true, plan: "FREE" },
      select: { id: true },
    });
    userId = user.id;

    await db.bankSmsReceipt.deleteMany({ where: {} }).catch(() => {});
    await db.cardPayment.deleteMany({ where: { userId } });
    setupOk = true;
  });

  afterAll(async () => {
    if (setupOk) {
      await db.cardPayment.deleteMany({ where: { userId } });
      await db.user.deleteMany({ where: { id: userId } });
    }
    for (const [k, v] of Object.entries(ENV_BACKUP)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await db.$disconnect();
  });

  beforeEach(async () => {
    if (!setupOk) return;
    await db.cardPayment.deleteMany({ where: { userId } });
    await db.bankSmsReceipt.deleteMany({ where: {} });
    await db.user.update({
      where: { id: userId },
      data: { plan: "FREE", planExpiresAt: null },
    });
  });

  it("concurrent replays of the same SMS credit EXACTLY ONCE (unique-constraint atomicity)", async () => {
    const req = await createCardPaymentRequest(userId, "PRO", "monthly");
    expect(req.ok).toBe(true);
    const total = req.payment!.totalAmountMinor;
    const reference = `CONCURRENCY-PROOF-${Date.now()}`;

    // Fire 10 TRULY concurrent replays of the same notification against the
    // real database. The unique constraint on BankSmsReceipt.smsReference is
    // the ONLY thing standing between 10 requests and 10 credits.
    const results = await Promise.all(
      Array.from({ length: 10 }, () => processIncomingBankSms(total, reference)),
    );

    const credited = results.filter((r) => r.matched);
    const deduped = results.filter((r) => r.reason === "already_matched");
    expect(credited).toHaveLength(1); // EXACTLY ONE credit
    expect(deduped).toHaveLength(9);

    // DB truth: one receipt, one matched payment, one reference value.
    expect(await db.bankSmsReceipt.count({ where: { smsReference: reference } })).toBe(1);
    const matched = await db.cardPayment.findMany({
      where: { userId, status: "matched" },
    });
    expect(matched).toHaveLength(1);
    expect(matched[0].smsReference).toBe(reference);

    // And the confirm applies the plan EXACTLY ONCE.
    const confirm = await confirmCardPayment(matched[0].id, null);
    expect(confirm.ok).toBe(true);
    const user = await db.user.findUnique({ where: { id: userId }, select: { plan: true } });
    expect(user!.plan).toBe("PRO");
  });

  it("concurrent DISTINCT references for the same amount: one credit, one no_pending_match (pending consumed exactly once)", async () => {
    const req = await createCardPaymentRequest(userId, "PRO", "monthly");
    const total = req.payment!.totalAmountMinor;

    // Two DIFFERENT bank notifications (distinct references) for the same
    // amount race: exactly one may consume the single pending.
    const [a, b] = await Promise.all([
      processIncomingBankSms(total, `DISTINCT-A-${Date.now()}`),
      processIncomingBankSms(total, `DISTINCT-B-${Date.now()}`),
    ]);
    const matched = [a, b].filter((r) => r.matched);
    expect(matched).toHaveLength(1);
    expect(await db.cardPayment.count({ where: { userId, status: "matched" } })).toBe(1);
  });

  it("concurrent replays of an SMS whose amount matches NOTHING leave exactly one receipt and no credit", async () => {
    const ref = `NOMATCH-${Date.now()}`;
    const results = await Promise.all(
      Array.from({ length: 5 }, () => processIncomingBankSms(987654321, ref)),
    );
    // Exactly-once semantics: ONE insert wins the ledger (and reports the
    // genuine no_pending_match outcome); every concurrent loser of the
    // unique-constraint race reports already_matched. Either way, no credit.
    const noMatch = results.filter((r) => r.reason === "no_pending_match");
    const already = results.filter((r) => r.reason === "already_matched");
    const credited = results.filter((r) => r.matched);
    expect(noMatch).toHaveLength(1);
    expect(already).toHaveLength(4);
    expect(credited).toHaveLength(0);
    // DB truth: one receipt, zero credits.
    expect(await db.bankSmsReceipt.count({ where: { smsReference: ref } })).toBe(1);
    expect(await db.cardPayment.count({ where: { userId, status: "matched" } })).toBe(0);
  });
});
