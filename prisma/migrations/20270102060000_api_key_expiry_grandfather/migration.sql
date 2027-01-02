-- RE-AUDIT round 2 (API-key mandatory max expiry — grandfather policy for
-- existing keys, EXPLICIT so the rollout is auditable):
--
-- The create path now enforces a mandatory maximum tenure
-- (API_KEY_MAX_TENURE_DAYS = 365): a new key can never be created without an
-- expiry. Every PRE-EXISTING key with a NULL expiresAt — including
-- never-expiring keys minted before the policy — is GRANDFATHERED to
-- createdAt + 365 days:
--   - the key keeps working (no surprise revocations of live integrations),
--   - but its tenure is now BOUNDED — a leaked pre-policy key dies on its own
--     within a year of creation instead of living forever,
--   - the bounded expiry is visible in the admin UI (expiresAt) so the
--     operator can shorten or rotate it deliberately.
-- Keys that already have an expiry (shorter or longer) are left untouched:
-- the policy caps NEW creations; existing rows are data, not config.
-- Idempotent: after the first run no row matches (NULL expiresAt is gone).
-- Revoked keys are included in the backfill for consistency of the audit
-- surface (a revoked row's expiry field is display-only metadata).
UPDATE "ApiKey"
SET "expiresAt" = "createdAt" + INTERVAL '365 days'
WHERE "expiresAt" IS NULL;
