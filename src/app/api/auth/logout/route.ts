import { apiOk } from "@/lib/api-response";
import { getSession, clearSessionCookie, revokeSessionBySid } from "@/lib/auth/session";
import { db } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/auth/logout — clears the auth cookie AND revokes the session
 * server-side.
 *
 * RE-AUDIT (per-session logout): sessions issued with a per-session `sid`
 * (all new logins — UserSession registry) revoke EXACTLY THIS session: the
 * row is marked revokedAt and the next authoritative check rejects it.
 * Other devices stay logged in (multi-device UX is now real, not the
 * previous "logout logs out every device" behavior).
 *
 * Legacy JWTs (no sid claim — issued before the re-audit) cannot be
 * revoked individually (there is no registry row), so they keep the
 * generational contract: logout bumps sessionVersion, invalidating every
 * outstanding JWT. The bump is intentionally still present for the legacy
 * path only.
 *
 * In both cases a stolen/copied cookie stops working server-side
 * immediately — either its row is revoked or the generation moved.
 */
export async function POST() {
  const session = await getSession();
  if (session?.sub) {
    const userId = Number(session.sub);
    if (Number.isInteger(userId) && userId > 0) {
      if (session.sid) {
        // Per-session revocation — other devices are NOT affected.
        await revokeSessionBySid(userId, session.sid).catch(() => {
          // Best-effort: even if this write fails, the cookie is cleared
          // below (client-side logout still works).
        });
      } else {
        // Legacy token (no sid row): generational revocation.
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
  }
  await clearSessionCookie();
  return apiOk({ message: "Logged out" });
}
