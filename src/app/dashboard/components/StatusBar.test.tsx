/**
 * @vitest-environment jsdom
 *
 * deep-audit M-DUI-3 — StatusBar system health is REAL, not a hardcoded
 * "system healthy" + emerald dot.
 *
 * Corrected contract:
 *   - GET /api/health is polled on mount and every 30s (interval cleared on
 *     unmount; no state update after unmount);
 *   - data.status "operational" → green "System healthy";
 *   - data.status "degraded"   → amber "System degraded";
 *   - data.status "down" / non-200 / fetch error → red "System down";
 *   - before the first response resolves → gray "Checking system…".
 *
 * The state tests run on REAL timers (the mocked fetch resolves as a
 * microtask); only the 30s-interval test uses fake timers to avoid waiting.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import React from "react";
import { StatusBar } from "./StatusBar";

const realFetch = globalThis.fetch;

interface FetchMock {
  /** The vi.fn mock (for call assertions). */
  mock: { calls: unknown[][] };
  /** Assignable to globalThis.fetch. */
  asFetch: typeof fetch;
}

function mockFetch(health: () => Promise<Response>): FetchMock {
  const impl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/health")) return health();
    if (url.includes("/api/dashboard/activity")) {
      return new Response(JSON.stringify({ activities: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 200 });
  });
  return {
    mock: impl.mock as unknown as { calls: unknown[][] },
    asFetch: impl as unknown as typeof fetch,
  };
}

const healthJson = (status: string, http = 200) =>
  Promise.resolve(
    new Response(JSON.stringify({ data: { status } }), {
      status: http,
      headers: { "Content-Type": "application/json" },
    }),
  );

describe("StatusBar — real system health polling (deep-audit M-DUI-3)", () => {
  afterEach(() => {
    vi.useRealTimers();
    globalThis.fetch = realFetch;
    cleanup();
  });

  it("initial state is 'Checking system…' (gray) before the first health response", async () => {
    let resolveHealth!: (r: Response) => void;
    globalThis.fetch = mockFetch(
      () => new Promise<Response>((res) => (resolveHealth = res)),
    ).asFetch;
    render(<StatusBar />);
    expect(screen.getByText("Checking system…")).toBeDefined();
    resolveHealth(await healthJson("operational"));
    await waitFor(() => expect(screen.getByText("System healthy")).toBeDefined());
  });

  it("data.status=degraded renders the degraded state (localized)", async () => {
    globalThis.fetch = mockFetch(() => healthJson("degraded")).asFetch;
    render(<StatusBar />);
    await waitFor(() => expect(screen.getByText("System degraded")).toBeDefined());
    expect(screen.queryByText("System healthy")).toBeNull();
  });

  it("data.status=down renders the down state", async () => {
    globalThis.fetch = mockFetch(() => healthJson("down")).asFetch;
    render(<StatusBar />);
    await waitFor(() => expect(screen.getByText("System down")).toBeDefined());
  });

  it("non-200 /api/health response (HTTP 503) renders the down state", async () => {
    globalThis.fetch = mockFetch(() => healthJson("down", 503)).asFetch;
    render(<StatusBar />);
    await waitFor(() => expect(screen.getByText("System down")).toBeDefined());
  });

  it("fetch rejection renders the down state (no fake healthy)", async () => {
    globalThis.fetch = mockFetch(() => Promise.reject(new Error("network down"))).asFetch;
    render(<StatusBar />);
    await waitFor(() => expect(screen.getByText("System down")).toBeDefined());
  });

  it("polls /api/health every 30s and STOPS after unmount (no further fetches)", async () => {
    vi.useFakeTimers();
    const fetchMock = mockFetch(() => healthJson("operational"));
    globalThis.fetch = fetchMock.asFetch;
    render(<StatusBar />);
    // Flush the mount poll (microtask-resolved fetch).
    await vi.advanceTimersByTimeAsync(0);
    const healthCalls = () =>
      fetchMock.mock.calls.filter((c: unknown[]) =>
        String(c[0]).includes("/api/health"),
      );
    expect(healthCalls()).toHaveLength(1);

    // Exactly one re-poll after 30s.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(healthCalls()).toHaveLength(2);

    // Not before 30s.
    await vi.advanceTimersByTimeAsync(29_000);
    expect(healthCalls()).toHaveLength(2);

    // Unmount → the interval is cleaned up: no more polls, no crash.
    cleanup();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(healthCalls()).toHaveLength(2);
  });
});
