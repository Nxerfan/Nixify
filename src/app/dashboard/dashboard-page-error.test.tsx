/**
 * @vitest-environment jsdom
 *
 * deep-audit M-DUI-4 — the dashboard PAGE consumes the hook's error state:
 * a failed fetch renders a localized error banner with a working Retry
 * button (no more silent zeros), and a 401/403 redirects to /auth.
 *
 * Renders the REAL DashboardV2Page with a mocked global fetch.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";
import React from "react";
import DashboardV2Page from "./page";

const pushMock = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/dashboard",
  useSearchParams: () => new URLSearchParams(),
}));

const realFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const OK_STATS = {
  otpSentToday: 3,
  otpsVerifiedAllTime: 5,
  otpsFailedAllTime: 1,
  daysSinceJoined: 10,
  dailyOtpSeries: [{ date: "2026-01-01", count: 3 }],
};

function mockFetch(statuses: { profile?: number; stats?: number; activity?: number }) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/profile/me")) return jsonResponse({ user: { email: "a@example.com", plan: "FREE" } }, statuses.profile ?? 200);
    if (url.includes("/api/dashboard/stats")) return jsonResponse(OK_STATS, statuses.stats ?? 200);
    if (url.includes("/api/dashboard/activity")) return jsonResponse({ activities: [] }, statuses.activity ?? 200);
    if (url.includes("/api/onboarding/progress")) return jsonResponse({ progress: { completed: true } });
    return jsonResponse({});
  }) as unknown as typeof fetch;
}

describe("Dashboard page — fetch-failure banner + Retry (deep-audit M-DUI-4)", () => {
  beforeEach(() => {
    pushMock.mockClear();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    cleanup();
  });

  it("a 500 response renders the localized error banner with a Retry button", async () => {
    globalThis.fetch = mockFetch({ stats: 500 });
    render(<DashboardV2Page />);
    // deep-audit M-DUI-4 — the banner uses the localized dictionary string.
    expect(await screen.findByText("Could not load your dashboard data.")).toBeDefined();
    expect(screen.getByRole("alert")).toBeDefined();
    expect(screen.getByRole("button", { name: "Retry" })).toBeDefined();
  });

  it("Retry re-triggers the fetch (banner clears once the endpoint recovers)", async () => {
    let statsStatus = 500;
    const calls = { stats: 0 };
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/profile/me")) return jsonResponse({ user: { email: "a@example.com", plan: "FREE" } });
      if (url.includes("/api/dashboard/stats")) {
        calls.stats++;
        return jsonResponse(OK_STATS, statsStatus);
      }
      if (url.includes("/api/dashboard/activity")) return jsonResponse({ activities: [] });
      if (url.includes("/api/onboarding/progress")) return jsonResponse({ progress: { completed: true } });
      return jsonResponse({});
    }) as unknown as typeof fetch;

    render(<DashboardV2Page />);
    expect(await screen.findByText("Could not load your dashboard data.")).toBeDefined();
    expect(calls.stats).toBe(1);

    // The endpoint recovers; Retry clears the banner.
    statsStatus = 200;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.queryByText("Could not load your dashboard data.")).toBeNull();
    });
    expect(calls.stats).toBe(2);
  });

  it("no banner when everything succeeds", async () => {
    globalThis.fetch = mockFetch({});
    render(<DashboardV2Page />);
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("a 401 on the dashboard endpoints redirects to /auth", async () => {
    globalThis.fetch = mockFetch({ profile: 401 });
    render(<DashboardV2Page />);
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith("/auth"));
  });
});
