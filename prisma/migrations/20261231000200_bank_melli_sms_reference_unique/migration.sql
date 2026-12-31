-- Bank Melli SMS dedupe hardening (strict recheck item 8):
-- 1. CardPayment.smsReference becomes UNIQUE (a reference already recorded on
--    a payment can never be attached to a second payment). NULLs remain
--    allowed (payments that were never matched).
-- 2. NEW BankSmsReceipt table — the exactly-once ingestion ledger. Every
--    ingested bank reference is inserted under a UNIQUE constraint BEFORE
--    any matching work; concurrent/re-delivered SMS with the same reference
--    fail the insert and are treated as already seen, so exactly one credit
--    can ever be produced per real transfer (including the recycled-total
--    window, because the receipt is recorded even when nothing matched yet).

-- AlterTable
CREATE UNIQUE INDEX "CardPayment_smsReference_key" ON "CardPayment"("smsReference");

-- CreateTable
CREATE TABLE "BankSmsReceipt" (
    "id" SERIAL NOT NULL,
    "smsReference" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "seenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "matchedPaymentId" INTEGER,

    CONSTRAINT "BankSmsReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BankSmsReceipt_smsReference_key" ON "BankSmsReceipt"("smsReference");

-- CreateIndex
CREATE INDEX "BankSmsReceipt_seenAt_idx" ON "BankSmsReceipt"("seenAt");
