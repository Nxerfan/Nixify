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
  userId: number | null;
  email?: string;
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
      // The mock HONORS the where-clause scoping — including userId — so the
      // tests prove the route scopes by OWNER, never by recipient email
      // (strict recheck item 13).
      count: vi.fn(async (args: { where: { userId?: number; email?: string; eventType?: unknown; status?: unknown; createdAt?: unknown } }) => {
        const evType = args.where.eventType;
        const inTypes = evType && typeof evType === "object" && "in" in (evType as object)
          ? (evType as { in: string[] }).in
          : null;
        return otpEvents.filter(
          (e) =>
            (args.where.userId === undefined || e.userId === args.where.userId) &&
            (inTypes ? inTypes.includes(e.eventType) : e.eventType === evType) &&
            (!args.where.status || e.status === args.where.status),
        ).length;
      }),
      findMany: vi.fn(async (args: { where: { userId?: number; email?: string; eventType?: unknown; createdAt?: unknown } }) => {
        const inTypes = args.where.eventType && typeof args.where.eventType === "object" && "in" in (args.where.eventType as object)
          ? (args.where.eventType as { in: string[] }).in
          : null;
        return otpEvents.filter(
          (e) =>
            (args.where.userId === undefined || e.userId === args.where.userId) &&
            (inTypes ? inTypes.includes(e.eventType) : e.eventType === args.where.eventType),
        );
      }),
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
    otpEvents.push({ userId: 7, email: "me@example.com", eventType: "requested", createdAt: new Date() });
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
    otpEvents.push({ userId: 7, email: "me@example.com", eventType: "requested", createdAt: new Date() });
    otpEvents.push({ userId: 7, email: "me@example.com", eventType: "resent", createdAt: new Date() });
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

  it("counts verified + failed separately over the user's OWNED events", async () => {
    otpEvents.push({ userId: 7, email: "me@example.com", eventType: "verified", status: "success", createdAt: new Date() });
    otpEvents.push({ userId: 7, email: "me@example.com", eventType: "failed", createdAt: new Date() });
    const res = await GET();
    const body = await res.json();
    expect(body.otpsVerifiedAllTime).toBe(1);
    expect(body.otpsFailedAllTime).toBe(1);
  });

  // STRICT-RECHECK ITEM 13 — scoping by OWNER (userId), never recipient email.
  it("another sender's OTP events with the SAME recipient email are NOT counted", async () => {
    // userRow.id = 7 owns nothing here.
    otpEvents.push({ userId: 8, email: "me@example.com", eventType: "requested", createdAt: new Date() }); // someone else's send TO me
    otpEvents.push({ userId: null, email: "me@example.com", eventType: "requested", createdAt: new Date() }); // admin-only event
    otpEvents.push({ userId: 7, email: "customer@example.com", eventType: "requested", createdAt: new Date() }); // MY send to a customer
    const res = await GET();
    const body = await res.json();
    expect(body.otpSentToday).toBe(1); // only the event I OWN
  });

  it("the route's queries are userId-scoped in source (never email: user.email)", async () => {
    const { readFileSync } = await import("fs");
    const src = readFileSync("src/app/api/dashboard/stats/route.ts", "utf-8");
    expect(src).toContain("userId: user.id");
    expect(src).not.toContain("email: user.email");
    const activitySrc = readFileSync("src/app/api/dashboard/activity/route.ts", "utf-8");
    expect(activitySrc).toContain("userId: user.id");
    expect(activitySrc).not.toContain("email: user.email");
  });
});
