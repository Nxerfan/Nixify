-- RE-AUDIT round 2 (refund idempotency ledger): a quota refund may be
-- attempted from multiple paths (recovery net, retry loops, webhook states)
-- for the SAME consumed unit; the guarded decrement alone cannot distinguish
-- a first refund from a double refund. A refund carrying an idempotency token
-- claims it here first (UNIQUE) — a duplicate token is a truthful no-refund.
-- periodStart records the billing period OF CONSUMPTION so month-boundary
-- refunds are attributed to the period whose quota was actually used.
CREATE TABLE "RefundLedger" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "featureKey" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "token" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RefundLedger_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RefundLedger_token_key" ON "RefundLedger"("token");

CREATE INDEX "RefundLedger_userId_featureKey_periodStart_idx"
    ON "RefundLedger"("userId", "featureKey", "periodStart");
