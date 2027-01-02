import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * RE-AUDIT (M1 pre-fix rows audit) — the migration
 * prisma/migrations/20270102030000_prefix_login_lock_rows_audit/migration.sql
 * records one SecurityEvent row per pre-fix account whose
 * failedLoginAttempts crossed the lock threshold (>= 10) while lockedReason
 * stayed NULL — the exact footprint of the silent fail-open lockout (the
 * password-path escalating lock's NULL-arm WHERE clause updated zero rows,
 * so brute-force attempts landed on accounts that were never locked).
 *
 * The migration is an AUDIT trail only — it must never lock or modify user
 * rows, and it must be idempotent (exactly one event per email).
 *
 * DB-gated: runs only with TEST_DATABASE_URL (real Postgres).
 */
const RUN_DB = !!process.env.TEST_DATABASE_URL;

describe.skipIf(!RUN_DB)("prefix_login_lock_rows_audit migration", () => {
  const MIGRATION_DIR = join(process.cwd(), "prisma", "migrations", "20270102030000_prefix_login_lock_rows_audit");
  const SQL = readFileSync(join(MIGRATION_DIR, "migration.sql"), "utf-8");
  const EMAIL = "prefix-audit-probe@test.com";

  beforeAll(async () => {
    const { db } = await import("@/lib/db");
    // Fresh state for the probe user + its audit rows.
    await db.securityEvent.deleteMany({ where: { email: EMAIL, type: "prefix_login_lock_audit" } });
    await db.user.deleteMany({ where: { email: EMAIL } });
  });

  afterAll(async () => {
    const { db } = await import("@/lib/db");
    await db.securityEvent.deleteMany({ where: { email: EMAIL, type: "prefix_login_lock_audit" } });
    await db.user.deleteMany({ where: { email: EMAIL } });
    await db.$disconnect();
  });

  it("records exactly one audit event per pre-fix unlocked over-threshold account, and is idempotent", async () => {
    const { db } = await import("@/lib/db");
    // The exact pre-fix footprint: threshold crossed, never locked.
    await db.user.create({
      data: { email: EMAIL, passwordHash: "x", failedLoginAttempts: 14 },
    });
    // A control row BELOW the threshold must NOT be audited.
    await db.user.create({
      data: { email: "prefix-audit-below@test.com", passwordHash: "x", failedLoginAttempts: 3 },
    });
    try {
      await db.$executeRawUnsafe(SQL);
      const events = await db.securityEvent.findMany({
        where: { email: EMAIL, type: "prefix_login_lock_audit" },
      });
      expect(events).toHaveLength(1);
      expect(events[0]!.detail).toContain("failedLoginAttempts=14");
      expect(events[0]!.detail).toContain("threshold=10");

      const below = await db.securityEvent.findMany({
        where: { email: "prefix-audit-below@test.com", type: "prefix_login_lock_audit" },
      });
      expect(below).toHaveLength(0);

      // Idempotent: a second application (e.g. a retried deployment) must
      // not duplicate the audit row.
      await db.$executeRawUnsafe(SQL);
      const after = await db.securityEvent.findMany({
        where: { email: EMAIL, type: "prefix_login_lock_audit" },
      });
      expect(after).toHaveLength(1);

      // The migration must never modify the audited user row itself.
      const u = await db.user.findUnique({ where: { email: EMAIL } });
      expect(u?.failedLoginAttempts).toBe(14);
      expect(u?.lockedReason).toBeNull();
    } finally {
      await db.user.deleteMany({ where: { email: { in: [EMAIL, "prefix-audit-below@test.com"] } } });
    }
  });

  it("never audits accounts that ARE locked (the fix's own contract)", async () => {
    const { db } = await import("@/lib/db");
    await db.user.create({
      data: {
        email: EMAIL,
        passwordHash: "x",
        failedLoginAttempts: 12,
        lockedReason: "brute_force",
        lockedUntil: new Date(Date.now() + 60_000),
      },
    });
    try {
      await db.$executeRawUnsafe(SQL);
      const events = await db.securityEvent.findMany({
        where: { email: EMAIL, type: "prefix_login_lock_audit" },
      });
      expect(events).toHaveLength(0); // locked rows are NOT pre-fix damage
    } finally {
      await db.user.deleteMany({ where: { email: EMAIL } });
      await db.securityEvent.deleteMany({ where: { email: EMAIL, type: "prefix_login_lock_audit" } });
    }
  });
});
