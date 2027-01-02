/**
 * Bank Melli card-to-card SMS payments (Iran-specific manual payment flow).
 *
 * ─── Feature flag — OFF BY DEFAULT ─────────────────────────────────────────
 *
 * The ENTIRE feature is disabled unless ALL of:
 *   - BANK_MELLI_PAYMENTS_ENABLED === "true"
 *   - BANK_MELLI_CARD_NUMBER is a non-placeholder 16-digit card number
 *   - SMS_WEBHOOK_SECRET is a non-placeholder, non-weak secret (min 16 chars —
 *     the platform-wide `isInsecureSecretValue` standard)
 *   - BANK_MELLI_PRICES_MINOR parses to a valid per-plan price table
 *     (a half-configured feature must fail CLOSED, not 500 on first use)
 * Every endpoint calls `isBankMelliPaymentsEnabled()` FIRST and fails closed
 * (404 "not found") when disabled — the feature is invisible when off.
 *
 * ─── Flow (card-to-card pattern: exact unique amount suffix) ────────────────
 *
 *   1. createCardPaymentRequest(userId, plan, interval):
 *        - enforces ONE active pending payment per user (pre-check AND a DB
 *          partial unique index — the index is the guarantee; the pre-check
 *          gives the friendly error) + a cooldown;
 *        - computes a UNIQUE total amount: the operator-configured plan price
 *          (BANK_MELLI_PRICES_MINOR) with its last 3 digits replaced by a
 *          random suffix (100–999) unique among PENDING payments — the DB
 *          enforces this via a partial unique index; the generator retries.
 *   2. The user transfers that EXACT amount to the Bank Melli card.
 *   3. processIncomingBankSms(amountMinor, reference) — called by the
 *      authenticated SMS webhook — atomically transitions the ONE pending
 *      payment with that exact total to `matched` (CAS on status). A
 *      re-delivered SMS (same bank reference) is recognized and ignored —
 *      it can never match a FUTURE pending that recycled a historical total.
 *   4. An admin manually reviews matched payments and confirms (applies the
 *      plan + expiry term) or rejects. WHO acted is persisted on the payment
 *      (confirmedByAdminId / rejectedByAdminId) — a money-moving action
 *      requires an audit trail.
 *
 * ─── Invariants ────────────────────────────────────────────────────────────
 *
 *   - At most one pending payment per user (DB partial unique index).
 *   - Exact-amount matching is atomic + idempotent (duplicate SMS for an
 *     already-matched payment is a safe no-op).
 *   - A bank reference already seen on ANY payment never matches again
 *     (re-delivered SMS cannot double-credit a recycled total).
 *   - Confirm is transactional: status CAS + plan application commit or
 *     roll back together (no "confirmed but plan never applied" state).
 *   - The raw SMS body is NEVER stored — only a bounded, sanitized
 *     alphanumeric smsReference (max 64 chars).
 *   - Expired payments never match (stale rows are expired first).
 *   - Errors/log output NEVER include the SMS body, secrets, or card number.
 */

import { db } from "@/lib/db";
import { isInsecureSecretValue } from "@/lib/security/secret-strength";
import { randomInt } from "crypto";

/** Plans that can ever be APPLIED to a User via a card payment. An operator
 *  may list any keys in BANK_MELLI_PRICES_MINOR, but a payment for a plan
 *  outside this set can never be created AND never be confirmed — it must
 *  fail closed at CREATION (strict recheck item 9), never settle without
 *  applying a plan. */
const CREDITABLE_PLANS = ["PRO", "MAX"] as const;

/** Plan ranking for extend/upgrade-only confirm semantics. */
const PLAN_RANK: Record<string, number> = { FREE: 0, PRO: 1, MAX: 2 };

/** Payment lifetime: a request expires after 30 minutes. */
export const CARD_PAYMENT_TTL_MS = 30 * 60 * 1000;

/** Cooldown after a previous payment's expiry/rejection before a new request. */
export const CARD_PAYMENT_COOLDOWN_MS = 2 * 60 * 1000;

/** Suffix bounds: 3 digits (100–999) so totals differ in the last 3 digits. */
const SUFFIX_MIN = 100;
const SUFFIX_MAX = 999;

