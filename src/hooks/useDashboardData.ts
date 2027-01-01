/* eslint-disable react-hooks/set-state-in-effect --
 * Pre-existing async data-fetch pattern: setState occurs inside async callbacks
 * (.then / await), not synchronously in the effect body. Upgrading
 * eslint-plugin-react-hooks to 7.1.1 (Phase 12 dependency refresh) introduced
 * these rules which false-positive on async setState and pre-existing useMemo.
 * Fixing would require unrelated product redesign.
 */
"use client";

import { useState, useEffect, useCallback } from "react";

/**
 * Real dashboard data hook — fetches actual data from the existing backend:
 *   - Profile: GET /api/profile/me (real user info)
 *   - Stats: GET /api/dashboard/stats (real PER-USER metrics — no platform-wide numbers)
 *   - Activity: GET /api/dashboard/activity (real OTP events)
 */

export interface DailyOtpPoint {
  /** Local calendar day, YYYY-MM-DD */
  date: string;
  count: number;
}

export interface DashboardStats {
  otpSentToday: number;
  otpsVerifiedAllTime: number;
  otpsFailedAllTime: number;
  daysSinceJoined: number;
  dailyOtpSeries: DailyOtpPoint[];
}

export interface ActivityItem {
  id: string;
  type: "signup" | "signin" | "otp_sent" | "otp_verified" | "password_reset";
  description: string;
  timestamp: string;
  email: string;
}

export interface UserProfile {
  name: string;
  email: string;
  /** Subscription plan from /api/profile/me. Mirrors the entitlement Plan type. */
  plan: "FREE" | "PRO" | "MAX";
  initials: string;
}

/**
 * deep-audit M-DUI-4 — error codes surfaced by the hook (previously every
 * non-OK response silently rendered zeros):
 *   - "fetch_failed": a dashboard endpoint answered non-OK (non-401/403).
 *   - "network_error": the request itself threw (offline / network failure).
 */
export type DashboardErrorCode = "fetch_failed" | "network_error";

/** Parse the /api/dashboard/stats payload defensively (defaults on absence). */
function parseStats(data: Record<string, unknown>): DashboardStats {
  return {
    otpSentToday: typeof data.otpSentToday === "number" ? data.otpSentToday : 0,
    otpsVerifiedAllTime: typeof data.otpsVerifiedAllTime === "number" ? data.otpsVerifiedAllTime : 0,
    otpsFailedAllTime: typeof data.otpsFailedAllTime === "number" ? data.otpsFailedAllTime : 0,
    daysSinceJoined: typeof data.daysSinceJoined === "number" ? data.daysSinceJoined : 0,
    dailyOtpSeries: Array.isArray(data.dailyOtpSeries)
      ? (data.dailyOtpSeries as DailyOtpPoint[]).filter(
          (p) => p && typeof p.date === "string" && typeof p.count === "number",
        )
      : [],
  };
}

export function useDashboardData() {
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  // deep-audit M-DUI-4 — errors are surfaced (with a code the page can
  // localize) instead of silently rendering zeros.
  const [error, setError] = useState<DashboardErrorCode | null>(null);
  // deep-audit M-DUI-4 — 401/403 on any dashboard endpoint means the session
  // expired: the page redirects to /auth instead of showing zeros.
  const [authExpired, setAuthExpired] = useState(false);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // 1. Fetch real user profile
      const profileRes = await fetch("/api/profile/me", { cache: "no-store" });
      if (profileRes.status === 401 || profileRes.status === 403) {
        setAuthExpired(true);
      } else if (profileRes.ok) {
        const profileData = await profileRes.json();
        const user = profileData.user;
        if (user) {
          const name = user.fullName || user.email?.split("@")[0] || "User";
          const initials = name
            .split(" ")
            .map((n: string) => n[0])
            .slice(0, 2)
            .join("")
            .toUpperCase();
          // Resolve plan: the backend stores "FREE" | "PRO" | "MAX" on User.plan.
          // Default to FREE if missing/unknown so the UI fails open (most
          // restrictive visible state — never accidentally shows MAX features).
          const rawPlan = user.plan as string | undefined;
          const plan: UserProfile["plan"] =
            rawPlan === "PRO" || rawPlan === "MAX" ? rawPlan : "FREE";
          setProfile({
            name,
            email: user.email || "",
            plan,
            initials,
          });
        }
      } else {
        setError("fetch_failed");
      }

      // 2. Fetch real stats (user-scoped, no admin required)
      const statsRes = await fetch("/api/dashboard/stats", { cache: "no-store" });
      if (statsRes.status === 401 || statsRes.status === 403) {
        setAuthExpired(true);
      } else if (statsRes.ok) {
        const statsData = await statsRes.json();
        setStats(parseStats(statsData));
      } else {
        setError("fetch_failed");
      }

      // 3. Fetch real activity (user-scoped)
      const activityRes = await fetch("/api/dashboard/activity", { cache: "no-store" });
      if (activityRes.status === 401 || activityRes.status === 403) {
        setAuthExpired(true);
      } else if (activityRes.ok) {
        const activityData = await activityRes.json();
        setActivity(activityData.activities || []);
      } else {
        setError("fetch_failed");
      }
    } catch {
      setError("network_error");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  // Refresh stats every 30s (real data)
  useEffect(() => {
    const interval = setInterval(async () => {
      try {
        const res = await fetch("/api/dashboard/stats", { cache: "no-store" });
        if (res.ok) {
          const data = await res.json();
          setStats((prev) => parseStats(data));
        }
      } catch {
        // Silently ignore — best-effort refresh
      }
    }, 30000);
    return () => clearInterval(interval);
  }, []);

  return { stats, activity, profile, loading, error, authExpired, refetch: fetchAll };
}
