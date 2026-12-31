/**
 * ALWAYS-ON OTP concurrency contract (OTP concurrency stage).
 *
 * The single most important OTP security property — ATOMIC SINGLE-USE under
 * true concurrency — was previously proven ONLY by the DB-gated
 * `regression.test.ts` ("concurrent verifies only succeed ONCE"), which is
 * SKIPPED in CI's Code Quality job (no TEST_DATABASE_URL). A regression in
 * the consume orchestration (e.g. dropping the `consumedAt: null` guard from
 * the atomic updateMany) would therefore pass every always-on CI job.
 *
 * This file proves the contract with NO database: an in-memory OtpCode store
 * whose mutations are synchronous (JS is single-threaded) and which FAITHFULLY
 * models the Postgres semantics the real queries rely on:
 *
 *   - updateMany WHERE consumedAt IS NULL → check-and-set under row lock;
 *   - update attempts: { increment: 1 } → database-side atomic increment.
 *
 * The REAL `consumeOtp()` orchestration and the REAL pure `decideOtp()` run
 * against this store — only the db/ratelimit/analytics edges are mocked.
 * If the guarded atomic consume is ever weakened, N parallel consumes of the
 * same fresh code produce MORE THAN ONE `valid` and these tests FAIL.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

// ─── In-memory atomic OtpCode store ─────────────────────────────────────────
//
// Synchronous mutations = atomic (models Postgres row locking for these
// specific statements). The updateMany mock HONORS the `consumedAt: null`
// filter — exactly like the real SQL.

interface Row {
  id: number;
  requestId: string;
  targetEmail: string;
  purpose: string;
  codeHash: Uint8Array;
  attempts: number;
  maxAttempts: number;
  expiresAt: Date;
  consumedAt: Date | null;
  createdAt: Date;
  userId: number | null;
  environment: string | null;
}

const store = {
  rows: [] as Row[],
  nextId: 1,
  reset() {
    this.rows = [];
    this.nextId = 1;
  },
  /** findFirst with where-filter + orderBy createdAt desc (models Prisma). */
  async findFirst(args: { where: Record<string, unknown> }) {
    const matches = this.rows
      .filter((r) =>
        Object.entries(args.where).every(([k, v]) => (r as unknown as Record<string, unknown>)[k] === v),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return matches[0] ?? null;
  },
  async findUnique(args: { where: { id: number } }) {
    return this.rows.find((r) => r.id === args.where.id) ?? null;
  },
  /** update with attempts increment — synchronous = atomic increment. */
  async update(args: { where: { id: number }; data: { attempts?: { increment: number } } }) {
    const row = this.rows.find((r) => r.id === args.where.id);
    if (!row) throw new Error("Row not found");
    if (args.data.attempts) row.attempts += args.data.attempts.increment;
    return row;
  },
  /** ATOMIC consume: check-and-set WHERE consumedAt IS NULL (row-lock model). */
  async updateMany(args: {
    where: { id: number; consumedAt?: Date | null };
    data: { consumedAt?: Date };
  }) {
    const row = this.rows.find((r) => r.id === args.where.id);
    if (!row) return { count: 0 };
    // Honor the guard exactly like the real SQL: only update when still
    // unconsumed. Two racing calls: first wins (count 1), second loses (0).
    if (args.where.consumedAt === null && row.consumedAt !== null) return { count: 0 };
    if (args.data.consumedAt) row.consumedAt = args.data.consumedAt;
    return { count: 1 };
  },
};

vi.mock("@/lib/db", () => ({
  db: {
    otpCode: {
      findFirst: (a: unknown) => store.findFirst(a as { where: Record<string, unknown> }),
      findUnique: (a: unknown) => store.findUnique(a as { where: { id: number } }),
      update: (a: unknown) => store.update(a as { where: { id: number }; data: { attempts?: { increment: number } } }),
      updateMany: (a: unknown) =>
        store.updateMany(a as { where: { id: number; consumedAt?: Date | null }; data: { consumedAt?: Date } }),
    },
  },
}));

