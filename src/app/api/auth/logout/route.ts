import { apiOk } from "@/lib/api-response";
import { getSession, clearSessionCookie } from "@/lib/auth/session";
import { db } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/auth/logout — clears the auth cookie AND revokes the session
 * server-side (deep-audit L12).
 *
 * Previously this only cleared the cookie: a copied/stolen cookie remained
 * server-valid for up to the full 7-day JWT TTL after the user logged out.
 * Now logout bumps `sessionVersion` (atomic increment) for the logged-in
 * user — every previously issued JWT fails the authoritative version check
 * immediately. Multi-device UX note: this is the documented single-session
 * product semantic (same as logout-all); "log out on one device only" is
 * not offered, and never was.
 */
export async function POST() {
  const session = await getSession();
  if (session?.sub) {
    const userId = Number(session.sub);
    if (Number.isInteger(userId) && userId > 0) {
      await db.user
        .update({
          where: { id: userId },
          data: { sessionVersion: { increment: 1 } },
          select: { id: true },
        })
        .catch(() => {
          // Best-effort revocation: even if this write fails, the cookie is
          // cleared below (client-side logout still works).
        });
    }
  }
  await clearSessionCookie();
  return apiOk({ message: "Logged out" });
}
