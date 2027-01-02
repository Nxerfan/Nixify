import { describe, it, expect, beforeEach, afterAll } from "vitest";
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

  // Per-test isolation: both tests reuse the probe email, so the audit rows
  // AND the user row must be wiped before AND after each test.
  const cleanup = async () => {
    const { db } = await import("@/lib/db");
    await db.securityEvent.deleteMany({ where: { email: { in: [EMAIL, "prefix-audit-below@test.com"] }, type: "prefix_login_lock_audit" } });
    await db.user.deleteMany({ where: { email: { in: [EMAIL, "prefix-audit-below@test.com"] } } });
  };

  beforeEach(async () => {
    await cleanup();
  });

  afterAll(async () => {
    await cleanup();
    const { db } = await import("@/lib/db");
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
    await db.$executeRawUnsafe(SQL);
    const events = await db.securityEvent.findMany({
      where: { email: EMAIL, type: "prefix_login_lock_audit" },
    });
    expect(events).toHaveLength(0); // locked rows are NOT pre-fix damage
  });
});

// ─── RE-AUDIT round 2: M1 pre-fix ADMIN-created rows — reassign to system ───
//
// The admin-mode creation contract (resolveRequester) now produces
// userId=NULL + createdBy='admin:<email>'. Pre-fix rows could carry a
// colliding User.id binding (AdminUser.id was passed as the owner). The
// migration reassigns exactly the footprint (createdBy LIKE 'admin:%' AND
// userId NOT NULL) to system and records ONE SecurityEvent per table with the
// count captured BEFORE the update (legitimately-created system keys must not
// inflate the report). EmailTheme has NO createdBy marker column — its
// pre-fix admin rows are indistinguishable from user rows, so no quarantine
// is possible there (documented in the PR; the L3/system-scope protections
// cover theme integrity instead).
const M1_DIR = join(process.cwd(), "prisma", "migrations", "20270102070000_m1_admin_created_rows_system_reassign");
const M1_SQL = readFileSync(join(M1_DIR, "migration.sql"), "utf-8");

/**
 * Apply a multi-statement migration file the way `prisma migrate deploy`
 * does — statement by statement. `$executeRawUnsafe` sends the whole string
 * as ONE prepared statement (Postgres rejects multi-command strings), so the
 * file must be split. The split is dollar-quote aware: `DO $$ … $$;` blocks
 * contain inner semicolons and must stay whole.
 */
function splitSqlStatements(sql: string): string[] {
  const cleaned = sql
    .split("\n")
    .filter((l) => !l.trim().startsWith("--"))
    .join("\n");
  const statements: string[] = [];
  const re = /\s*DO\s*\$\$[\s\S]*?END\s*\$\$\s*;|[^;]+;/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const s = m[0].trim();
    if (s.replace(/;+\s*$/, "").trim() !== "") statements.push(s);
  }
  return statements;
}