vi.mock("@/lib/ratelimit", () => ({
  enforceOtpSendLimits: vi.fn(async () => ({ allowed: true })),
  enforceOtpVerifyLimits: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("@/lib/analytics", () => ({
  logOtpEvent: vi.fn(async () => {}),
}));

// ─── Fixtures ───────────────────────────────────────────────────────────────

const PEPPER = "concurrency-test-pepper-32-bytes-long!!";
const CODE = "123456";
const EMAIL = "concurrent@example.com";

beforeEach(() => {
  store.reset();
  vi.clearAllMocks();
});

async function seedFreshRow(overrides: Partial<Row> = {}): Promise<Row> {
  const { hashOtpCode } = await import("@/lib/otp/generator");
  const row: Row = {
    id: store.nextId++,
    requestId: "req-concurrency-1",
    targetEmail: EMAIL,
    purpose: "login",
    codeHash: Uint8Array.from(hashOtpCode(CODE, PEPPER)),
    attempts: 0,
    maxAttempts: 5,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    consumedAt: null,
    createdAt: new Date(),
    userId: 1,
    environment: null,
    ...overrides,
  };
  store.rows.push(row);
  return row;
}

function makeConsumeOpts() {
  return {
    email: EMAIL,
    code: CODE,
    purpose: "login" as const,
    userId: 1,
    environment: null,
    context: "v1_api" as const, // skip first-party account-lock edges (mocked out anyway)
    pepperOverride: PEPPER,
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("OTP atomic single-use under TRUE concurrency (always-on, no DB)", () => {
  it("16 parallel consumes of the SAME valid fresh code → exactly ONE valid, rest already_used", async () => {
    // maxAttempts high so no parallel caller is lockout-rejected before the
    // atomic-consume race is exercised (with maxAttempts=5 some parallel
    // callers see attempts>=max after earlier increments and decide "locked" —
    // correct behavior, but this test isolates the single-use contract).
    const row = await seedFreshRow({ maxAttempts: 100 });
    const { consumeOtp } = await import("@/lib/otp/verifier");

    const N = 16;
    const results = await Promise.all(
      Array.from({ length: N }, () => consumeOtp(makeConsumeOpts())),
    );

    const valid = results.filter((r) => r.decision === "valid").length;
    const alreadyUsed = results.filter((r) => r.decision === "already_used").length;

    // THE contract: never two valids.
    expect(valid).toBe(1);
    expect(alreadyUsed).toBe(N - 1);
    // The row is consumed exactly once.
    expect(row.consumedAt).not.toBeNull();
  });

  it("atomic attempts increment: 16 parallel MISMATCH checks → attempts === 16 (no lost updates)", async () => {
    // maxAttempts high so every parallel mismatch increments (with the default
    // 5, callers after the 5th increment decide "locked" and stop incrementing
    // — correct behavior; this test isolates the increment atomicity).
    const row = await seedFreshRow({ maxAttempts: 100 });
    const { consumeOtp } = await import("@/lib/otp/verifier");

    const N = 16;
    const results = await Promise.all(
      Array.from({ length: N }, () =>
        consumeOtp({ ...makeConsumeOpts(), code: "000000" }),
      ),
    );

    // Every parallel call incremented exactly once — a lost-update bug would
    // leave attempts < N.
    expect(row.attempts).toBe(N);
    // All decisions are non-valid (mismatch/locked — never authenticated).
    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(r.decision).not.toBe("valid");
    }
    // The code was never consumed.
    expect(row.consumedAt).toBeNull();
  });

  it("sequential genuine replay after a valid consume → already_used, never re-authenticated", async () => {
    const row = await seedFreshRow();
    const { consumeOtp } = await import("@/lib/otp/verifier");

    const first = await consumeOtp(makeConsumeOpts());
    expect(first.decision).toBe("valid");
    expect(row.consumedAt).not.toBeNull();

    const replay = await consumeOtp(makeConsumeOpts());
    expect(replay.ok).toBe(false);
    expect(replay.decision).toBe("already_used");
    // Still exactly one consume timestamp.
    expect(row.consumedAt).not.toBeNull();
  });

  it("16 parallel consumes of an EXPIRED code → no consume, no valid", async () => {
    const row = await seedFreshRow({
      expiresAt: new Date(Date.now() - 1000),
    });
    const { consumeOtp } = await import("@/lib/otp/verifier");

    const results = await Promise.all(
      Array.from({ length: 16 }, () => consumeOtp(makeConsumeOpts())),
    );

    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(r.decision).not.toBe("valid");
    }
    expect(row.consumedAt).toBeNull();
  });

  it("16 parallel consumes of an ALREADY-CONSUMED code → all already_used, consumedAt unchanged", async () => {
    const consumedAt = new Date();
    const row = await seedFreshRow({ consumedAt });
    const { consumeOtp } = await import("@/lib/otp/verifier");

    const results = await Promise.all(
      Array.from({ length: 16 }, () => consumeOtp(makeConsumeOpts())),
    );

    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(r.decision).toBe("already_used");
    }
    expect(row.consumedAt).toBe(consumedAt); // unchanged
  });

  it("concurrent VALID + MISMATCH mix: valid exactly once, mismatches never authenticate", async () => {
    const row = await seedFreshRow({ maxAttempts: 100 });
    const { consumeOtp } = await import("@/lib/otp/verifier");

    const results = await Promise.all([
      ...Array.from({ length: 8 }, () => consumeOtp(makeConsumeOpts())), // valid candidates
      ...Array.from({ length: 8 }, () =>
        consumeOtp({ ...makeConsumeOpts(), code: "999999" }), // mismatches
      ),
    ]);

    const valid = results.filter((r) => r.decision === "valid").length;
    expect(valid).toBe(1);
    expect(row.consumedAt).not.toBeNull();
  });
});
