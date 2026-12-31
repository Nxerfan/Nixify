-- ============================================================================
-- Bank Melli card-to-card SMS payments (feature flag OFF by default)
-- ============================================================================
-- Adds the `CardPayment` table for the manual Iran card-to-card payment flow:
--   pending → matched (exact-amount SMS webhook) → confirmed | rejected
--   pending → expired (stale requests)
--
-- Additive ONLY — no destructive SQL, no column changes on existing tables.
-- The reverse FK uses ON DELETE CASCADE (payment rows are owned by the user).
--
-- PARTIAL UNIQUE INDEX (raw SQL — not expressible in Prisma schema):
--   uq_card_payment_pending_total guarantees at most one PENDING payment per
--   EXACT total amount. Two users must never be asked to transfer the same
--   unique amount simultaneously — an SMS could otherwise match ambiguously.
--   `migrate deploy` applies it like any migration; Prisma's runtime client
--   does not need to model it (the lib retries suffix generation on conflict).

CREATE TABLE "CardPayment" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "plan" TEXT NOT NULL,
    "interval" TEXT NOT NULL,
    "baseAmountMinor" INTEGER NOT NULL,
    "suffixMinor" INTEGER NOT NULL,
    "totalAmountMinor" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "matchedAt" TIMESTAMP(3),
    "smsReference" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "rejectedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CardPayment_pkey" PRIMARY KEY ("id")
);

-- Foreign key with cascade (payment rows are user-owned; deletion cascade is
-- already the established pattern for user-owned rows).
ALTER TABLE "CardPayment"
    ADD CONSTRAINT "CardPayment_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "CardPayment_status_totalAmountMinor_idx" ON "CardPayment"("status", "totalAmountMinor");
CREATE INDEX "CardPayment_userId_status_idx" ON "CardPayment"("userId", "status");
CREATE INDEX "CardPayment_expiresAt_idx" ON "CardPayment"("expiresAt");

-- Partial unique index: one PENDING payment per exact total amount.
CREATE UNIQUE INDEX "uq_card_payment_pending_total"
    ON "CardPayment"("totalAmountMinor")
    WHERE "status" = 'pending';
