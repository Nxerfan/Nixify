-- Bank Melli payment integrity (audit fixes):
--   1. `User.planExpiresAt` — card-to-card payments now carry a plan term;
--      lazy enforcement downgrades to FREE past this date.
--   2. `CardPayment.confirmedByAdminId` / `rejectedByAdminId` — audit trail
--      for the manual receipt review (money-moving action must record WHO
--      acted). Nullable FK on AdminUser, ON DELETE SET NULL.
--   3. Partial unique index: ONE pending payment per USER (the previous
--      "check-then-create" invariant was raceable — two concurrent requests
--      could both pass the findFirst pre-check).

-- Plan expiry term (set when a card payment is confirmed).
ALTER TABLE "User"
    ADD COLUMN "planExpiresAt" TIMESTAMP(3);

-- Manual receipt review audit columns.
ALTER TABLE "CardPayment"
    ADD COLUMN "confirmedByAdminId" INTEGER,
    ADD COLUMN "rejectedByAdminId" INTEGER;

ALTER TABLE "CardPayment"
    ADD CONSTRAINT "CardPayment_confirmedByAdminId_fkey"
    FOREIGN KEY ("confirmedByAdminId") REFERENCES "AdminUser"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CardPayment"
    ADD CONSTRAINT "CardPayment_rejectedByAdminId_fkey"
    FOREIGN KEY ("rejectedByAdminId") REFERENCES "AdminUser"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "CardPayment_confirmedByAdminId_idx" ON "CardPayment"("confirmedByAdminId");
CREATE INDEX "CardPayment_rejectedByAdminId_idx" ON "CardPayment"("rejectedByAdminId");

-- Partial unique index: one PENDING payment per USER. The DB-level guarantee
-- backs the documented invariant "At most one pending payment per user" that
-- previously relied solely on a raceable pre-check.
CREATE UNIQUE INDEX "uq_card_payment_pending_user"
    ON "CardPayment"("userId")
    WHERE "status" = 'pending';
