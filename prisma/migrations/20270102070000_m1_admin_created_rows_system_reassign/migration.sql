-- RE-AUDIT round 2 (M1 pre-fix admin-created rows — reassign to system + audit
-- report):
--
-- Before the admin/user identity split was hardened, admin-mode creation
-- flows resolved the owner from the ADMIN SESSION — AdminUser.id was passed
-- where a User.id was expected, so admin-created rows could end up BOUND TO
-- WHATEVER USER ROW HAPPENED TO SHARE THE NUMERIC ID (cross-tenant binding).
-- The code contract is now explicit (resolveRequester in
-- src/app/api/admin/api-keys/route.ts: admin mode ⇒ userId NULL, createdBy
-- 'admin:<email>'), but PRE-FIX ROWS still carry the wrong binding.
--
-- Footprint: any ApiKey / WebhookEndpoint row whose `createdBy` starts with
-- 'admin:' (the admin-mode marker) but whose `userId` is NOT NULL — i.e. a
-- row the admin created that is currently bound to a real user's id.
--
-- Policy (deliberately conservative):
--   REASSIGN to SYSTEM (userId = NULL) — the row was created by an admin as a
--   platform resource; binding it to a random colliding user is never the
--   intent. Reassigning (not deleting) keeps every FK intact and keeps the
--   resource usable by its real consumer (the platform).
--   One SecurityEvent row PER TABLE records the EXACT reassigned count
--   (captured BEFORE the update, so correctly-created system keys never
--   inflate the report) so the operator can review the scope. Bounded detail,
--   no affected-owner emails — their identities were never the row's point.
-- Idempotent: after the first run no row matches (NULL userId only), and the
-- event is only inserted when the reassigned count is > 0.

-- ApiKey: admin-created rows wrongly bound to a colliding User id.
DO $$
DECLARE
  n INTEGER;
BEGIN
  SELECT count(*) INTO n FROM "ApiKey" WHERE "createdBy" LIKE 'admin:%' AND "userId" IS NOT NULL;
  IF n > 0 THEN
    UPDATE "ApiKey" SET "userId" = NULL WHERE "createdBy" LIKE 'admin:%' AND "userId" IS NOT NULL;
    INSERT INTO "SecurityEvent" ("type", "detail")
    VALUES ('m1_admin_created_rows_audit',
      'table=ApiKey; reassignedToSystem=' || n::text ||
      '; policy=pre-fix admin-created rows carried a colliding User.id binding; source=admin-mode resolveRequester contract');
  END IF;
END $$;

-- WebhookEndpoint: same pre-fix admin-mode footprint.
DO $$
DECLARE
  n INTEGER;
BEGIN
  SELECT count(*) INTO n FROM "WebhookEndpoint" WHERE "createdBy" LIKE 'admin:%' AND "userId" IS NOT NULL;
  IF n > 0 THEN
    UPDATE "WebhookEndpoint" SET "userId" = NULL WHERE "createdBy" LIKE 'admin:%' AND "userId" IS NOT NULL;
    INSERT INTO "SecurityEvent" ("type", "detail")
    VALUES ('m1_admin_created_rows_audit',
      'table=WebhookEndpoint; reassignedToSystem=' || n::text ||
      '; policy=pre-fix admin-created rows carried a colliding User.id binding; source=admin-mode resolveRequester contract');
  END IF;
END $$;
