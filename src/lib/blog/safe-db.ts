/**
 * Phase 18 — graceful DB degradation helper.
 *
 * Blog homepage sections (Most Viewed, Most Discussed, view counts, comment
 * counts) depend on the DB. During `next build` (no DATABASE_URL) or in
 * environments where the DB is unreachable, these calls would throw and break
 * the whole page. This helper wraps DB calls so they return a safe fallback
 * (empty array / 0 / empty Map) on any error.
 *
 * deep-audit L9 — logging is rate-limited per key (once per 30s), NOT once
 * ever: the old warn-once flag silenced every failure after the first for the
 * whole process lifetime, hiding ongoing outages from the logs. Blog PAGES
 * may keep graceful degradation; API routes must NOT return 200-empty during
 * an outage (see the comments route's 503 contract).
 */
import { db } from "@/lib/db";

/** Minimum interval between repeated warns for the SAME key. */
export const SAFE_DB_LOG_INTERVAL_MS = 30_000;

const lastWarnedAt = new Map<string, number>();

/**
 * Run a DB-backed function and return `fallback` on any error.
 *
 * @param fn       The async function that uses `db`.
 * @param fallback The value to return if `fn` throws.
 * @param key      Rate-limiting key for the repeated-failure warning
 *                 (defaults to "default"). One warn per key per 30s.
 */
export async function safeDb<T>(
  fn: () => Promise<T>,
  fallback: T,
  key = "default",
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const now = Date.now();
    const last = lastWarnedAt.get(key) ?? 0;
    if (now - last >= SAFE_DB_LOG_INTERVAL_MS) {
      lastWarnedAt.set(key, now);
      console.warn(
        `[blog] DB-backed metrics unavailable (key=${key}) — falling back. ` +
          `Further failures for this key are rate-limited to once per ${SAFE_DB_LOG_INTERVAL_MS / 1000}s. Cause:`,
        err instanceof Error ? err.message : String(err).slice(0, 200),
      );
    }
    return fallback;
  }
}

/** Reset the warn rate-limiters — used by tests to isolate scenarios. */
export function resetSafeDbWarned(): void {
  lastWarnedAt.clear();
}

export { db };
