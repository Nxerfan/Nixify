-- RE-AUDIT: per-session registry (logout / session idle PER SESSION).
--
-- Sessions were JWT-only with a generation counter (User.sessionVersion):
-- ordinary logout bumped the version (invalidating EVERY device at once —
-- the "log out on one device only" contract was impossible), and the idle
-- timeout lived on User.lastActiveAt (any active device refreshed every
-- device's idle window). UserSession gives each issued JWT a per-session
-- `sid` claim backed by this row: per-session idle (lastSeenAt), per-session
-- revocation (revokedAt), and bounded audit metadata (ip/userAgent at
-- issuance). Legacy JWTs without an sid keep the old global semantics until
-- they expire.

CREATE TABLE "UserSession" (
    "id" SERIAL NOT NULL,
    "userId" INTEGER NOT NULL,
    "sid" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "ip" TEXT,
    "userAgent" TEXT,

    CONSTRAINT "UserSession_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "UserSession_sid_key" ON "UserSession"("sid");
CREATE INDEX "UserSession_userId_revokedAt_idx" ON "UserSession"("userId", "revokedAt");
CREATE INDEX "UserSession_lastSeenAt_idx" ON "UserSession"("lastSeenAt");

ALTER TABLE "UserSession" ADD CONSTRAINT "UserSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
