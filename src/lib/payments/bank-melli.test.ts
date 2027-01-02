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

/** STRICT-RECHECK ITEM 8: the BankSmsReceipt exactly-once ingestion ledger.
 *  The mock models the DB UNIQUE constraint on smsReference: the FIRST insert
 *  of a reference wins; concurrent/re-played inserts throw a P2002-shaped
 *  error (the unique constraint, not application code, decides). */
interface ReceiptRow {
  id: number;
  smsReference: string;
  amountMinor: number;
  seenAt: Date;
  matchedPaymentId: number | null;
}

const receipts = {
  rows: [] as ReceiptRow[],
  nextId: 1,
  reset() {
    this.rows = [];
    this.nextId = 1;
  },
  async create(args: { data: { smsReference: string; amountMinor: number } }) {
    if (this.rows.some((r) => r.smsReference === args.data.smsReference)) {
      store.uniqueViolations++;
      const err = new (class extends Error {
        code = "P2002";
      })("Unique constraint failed on the fields: (`smsReference`)");
      throw err;
    }
    const row: ReceiptRow = {
      id: this.nextId++,
      smsReference: args.data.smsReference,
      amountMinor: args.data.amountMinor,
      seenAt: new Date(),
      matchedPaymentId: null,
    };
    this.rows.push(row);
    return row;
  },
  async updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }) {
    const m = this.rows.filter((r) =>
      Object.entries(args.where).every(([k, v]) => (r as unknown as Record<string, unknown>)[k] === v),
    );
    for (const r of m) Object.assign(r, args.data);
    return { count: m.length };
  },
};

