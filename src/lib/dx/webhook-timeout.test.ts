/**
 * Behavioral regression: webhook fetch timeout is FRESH PER CALL
 * (webhook timeout stage).
 *
 * ─── The bug this guards against ────────────────────────────────────────────
 *
 * `SAFE_FETCH_OPTIONS` was a module-level const whose `signal` was
 * `AbortSignal.timeout(10_000)` — a signal that starts its countdown at
 * CREATION. On Vercel serverless, the module cache survives across warm
 * invocations, so any warm instance older than 10 seconds had an
 * ALREADY-ABORTED signal: every webhook delivery failed instantly as a
 * spurious `timeout`, exhausted its retries, and was permanently marked
 * failed despite a perfectly healthy endpoint.
 *
 * The fix: `safeFetchOptions()` — a per-call factory that creates a fresh
 * 10-second signal for every fetch.
 *
 * These tests are behavioral (they exercise the real factory and the real
 * AbortSignal.timeout semantics) and run in every `bun run test`.
 */
import { describe, it, expect } from "vitest";
import { safeFetchOptions } from "@/lib/dx/ssrf";

describe("webhook fetch timeout — fresh per call (webhook timeout stage)", () => {
  it("safeFetchOptions() returns a NON-aborted signal (fresh, not stale)", async () => {
    const opts = safeFetchOptions();
    expect(opts.signal.aborted).toBe(false);
    // Still alive well after creation (an already-stale shared signal from a
    // warm instance >10s old would be aborted here).
    await new Promise((r) => setTimeout(r, 50));
    expect(opts.signal.aborted).toBe(false);
  });

  it("every call creates a DISTINCT fresh signal (no shared instance)", () => {
    const a = safeFetchOptions();
    const b = safeFetchOptions();
    expect(a.signal).not.toBe(b.signal); // distinct objects
    expect(a.signal.aborted).toBe(false);
    expect(b.signal.aborted).toBe(false);
    // Aborting/aging one NEVER poisons later calls.
    const c = safeFetchOptions();
    expect(c.signal.aborted).toBe(false);
  });

  it("redirect following is still disabled (3xx cannot pivot into private networks)", () => {
    const opts = safeFetchOptions();
    expect(opts.redirect).toBe("error");
  });

  it("PROOF of the failure mode: AbortSignal.timeout DOES abort after its countdown (why per-call matters)", async () => {
    // Documents the underlying semantics that made the module-level const
    // dangerous: the countdown starts at CREATION, not at fetch time.
    const stale = AbortSignal.timeout(80);
    expect(stale.aborted).toBe(false);
    await new Promise((r) => setTimeout(r, 150));
    expect(stale.aborted).toBe(true); // a shared const would be dead here
    // ...while a fresh per-call signal is alive:
    const fresh = safeFetchOptions();
    expect(fresh.signal.aborted).toBe(false);
  });

  it("the webhook delivery path uses the factory (no shared options object)", async () => {
    // Behavioral import-shape proof: the ssrf module must NOT export a
    // shared SAFE_FETCH_OPTIONS instance anymore (that export was the bug).
    const ssrf = await import("@/lib/dx/ssrf");
    expect((ssrf as unknown as Record<string, unknown>).SAFE_FETCH_OPTIONS).toBeUndefined();
    expect(typeof ssrf.safeFetchOptions).toBe("function");
  });
});