/** Max collision-retries for unique-suffix generation. */
const SUFFIX_RETRIES = 25;

export type CardPaymentInterval = "monthly" | "yearly";

/** Plan term applied on confirm: monthly = 30 days, yearly = 365 days. */
export const PLAN_INTERVAL_MS: Record<CardPaymentInterval, number> = {
  monthly: 30 * 24 * 60 * 60 * 1000,
  yearly: 365 * 24 * 60 * 60 * 1000,
};

// ─── Feature flag ───────────────────────────────────────────────────────────

/**
 * Validate + parse BANK_MELLI_PRICES_MINOR. Throws a descriptive (value-free)
 * error on misconfiguration. Split out of getBankMelliPrices so the feature
 * flag can verify the FULL configuration without swallowing errors.
 */
export type BankMelliPriceTable = Record<string, Partial<Record<CardPaymentInterval, number>>>;

/**
 * H13 (deep audit) — per-INTERVAL price table. The flat legacy shape
 * (`{"PRO": 200000}`) could only ever price the MONTHLY term, so a YEARLY
 * request was charged the SAME amount as monthly while confirm applied 365
 * days — a 12x undercharge. The canonical shape is nested:
 *   {"PRO": {"monthly": 200000, "yearly": 2000000}}
 * The flat legacy shape is still accepted (back-compat with an operator's
 * existing table) but prices ONLY the monthly interval — a yearly request
 * against a legacy table is refused (invalid_plan) instead of silently
 * undercharging (fail closed).
 */
function validatePrices(): BankMelliPriceTable {
  const raw = process.env.BANK_MELLI_PRICES_MINOR;
  if (!raw) throw new Error("Missing required env var: BANK_MELLI_PRICES_MINOR");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("BANK_MELLI_PRICES_MINOR is not valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("BANK_MELLI_PRICES_MINOR must be a JSON object.");
  }
  const out: BankMelliPriceTable = {};
  const validPrice = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 1000 && v <= 2_000_000_000;
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "number") {
      // Legacy flat shape → monthly-only.
      if (!validPrice(v)) {
        throw new Error("BANK_MELLI_PRICES_MINOR contains an invalid price.");
      }
      out[k] = { monthly: v };
      continue;
    }
    if (typeof v !== "object" || v === null) {
      throw new Error("BANK_MELLI_PRICES_MINOR contains an invalid price.");
    }
    const entry: Partial<Record<CardPaymentInterval, number>> = {};
    for (const interval of ["monthly", "yearly"] as const) {
      const iv = (v as Record<string, unknown>)[interval];
      if (iv === undefined) continue;
      if (!validPrice(iv)) {
        throw new Error("BANK_MELLI_PRICES_MINOR contains an invalid price.");
      }
      entry[interval] = iv;
    }
    if (entry.monthly === undefined && entry.yearly === undefined) {
      throw new Error("BANK_MELLI_PRICES_MINOR contains an invalid price.");
    }
    out[k] = entry;
  }
  return out;
}

/**
 * True ONLY when the FULL feature configuration is valid and explicitly
 * enabled. Fails closed on any missing/placeholder/misconfigured value:
 *   - the secret must pass `isInsecureSecretValue` (placeholder OR < 16 chars
 *     — the same bar the platform sets for every other auth secret; a short
 *     secret would make the webhook brute-forceable)
 *   - the price table must parse (a half-configured feature 500s on first
 *     use instead of failing closed).
 */
export function isBankMelliPaymentsEnabled(): boolean {
  if (process.env.BANK_MELLI_PAYMENTS_ENABLED !== "true") return false;
  const card = process.env.BANK_MELLI_CARD_NUMBER?.replace(/[\s-]/g, "") ?? "";
  if (!/^\d{16}$/.test(card)) return false;
  if (isInsecureSecretValue(process.env.SMS_WEBHOOK_SECRET)) return false;
  try {
    validatePrices();
  } catch {
    return false;
  }
  return true;
}

/** The merchant card number (already validated 16 digits when enabled). */
export function getBankMelliCardNumber(): string {
  return process.env.BANK_MELLI_CARD_NUMBER!.replace(/[\s-]/g, "");
}

/** Prices (minor units, e.g. toman) per plan — operator-configured, validated. */
export function getBankMelliPrices(): BankMelliPriceTable {
  return validatePrices();
}