/** The user state confirmCardPayment reads (plan + current term). */
const userState = {
  userId: 1,
  plan: "FREE",
  planExpiresAt: null as Date | null,
};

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
    bankSmsReceipt: {
      create: (a: unknown) => receipts.create(a as { data: { smsReference: string; amountMinor: number } }),
      updateMany: (a: unknown) =>
        receipts.updateMany(a as { where: Record<string, unknown>; data: Record<string, unknown> }),
    },
    user: {
      findUnique: vi.fn(async (a: { where: { id: number } }) =>
        userState.userId === a.where.id
          ? { plan: userState.plan, planExpiresAt: userState.planExpiresAt }
          : { plan: "FREE", planExpiresAt: null },
      ),
      update: vi.fn(async (a: { where: { id: number }; data: { plan: string; planExpiresAt?: Date | null } }) => {
        userUpdates.push({ userId: a.where.id, plan: a.data.plan, planExpiresAt: a.data.planExpiresAt ?? null });
      }),
    },
    // Transactional pass-through: confirmCardPayment wraps its CAS + plan
    // application in ONE transaction; the mock executes the callback against
    // the same store so all-or-nothing semantics are observable.
    // CORRECTION (audit — user-row lock on confirm): confirm now serializes
    // concurrent confirms with a User-row SELECT ... FOR UPDATE. The mock's
    // transaction client has no real row locks — the statement is a no-op
    // here (the REAL serialization is proven by the DB-backed concurrent
    // confirm case in bank-melli-concurrency.test.ts).
    $executeRaw: vi.fn(async () => 0),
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
  // H13 (deep audit): the canonical price table is PER-INTERVAL. The legacy
  // flat shape priced every interval at the monthly rate (a yearly request
  // was charged the monthly price while confirm applied 365 days).
  process.env.BANK_MELLI_PRICES_MINOR =
    '{"PRO":{"monthly":200000,"yearly":2000000},"MAX":{"monthly":1000000,"yearly":10000000}}';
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
  receipts.reset();
  userUpdates.length = 0;
  userState.userId = 1;
  userState.plan = "FREE";
  userState.planExpiresAt = null;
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
    // CORRECTION (audit — rounding never below price): the quoted total must
    // be CEIL(base/1000)*1000 + suffix, NOT floor. The old assertion enshrined
    // the floor formula; it passed here only because 200000 is a round base
    // (floor == ceil for whole multiples). For a round base the total is
    // unchanged; the non-round case below pins the actual fix.
    expect(row.totalAmountMinor).toBe(Math.ceil(200000 / 1000) * 1000 + row.suffixMinor);
    expect(result.payment!.totalAmountMinor).toBe(row.totalAmountMinor);
    expect(result.payment!.cardNumber).toBe(CARD);
  });

  it("NON-ROUND base: the quoted total is NEVER below the operator price (ceil, not floor)", async () => {
    enable();
    // validatePrices permits any integer >= 1000. With base=1500 the old
    // floor formula quoted 1000 + suffix(100–999) = 1100–1999 — every suffix
    // below 500 charged LESS than the configured price for the paid term.
    // CORRECTION: the base is rounded UP, so the total is always >= base+100.
    process.env.BANK_MELLI_PRICES_MINOR = '{"PRO":{"monthly":1500}}';
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const result = await createCardPaymentRequest(1, "PRO", "monthly");
    expect(result.ok).toBe(true);
    const row = store.rows[0];
    expect(row.baseAmountMinor).toBe(1500);
    // floor(1500/1000)*1000 = 1000 → total could be 1100 < 1500 (the defect).
    // ceil(1500/1000)*1000 = 2000 → total is 2100–2999, always above price.
    expect(row.totalAmountMinor).toBe(Math.ceil(1500 / 1000) * 1000 + row.suffixMinor);
    expect(row.totalAmountMinor).toBeGreaterThanOrEqual(1500); // never below price
    expect(row.totalAmountMinor).toBeGreaterThanOrEqual(row.baseAmountMinor);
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

  it("the SAME reference re-delivered is already_matched (exactly-once); a DIFFERENT reference for the same amount finds nothing pending", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    const total = req.payment!.totalAmountMinor;

    const first = await processIncomingBankSms(total, "SMS-REF-001");
    expect(first.ok).toBe(true);
    // Re-delivery of the SAME bank notification → exactly-once, no credit.
    const replay = await processIncomingBankSms(total, "SMS-REF-001");
    expect(replay.ok).toBe(true);
    expect(replay.reason).toBe("already_matched");
    // A DIFFERENT reference (a genuinely different transfer of the same
    // amount) matches no pending — the pending was already consumed.
    const other = await processIncomingBankSms(total, "SMS-REF-002");
    expect(other.ok).toBe(false);
    expect(other.reason).toBe("no_pending_match");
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
    expect(store.rows[0].smsReference).toMatch(/^[A-Z0-9-]{1,64}$/);
    expect(store.rows[0].smsReference!.length).toBeLessThanOrEqual(64);
    expect(receipts.rows).toHaveLength(1); // the receipt ledger recorded it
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

// ═══════════════════════════════════════════════════════════════════════════
// H13 (deep audit) — per-interval pricing
// ═══════════════════════════════════════════════════════════════════════════

describe("H13 — per-interval pricing", () => {
  it("a YEARLY request is priced from the operator's YEARLY price (the old flat table charged the monthly price)", async () => {
    enable();
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "yearly");
    expect(req.ok).toBe(true);
    expect(req.payment!.interval).toBe("yearly");
    // Yearly base = 2,000,000 (+3-digit suffix) — NOT the monthly 200,000.
    expect(req.payment!.totalAmountMinor).toBeGreaterThanOrEqual(2_000_100);
    expect(req.payment!.totalAmountMinor).toBeLessThanOrEqual(2_000_999);
  });

  it("a MONTHLY request still prices from the monthly price", async () => {
    enable();
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    expect(req.ok).toBe(true);
    expect(req.payment!.totalAmountMinor).toBeGreaterThanOrEqual(200_100);
    expect(req.payment!.totalAmountMinor).toBeLessThanOrEqual(200_999);
  });

  it("a YEARLY request against a LEGACY flat table is REFUSED (fail closed — never silently monthly-priced)", async () => {
    enable();
    process.env.BANK_MELLI_PRICES_MINOR = '{"PRO":200000,"MAX":1000000}';
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const yearly = await createCardPaymentRequest(1, "PRO", "yearly");
    expect(yearly.ok).toBe(false);
    expect(yearly.error).toBe("invalid_plan");
    // Monthly still works against the legacy table.
    const monthly = await createCardPaymentRequest(1, "PRO", "monthly");
    expect(monthly.ok).toBe(true);
  });

  it("a MAX yearly request prices from the MAX yearly price (distinct from PRO)", async () => {
    enable();
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "MAX", "yearly");
    expect(req.ok).toBe(true);
    expect(req.payment!.totalAmountMinor).toBeGreaterThanOrEqual(10_000_100);
    expect(req.payment!.totalAmountMinor).toBeLessThanOrEqual(10_000_999);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// H14 (deep audit) — an expired stronger plan is NEVER revived by a cheaper
// confirm (the rank comparison must use the EFFECTIVE plan)
// ═══════════════════════════════════════════════════════════════════════════

describe("H14 — expired stronger plan is never revived by a cheaper confirm", () => {
  it("an EXPIRED MAX user confirming a PRO purchase gets PRO from now (the old code revived MAX)", async () => {
    enable();
    userState.plan = "MAX";
    userState.planExpiresAt = new Date(Date.now() - 24 * 60 * 60 * 1000); // expired yesterday
    const { createCardPaymentRequest, processIncomingBankSms, confirmCardPayment } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    await processIncomingBankSms(req.payment!.totalAmountMinor, "R-H14");
    const res = await confirmCardPayment(req.payment!.id, 7);
    expect(res.ok).toBe(true);
    // OLD behavior: appliedPlan = max-rank plan = MAX, expiry = now+30d — the
    // cheaper PRO purchase REVIVED the expired MAX plan. Now: PRO from now.
    expect(userUpdates[0].plan).toBe("PRO");
    const term = userUpdates[0].planExpiresAt!.getTime() - Date.now();
    expect(term).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
    expect(term).toBeLessThan(31 * 24 * 60 * 60 * 1000);
  });

  it("an ACTIVE MAX user confirming a PRO purchase keeps MAX and gets the term credited (no downgrade, no time lost)", async () => {
    enable();
    userState.plan = "MAX";
    const daysLeft = 200;
    userState.planExpiresAt = new Date(Date.now() + daysLeft * 24 * 60 * 60 * 1000);
    const { createCardPaymentRequest, processIncomingBankSms, confirmCardPayment } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    await processIncomingBankSms(req.payment!.totalAmountMinor, "R-H14b");
    const res = await confirmCardPayment(req.payment!.id, 7);
    expect(res.ok).toBe(true);
    expect(userUpdates[0].plan).toBe("MAX");
    const term = userUpdates[0].planExpiresAt!.getTime() - Date.now();
    // Extended from the CURRENT expiry, not from now.
    expect(term).toBeGreaterThan((daysLeft + 29) * 24 * 60 * 60 * 1000);
    expect(term).toBeLessThan((daysLeft + 31) * 24 * 60 * 60 * 1000);
  });

  it("an EXPIRED MAX user confirming a MAX purchase gets a fresh MAX term from now (not stacked on the stale expiry)", async () => {
    enable();
    userState.plan = "MAX";
    userState.planExpiresAt = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const { createCardPaymentRequest, processIncomingBankSms, confirmCardPayment } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "MAX", "monthly");
    await processIncomingBankSms(req.payment!.totalAmountMinor, "R-H14c");
    const res = await confirmCardPayment(req.payment!.id, 7);
    expect(res.ok).toBe(true);
    expect(userUpdates[0].plan).toBe("MAX");
    const term = userUpdates[0].planExpiresAt!.getTime() - Date.now();
    expect(term).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
    expect(term).toBeLessThan(31 * 24 * 60 * 60 * 1000);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// STRICT-RECHECK ITEM 8 — exactly-once SMS ingestion (reference required,
// atomic dedupe, collision-safe normalization, concurrent replay)
// ═══════════════════════════════════════════════════════════════════════════

describe("SMS ingestion — reference required (strict recheck item 8)", () => {
  it("an SMS WITHOUT a reference is refused fail-closed — nothing is matched, nothing recorded", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    for (const ref of [undefined, null, "", "   ", "!!!"]) {
      const res = await processIncomingBankSms(req.payment!.totalAmountMinor, ref as string | null);
      expect(res.ok, `ref=${JSON.stringify(ref)}`).toBe(false);
      expect(res.reason).toBe("missing_reference");
    }
    expect(store.rows[0].status).toBe("pending"); // untouched
    expect(receipts.rows).toHaveLength(0); // nothing recorded either
  });
});

describe("SMS ingestion — atomic dedupe + concurrent replay (strict recheck item 8)", () => {
  it("CONCURRENT REPLAY of the same bank SMS produces EXACTLY ONE credit (the unique constraint decides, not a read-then-write)", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    const total = req.payment!.totalAmountMinor;

    // Fire N truly concurrent replays of the SAME notification. Every one of
    // them races on the SAME unique smsReference insert; exactly one wins the
    // ledger, so at most one can ever reach the amount-matching step.
    const N = 12;
    const results = await Promise.all(
      Array.from({ length: N }, () => processIncomingBankSms(total, "CONCUR-REF-1")),
    );
    const credited = results.filter((r) => r.matched);
    const already = results.filter((r) => r.reason === "already_matched");
    expect(credited).toHaveLength(1); // EXACTLY ONE credit
    expect(already).toHaveLength(N - 1); // all other replays are no-ops
    // DB invariants: exactly one receipt, exactly one matched payment.
    expect(receipts.rows).toHaveLength(1);
    expect(store.rows.filter((r) => r.status === "matched")).toHaveLength(1);
    expect(receipts.rows[0].smsReference).toBe("CONCUR-REF-1");
  });

  it("an EARLY SMS (no pending yet) still records the reference — a later re-delivery can never credit a recycled pending total", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms, CARD_PAYMENT_TTL_MS } = await import("@/lib/payments/bank-melli");

    // The SMS arrives BEFORE any payment exists for the amount.
    const early = await processIncomingBankSms(200500, "EARLY-1");
    expect(early.ok).toBe(false);
    expect(early.reason).toBe("no_pending_match");
    expect(receipts.rows).toHaveLength(1); // the reference IS recorded

    // Much later a fresh pending is created that recycles the same total.
    store.rows.push({
      id: 555,
      userId: 2,
      plan: "PRO",
      interval: "monthly",
      baseAmountMinor: 200000,
      suffixMinor: 500,
      totalAmountMinor: 200500,
      status: "pending",
      expiresAt: new Date(Date.now() + CARD_PAYMENT_TTL_MS),
      matchedAt: null,
      smsReference: null,
      confirmedAt: null,
      confirmedByAdminId: null,
      rejectedAt: null,
      rejectedByAdminId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // The bank RE-DELIVERS the early SMS — it must NOT match the recycled pending.
    const replay = await processIncomingBankSms(200500, "EARLY-1");
    expect(replay.reason).toBe("already_matched");
    expect(store.rows.find((r) => r.id === 555)!.status).toBe("pending");
  });

  it("COLLISION-SAFE normalization: case/separator variants of the same reference dedupe to one credit", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    const total = req.payment!.totalAmountMinor;
    expect((await processIncomingBankSms(total, "ab 123")).ok).toBe(true);
    // A differently-spelled delivery of the SAME machine identifier.
    const variant = await processIncomingBankSms(total, "AB123");
    expect(variant.reason).toBe("already_matched");
    expect(receipts.rows).toHaveLength(1);
    expect(store.rows.filter((r) => r.status === "matched")).toHaveLength(1);
  });

  it("the receipt ledger stores the canonical reference and the parsed amount — never the raw body", async () => {
    enable();
    const { createCardPaymentRequest, processIncomingBankSms } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, "PRO", "monthly");
    await processIncomingBankSms(
      req.payment!.totalAmountMinor,
      "  ref with spaces and symbols $$!!  ",
    );
    expect(receipts.rows[0].smsReference).toBe("REFWITHSPACESANDSYMBOLS");
    expect(receipts.rows[0].amountMinor).toBe(req.payment!.totalAmountMinor);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// STRICT-RECHECK ITEM 9 — extend/upgrade-only confirm, CSPRNG suffix,
// non-creditable plans fail closed
// ═══════════════════════════════════════════════════════════════════════════

describe("confirm — extend/upgrade ONLY (never downgrade, never shorten)", () => {
  async function matchedPayment(plan: "PRO" | "MAX" = "PRO", interval: "monthly" | "yearly" = "monthly") {
    const { createCardPaymentRequest, processIncomingBankSms } = await import("@/lib/payments/bank-melli");
    const req = await createCardPaymentRequest(1, plan, interval);
    await processIncomingBankSms(req.payment!.totalAmountMinor, "R-" + Math.random().toString(36).slice(2, 10));
    return req.payment!.id;
  }

  it("a MAX user confirming a PRO purchase KEEPS MAX — the term credits the MAX plan", async () => {
    enable();
    const { confirmCardPayment } = await import("@/lib/payments/bank-melli");
    userState.plan = "MAX";
    userState.planExpiresAt = new Date(Date.now() + 30 * 24 * 3600 * 1000); // 30d left
    const id = await matchedPayment("PRO", "monthly");
    const res = await confirmCardPayment(id, 7);
    expect(res.ok).toBe(true);
    expect(userUpdates).toHaveLength(1);
    expect(userUpdates[0].plan).toBe("MAX"); // NEVER downgraded
    // Term = max(now, 30d left) + 30d = ~60d.
    const term = userUpdates[0].planExpiresAt!.getTime() - Date.now();
    expect(term).toBeGreaterThan(59 * 24 * 3600 * 1000);
    expect(term).toBeLessThan(61 * 24 * 3600 * 1000);
  });

  it("a PRO user with 350 days left confirming a MONTHLY purchase gets EXTENDED (≈380d) — never reset to 30d", async () => {
    enable();
    const { confirmCardPayment } = await import("@/lib/payments/bank-melli");
    userState.plan = "PRO";
    userState.planExpiresAt = new Date(Date.now() + 350 * 24 * 3600 * 1000);
    const id = await matchedPayment("PRO", "monthly");
    const res = await confirmCardPayment(id, 7);
    expect(res.ok).toBe(true);
    const term = userUpdates[0].planExpiresAt!.getTime() - Date.now();
    expect(term).toBeGreaterThan(379 * 24 * 3600 * 1000);
    expect(term).toBeLessThan(381 * 24 * 3600 * 1000);
  });

  it("a PRO user with 25 days left confirming a MONTHLY purchase keeps the full remaining time (≈55d)", async () => {
    enable();
    const { confirmCardPayment } = await import("@/lib/payments/bank-melli");
    userState.plan = "PRO";
    userState.planExpiresAt = new Date(Date.now() + 25 * 24 * 3600 * 1000);
    const id = await matchedPayment("PRO", "monthly");
    await confirmCardPayment(id, 7);
    const term = userUpdates[0].planExpiresAt!.getTime() - Date.now();
    expect(term).toBeGreaterThan(54 * 24 * 3600 * 1000);
    expect(term).toBeLessThan(56 * 24 * 3600 * 1000);
  });

  it("a FREE user confirming PRO yearly gets PRO for ~365 days (the baseline upgrade)", async () => {
    enable();
    const { confirmCardPayment } = await import("@/lib/payments/bank-melli");
    userState.plan = "FREE";
    userState.planExpiresAt = null;
    const id = await matchedPayment("PRO", "yearly");
    await confirmCardPayment(id, 7);
    expect(userUpdates[0].plan).toBe("PRO");
    const term = userUpdates[0].planExpiresAt!.getTime() - Date.now();
    expect(term).toBeGreaterThan(364 * 24 * 3600 * 1000);
    expect(term).toBeLessThan(366 * 24 * 3600 * 1000);
  });

  it("an EXPIRED term is treated as no remaining time (term from now, not from the past)", async () => {
    enable();
    const { confirmCardPayment } = await import("@/lib/payments/bank-melli");
    userState.plan = "PRO";
    userState.planExpiresAt = new Date(Date.now() - 40 * 24 * 3600 * 1000); // expired
    const id = await matchedPayment("PRO", "monthly");
    await confirmCardPayment(id, 7);
    const term = userUpdates[0].planExpiresAt!.getTime() - Date.now();
    expect(term).toBeGreaterThan(29 * 24 * 3600 * 1000);
    expect(term).toBeLessThan(31 * 24 * 3600 * 1000);
  });

  it("a payment whose plan is NOT creditable (legacy/operator-only key) can NEVER be confirmed — fail closed, stays matched, no plan applied", async () => {
    enable();
    const { confirmCardPayment, CARD_PAYMENT_TTL_MS } = await import("@/lib/payments/bank-melli");
    // Craft a legacy matched payment for a plan outside the creditable set —
    // e.g. an operator once added "TEAM" to the price table.
    store.rows.push({
      id: 777,
      userId: 1,
      plan: "TEAM",
      interval: "monthly",
      baseAmountMinor: 500000,
      suffixMinor: 900,
      totalAmountMinor: 500900,
      status: "matched",
      expiresAt: new Date(Date.now() + CARD_PAYMENT_TTL_MS),
      matchedAt: new Date(),
      smsReference: "TEAM-LEGACY-1",
      confirmedAt: null,
      confirmedByAdminId: null,
      rejectedAt: null,
      rejectedByAdminId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const res = await confirmCardPayment(777, 7);
    expect(res.ok).toBe(false);
    expect(res.error).toBe("invalid_plan");
    // Fail closed: payment NOT confirmed, plan NOT applied.
    expect(store.rows.find((r) => r.id === 777)!.status).toBe("matched");
    expect(userUpdates).toHaveLength(0);
  });

  it("creation fails closed for a plan that exists in the price table but is NOT creditable (e.g. TEAM)", async () => {
    enable();
    const { createCardPaymentRequest } = await import("@/lib/payments/bank-melli");
    process.env.BANK_MELLI_PRICES_MINOR = '{"PRO":200000,"MAX":1000000,"TEAM":300000}';
    const res = await createCardPaymentRequest(1, "TEAM", "monthly");
    expect(res.ok).toBe(false);
    expect(res.error).toBe("invalid_plan");
    expect(store.rows).toHaveLength(0); // nothing persisted
  });
});

describe("suffix generation — CSPRNG (strict recheck item 9)", () => {
  it("uses crypto.randomInt, not Math.random (structural)", async () => {
    const src = (
      await import("fs")
    ).readFileSync("src/lib/payments/bank-melli.ts", "utf-8");
    expect(src).toMatch(/randomInt\(SUFFIX_MIN, SUFFIX_MAX \+ 1\)/);
    // No executable Math.random call (the comment may name it — a call shape
    // like `Math.floor(Math.random()...` must be gone).
    expect(src).not.toMatch(/Math\.floor\(Math\.random/);
    expect(src).not.toMatch(/=\s*Math\.random\(/);
  });
});
