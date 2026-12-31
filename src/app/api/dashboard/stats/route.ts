import { db } from "@/lib/db";
import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { getAuthenticatedUser } from "@/lib/auth/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/dashboard/stats — real stats for the logged-in user.
 * Uses the user's session (not admin) to return per-user metrics only:
 *   - OTPs sent by this user (today)
 *   - Successful verifications (all time)
 *   - Failed verifications (all time)
 *   - Days since joined
 *   - dailyOtpSeries: OTP volume for the last 7 days (powers the usage chart)
 *
 * Scope note: this route deliberately returns NO platform-wide numbers
 * (total users, signups this week, active sessions) — a user dashboard must
 * not disclose platform size, and per-user numbers are what the UI needs.
 *
 * SCOPING (strict recheck item 13): every query is scoped by OtpEvent.userId
 * (the OWNER resolved at log time from the API key or session) — NEVER by the
 * recipient email. Email scoping counted events TO the user's own address
 * (their personal login OTPs, plus any other sender's OTPs to that address)
 * instead of the OTPs the USER sends through the platform.
 */
export async function GET() {
  const user = await getAuthenticatedUser();
  if (!user) {
    return apiError(ERROR_CODES.UNAUTHORIZED, "You must be logged in.", 401);
  }

  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekStart = new Date(todayStart.getTime() - 6 * 24 * 60 * 60 * 1000); // 7 days incl. today

  const [otpsSentToday, otpsVerifiedAllTime, otpsFailedAllTime, weeklyEvents] =
    await Promise.all([
      db.otpEvent.count({
        where: {
          userId: user.id,
          eventType: { in: ["requested", "resent"] },
          createdAt: { gte: todayStart },
        },
      }),
      db.otpEvent.count({
        where: {
          userId: user.id,
          eventType: "verified",
          status: "success",
        },
      }),
      db.otpEvent.count({
        where: {
          userId: user.id,
          eventType: "failed",
        },
      }),
      db.otpEvent.findMany({
        where: {
          userId: user.id,
          eventType: { in: ["requested", "resent"] },
          createdAt: { gte: weekStart },
        },
        select: { createdAt: true },
      }),
    ]);

  // Build the 7-day series (oldest → newest), keyed by local calendar day.
  const dayKeys: string[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(todayStart.getTime() - i * 24 * 60 * 60 * 1000);
    dayKeys.push(
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
    );
  }
  const counts = new Map<string, number>(dayKeys.map((k) => [k, 0]));
  for (const ev of weeklyEvents) {
    const d = new Date(ev.createdAt);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const current = counts.get(key);
    if (current !== undefined) counts.set(key, current + 1);
  }

  return apiOk({
    otpSentToday: otpsSentToday,
    otpsVerifiedAllTime,
    otpsFailedAllTime,
    daysSinceJoined: Math.floor((now.getTime() - user.createdAt.getTime()) / (24 * 60 * 60 * 1000)),
    dailyOtpSeries: dayKeys.map((date) => ({ date, count: counts.get(date) ?? 0 })),
  });
}
