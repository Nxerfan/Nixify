import { db } from "@/lib/db";
import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { resolveThemesViewer } from "@/lib/themes-auth";
import { z } from "zod";
import { parseBody } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// RE-AUDIT (bounded listing): the GET findMany was UNCAPPED. Same cap as
// themes/list (repo's inline admin-list cap — no shared constant exists);
// `total` + `truncated` report the cut truthfully. NOTE: this route maps only
// scalar columns (id/name/purpose/templateId/userId) — it never parses
// th.config, so no guarded JSON.parse is needed here.
const THEMES_ACTIVE_CAP = 200;

const activateSchema = z.object({
  id: z.number(),
  purpose: z.enum(["signup", "login", "reset", "verification", "2fa", "all"]),
});

/** Sentinel for the owner-scoped activation missing its row (rolled back). */
class ThemeNotFoundError extends Error {
  constructor() {
    super("theme_activation_row_missing");
  }
}

/** POST /api/admin/themes/active — activate a theme for a purpose (dynamic rules).
 *  Access: any authenticated user. Ownership + PRO+ entitlement enforced. */
export async function POST(req: Request) {
  const auth = await resolveThemesViewer();
  if (!auth.ok) return apiError(auth.code, auth.message, auth.status);

  const [data, err] = await parseBody(req as any, activateSchema);
  if (err) return err;

  // Ownership: load the theme and verify the requester can modify it.
  const theme = await db.emailTheme.findUnique({ where: { id: data.id } });
  if (!theme) {
    return apiError(ERROR_CODES.NOT_FOUND, "Theme not found.", 404);
  }
  if (!auth.canModify(theme.userId)) {
    return apiError(ERROR_CODES.FORBIDDEN, "You do not own this theme.", 403);
  }

  // Entitlement: dynamic theme rules are PRO+ only (access-gated).
  // Admin (userId=null) bypasses user-plan gates — admin activations are
  // global system-theme activations by design.
  if (auth.userId !== null) {
    const { canAccess } = await import("@/lib/entitlements/engine");
    const { FEATURE_KEYS: FK } = await import("@/lib/entitlements/config");
    const access = await canAccess(auth.userId, FK.DYNAMIC_THEME_RULES);
    if (!access.allowed) {
      return apiError(ERROR_CODES.FORBIDDEN, "Dynamic theme rules are not available on your plan.", 403);
    }
  }

  // RE-AUDIT (activation scope + atomicity):
  //   1. IDOR defense-in-depth — the activation UPDATE previously had NO owner
  //      filter (`update({ where: { id } })`). Ownership was only enforced by
  //      the pre-flight canModify() read, so any race/read-drift left the
  //      write unscoped. User-mode activation is now OWNER-SCOPED at the DB
  //      level (`where: { id, userId: auth.userId }`) — a user can only ever
  //      flip their own row. Admin mode stays global: admin activations are
  //      documented SYSTEM-theme operations (userId=null owner, global scope).
  //   2. Atomicity — deactivate-then-activate previously ran as two separate
  //      writes: if the activation threw, the purpose was left THEMELESS (the
  //      deactivate had already committed). Both writes now run in ONE
  //      db.$transaction — a failed activation rolls back the deactivation.
  const ownerFilter = auth.mode === "admin" ? {} : { userId: auth.userId };
  try {
    await db.$transaction(async (tx) => {
      // Deactivate any other active theme for this purpose owned by the same
      // scope (admin = global; user = own themes only).
      await tx.emailTheme.updateMany({
        where: { purpose: data.purpose, isActive: true, ...ownerFilter },
        data: { isActive: false },
      });
      // Activate the selected one — owner-scoped in user mode (404 on miss).
      const activated = await tx.emailTheme.updateMany({
        where: auth.mode === "admin"
          ? { id: data.id }
          : { id: data.id, userId: auth.userId },
        data: { isActive: true, purpose: data.purpose },
      });
      if (activated.count === 0) {
        // Row vanished between the pre-flight read and the transaction (or a
        // user-mode row was not owned by this session after all). Throwing
        // rolls back the deactivation — the purpose keeps its active theme.
        throw new ThemeNotFoundError();
      }
    });
  } catch (e) {
    if (e instanceof ThemeNotFoundError) {
      return apiError(ERROR_CODES.NOT_FOUND, "Theme not found.", 404);
    }
    throw e;
  }
  return apiOk({ message: `Theme activated for ${data.purpose}` });
}

/** GET /api/admin/themes/active — list active themes per purpose.
 *  Access: any authenticated user. Admin sees all; user sees own active themes. */
export async function GET() {
  const auth = await resolveThemesViewer();
  if (!auth.ok) return apiError(auth.code, auth.message, auth.status);

  const where = auth.mode === "admin"
    ? { isActive: true }
    : { isActive: true, OR: [{ userId: auth.userId }, { userId: null }] };

  const [active, total] = await Promise.all([
    db.emailTheme.findMany({ where, take: THEMES_ACTIVE_CAP }),
    db.emailTheme.count({ where }),
  ]);
  return apiOk({
    active: active.map((t) => ({
      id: t.id,
      name: t.name,
      purpose: t.purpose,
      templateId: t.templateId,
      userId: t.userId,
    })),
    total,
    truncated: total > active.length,
  });
}
