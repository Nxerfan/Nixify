-- Broadcast quota-pause scheduling: stable paused state with bounded retry.
--
-- quotaResumeAt is set when a campaign pauses for quota exhaustion; the
-- process-queue selection EXCLUDES paused_quota campaigns whose quotaResumeAt
-- is in the future, so a quota-paused campaign stays paused (no per-tick
-- churn / hot loop) and resumes deterministically once the quota period
-- resets (or after the bounded fallback backoff when the reset time is
-- unknown). Nullable, no default — existing rows are immediately retryable,
-- preserving current behavior for campaigns already paused at deploy time.

ALTER TABLE "Broadcast" ADD COLUMN "quotaResumeAt" TIMESTAMP(3);
