/**
 * deep-audit L9 — safeDb logging is RATE-LIMITED, not warn-once-ever.
 *
 * The old flag silenced every failure after the first for the whole process
 * lifetime — an ongoing outage produced ONE log line. Corrected contract:
 *   - a failure logs;
 *   - an immediate second failure for the SAME key is silent (rate limit);
 *   - after 30s the same key logs AGAIN (repeated logging, once per window);
 *   - DIFFERENT keys log independently;
 *   - resetSafeDbWarned() clears the rate limiters (test isolation).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  safeDb,
  resetSafeDbWarned,
  SAFE_DB_LOG_INTERVAL_MS,
} from "@/lib/blog/safe-db";

describe("safeDb — rate-limited repeated logging (deep-audit L9)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetSafeDbWarned();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("the first failure logs a warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("immediate repeats for the SAME key are silent (rate-limited)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("after 30s the SAME key logs AGAIN (not once ever)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    await vi.advanceTimersByTimeAsync(SAFE_DB_LOG_INTERVAL_MS + 1);
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("just BEFORE the 30s boundary the warn is suppressed; AT it (inclusive window) it logs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    // 1ms before the window expires → suppressed.
    await vi.advanceTimersByTimeAsync(SAFE_DB_LOG_INTERVAL_MS - 1);
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    expect(warn).toHaveBeenCalledTimes(1);
    // At/after the boundary (>= 30s since the last warn) → logs again.
    await vi.advanceTimersByTimeAsync(1);
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    expect(warn).toHaveBeenCalledTimes(2);
    // And the new window suppresses again.
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("different keys log INDEPENDENTLY (one rate limiter per key)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    await safeDb(() => Promise.reject(new Error("db down")), 0, "discussed");
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("the fallback value is returned on failure and the fn result on success", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await safeDb(() => Promise.reject(new Error("db down")), [] as number[], "views")).toEqual([]);
    expect(await safeDb(async () => 42, 0, "views")).toBe(42);
  });

  it("resetSafeDbWarned clears the rate limiters (next failure logs again)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    expect(warn).toHaveBeenCalledTimes(1);
    resetSafeDbWarned();
    await safeDb(() => Promise.reject(new Error("db down")), 0, "views");
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
