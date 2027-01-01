import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/ratelimit";

/**
 * RATE-LIMIT ATOMICITY integration tests (audit fix).
 *
 * The old implementation did read-modify-write inside an interactive
 * transaction under PostgreSQL's default READ COMMITTED isolation: two racing
 * transactions read the same pre-increment count, both compute the same
 * nextCount, both pass the limit check, and the second write overwrites the
 * first — N concurrent requests could all be admitted while the counter
 * barely moved. The rewrite performs the window-reset-or-increment decision
 * in ONE atomic SQL upsert.
 *
 * These tests hammer the limiter CONCURRENTLY against a real Postgres and
 * assert the admission invariants that the old implementation violated.
 *
 * Gating: requires a real PostgreSQL (TEST_DATABASE_URL with the full
 * migrated schema). When the DB is unavailable the suite is SKIPPED (not
 * failed) — the dedicated CI job always provides the DB.
 */

let dbAvailable = true;
const KEY_PREFIX = `ratelimit_audit_test:${Date.now()}`;

beforeAll(async () => {
  try {
    await db.rateLimitBucket.deleteMany({ where: { key: { startsWith: KEY_PREFIX } } });
  } catch {
    dbAvailable = false;
  }
});

beforeEach((ctx) => {
  if (!dbAvailable) ctx.skip();
});

afterAll(async () => {
  if (!dbAvailable) return;
  try {
    await db.rateLimitBucket.deleteMany({ where: { key: { startsWith: KEY_PREFIX } } });
  } catch {
    // best-effort cleanup
  }
});

describe("rateLimit concurrency invariants (real Postgres)", () => {
  it("admits EXACTLY `limit` of N concurrent requests — no over-admission (old read-modify-write bug)", async () => {
    const key = `${KEY_PREFIX}:concurrent`;
    const limit = 5;
    const concurrency = 40;

    // Fire all requests concurrently — the exact attack shape the old
    // implementation was vulnerable to.
    const results = await Promise.all(
      Array.from({ length: concurrency }, () => rateLimit(key, limit, 60_000)),
    );

    const admitted = results.filter((r) => r.allowed).length;
    expect(admitted).toBe(limit);

    // The stored counter must be EXACT under concurrency. rateLimit's
    // documented contract (src/lib/ratelimit.ts) counts ATTEMPTS in the
    // window (allowed = count <= limit), so after N attempts the counter
    // equals N — the invariant the old read-modify-write implementation
    // broke is EXACTNESS (it under-counted while over-admitting). With the
    // atomic upsert, all 40 attempts are counted, none lost.
    const bucket = await db.rateLimitBucket.findUnique({ where: { key } });
    expect(bucket).not.toBeNull();
    expect(bucket!.count).toBe(concurrency);
  });

  it("admits exactly `limit` requests even when racing from the FIRST hit (concurrent INSERT path)", async () => {
    const key = `${KEY_PREFIX}:firsthit`;
    const limit = 3;

    // No prior bucket — all racers hit the INSERT/ON CONFLICT path together.
    const results = await Promise.all(
      Array.from({ length: 25 }, () => rateLimit(key, limit, 60_000)),
    );
    expect(results.filter((r) => r.allowed).length).toBe(limit);
  });

  it("sequential requests beyond the limit are denied with a positive retryAfterSeconds", async () => {
    const key = `${KEY_PREFIX}:sequential`;
    const limit = 2;

    expect((await rateLimit(key, limit, 60_000)).allowed).toBe(true);
    expect((await rateLimit(key, limit, 60_000)).allowed).toBe(true);
    const third = await rateLimit(key, limit, 60_000);
    expect(third.allowed).toBe(false);
    expect(third.count).toBe(limit + 1);
    expect(third.retryAfterSeconds).toBeGreaterThan(0);
  });

  it("window reset: after the window elapses the bucket allows again", async () => {
    const key = `${KEY_PREFIX}:window`;
    const limit = 1;
    const tinyWindow = 150; // ms

    expect((await rateLimit(key, limit, tinyWindow)).allowed).toBe(true);
    expect((await rateLimit(key, limit, tinyWindow)).allowed).toBe(false);

    await new Promise((r) => setTimeout(r, 200)); // window elapsed

    const after = await rateLimit(key, limit, tinyWindow);
    expect(after.allowed).toBe(true);
    expect(after.count).toBe(1); // reset to 1, not continued
  });

  it("concurrent requests racing ACROSS the window boundary never over-admit", async () => {
    const key = `${KEY_PREFIX}:boundary`;
    const limit = 2;
    const tinyWindow = 120; // ms

    // Exhaust the current window.
    await rateLimit(key, limit, tinyWindow);
    await rateLimit(key, limit, tinyWindow);

    // Wait until the window has JUST expired, then race reset vs. reset —
    // the old implementation could both reset to count=1 and then both
    // increment, or worse, both see the expired window and each admit "1".
    // NOTE: the racers use the SAME window size as the exhausted window
    // (tinyWindow). A bucket's window-eligibility is judged per-request via
    // windowMs — racing with a LARGER window would find the tiny window
    // still "current" (not expired) and admit nobody, testing nothing.
    await new Promise((r) => setTimeout(r, 150));

    const results = await Promise.all(
      Array.from({ length: 12 }, () => rateLimit(key, limit, tinyWindow)),
    );
    const admitted = results.filter((r) => r.allowed).length;
    // After reset there are 2 fresh slots; 12 racers must not exceed them.
    expect(admitted).toBe(limit);
  });
});
