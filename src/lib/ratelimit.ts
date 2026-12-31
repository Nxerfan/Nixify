import { db } from "@/lib/db";

/**
 * Database-backed rate limiting (§8.6 / §13 — no in-memory state).
 *
 * Each bucket is keyed by a string like "otp_send:user@example.com". We keep a
 * counter and a window-start timestamp. On each hit we:
 *   - if the current window is older than the window size, reset it (count=1)
 *   - otherwise increment the count
 *   - reject if count exceeds the limit
 *
 * Because this lives in Postgres, it survives across stateless Vercel function
 * invocations.
 *
 * ─── CONCURRENCY CONTRACT (audit fix) ───────────────────────────────────────
 *
 * The OLD implementation read the row, computed `count + 1` in JavaScript, and
 * wrote it back inside an interactive transaction. Under PostgreSQL's default
 * READ COMMITTED isolation (and no isolation level was set), two SELECTs see
 * the same pre-increment count, both compute the same nextCount, both pass the
 * limit check, and the second write overwrites the first — N concurrent
 * requests could each be admitted while the stored counter barely moved. The
 * transaction did NOT make the decision atomic.
 *
 * The decision is now made by a SINGLE atomic SQL statement (an
 * INSERT … ON CONFLICT DO UPDATE … RETURNING upsert): the count computation and
 * the limit-relevant window reset happen inside one Postgres row-level atomic
 * update, so exactly one of N racing statements can admit the request that
 * crosses the limit. There is no read-modify-write window at all.
 */

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  /** Seconds until the current window resets (0 if allowed and you want to send). */
  retryAfterSeconds: number;
}

interface RateLimitRow {
  count: number;
  windowStart: Date;
}

export async function rateLimit(
  key: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitResult> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - windowMs);

  // Single atomic statement. PostgreSQL row-level locking on the conflicting
  // "key" serializes racing upserts: each statement evaluates the CASE against
  // the row value as updated by the previous statement (no stale reads).
  //
  //  - Bucket missing → INSERT count=1 (first hit in a fresh window).
  //  - Window expired (windowStart < cutoff) → reset count=1, windowStart=now.
  //  - Otherwise → count = count + 1 (strictly serialized across racers).
  //
  // The `allowed` DECISION is computed in SQL from the row's new count, so the
  // returned count/allowed pair is exactly the post-statement DB truth.
  const rows = await db.$queryRaw<RateLimitRow[]>`
    INSERT INTO "RateLimitBucket" ("key", "count", "windowStart")
    VALUES (${key}, 1, ${now})
    ON CONFLICT ("key") DO UPDATE SET
      "count" =
        CASE WHEN "RateLimitBucket"."windowStart" < ${cutoff}
          THEN 1
          ELSE "RateLimitBucket"."count" + 1
        END,
      "windowStart" =
        CASE WHEN "RateLimitBucket"."windowStart" < ${cutoff}
          THEN ${now}
          ELSE "RateLimitBucket"."windowStart"
        END
    RETURNING "count", "windowStart"
  `;

  const row = rows[0];
  const count = Number(row?.count ?? 1);
  const windowStart = row?.windowStart instanceof Date ? row.windowStart : now;
  const allowed = count <= limit;
  const retryAfterSeconds = allowed
    ? 0
    : Math.max(Math.ceil((windowStart.getTime() + windowMs - now.getTime()) / 1000), 1);

  return { allowed, count, limit, retryAfterSeconds };
}

/** Check a limit without consuming a slot (useful for pre-flight checks). */
export async function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitResult> {
  const now = new Date();
  const windowStart = new Date(now.getTime() - windowMs);
  const existing = await db.rateLimitBucket.findUnique({ where: { key } });

  if (!existing || existing.windowStart < windowStart) {
    return { allowed: true, count: 0, limit, retryAfterSeconds: 0 };
  }
  const allowed = existing.count < limit;
  const retryAfterSeconds = allowed
    ? 0
    : Math.ceil((existing.windowStart.getTime() + windowMs - now.getTime()) / 1000);
  return { allowed, count: existing.count, limit, retryAfterSeconds: Math.max(retryAfterSeconds, 1) };
}

// ---- Named helpers for the OTP flow (§8.6) -------------------------------

export const RATE_LIMITS = {
  OTP_SEND_PER_MIN: 3,
  OTP_SEND_PER_HOUR: 10,
  OTP_VERIFY_PER_MIN: 5,
} as const;

/** OTP send: 3/min and 10/hour per email. Returns the first failing limit. */
export async function enforceOtpSendLimits(email: string): Promise<RateLimitResult> {
  const perMin = await rateLimit(`otp_send_min:${email}`, RATE_LIMITS.OTP_SEND_PER_MIN, 60_000);
  if (!perMin.allowed) return perMin;
  const perHour = await rateLimit(`otp_send_hour:${email}`, RATE_LIMITS.OTP_SEND_PER_HOUR, 3_600_000);
  return perHour;
}

/** OTP verify: 5/min per email. */
export async function enforceOtpVerifyLimits(email: string): Promise<RateLimitResult> {
  return rateLimit(`otp_verify_min:${email}`, RATE_LIMITS.OTP_VERIFY_PER_MIN, 60_000);
}
