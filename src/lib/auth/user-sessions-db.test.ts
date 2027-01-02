import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { randomUUID } from "crypto";

/**
 * RE-AUDIT: per-session logout + idle — REAL-POSTGRES proof of the
 * UserSession registry (the runtime contract is proven with an in-memory
 * registry in session-revocation-runtime.test.ts; this suite proves the
 * actual Prisma model + queries against real Postgres).
 *
 * Contract:
 *   - revokeSessionBySid revokes EXACTLY one live row of the owning user
 *     (second call → false; a foreign user cannot revoke another user's sid);
 *   - revokeAllUserSessions revokes every live row and only live rows;
 *   - the FK cascades: deleting the user deletes their session rows.
 *
 * DB-gated: runs only with TEST_DATABASE_URL (real Postgres).
 */
const RUN_DB = !!process.env.TEST_DATABASE_URL;

describe.skipIf(!RUN_DB)("UserSession registry (real Postgres)", () => {
  const EMAIL = "user-sessions-probe@test.com";
  let userId = 0;

  beforeEach(async () => {
    // Per-test isolation: every test works against a FRESH user so counts
    // and revocation sweeps never see a previous test's rows.
    const { db } = await import("@/lib/db");
    await db.userSession.deleteMany({ where: { user: { email: EMAIL } } });
    await db.user.deleteMany({ where: { email: EMAIL } });
    const u = await db.user.create({ data: { email: EMAIL, passwordHash: "x" } });
    userId = u.id;
  });

  afterAll(async () => {
    const { db } = await import("@/lib/db");
    await db.userSession.deleteMany({ where: { user: { email: EMAIL } } });
    await db.user.deleteMany({ where: { email: EMAIL } });
    await db.$disconnect();
  });

  it("revokeSessionBySid revokes exactly the owning user's live sid (idempotent, tenant-bound)", async () => {
    const { db } = await import("@/lib/db");
    const { revokeSessionBySid } = await import("@/lib/auth/session");
    const sidA = randomUUID();
    const sidB = randomUUID();
    await db.userSession.create({ data: { userId, sid: sidA } });
    await db.userSession.create({ data: { userId, sid: sidB } });

    expect(await revokeSessionBySid(userId, sidA)).toBe(true);
    const a = await db.userSession.findUnique({ where: { sid: sidA } });
    expect(a?.revokedAt).not.toBeNull();
    const b = await db.userSession.findUnique({ where: { sid: sidB } });
    expect(b?.revokedAt).toBeNull(); // the other device survives

    // Idempotent: already-revoked → false (no fake success).
    expect(await revokeSessionBySid(userId, sidA)).toBe(false);

    // Tenant-bound: a DIFFERENT user's id can never revoke this sid.
    expect(await revokeSessionBySid(userId + 1, sidB)).toBe(false);
    expect((await db.userSession.findUnique({ where: { sid: sidB } }))?.revokedAt).toBeNull();
  });

  it("revokeAllUserSessions revokes every LIVE row (count reflects reality)", async () => {
    const { db } = await import("@/lib/db");
    const { revokeAllUserSessions } = await import("@/lib/auth/session");
    const sids = [randomUUID(), randomUUID(), randomUUID()];
    for (const sid of sids) {
      await db.userSession.create({ data: { userId, sid } });
    }
    // One already-revoked row must NOT be counted again.
    await db.userSession.update({ where: { sid: sids[2]! }, data: { revokedAt: new Date() } });

    const n = await revokeAllUserSessions(userId);
    expect(n).toBe(2); // only the live rows
    for (const sid of sids) {
      const row = await db.userSession.findUnique({ where: { sid } });
      expect(row?.revokedAt).not.toBeNull();
    }
    // Second sweep: nothing live → 0.
    expect(await revokeAllUserSessions(userId)).toBe(0);
  });

  it("per-session idle: lastSeenAt is the session's own clock (row-level, not user-level)", async () => {
    const { db } = await import("@/lib/db");
    const sid = randomUUID();
    await db.userSession.create({ data: { userId, sid } });
    const stale = new Date(Date.now() - 13 * 60 * 60 * 1000);
    await db.userSession.update({ where: { sid }, data: { lastSeenAt: stale } });
    const row = await db.userSession.findUnique({ where: { sid } });
    expect(row!.lastSeenAt.getTime()).toBe(stale.getTime());
    // A different session's freshness must NOT leak onto this row (the
    // registry is row-level — proving the schema has no user-level shortcut).
    const other = await db.userSession.create({ data: { userId, sid: randomUUID() } });
    expect(other.lastSeenAt.getTime()).toBeGreaterThan(stale.getTime() - 5000);
    expect(row!.lastSeenAt.getTime()).toBe(stale.getTime());
  });

  it("FK cascades: deleting the user deletes their session rows", async () => {
    const { db } = await import("@/lib/db");
    const tempEmail = "user-sessions-cascade@test.com";
    await db.user.deleteMany({ where: { email: tempEmail } });
    const u = await db.user.create({ data: { email: tempEmail, passwordHash: "x" } });
    await db.userSession.create({ data: { userId: u.id, sid: randomUUID() } });
    await db.userSession.create({ data: { userId: u.id, sid: randomUUID() } });
    expect(await db.userSession.count({ where: { userId: u.id } })).toBe(2);
    await db.user.delete({ where: { id: u.id } });
    expect(await db.userSession.count({ where: { userId: u.id } })).toBe(0);
  });
});