/**
 * H13 (deep audit) — the price for a (plan, interval) pair, or undefined
 * when the operator table does not price that pair (the caller refuses the
 * request — never a silent monthly-for-yearly undercharge).
 */
export function getBankMelliPrice(plan: string, interval: CardPaymentInterval): number | undefined {
  return validatePrices()[plan]?.[interval];
}

// ─── Request creation ───────────────────────────────────────────────────────

export interface CardPaymentRequestResult {
  ok: boolean;
  error?:
    | "feature_disabled"
    | "invalid_plan"
    | "active_payment_exists"
    | "cooldown_active";
  payment?: {
    id: number;
    cardNumber: string;
    totalAmountMinor: number;
    expiresAt: Date;
    plan: string;
    interval: CardPaymentInterval;
  };
}

/** True when a thrown error is a Postgres/Prisma unique-constraint violation. */
function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /unique|duplicate/i.test(msg);
}

/**
 * Create a pending card payment with a UNIQUE exact amount.
 * Guards: feature flag (fail closed), plan/interval validity against the
 * operator price table, ONE active pending per user (pre-check + DB partial
 * unique index), cooldown.
 */
export async function createCardPaymentRequest(
  userId: number,
  plan: string,
  interval: string,
): Promise<CardPaymentRequestResult> {
  if (!isBankMelliPaymentsEnabled()) return { ok: false, error: "feature_disabled" };

  const intervalOk: CardPaymentInterval | null =
    interval === "monthly" || interval === "yearly" ? interval : null;
  if (!intervalOk) return { ok: false, error: "invalid_plan" };

  // STRICT-RECHECK ITEM 9 — fail closed at CREATION for any plan that could
  // never be applied: an unknown/price-table-only key (e.g. "TEAM") must be
  // refused here, not settle later without applying a plan.
  if (!(CREDITABLE_PLANS as readonly string[]).includes(plan)) {
    return { ok: false, error: "invalid_plan" };
  }

  // H13 (deep audit): the price is looked up for the REQUESTED INTERVAL —
  // the old flat table charged the yearly term the monthly price.
  const base = getBankMelliPrice(plan, intervalOk);
  if (typeof base !== "number") return { ok: false, error: "invalid_plan" };

  // Expire the user's stale pendings first.
  await expireStalePaymentsForUser(userId);

  // ONE active pending per user (friendly pre-check; the partial unique index
  // uq_card_payment_pending_user is the real guarantee against races).
  const active = await db.cardPayment.findFirst({
    where: { userId, status: "pending" },
    select: { id: true },
  });
  if (active) return { ok: false, error: "active_payment_exists" };

  // Cooldown after the last terminal (expired/rejected) payment.
  const lastTerminal = await db.cardPayment.findFirst({
    where: { userId, status: { in: ["expired", "rejected"] } },
    orderBy: { updatedAt: "desc" },
    select: { updatedAt: true },
  });
  if (
    lastTerminal &&
    Date.now() - lastTerminal.updatedAt.getTime() < CARD_PAYMENT_COOLDOWN_MS
  ) {
    return { ok: false, error: "cooldown_active" };
  }

  // Unique total: base rounded UP to a whole 1000s multiple + a random 3-digit
  // suffix. The partial unique index (uq_card_payment_pending_total) is the
  // true guarantee; collisions are retried with a fresh suffix.
  // STRICT-RECHECK ITEM 9: the suffix comes from the CSPRNG (crypto.randomInt)
  // — Math.random() is not a security-relevant RNG.
  //
  // CORRECTION (audit — rounding never below price): the old FLOOR let the
  // quoted total come out BELOW the operator's price. validatePrices permits
  // any integer ≥ 1000, so for a non-round base (e.g. 1500) floor returned
  // 1000 + suffix 100–999 = 1100–1999, and every suffix below 500 charged
  // LESS than the configured price for the paid term. CEIL keeps round bases
  // bit-identical (ceil of a whole multiple is itself) and guarantees
  // total ≥ base + 100 > base for every other base.
  const baseRounded = Math.ceil(base / 1000) * 1000;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < SUFFIX_RETRIES; attempt++) {
    const suffix = randomInt(SUFFIX_MIN, SUFFIX_MAX + 1);
    const total = baseRounded + suffix;
    try {
      const created = await db.cardPayment.create({
        data: {
          userId,
          plan,
          interval: intervalOk,
          baseAmountMinor: base,
          suffixMinor: suffix,
          totalAmountMinor: total,
          status: "pending",
          expiresAt: new Date(Date.now() + CARD_PAYMENT_TTL_MS),
        },
      });
      return {
        ok: true,
        payment: {
          id: created.id,
          cardNumber: getBankMelliCardNumber(),
          totalAmountMinor: total,
          expiresAt: created.expiresAt,
          plan,
          interval: intervalOk,
        },
      };
    } catch (err) {
      lastErr = err;
      if (!isUniqueViolation(err)) throw err;
      // A unique index fired. Distinguish WHICH one:
      //   - uq_card_payment_pending_user (one pending per user) → a racing
      //     concurrent request from this user won; surface the friendly error.
      //   - uq_card_payment_pending_total (amount collision) → retry with a
      //     fresh suffix.
      const stillActive = await db.cardPayment.findFirst({
        where: { userId, status: "pending" },
        select: { id: true },
      });
      if (stillActive) return { ok: false, error: "active_payment_exists" };
      // else: amount collision — retry.
    }
  }
  throw lastErr instanceof Error
    ? lastErr
    : new Error("Could not allocate a unique payment amount.");
}

