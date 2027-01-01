-- Deep-audit M-DOTP-3: OTP sends are recorded as EmailDelivery rows so OTP
-- bounces/complaints enter the SAME delivery state machine + suppression
-- flows as broadcast/transactional mail (observability + provider events).
ALTER TABLE "EmailDelivery" DROP CONSTRAINT IF EXISTS "EmailDelivery_sourceType_check";
ALTER TABLE "EmailDelivery" ADD CONSTRAINT "EmailDelivery_sourceType_check"
  CHECK ("sourceType" IN ('transactional', 'broadcast', 'otp'));
