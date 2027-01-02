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

function envIntLimit(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const RATE_LIMITS = {
  OTP_SEND_PER_MIN: 3,
  OTP_SEND_PER_HOUR: 10,
  OTP_VERIFY_PER_MIN: 5,
  // Re-audit OTP-B1 — PLATFORM-WIDE OTP VOLUME CEILING. Every existing OTP
  // bucket was per-email / per-IP / per-key / per-user; a single tenant (or
  // a coordinated burst) could drive unbounded total OTP volume through the
  // shared sending domain (a MAX plan has quota Infinity + rate Infinity).
  // The shared-domain reputation is a PLATFORM asset, so the system budget
  // lives HERE — inside enforceOtpSendLimits, before quota consumption and
  // provider dispatch, DB-backed and atomic like every other bucket. Both
  // ceilings are operator-tunable via env; the defaults are sized far above
  // legitimate platform traffic (thousands of sends/hour) and only trip on
  // systemic abuse or a runaway integration.
  OTP_GLOBAL_PER_HOUR: envIntLimit("OTP_GLOBAL_HOURLY_LIMIT", 5_000),
  OTP_GLOBAL_PER_DAY: envIntLimit("OTP_GLOBAL_DAILY_LIMIT", 20_000),
} as const;

/** OTP send: 3/min and 10/hour per email + the platform-wide volume ceiling. Returns the first failing limit. */
export async function enforceOtpSendLimits(email: string): Promise<RateLimitResult> {
  const perMin = await rateLimit(`otp_send_min:${email}`, RATE_LIMITS.OTP_SEND_PER_MIN, 60_000);
  if (!perMin.allowed) return perMin;
  const perHour = await rateLimit(`otp_send_hour:${email}`, RATE_LIMITS.OTP_SEND_PER_HOUR, 3_600_000);
  if (!perHour.allowed) return perHour;
  // Re-audit OTP-B1 — system-level buckets (single platform-wide keys).
  // Fail-closed for free: rateLimit throws on DB failure, callers surface 5xx.
  const globalHour = await rateLimit(
    "otp_send_global_hour",
    RATE_LIMITS.OTP_GLOBAL_PER_HOUR,
    3_600_000,
  );
  if (!globalHour.allowed) return globalHour;
  const globalDay = await rateLimit(
    "otp_send_global_day",
    RATE_LIMITS.OTP_GLOBAL_PER_DAY,
    86_400_000,
  );
  return globalDay;
}

/** OTP verify: 5/min per email. */
export async function enforceOtpVerifyLimits(email: string): Promise<RateLimitResult> {
  return rateLimit(`otp_verify_min:${email}`, RATE_LIMITS.OTP_VERIFY_PER_MIN, 60_000);
}

// ---- Re-audit OTP-B2 — SANDBOX (dev-key) issuance limits -------------------
//
// Sandbox sends never dispatch a provider (no reputation risk) but they DO
// write real OTP rows — previously with NO limiter at all (no
// enforceOtpSendLimits, no quota, no lockout): a dev key could create
// unbounded distinct-email OTP rows (DB write pressure) and the docs'
// "sandbox consumes no real quotas" claim masked the missing cap. Both
// ceilings are DB-backed and fail-closed like every other bucket.

export const OTP_SANDBOX_LIMITS = {
  PER_EMAIL_MIN: 5,
  GLOBAL_PER_DAY: envIntLimit("OTP_SANDBOX_DAILY_LIMIT", 500),
} as const;

/** Error marker thrown when a sandbox issuance limit trips (callers map to 429 + Retry-After). */
export class OtpSandboxRateLimitError extends Error {
  constructor(public retryAfterSeconds: number) {
    super("rate_limited");
    this.name = "OtpSandboxRateLimitError";
  }
}

export async function enforceOtpSandboxLimits(email: string): Promise<void> {
  const perEmail = await rateLimit(
    `otp_sandbox_min:${email}`,
    OTP_SANDBOX_LIMITS.PER_EMAIL_MIN,
    60_000,
  );
  if (!perEmail.allowed) {
    throw new OtpSandboxRateLimitError(perEmail.retryAfterSeconds);
  }
  const daily = await rateLimit(
    "otp_sandbox_global_day",
    OTP_SANDBOX_LIMITS.GLOBAL_PER_DAY,
    86_400_000,
  );
  if (!daily.allowed) {
    throw new OtpSandboxRateLimitError(daily.retryAfterSeconds);
  }
}
