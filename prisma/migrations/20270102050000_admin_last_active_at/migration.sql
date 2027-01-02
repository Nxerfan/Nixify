-- RE-AUDIT round 2 (admin idle timeout): the idle clock for privileged admin
-- sessions. getAdmin() now rejects an admin session idle past
-- ADMIN_IDLE_TIMEOUT_MS even while its JWT is within the 8h absolute TTL —
-- the user-session side has enforced an idle window since the per-session
-- migration, the privileged side must not be weaker than the user side.
-- NULL = legacy rows; the value is set at the next login or first admin
-- request, after which the window is enforced.
ALTER TABLE "AdminUser" ADD COLUMN "lastActiveAt" TIMESTAMP(3);
