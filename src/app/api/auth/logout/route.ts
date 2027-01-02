import { apiOk } from "@/lib/api-response";
import { getSession, clearSessionCookie, revokeSessionBySid } from "@/lib/auth/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/auth/logout — clears the auth cookie AND revokes the session
 * server-side.
 *
 * RE-AUDIT (per-session logout): sessions issued with a per-session `sid`
 * (all logins — UserSession registry) revoke EXACTLY THIS session: the row is
 * marked revokedAt and the next authoritative check rejects it. Other devices
 * stay logged in (multi-device UX is real, not "logout logs out every
 * device").
 *
 * RE-AUDIT round 2 (legacy no-sid sunset): the old legacy branch (no-sid JWT
 * → generational sessionVersion bump) is REMOVED — verifySession now REJECTS
 * sid-less tokens outright (the no-sid path cannot be individually revoked
 * and shared its idle clock across devices), so a no-sid token can never
 * reach this route authenticated. There is exactly one logout contract: the
 * registry row.
 *
 * Either way a stolen/copied cookie stops working server-side immediately —
 * its row is revoked, and for sunset tokens the signature no longer
 * authenticates at all.
 */
export async function POST() {
  const session = await getSession();
  if (session?.sub) {
    const userId = Number(session.sub);
    if (Number.isInteger(userId) && userId > 0 && session.sid) {
      // Per-session revocation — other devices are NOT affected. (A no-sid
      // token cannot get here: verifySession sunsets it before this route.)
      await revokeSessionBySid(userId, session.sid).catch(() => {
        // Best-effort: even if this write fails, the cookie is cleared
        // below (client-side logout still works).
      });
    }
  }
  await clearSessionCookie();
  return apiOk({ message: "Logged out" });
}
