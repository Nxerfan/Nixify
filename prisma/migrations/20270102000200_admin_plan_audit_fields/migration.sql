-- H16 (deep audit): plan grant/revoke AUDIT TRAIL. Paid plans are granted
-- manually by the operator (Bank Melli confirm, or an explicit admin grant)
-- — the acting AdminUser.id, the reason, and the change time are persisted
-- ON the User row so every plan mutation is accountable. The FK is ON DELETE
-- SET NULL so removing an admin row preserves the audit values.
ALTER TABLE "User" ADD COLUMN "planChangedByAdminId" INTEGER;
ALTER TABLE "User" ADD COLUMN "planChangeReason" TEXT;
ALTER TABLE "User" ADD COLUMN "planChangedAt" TIMESTAMP(3);
ALTER TABLE "User" ADD CONSTRAINT "User_planChangedByAdminId_fkey"
  FOREIGN KEY ("planChangedByAdminId") REFERENCES "AdminUser"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
