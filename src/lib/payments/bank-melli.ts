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
function validatePrices(): Record<string, number> {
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
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1000 || v > 2_000_000_000) {
      throw new Error("BANK_MELLI_PRICES_MINOR contains an invalid price.");
    }
    out[k] = v;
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
export function getBankMelliPrices(): Record<string, number> {
  return validatePrices();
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

  const prices = getBankMelliPrices();
  const base = prices[plan];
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

  // Unique total: base rounded down to hundreds + a random 3-digit suffix.
  // The partial unique index (uq_card_payment_pending_total) is the true
  // guarantee; collisions are retried with a fresh suffix.
  const baseRounded = Math.floor(base / 1000) * 1000;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < SUFFIX_RETRIES; attempt++) {
    const suffix =
      SUFFIX_MIN + Math.floor(Math.random() * (SUFFIX_MAX - SUFFIX_MIN + 1));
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

/** Sanitize a provider reference: alphanumeric + dashes, max 64 chars. */
export function sanitizeSmsReference(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[^A-Za-z0-9-]/g, "").slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

export interface SmsMatchResult {
  ok: boolean;
  matched?: { paymentId: number; userId: number; plan: string };
  reason?: "no_pending_match" | "already_matched";
}

/**
 * Process an incoming Bank SMS notification: atomically transition the ONE
 * pending payment with the EXACT total amount to `matched`.
 * Idempotent (duplicate SMS → already_matched no-op). Expired pendings are
 * expired first and never match. The raw SMS body is never stored.
 *
 * SMS DEDUPE: a bank reference that has EVER been recorded on a payment is
 * treated as a re-delivery and ignored. Without this, a bank re-delivery
 * hitting a FUTURE pending that recycled a historical total (the pending
 * unique index only constrains pending rows — 1/900 suffix draws) could
 * double-match a single real transfer.
 */
export async function processIncomingBankSms(
  amountMinor: number,
  reference?: string | null,
): Promise<SmsMatchResult> {
  await expireStalePayments();

  const sanitizedRef = sanitizeSmsReference(reference);

  // Dedupe by bank reference: if any payment already carries this reference,
  // this is a re-delivery — a no-op regardless of which amounts are pending.
  if (sanitizedRef) {
    const seen = await db.cardPayment.findFirst({
      where: { smsReference: sanitizedRef },
      select: { id: true },
    });
    if (seen) return { ok: true, reason: "already_matched" };
  }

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
      return { ok: true, matched: { paymentId: row.id, userId: row.userId, plan: row.plan } };
    }
  }

  // No pending matched — duplicate SMS for an already-matched amount, or none.
  const alreadyMatched = await db.cardPayment.findFirst({
    where: { totalAmountMinor: amountMinor, status: "matched" },
    select: { id: true },
  });
  if (alreadyMatched) return { ok: true, reason: "already_matched" };
  return { ok: false, reason: "no_pending_match" };
}

// ─── Manual receipt review (admin) ──────────────────────────────────────────

/**
 * Confirm a matched payment: apply the plan AND its expiry term to the user.
 * Only `matched` payments can be confirmed (CAS on status).
 *
 * TRANSACTIONAL (audit fix): the status CAS and the plan application commit
 * or roll back TOGETHER — the previous two-statement version could leave a
 * payment "confirmed" with the plan never applied and no retry path.
 *
 * @param paymentId the payment to confirm
 * @param adminId   the acting AdminUser.id — persisted for the audit trail
 */
export async function confirmCardPayment(
  paymentId: number,
  adminId: number | null = null,
): Promise<{ ok: boolean; error?: "not_matched" | "not_found" }> {
  return db.$transaction(async (tx) => {
    const cas = await tx.cardPayment.updateMany({
      where: { id: paymentId, status: "matched" },
      data: { status: "confirmed", confirmedAt: new Date(), confirmedByAdminId: adminId },
    });
    if (cas.count === 0) {
      const exists = await tx.cardPayment.findUnique({
        where: { id: paymentId },
        select: { status: true },
      });
      return { ok: false, error: exists ? ("not_matched" as const) : ("not_found" as const) };
    }
    const payment = await tx.cardPayment.findUnique({
      where: { id: paymentId },
      select: { userId: true, plan: true, interval: true },
    });
    if (!payment) return { ok: false, error: "not_found" as const };

    // Apply the plan — only catalog-valid plans are ever applied, WITH a
    // term derived from the purchased interval (monthly=30d, yearly=365d).
    // Without a term a monthly buyer would keep the plan forever.
    if (payment.plan === "PRO" || payment.plan === "MAX") {
      const interval: CardPaymentInterval =
        payment.interval === "yearly" ? "yearly" : "monthly";
      await tx.user.update({
        where: { id: payment.userId },
        data: {
          plan: payment.plan,
          planExpiresAt: new Date(Date.now() + PLAN_INTERVAL_MS[interval]),
        },
      });
    }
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