describe.skipIf(!RUN_DB)("m1_admin_created_rows_system_reassign migration", () => {
  const EMAIL = "m1-owner-probe@test.com";
  let ownerId: number;

  const cleanup = async () => {
    const { db } = await import("@/lib/db");
    await db.apiKey.deleteMany({ where: { user: { email: EMAIL } } });
    await db.apiKey.deleteMany({ where: { createdBy: { startsWith: "admin:" } } });
    await db.webhookEndpoint.deleteMany({ where: { user: { email: EMAIL } } });
    await db.webhookEndpoint.deleteMany({ where: { createdBy: { startsWith: "admin:" } } });
    await db.securityEvent.deleteMany({ where: { type: "m1_admin_created_rows_audit" } });
    await db.user.deleteMany({ where: { email: EMAIL } });
  };

  beforeEach(async () => {
    await cleanup();
    const { db } = await import("@/lib/db");
    ownerId = (await db.user.create({ data: { email: EMAIL, passwordHash: "x" } })).id;
  });

  afterAll(async () => {
    await cleanup();
    const { db } = await import("@/lib/db");
    await db.$disconnect();
  });

  it("reassigns pre-fix admin-created ApiKeys to system and records one truthful audit event", async () => {
    const { db } = await import("@/lib/db");
    const preFix = await db.apiKey.create({
      data: { keyHash: "m1-prefix-hash-1", prefix: "mg_live_AA", name: "pre-fix", environment: "production", scopes: "full", createdBy: "admin:ops@nixify.ir", userId: ownerId },
    });
    // Control: a genuinely USER-created key (no admin marker) must be untouched.
    const userKey = await db.apiKey.create({
      data: { keyHash: "m1-user-hash-1", prefix: "mg_live_BB", name: "user key", environment: "production", scopes: "full", createdBy: null, userId: ownerId },
    });
    for (const stmt of splitSqlStatements(M1_SQL)) await db.$executeRawUnsafe(stmt);
    const after = await db.apiKey.findUnique({ where: { id: preFix.id } });
    expect(after?.userId).toBeNull(); // reassigned to system
    expect(after?.createdBy).toBe("admin:ops@nixify.ir"); // marker preserved
    expect((await db.apiKey.findUnique({ where: { id: userKey.id } }))?.userId).toBe(ownerId);
    const events = await db.securityEvent.findMany({ where: { type: "m1_admin_created_rows_audit" } });
    const apiKeyEvent = events.find((e) => e.detail?.includes("table=ApiKey"));
    expect(apiKeyEvent).toBeTruthy();
    expect(apiKeyEvent!.detail).toContain("reassignedToSystem=1");
  });

  it("correctly-created system keys do NOT inflate the report (count captured before update)", async () => {
    const { db } = await import("@/lib/db");
    // A post-fix SYSTEM key (admin marker, already userId=null) + one pre-fix bound row.
    await db.apiKey.create({
      data: { keyHash: "m1-system-hash-1", prefix: "mg_live_CC", name: "system key", environment: "production", scopes: "full", createdBy: "admin:ops@nixify.ir", userId: null },
    });
    await db.apiKey.create({
      data: { keyHash: "m1-prefix-hash-2", prefix: "mg_live_DD", name: "pre-fix bound", environment: "production", scopes: "full", createdBy: "admin:ops@nixify.ir", userId: ownerId },
    });
    for (const stmt of splitSqlStatements(M1_SQL)) await db.$executeRawUnsafe(stmt);
    const events = await db.securityEvent.findMany({ where: { type: "m1_admin_created_rows_audit" } });
    const apiKeyEvent = events.find((e) => e.detail?.includes("table=ApiKey"));
    expect(apiKeyEvent!.detail).toContain("reassignedToSystem=1"); // NOT 2
  });

  it("covers WebhookEndpoint rows with the same footprint", async () => {
    const { db } = await import("@/lib/db");
    const ep = await db.webhookEndpoint.create({
      data: { url: "https://hooks.example/m1", secret: "enc:m1-secret", events: "otp.sent", createdBy: "admin:ops@nixify.ir", userId: ownerId },
    });
    for (const stmt of splitSqlStatements(M1_SQL)) await db.$executeRawUnsafe(stmt);
    const after = await db.webhookEndpoint.findUnique({ where: { id: ep.id } });
    expect(after?.userId).toBeNull();
    const events = await db.securityEvent.findMany({ where: { type: "m1_admin_created_rows_audit" } });
    const epEvent = events.find((e) => e.detail?.includes("table=WebhookEndpoint"));
    expect(epEvent).toBeTruthy();
    expect(epEvent!.detail).toContain("reassignedToSystem=1");
  });

  it("is idempotent: a second application changes nothing and duplicates no audit row", async () => {
    const { db } = await import("@/lib/db");
    await db.apiKey.create({
      data: { keyHash: "m1-prefix-hash-3", prefix: "mg_live_EE", name: "pre-fix", environment: "production", scopes: "full", createdBy: "admin:ops@nixify.ir", userId: ownerId },
    });
    for (const stmt of splitSqlStatements(M1_SQL)) await db.$executeRawUnsafe(stmt);
    const eventsAfterFirst = await db.securityEvent.findMany({ where: { type: "m1_admin_created_rows_audit" } });
    for (const stmt of splitSqlStatements(M1_SQL)) await db.$executeRawUnsafe(stmt);
    const eventsAfterSecond = await db.securityEvent.findMany({ where: { type: "m1_admin_created_rows_audit" } });
    expect(eventsAfterSecond).toHaveLength(eventsAfterFirst.length);
    // And no bound row remains (nothing left to reassign).
    const bound = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM "ApiKey" WHERE "createdBy" LIKE 'admin:%' AND "userId" IS NOT NULL`;
    expect(Number(bound[0]!.n)).toBe(0);
  });
});