// ─── Expiry ─────────────────────────────────────────────────────────────────

/** Mark the user's expired pendings as expired (idempotent). */
export async function expireStalePaymentsForUser(userId: number): Promise<number> {
  const res = await db.cardPayment.updateMany({
    where: { userId, status: "pending", expiresAt: { lt: new Date() } },
    data: { status: "expired" },
  });
  return res.count;
}

/** Mark ALL expired pendings as expired (used by the SMS webhook + admin). */
export async function expireStalePayments(): Promise<number> {
  const res = await db.cardPayment.updateMany({
    where: { status: "pending", expiresAt: { lt: new Date() } },
    data: { status: "expired" },
  });
  return res.count;
}

// ─── SMS matching ───────────────────────────────────────────────────────────

/**
 * Canonicalize a provider reference (STRICT-RECHECK ITEM 8 — collision-safe
 * normalization): uppercase, alphanumeric + dashes only, max 64 chars.
 *
 * COLLISION SEMANTICS: two distinct raw references that normalize to the
 * same canonical form are treated as the SAME bank notification (deduped).
 * That is the SAFE direction — an over-merge can at worst delay a match
 * (the admin confirm/reject path still exists), while an under-merge could
 * double-credit one real transfer. Bank references are case-stable machine
 * identifiers, so distinct genuine transfers colliding is not realistic.
 */
export function sanitizeSmsReference(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, "")
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

export interface SmsMatchResult {
  ok: boolean;
  matched?: { paymentId: number; userId: number; plan: string };
  reason?: "no_pending_match" | "already_matched" | "missing_reference";
}

/** True when a thrown error is a Prisma unique-constraint violation. */
function isPrismaUniqueViolation(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    (err as { code?: string }).code === "P2002"
  );
}

/**
 * Process an incoming Bank SMS notification — EXACTLY-ONCE ingestion
 * (STRICT-RECHECK ITEM 8):
 *
 *   1. The reference is REQUIRED. Without one the SMS is refused — a credit
 *      that cannot be deduped must never be applied.
 *   2. ATOMIC DEDUPE: the canonical reference is FIRST inserted into the
 *      BankSmsReceipt ledger under a UNIQUE constraint. Concurrent or
 *      re-delivered SMS with the same reference lose the insert race and
 *      return already_matched WITHOUT ever attempting a credit — the DB,
 *      not application code, guarantees exactly one credit per transfer.
 *      (This also closes the recycled-total hole: a receipt is recorded even
 *      when nothing matches yet, so the re-delivery can never later match a
 *      new pending that drew the same 3-digit suffix.)
 *   3. First sighting: the ONE pending payment with the EXACT total
 *      transitions to matched (CAS on status); the reference is stored on
 *      the payment row too (also unique — belt-and-braces).
 *
 * Expired pendings are expired first and never match. The raw SMS body is
 * never stored.
 */
