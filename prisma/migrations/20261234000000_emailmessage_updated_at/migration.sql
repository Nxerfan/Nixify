-- EmailMessage: auto-managed mutation timestamp (pending-takeover heartbeat).
--
-- Doubles as the single-flight heartbeat for idempotent send takeovers: a
-- pending claim row whose updatedAt is older than the messaging service's
-- PENDING_TAKEOVER_MS can be ADOPTED by a replaying request (which refreshes
-- updatedAt), so concurrent takeovers are impossible and a crashed request's
-- pending row no longer returns 202-pending to every replay forever.

ALTER TABLE "EmailMessage" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
