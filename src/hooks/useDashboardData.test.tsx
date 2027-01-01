/**
 * @vitest-environment jsdom
 *
 * deep-audit M-DUI-4 — dashboard fetch failures must surface an error,
 * not silently render zeros.
 *
 * Corrected hook contract:
 *   - any non-OK endpoint response → error = "fetch_failed";
 *   - a thrown request (network failure) → error = "network_error" (kept
 *     from the old catch, now with a stable code);
 *   - 401/403 on any endpoint → authExpired = true (the page redirects);
 *   - refetch() re-runs all three fetches (Retry button wiring).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { useDashboardData } from "@/hooks/useDashboardData";

const realFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

const OK_STATS = {
  otpSentToday: 3,
  otpsVerifiedAllTime: 5,
  otpsFailedAllTime: 1,
  daysSinceJoined: 10,
  dailyOtpSeries: [{ date: "2026-01-01", count: 3 }],
};
const OK_PROFILE = {
  user: { id: 1, email: "a@example.com", fullName: "A B", plan: "FREE" },
};

function mockAllFetch(
  responses: Partial<Record<string, () => Promise<Response>>>,
) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    for (const [fragment, handler] of Object.entries(responses)) {
      if (url.includes(fragment) && handler) return handler();
    }
    return jsonResponse({});
  }) as unknown as typeof fetch;
}

describe("useDashboardData — errors are surfaced (deep-audit M-DUI-4)", () => {
  beforeEach(() => {
    globalThis.fetch = mockAllFetch({
      "/api/profile/me": () => jsonResponse(OK_PROFILE),
      "/api/dashboard/stats": () => jsonResponse(OK_STATS),
      "/api/dashboard/activity": () => jsonResponse({ activities: [] }),
    });
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("all endpoints OK → no error, real stats parsed", async () => {
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    expect(result.current.authExpired).toBe(false);
    expect(result.current.stats?.otpSentToday).toBe(3);
  });

  it("stats endpoint 500 → error is set (fetch_failed), not silent zeros", async () => {
    globalThis.fetch = mockAllFetch({
      "/api/profile/me": () => jsonResponse(OK_PROFILE),
      "/api/dashboard/stats": () => jsonResponse({ error: "internal" }, 500),
      "/api/dashboard/activity": () => jsonResponse({ activities: [] }),
    });
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("fetch_failed");
  });

  it("activity endpoint 500 → error is set (any failed endpoint counts)", async () => {
    globalThis.fetch = mockAllFetch({
      "/api/profile/me": () => jsonResponse(OK_PROFILE),
      "/api/dashboard/stats": () => jsonResponse(OK_STATS),
      "/api/dashboard/activity": () => jsonResponse({ error: "internal" }, 500),
    });
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("fetch_failed");
  });

  it("profile endpoint 401 → authExpired flag set (page redirects to /auth)", async () => {
    globalThis.fetch = mockAllFetch({
      "/api/profile/me": () => jsonResponse({ error: "unauthorized" }, 401),
      "/api/dashboard/stats": () => jsonResponse(OK_STATS),
      "/api/dashboard/activity": () => jsonResponse({ activities: [] }),
    });
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.authExpired).toBe(true);
  });

  it("stats endpoint 403 → authExpired flag set", async () => {
    globalThis.fetch = mockAllFetch({
      "/api/profile/me": () => jsonResponse(OK_PROFILE),
      "/api/dashboard/stats": () => jsonResponse({ error: "forbidden" }, 403),
      "/api/dashboard/activity": () => jsonResponse({ activities: [] }),
    });
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.authExpired).toBe(true);
  });

  it("network exception → error is set (network_error)", async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error("offline"))) as unknown as typeof fetch;
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe("network_error");
  });

  it("refetch() re-runs all three fetches (Retry button wiring)", async () => {
    const fetchMock = mockAllFetch({
      "/api/profile/me": () => jsonResponse(OK_PROFILE),
      "/api/dashboard/stats": () => jsonResponse(OK_STATS),
      "/api/dashboard/activity": () => jsonResponse({ activities: [] }),
    });
    globalThis.fetch = fetchMock;
    const { result } = renderHook(() => useDashboardData());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await act(async () => {
      await result.current.refetch();
    });
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(result.current.error).toBeNull();
  });
});