export async function processIncomingBankSms(
  amountMinor: number,
  reference?: string | null,
): Promise<SmsMatchResult> {
  // 1. Reference is REQUIRED (fail closed).
  const sanitizedRef = sanitizeSmsReference(reference);
  if (!sanitizedRef) {
    return { ok: false, reason: "missing_reference" };
  }

  // 2. ATOMIC exactly-once ingestion — the unique constraint on
  //    BankSmsReceipt.smsReference decides, not a read-then-write check.
  try {
    await db.bankSmsReceipt.create({
      data: { smsReference: sanitizedRef, amountMinor },
    });
  } catch (err) {
    if (isPrismaUniqueViolation(err)) {
      // A concurrent or re-delivered notification with this reference — the
      // original delivery already had its chance to credit. Exactly-once.
      return { ok: true, reason: "already_matched" };
    }
    throw err;
  }

  // 3. First sighting of this reference — expire stale pendings, then match.
  await expireStalePayments();

  const updated = await db.cardPayment.updateMany({
    where: { status: "pending", totalAmountMinor: amountMinor },
    data: {
      status: "matched",
      matchedAt: new Date(),
      smsReference: sanitizedRef,
    },
  });

  if (updated.count === 1) {
    const row = await db.cardPayment.findFirst({
      where: { totalAmountMinor: amountMinor, status: "matched" },
      orderBy: { matchedAt: "desc" },
      select: { id: true, userId: true, plan: true },
    });
    if (row) {
      // Best-effort back-fill of the receipt's matchedPaymentId (the credit
      // itself was already decided atomically above).
      await db.bankSmsReceipt
        .updateMany({
          where: { smsReference: sanitizedRef },
          data: { matchedPaymentId: row.id },
        })
        .catch(() => {});
      return { ok: true, matched: { paymentId: row.id, userId: row.userId, plan: row.plan } };
    }
  }

  // No pending matched — the amount matches nothing. The reference is
  // already recorded, so a re-delivery can never later credit a recycled
  // pending total.
  return { ok: false, reason: "no_pending_match" };
}

// ─── Manual receipt review (admin) ──────────────────────────────────────────

/**
 * Confirm a matched payment: apply the plan AND its expiry term to the user.
 * Only `matched` payments can be confirmed (CAS on status).
 *
 * TRANSACTIONAL: the status CAS and the plan application commit or roll back
 * TOGETHER — a payment can never end up "confirmed" with the plan never
 * applied.
 *
 * ─── EXTEND / UPGRADE-ONLY SEMANTICS (STRICT-RECHECK ITEM 9) ─────────────
 * The applied state is computed so a confirm can NEVER downgrade the user's
 * plan or SHORTEN their remaining term:
 *
 *   appliedPlan    = the HIGHER of (user's current plan, purchased plan)
 *   appliedExpiry = max(now, user's current planExpiresAt) + purchased interval
 *
 *   - MAX user confirming a PRO purchase: plan stays MAX (never downgraded);
 *     the purchased term is credited to the MAX term (no time lost).
 *   - PRO user with 350 days left confirming a monthly PRO purchase: term
 *     becomes 380 days (extended from the LATER of now/expiry — never
 *     reset, never shortened).
 *   - FREE user (or expired term) confirming PRO yearly: PRO, 365 days.
 *
 * A payment whose plan is NOT creditable (outside {PRO, MAX} — e.g. a legacy
 * or operator-price-table-only key) can NEVER be confirmed: the confirm
 * fails closed BEFORE the status CAS (the payment stays `matched` for admin
 * review) — it can never settle without applying a plan.
 *
 * @param paymentId the payment to confirm
 * @param adminId   the acting AdminUser.id — persisted for the audit trail
 */
