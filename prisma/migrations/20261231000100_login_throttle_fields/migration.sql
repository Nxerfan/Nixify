-- Login throttling (strict recheck item 3): DB-backed consecutive failed
-- password-attempt tracking for /api/auth/login. Reset on successful login.
ALTER TABLE "User" ADD COLUMN "failedLoginAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN "lastFailedLoginAt" TIMESTAMP(3);
