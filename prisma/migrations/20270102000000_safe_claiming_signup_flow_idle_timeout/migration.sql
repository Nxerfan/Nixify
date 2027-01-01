-- AlterTable
ALTER TABLE "User" ADD COLUMN     "lastActiveAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "WebhookDelivery" ALTER COLUMN "deliveryId" DROP DEFAULT;

-- CreateTable
CREATE TABLE "SignupFlowCredential" (
    "id" SERIAL NOT NULL,
    "requestId" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "fullName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consumedAt" TIMESTAMP(3),

    CONSTRAINT "SignupFlowCredential_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SignupFlowCredential_requestId_key" ON "SignupFlowCredential"("requestId");

-- CreateIndex
CREATE INDEX "SignupFlowCredential_userId_createdAt_idx" ON "SignupFlowCredential"("userId", "createdAt");

-- RenameForeignKey
ALTER TABLE "EmailDelivery" RENAME CONSTRAINT "EmailDelivery_brOwnerUserId_broadcastRecipientId_fkey" TO "EmailDelivery_broadcastRecipientOwnerUserId_broadcastRecip_fkey";

-- RenameForeignKey
ALTER TABLE "EmailDelivery" RENAME CONSTRAINT "EmailDelivery_emOwnerUserId_emailMessageId_fkey" TO "EmailDelivery_emailMessageOwnerUserId_emailMessageId_fkey";

-- AddForeignKey
ALTER TABLE "SignupFlowCredential" ADD CONSTRAINT "SignupFlowCredential_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- RenameIndex
ALTER INDEX "bmi_userId_operation_idempotencyKeyHash_idx" RENAME TO "BroadcastMutationIdempotency_userId_operation_idempotencyKe_idx";

-- RenameIndex
ALTER INDEX "bmi_userId_operation_idempotencyKeyHash_key" RENAME TO "BroadcastMutationIdempotency_userId_operation_idempotencyKe_key";

-- RenameIndex
ALTER INDEX "bmi_userId_targetBroadcastId_idx" RENAME TO "BroadcastMutationIdempotency_userId_targetBroadcastId_idx";

-- RenameIndex
ALTER INDEX "cmi_userId_operation_idempotencyKeyHash_idx" RENAME TO "ConsentMutationIdempotency_userId_operation_idempotencyKeyH_idx";

-- RenameIndex
ALTER INDEX "cmi_userId_operation_idempotencyKeyHash_key" RENAME TO "ConsentMutationIdempotency_userId_operation_idempotencyKeyH_key";

-- RenameIndex
ALTER INDEX "cmi_userId_targetType_targetKey_createdAt_idx" RENAME TO "ConsentMutationIdempotency_userId_targetType_targetKey_crea_idx";