export async function confirmCardPayment(
  paymentId: number,
  adminId: number | null = null,
): Promise<{
  ok: boolean;
  error?: "not_matched" | "not_found" | "invalid_plan";
}> {
  return db.$transaction(async (tx) => {
    // Read FIRST: validate the payment can actually be applied before ANY
    // write (a non-creditable plan must not even transition to confirmed).
    const payment = await tx.cardPayment.findUnique({
      where: { id: paymentId },
      select: { userId: true, plan: true, interval: true, status: true },
    });
    if (!payment) return { ok: false, error: "not_found" as const };
    if (payment.status !== "matched") {
      return { ok: false, error: "not_matched" as const };
    }
    if (!(CREDITABLE_PLANS as readonly string[]).includes(payment.plan)) {
      // STRICT-RECHECK ITEM 9 — never settle without applying a plan. The
      // payment stays `matched`; an admin must resolve it out-of-band.
      return { ok: false, error: "invalid_plan" as const };
    }
    const interval: CardPaymentInterval =
      payment.interval === "yearly" ? "yearly" : "monthly";

    // CORRECTION (audit — user-row lock on confirm): two matched payments for
    // the SAME user confirmed concurrently each read the same planExpiresAt
    // and computed appliedExpiry = max(now, sameExpiry) + term — the second
    // write overwrote the first and ONE PAID TERM WAS LOST. Lock the user row
    // (the same SELECT ... FOR UPDATE serialization the admin plan-grant path
    // uses) so confirms of one user's payments run serially: the loser reads
    // the winner's committed expiry and extends FROM it — total term = sum.
    await tx.$executeRaw`SELECT * FROM "User" WHERE "id" = ${payment.userId} FOR UPDATE`;

    const user = await tx.user.findUnique({
      where: { id: payment.userId },
      select: { plan: true, planExpiresAt: true },
    });
    if (!user) return { ok: false, error: "not_found" as const };

    // Extend/upgrade-only computation (never downgrade, never shorten).
    //
    // H14 (deep audit): the rank comparison must use the user's EFFECTIVE
    // plan — a paid plan whose term has ALREADY EXPIRED is effectively FREE
    // (the same lazy-expiry semantics engine.getUserPlan applies). The raw
    // plan string let an EXPIRED MAX user confirm a cheaper PRO purchase and
    // get appliedPlan=MAX again at max(now, expiredExpiry)+30d — the cheap
    // purchase REVIVED the expired MAX plan (and under-delivered the paid
    // term). With the effective plan: expired MAX + PRO confirm → PRO from
    // now; an ACTIVE MAX user confirming PRO still keeps MAX and gets the
    // term credited (no downgrade, no time lost — unchanged).
    const purchasedRank = PLAN_RANK[payment.plan] ?? 0;
    const now = Date.now();
    const currentExpiryMs = user.planExpiresAt?.getTime() ?? 0;
    const currentPlanEffective =
      currentExpiryMs > now ? user.plan : "FREE";
    const currentRank = PLAN_RANK[currentPlanEffective] ?? 0;
    const appliedPlan =
      purchasedRank >= currentRank ? payment.plan : currentPlanEffective;
    const baseExpiry = Math.max(now, currentExpiryMs);
    const appliedExpiry = new Date(baseExpiry + PLAN_INTERVAL_MS[interval]);

    // Status CAS (matched → confirmed).
    const cas = await tx.cardPayment.updateMany({
      where: { id: paymentId, status: "matched" },
      data: { status: "confirmed", confirmedAt: new Date(), confirmedByAdminId: adminId },
    });
    if (cas.count === 0) {
      return { ok: false, error: "not_matched" as const };
    }

    // Apply the plan + term atomically with the CAS (same transaction).
    await tx.user.update({
      where: { id: payment.userId },
      data: { plan: appliedPlan, planExpiresAt: appliedExpiry },
    });
    return { ok: true };
  });
}

/**
 * Reject a matched payment (CAS matched → rejected). Never changes the plan.
 *
 * @param paymentId the payment to reject
 * @param adminId   the acting AdminUser.id — persisted for the audit trail
 */
export async function rejectCardPayment(
  paymentId: number,
  adminId: number | null = null,
): Promise<{ ok: boolean; error?: "not_matched" | "not_found" }> {
  const cas = await db.cardPayment.updateMany({
    where: { id: paymentId, status: "matched" },
    data: { status: "rejected", rejectedAt: new Date(), rejectedByAdminId: adminId },
  });
  if (cas.count === 0) {
    const exists = await db.cardPayment.findUnique({
      where: { id: paymentId },
      select: { status: true },
    });
    return { ok: false, error: exists ? "not_matched" : "not_found" };
  }
  return { ok: true };
}
