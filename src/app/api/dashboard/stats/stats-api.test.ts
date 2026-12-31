import { describe, it, expect, beforeEach, vi } from "vitest";

/**
 * /api/dashboard/stats truthfulness regression tests (audit fix).
 *
 * The route previously returned PLATFORM-WIDE numbers (totalUsers via
 * db.user.count(), signupsThisWeek, and a fake "activeSessions: 1") to ANY
 * authenticated user — a platform-size disclosure presented as personal
 * dashboard stats. It now returns only real PER-USER metrics + the 7-day
 * dailyOtpSeries that powers the usage chart (which previously rendered
 * hardcoded MOCK_DATA).
 *
 * Pure unit tests — NO database. They run in the generic CI job.
 */

const otpEvents = vi.hoisted(() => [] as Array<{
  eventType: string;
  status?: string;
  createdAt: Date;
}>);

const userRow = vi.hoisted(() => ({
  id: 7,
  email: "me@example.com",
  plan: "FREE",
  createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
}));

vi.mock("@/lib/db", () => ({
  db: {
    otpEvent: {
      count: vi.fn(async (args: { where: { eventType?: unknown; status?: unknown; createdAt?: unknown } }) => {
        // Naive count over the mock event list honoring eventType/status.
        const evType = args.where.eventType;
        const inTypes = evType && typeof evType === "object" && "in" in (evType as object)
          ? (evType as { in: string[] }).in
          : null;
        return otpEvents.filter(
          (e) =>
            (inTypes ? inTypes.includes(e.eventType) : e.eventType === evType) &&
            (!args.where.status || e.status === args.where.status),
        ).length;
      }),
      findMany: vi.fn(async () => otpEvents.filter((e) => e.eventType === "requested" || e.eventType === "resent")),
    },
    user: {
      count: vi.fn(async () => 12345),
    },
  },
}));

vi.mock("@/lib/auth/session", () => ({
  getAuthenticatedUser: vi.fn(async () => userRow),
}));

import { GET } from "@/app/api/dashboard/stats/route";

describe("GET /api/dashboard/stats — per-user truthfulness", () => {
  beforeEach(() => {
    otpEvents.length = 0;
  });

  it("returns ONLY per-user metrics — NO platform-wide counts (totalUsers/signupsThisWeek)", async () => {
    otpEvents.push({ eventType: "requested", createdAt: new Date() });
    const res = await GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).not.toHaveProperty("totalUsers");
    expect(body).not.toHaveProperty("activeSessions");
    expect(body).not.toHaveProperty("signupsThisWeek");
    // And the user-scope fields are present with real values:
    expect(body.otpSentToday).toBe(1);
    expect(body.daysSinceJoined).toBe(3);
  });

  it("dailyOtpSeries has exactly 7 ascending calendar days with real counts", async () => {
    otpEvents.push({ eventType: "requested", createdAt: new Date() });
    otpEvents.push({ eventType: "resent", createdAt: new Date() });
    const res = await GET();
    const body = await res.json();
    expect(Array.isArray(body.dailyOtpSeries)).toBe(true);
    expect(body.dailyOtpSeries).toHaveLength(7);
    const today = new Date();
    const last = body.dailyOtpSeries[6];
    expect(last.count).toBe(2); // the two events pushed today
    // Ascending date order, oldest first:
    for (let i = 1; i < 7; i++) {
      expect(body.dailyOtpSeries[i].date > body.dailyOtpSeries[i - 1].date).toBe(true);
    }
    // ISO-ish calendar-day format (YYYY-MM-DD):
    expect(last.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(String(today.getFullYear())).toBe(last.date.slice(0, 4));
  });

  it("counts verified + failed separately over the user's email scope", async () => {
    otpEvents.push({ eventType: "verified", status: "success", createdAt: new Date() });
    otpEvents.push({ eventType: "failed", createdAt: new Date() });
    const res = await GET();
    const body = await res.json();
    expect(body.otpsVerifiedAllTime).toBe(1);
    expect(body.otpsFailedAllTime).toBe(1);
  });
});
