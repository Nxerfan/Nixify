-- STRICT-RECHECK ITEM 28 — enforce the WebhookQueue -> WebhookDelivery audit
-- link at the database level. Clean up any pre-existing orphan queue rows
-- first (they pointed at already-deleted deliveries), then add the FK.

-- Remove orphan queue rows (no matching delivery).
DELETE FROM "WebhookQueue" AS q
WHERE NOT EXISTS (SELECT 1 FROM "WebhookDelivery" d WHERE d."id" = q."deliveryId");

ALTER TABLE "WebhookQueue"
  ADD CONSTRAINT "WebhookQueue_deliveryId_fkey"
  FOREIGN KEY ("deliveryId") REFERENCES "WebhookDelivery"("id") ON DELETE CASCADE ON UPDATE CASCADE;
