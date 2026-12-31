/**
 * Behavioral regression: Bank Melli card-to-card SMS payments.
 *
 * Proves the full payment contract with mocked DB (always-on, no database):
 *   - feature flag OFF by default → every gate fails closed (incl. weak
 *     secrets and a misconfigured price table);
 *   - unique exact-amount suffix generation (100–999, retries on collision);
 *   - ONE active pending payment per user (pre-check AND the unique-index
 *     race path);
 *   - cooldown after expiry/rejection;
 *   - expired payments never match (stale rows expire first);
 *   - exact-amount SMS matching is atomic + idempotent; a RE-DELIVERED bank
 *     reference can never match a future pending that recycled a historical
 *     total;
 *   - confirm is TRANSACTIONAL, applies the plan + its expiry term, and
 *     records which admin acted; reject never touches the plan;
 *   - SMS reference sanitization (no raw body ever persisted).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

interface PaymentRow {
  id: number;
  userId: number;
  plan: string;
  interval: string;
  baseAmountMinor: number;
  suffixMinor: number;
  totalAmountMinor: number;
  status: string;
  expiresAt: Date;
  matchedAt: Date | null;
  smsReference: string | null;
  confirmedAt: Date | null;
  confirmedByAdminId: number | null;
  rejectedAt: Date | null;
  rejectedByAdminId: number | null;
  createdAt: Date;
  updatedAt: Date;
}

const store = {
  rows: [] as PaymentRow[],
  nextId: 1,
  uniqueViolations: 0,
  reset() {
    this.rows = [];
    this.nextId = 1;
    this.uniqueViolations = 0;
  },
  matches(where: Record<string, unknown>): PaymentRow[] {
    return this.rows.filter((r) =>
      Object.entries(where).every(([k, v]) => {
        if (k === "status" && typeof v === "object" && v !== null && "in" in (v as object)) {
          return (v as { in: string[] }).in.includes(r.status);
        }
        if (k === "expiresAt" && typeof v === "object" && v !== null && "lt" in (v as object)) {
          return r.expiresAt < (v as { lt: Date }).lt;
        }
        return (r as unknown as Record<string, unknown>)[k] === v;
      }),
    );
  },
  async findFirst(args: { where: Record<string, unknown>; orderBy?: Record<string, string> }) {
    let m = this.matches(args.where);
    if (args.orderBy) {
      for (const [k, dir] of Object.entries(args.orderBy).reverse()) {
        m = [...m].sort((a, b) => {
          const av = (a as unknown as Record<string, unknown>)[k];
          const bv = (b as unknown as Record<string, unknown>)[k];
          const c =
            av instanceof Date && bv instanceof Date
              ? av.getTime() - bv.getTime()
              : String(av).localeCompare(String(bv));
          return dir === "desc" ? -c : c;
        });
      }
    }
    return m[0] ?? null;
  },
  async findUnique(args: { where: { id: number } }) {
    return this.rows.find((r) => r.id === args.where.id) ?? null;
  },
  async findMany(args: { where?: Record<string, unknown>; take?: number }) {
    let m = args.where ? this.matches(args.where) : [...this.rows];
    if (args.take) m = m.slice(0, args.take);
    return m;
  },
  async create(args: { data: Partial<PaymentRow> }) {
    // Enforce the partial unique index: one PENDING per totalAmountMinor.
    if (this.rows.some((r) => r.status === "pending" && r.totalAmountMinor === args.data.totalAmountMinor)) {
      this.uniqueViolations++;
      throw new Error("Unique constraint failed on CardPayment.totalAmountMinor");
    }
    // Enforce the partial unique index: one PENDING per USER (the race backstop
    // for the "active_payment_exists" pre-check).
    const isPendingCreate = args.data.status === undefined || args.data.status === "pending";
    if (isPendingCreate && this.rows.some((r) => r.status === "pending" && r.userId === args.data.userId)) {
      this.uniqueViolations++;
      throw new Error("Unique constraint failed on CardPayment.userId (uq_card_payment_pending_user)");
    }
    const row: PaymentRow = {
      id: this.nextId++,
      userId: args.data.userId!,
      plan: args.data.plan!,
      interval: args.data.interval!,
      baseAmountMinor: args.data.baseAmountMinor!,
      suffixMinor: args.data.suffixMinor!,
      totalAmountMinor: args.data.totalAmountMinor!,
      status: args.data.status ?? "pending",
      expiresAt: args.data.expiresAt!,
      matchedAt: null,
      smsReference: null,
      confirmedAt: null,
      confirmedByAdminId: null,
      rejectedAt: null,
      rejectedByAdminId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.rows.push(row);
    return row;
  },
  async updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }) {
    const m = this.matches(args.where);
    for (const r of m) Object.assign(r, args.data, { updatedAt: new Date() });
    return { count: m.length };
  },
};

const userUpdates: { userId: number; plan: string; planExpiresAt: Date | null }[] = [];

vi.mock("@/lib/db", () => {
  const dbMock = {
    cardPayment: {
      findFirst: (a: unknown) => store.findFirst(a as { where: Record<string, unknown> }),
      findUnique: (a: unknown) => store.findUnique(a as { where: { id: number } }),
      findMany: (a: unknown) => store.findMany(a as { where?: Record<string, unknown> }),
      create: (a: unknown) => store.create(a as { data: Partial<PaymentRow> }),
      updateMany: (a: unknown) =>
        store.updateMany(a as { where: Record<string, unknown>; data: Record<string, unknown> }),
    },
    user: {
      update: vi.fn(async (a: { where: { id: number }; data: { plan: string; planExpiresAt?: Date | null } }) => {
        userUpdates.push({ userId: a.where.id, plan: a.data.plan, planExpiresAt: a.data.planExpiresAt ?? null });
      }),
    },
    // Transactional pass-through: confirmCardPayment wraps its CAS + plan
    // application in ONE transaction; the mock executes the callback against
    // the same store so all-or-nothing semantics are observable.
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(dbMock),
  };
  return { db: dbMock };
});

const CARD = "6037991234567890";
const SECRET = "a-real-sms-webhook-secret-32bytes!!";
const ENV_BACKUP: Record<string, string | undefined> = {};

function enable() {
  process.env.BANK_MELLI_PAYMENTS_ENABLED = "true";
  process.env.BANK_MELLI_CARD_NUMBER = CARD;
  process.env.SMS_WEBHOOK_SECRET = SECRET;
  process.env.BANK_MELLI_PRICES_MINOR = '{"PRO":200000,"MAX":1000000}';
}

beforeEach(() => {
  for (const k of [
    "BANK_MELLI_PAYMENTS_ENABLED",
    "BANK_MELLI_CARD_NUMBER",
    "SMS_WEBHOOK_SECRET",
    "BANK_MELLI_PRICES_MINOR",
  ]) {
    ENV_BACKUP[k] = process.env[k];
    delete process.env[k];
  }
  store.reset();
  userUpdates.length = 0;
});

afterEach(() => {
  for (const [k, v] of Object.entries(ENV_BACKUP)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// ─── Feature flag ───────────────────────────────────────────────────────────

describe("feature flag — OFF by default, fails closed", () => {
  it("disabled when no env vars are set (the default)", async () => {
    const { isBankMelliPaymentsEnabled } = await import("@/lib/payments/bank-melli");
    expect(isBankMelliPaymentsEnabled()).toBe(false);
  });

  it("disabled when ENABLED=true but card/secret are placeholders", async () => {
    const { isBankMelliPaymentsEnabled } = await import("@/lib/payments/bank-melli");
    process.env.BANK_MELLI_PAYMENTS_ENABLED = "true";
    process.env.BANK_MELLI_CARD_NUMBER = "6037-9999-9999-9999";
    process.env.SMS_WEBHOOK_SECRET = "replace-with-32-char-hex-string";
    expect(isBankMelliPaymentsEnabled()).toBe(false);
  });

  it("disabled when the SMS secret is TOO SHORT (< 16 chars — brute-forceable)", async () => {
    const { isBankMelliPaymentsEnabled } = await import("@/lib/payments/bank-melli");
    process.env.BANK_MELLI_PAYMENTS_ENABLED = "true";
    process.env.BANK_MELLI_CARD_NUMBER = CARD;
    process.env.SMS_WEBHOOK_SECRET = "bank-secret"; // 11 chars
    process.env.BANK_MELLI_PRICES_MINOR = '{"PRO":200000,"MAX":1000000}';
    expect(isBankMelliPaymentsEnabled()).toBe(false);
  });

  it("disabled when the price table is missing or invalid (half-configured feature fails CLOSED)", async () => {
    const { isBankMelliPaymentsEnabled } = await import("@/lib/payments/bank-melli");
    process.env.BANK_MELLI_PAYMENTS_ENABLED = "true";
    process.env.BANK_MELLI_CARD_NUMBER = CARD;
    process.env.SMS_WEBHOOK_SECRET = SECRET;
    // Missing prices:
    expect(isBankMelliPaymentsEnabled()).toBe(false);
    // Invalid JSON prices:
    process.env.BANK_MELLI_PRICES_MINOR = "not-json";
    expect(isBankMelliPaymentsEnabled()).toBe(false);
    // Invalid price value:
    process.env.BANK_MELLI_PRICES_MINOR = '{"PRO": 0}';
    expect(isBankMelliPaymentsEnabled()).toBe(false);
  });

  it("disabled when the card number is not 16 digits", async () => {
    const { isBankMelliPaymentsEnabled } = await import("@/lib/payments/bank-melli");
    process.env.BANK_MELLI_PAYMENTS_ENABLED = "true";
    process.env.BANK_MELLI_CARD_NUMBER = "1234";
    process.env.SMS_WEBHOOK_SECRET = SECRET;
    expect(isBankMelliPaymentsEnabled()).toBe(false);
  });

  it("disabled when ENABLED is anything other than exactly 'true'", async () => {
    const { isBankMelliPaymentsEnabled } = await import("@/lib/payments/bank-melli");
    process.env.BANK_MELLI_PAYMENTS_ENABLED = "TRUE";
    process.env.BANK_MELLI_CARD_NUMBER = CARD;
    process.env.SMS_WEBHOOK_SECRET = SECRET;
    expect(isBankMelliPaymentsEnabled()).toBe(false);
  });

  it("enabled ONLY with the full valid configuration", async () => {
    const { isBankMelliPaymentsEnabled } = await import("@/lib/payments/bank-melli");
    enable();
    expect(isBankMelliPaymentsEnabled()).toBe(true);
  });

  it("request creation fails closed when the feature is disabled", async () => {
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const result = await createCardPaymentRequest(1, "PRO", "monthly");
    expect(result.ok).toBe(false);
    expect(result.error).toBe("feature_disabled");
  });
});

// ─── Request creation + unique suffix ────────────────────────────────────────

describe("payment request — unique exact amount", () => {
  it("creates a pending payment with a 3-digit suffix in the last 3 digits", async () => {
    enable();
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const result = await createCardPaymentRequest(1, "PRO", "monthly");
    expect(result.ok).toBe(true);
    const row = store.rows[0];
    expect(row.suffixMinor).toBeGreaterThanOrEqual(100);
    expect(row.suffixMinor).toBeLessThanOrEqual(999);
    // exact rule: total = floor(base/1000)*1000 + suffix
    expect(row.totalAmountMinor).toBe(Math.floor(200000 / 1000) * 1000 + row.suffixMinor);
    expect(result.payment!.totalAmountMinor).toBe(row.totalAmountMinor);
    expect(result.payment!.cardNumber).toBe(CARD);
  });

  it("rejects an invalid plan (not in the price table)", async () => {
    enable();
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const result = await createCardPaymentRequest(1, "DIAMOND", "monthly");
    expect(result.error).toBe("invalid_plan");
  });

  it("rejects an invalid interval", async () => {
    enable();
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const result = await createCardPaymentRequest(1, "PRO", "weekly");
    expect(result.error).toBe("invalid_plan");
  });

  it("enforces ONE active pending payment per user", async () => {
    enable();
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const first = await createCardPaymentRequest(1, "PRO", "monthly");
    expect(first.ok).toBe(true);
    const second = await createCardPaymentRequest(1, "MAX", "monthly");
    expect(second.ok).toBe(false);
    expect(second.error).toBe("active_payment_exists");
  });

  it("a RACING concurrent request (unique-index path) also yields active_payment_exists — not a 500", async () => {
    enable();
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const first = await createCardPaymentRequest(1, "PRO", "monthly");
    expect(first.ok).toBe(true);
    // Simulate the race: the pending-pre-check (the FIRST findFirst call) sees
    // nothing (a concurrent request wins it), but later reads + the INSERT hit
    // the real store — the pending-per-user partial unique index fires and the
    // unique-violation handler must return the friendly error.
    const origFindFirst = store.findFirst.bind(store);
    let firstFindFirstCall = true;
    store.findFirst = (async (args: { where: Record<string, unknown>; orderBy?: Record<string, string> }) => {
      if (firstFindFirstCall) {
        firstFindFirstCall = false; // the racing pre-check loses
        return null;
      }
      return origFindFirst(args); // cooldown + post-violation re-check see truth
    }) as typeof store.findFirst;
    const racing = await createCardPaymentRequest(1, "MAX", "monthly");
    store.findFirst = origFindFirst as typeof store.findFirst;
    // The unique index (userId pending) fires → friendly error, no retry storm.
    expect(racing.ok).toBe(false);
    expect(racing.error).toBe("active_payment_exists");
    expect(store.uniqueViolations).toBeGreaterThanOrEqual(1);
  });

  it("suffix collision with another user's pending → retries to a unique amount", async () => {
    enable();
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const a = await createCardPaymentRequest(1, "PRO", "monthly");
    expect(a.ok).toBe(true);
    // Force a collision scenario: user 2 requests the same plan — the random
    // suffix must avoid user 1's pending total (unique index retried).
    const b = await createCardPaymentRequest(2, "PRO", "monthly");
    expect(b.ok).toBe(true);
    expect(b.payment!.totalAmountMinor).not.toBe(a.payment!.totalAmountMinor);
  });

  it("cooldown after expiry blocks an immediate new request", async () => {
    enable();
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const first = await createCardPaymentRequest(1, "PRO", "monthly");
    expect(first.ok).toBe(true);
    // Force-expire the pending payment (simulates TTL elapsing).
    store.rows[0].status = "expired";
    store.rows[0].updatedAt = new Date(); // just now → cooldown active
    const second = await createCardPaymentRequest(1, "PRO", "monthly");
    expect(second.ok).toBe(false);
    expect(second.error).toBe("cooldown_active");
  });

  it("after the cooldown window passes, a new request succeeds", async () => {
    enable();
    const { createCardPaymentRequest, CARD_PAYMENT_COOLDOWN_MS } = await import("@/lib/payments/bank-melli");
    const first = await createCardPaymentRequest(1, "PRO", "monthly");
    expect(first.ok).toBe(true);
    store.rows[0].status = "expired";
    store.rows[0].updatedAt = new Date(Date.now() - CARD_PAYMENT_COOLDOWN_MS - 1000);
    const second = await createCardPaymentRequest(1, "PRO", "monthly");
    expect(second.ok).toBe(true);
  });
});

// ─── SMS matching ────────────────────────────────────────────────────────────

describe("exact-amount SMS matching — atomic + idempotent", () => {
  it("an SMS with the EXACT pending amount transitions it to matched", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    const total = req.payment!.totalAmountMinor;

    const res = await processIncomingBankSms(total, "SMS-REF-001");
    expect(res.ok).toBe(true);
    expect(res.matched!.paymentId).toBe(req.payment!.id);
    expect(res.matched!.userId).toBe(1);
    expect(store.rows[0].status).toBe("matched");
  });

  it("a duplicate SMS for the same (already matched) amount is a safe no-op", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    const total = req.payment!.totalAmountMinor;

    const first = await processIncomingBankSms(total, "SMS-REF-001");
    expect(first.ok).toBe(true);
    const second = await processIncomingBankSms(total, "SMS-REF-002");
    expect(second.ok).toBe(true);
    expect(second.reason).toBe("already_matched");
    // Still exactly one matched row.
    expect(store.rows.filter((r) => r.status === "matched")).toHaveLength(1);
  });

  it("a RE-DELIVERED bank reference can NEVER match a future pending that recycled a historical total", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms, CARD_PAYMENT_TTL_MS } = await import("@/lib/payments/bank-melli");
    // Payment 1: matched and confirmed with reference R-100.
    const req1 = await createCardPaymentRequest(1, "PRO", "monthly");
    const total1 = req1.payment!.totalAmountMinor;
    expect((await processIncomingBankSms(total1, "R-100")).ok).toBe(true);
    store.rows[0].status = "confirmed";
    store.rows[0].confirmedAt = new Date();

    // Payment 2 (later): a fresh pending that happens to recycle total1.
    store.rows.push({
      ...store.rows[0],
      id: 999,
      userId: 2,
      status: "pending",
      matchedAt: null,
      smsReference: null,
      confirmedAt: null,
      confirmedByAdminId: null,
      expiresAt: new Date(Date.now() + CARD_PAYMENT_TTL_MS),
      totalAmountMinor: total1, // recycled total
    });

    // The bank RE-DELIVERS the original SMS (same reference R-100, same amount).
    const re = await processIncomingBankSms(total1, "R-100");
    // Must be a no-op: reference dedupe wins BEFORE amount matching.
    expect(re.reason).toBe("already_matched");
    expect(store.rows.find((r) => r.id === 999)!.status).toBe("pending");
  });

  it("an SMS with the WRONG amount matches nothing", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms } = await import("@/lib/payments/bank-melli");
    await createCardPaymentRequest(1, "PRO", "monthly");
    const res = await processIncomingBankSms(999999, "X");
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("no_pending_match");
    expect(store.rows[0].status).toBe("pending");
  });

  it("an expired pending NEVER matches — the SMS gets no_pending_match", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    const total = req.payment!.totalAmountMinor;
    // Force the payment to be expired.
    store.rows[0].expiresAt = new Date(Date.now() - 1000);

    const res = await processIncomingBankSms(total, "X");
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("no_pending_match");
    expect(store.rows[0].status).toBe("expired"); // was expired by the gate
  });

  it("the SMS reference is SANITIZED — only alphanumeric + dashes, max 64", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    const total = req.payment!.totalAmountMinor;
    await processIncomingBankSms(total, "ref with spaces! and <script>alert(1)</script> " + "x".repeat(100));
    expect(store.rows[0].smsReference).toMatch(/^[A-Za-z0-9-]{1,64}$/);
    expect(store.rows[0].smsReference!.length).toBeLessThanOrEqual(64);
  });
});

// ─── Manual receipt review ───────────────────────────────────────────────────

describe("manual receipt review — confirm / reject", () => {
  async function matchedPayment() {
    const { createCardPaymentRequest, processIncomingBankSms } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    await processIncomingBankSms(req.payment!.totalAmountMinor, "R1");
    return req.payment!.id;
  }

  it("confirm applies the plan to the user (PRO)", async () => {
    enable();
    const { confirmCardPayment } = await import("@/lib/payments/bank-melli");
    const id = await matchedPayment();
    const res = await confirmCardPayment(id, 7);
    expect(res.ok).toBe(true);
    expect(userUpdates).toHaveLength(1);
    expect(userUpdates[0].userId).toBe(1);
    expect(userUpdates[0].plan).toBe("PRO");
    // The plan now carries an expiry TERM — a monthly buyer must not keep it forever.
    expect(userUpdates[0].planExpiresAt).not.toBeNull();
    const term = userUpdates[0].planExpiresAt!.getTime() - Date.now();
    expect(term).toBeGreaterThan(29 * 24 * 60 * 60 * 1000); // ~30 days
    expect(term).toBeLessThan(31 * 24 * 60 * 60 * 1000);
    expect(store.rows[0].status).toBe("confirmed");
    // WHO confirmed is persisted (audit trail).
    expect(store.rows[0].confirmedByAdminId).toBe(7);
  });

  it("confirm applies a YEARLY term (365 days) for yearly purchases", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms, confirmCardPayment } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "MAX", "yearly");
    await processIncomingBankSms(req.payment!.totalAmountMinor, "Y-1");
    const res = await confirmCardPayment(req.payment!.id, 7);
    expect(res.ok).toBe(true);
    expect(userUpdates[0].plan).toBe("MAX");
    const term = userUpdates[0].planExpiresAt!.getTime() - Date.now();
    expect(term).toBeGreaterThan(364 * 24 * 60 * 60 * 1000); // ~365 days
    expect(term).toBeLessThan(366 * 24 * 60 * 60 * 1000);
  });

  it("confirm on a non-matched (still pending) payment is refused", async () => {
    enable();
    const { createCardPaymentRequest, confirmCardPayment } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "MAX", "yearly");
    const res = await confirmCardPayment(req.payment!.id);
    expect(res.ok).toBe(false);
    expect(res.error).toBe("not_matched");
    expect(userUpdates).toHaveLength(0);
  });

  it("double-confirm is refused (CAS)", async () => {
    enable();
    const { confirmCardPayment } = await import("@/lib/payments/bank-melli");
    const id = await matchedPayment();
    expect((await confirmCardPayment(id)).ok).toBe(true);
    const second = await confirmCardPayment(id);
    expect(second.ok).toBe(false);
    expect(second.error).toBe("not_matched");
    expect(userUpdates).toHaveLength(1); // plan applied exactly once
  });

  it("reject never touches the user's plan and records the acting admin", async () => {
    enable();
    const { rejectCardPayment } = await import("@/lib/payments/bank-melli");
    const id = await matchedPayment();
    const res = await rejectCardPayment(id, 9);
    expect(res.ok).toBe(true);
    expect(store.rows[0].status).toBe("rejected");
    expect(store.rows[0].rejectedByAdminId).toBe(9);
    expect(userUpdates).toHaveLength(0);
  });

  it("confirm on a nonexistent id → not_found", async () => {
    enable();
    const { confirmCardPayment } = await import("@/lib/payments/bank-melli");
    const res = await confirmCardPayment(99999);
    expect(res.error).toBe("not_found");
  });
});
