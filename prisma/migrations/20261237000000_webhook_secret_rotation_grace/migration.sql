-- STRICT-RECHECK ITEM 24c — webhook signing-secret rotation grace.
-- Keeps the previous secret + rotation timestamp so queue jobs scheduled
-- before a rotation stay verifiable (old-secret signature) for the 24h
-- grace window. (The rotate-secret route always documented this contract.)
ALTER TABLE "WebhookEndpoint" ADD COLUMN "previousSecret" TEXT;
ALTER TABLE "WebhookEndpoint" ADD COLUMN "secretRotatedAt" TIMESTAMP(3);
