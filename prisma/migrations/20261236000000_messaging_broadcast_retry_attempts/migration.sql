-- Bounded single-flight retry attempts (strict recheck items 20 + 22):
--
-- EmailMessage.attempts — counts provider send attempts per idempotent
-- message row. After a provably-not-sent failure (connection never
-- established, envelope rejected, 4xx soft reject) a later retry with the
-- same Idempotency-Key re-claims the row (failed -> pending, single-flight
-- CAS, attempts+1) and genuinely re-sends, up to MAX_SEND_ATTEMPTS (5).
-- Sent/rejected/ambiguous failures never re-attempt. This closes the
-- "welcome automation retry replays the failure forever" defect: a job
-- retry used to hit the failed idempotency row and silently give up.
--
-- BroadcastRecipient.attempts — counts dispatch attempts per recipient. A
-- provably-not-sent provider failure re-queues the recipient
-- (dispatching -> pending, attempts+1) up to MAX_RECIPIENT_ATTEMPTS (3);
-- ambiguous mid-session failures and hard bounces stay terminal (never
-- re-sent, preserving the no-double-send invariant for unknown outcomes).

-- AlterTable
ALTER TABLE "EmailMessage" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "BroadcastRecipient" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
