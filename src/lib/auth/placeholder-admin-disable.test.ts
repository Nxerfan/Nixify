/**
 * M-Auth-3 (deep audit): runtime disable of legacy DEFAULT-CREDENTIAL admins.
 *
 * The seed is fail-closed now, but a legacy DB can still contain a
 * placeholder admin (`admin@mailguard.local` / `admin1234`-style rows) — e.g.
 * a dev DB promoted to production. On every production-like startup
 * `disablePlaceholderAdminsIfPresent()` must replace its password hash with a
 * random unusable value + bump tokenVersion (killing outstanding admin
 * sessions), never throw, and be idempotent.
 *
 * DB-gated: runs only with TEST_DATABASE_URL (real Postgres).
 */
import { describe, it, expect } from "vitest";

const RUN_DB = !!process.env.TEST_DATABASE_URL;

describe.skipIf(!RUN_DB)("disablePlaceholderAdminsIfPresent (deep-audit M-Auth-3)", () => {
  it("replaces a placeholder admin's hash with an unusable one + bumps tokenVersion, and is idempotent", async () => {
    // Use the app's singleton client (one connection per process — the
    // local pglite test server allows exactly one).
    const { db } = await import("@/lib/db");
    const { hashPassword, verifyPassword } = await import("@/lib/auth/password");
    const { disablePlaceholderAdminsIfPresent } = await import("@/lib/auth/admin");
    const email = "admin@mailguard.local";
    // Simulate the legacy row (pre-guard seed / promoted dev DB).
    const legacyHash = await hashPassword("admin1234");
    await db.adminUser.upsert({
      where: { email },
      update: { passwordHash: legacyHash, tokenVersion: 0 },
      create: { email, passwordHash: legacyHash, tokenVersion: 0 },
    });
    try {
      const n = await disablePlaceholderAdminsIfPresent();
      expect(n).toBeGreaterThanOrEqual(1);
      const after = await db.adminUser.findUnique({ where: { email } });
      expect(after).not.toBeNull();
      expect(after!.passwordHash).not.toBe(legacyHash);
      // The old default credential no longer works.
      expect(await verifyPassword("admin1234", after!.passwordHash)).toBe(false);
      // tokenVersion bumped → outstanding admin sessions die.
      expect(after!.tokenVersion).toBeGreaterThan(0);
      // Idempotent: a second run neither crashes nor resurrects the old hash.
      const n2 = await disablePlaceholderAdminsIfPresent();
      expect(n2).toBeGreaterThanOrEqual(1);
      const after2 = await db.adminUser.findUnique({ where: { email } });
      expect(await verifyPassword("admin1234", after2!.passwordHash)).toBe(false);
    } finally {
      await db.adminUser.delete({ where: { email } }).catch(() => {});
    }
  });

  it("does nothing (returns 0) when no placeholder admins exist", async () => {
    const { db } = await import("@/lib/db");
    const { disablePlaceholderAdminsIfPresent } = await import("@/lib/auth/admin");
    const { PLACEHOLDER_ADMIN_EMAILS } = await import("@/lib/db/seed-guard");
    await db.adminUser.deleteMany({ where: { email: { in: [...PLACEHOLDER_ADMIN_EMAILS] } } });
    const n = await disablePlaceholderAdminsIfPresent();
    expect(n).toBe(0);
  });

  // RE-AUDIT (default admin password disable — exact bypass path): the
  // runtime disable swept a 3-email LOCAL list while the seed guard refuses
  // 7 canonical emails. A legacy row with admin@localhost (or
  // user@example.com / test@example.com / admin@admin.com) kept its default
  // credentials through EVERY production startup — the pre-fix sweep
  // returned 0 for this row and the login stayed live. The canonical list
  // closes the gap; this test FAILS against the old 3-email list.
  it("RE-AUDIT: disables admin@localhost — previously outside the 3-email runtime sweep", async () => {
    const { db } = await import("@/lib/db");
    const { hashPassword, verifyPassword } = await import("@/lib/auth/password");
    const { disablePlaceholderAdminsIfPresent } = await import("@/lib/auth/admin");
    const email = "admin@localhost";
    const legacyHash = await hashPassword("admin1234");
    await db.adminUser.upsert({
      where: { email },
      update: { passwordHash: legacyHash, tokenVersion: 0 },
      create: { email, passwordHash: legacyHash, tokenVersion: 0 },
    });
    try {
      const n = await disablePlaceholderAdminsIfPresent();
      expect(n).toBeGreaterThanOrEqual(1);
      const after = await db.adminUser.findUnique({ where: { email } });
      expect(after).not.toBeNull();
      expect(await verifyPassword("admin1234", after!.passwordHash)).toBe(false);
      expect(after!.tokenVersion).toBeGreaterThan(0);
    } finally {
      await db.adminUser.delete({ where: { email } }).catch(() => {});
    }
  });
});
