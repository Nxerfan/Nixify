import { db } from "@/lib/db";
import { apiOk, apiError } from "@/lib/api-response";
import { resolveThemesViewer } from "@/lib/themes-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// RE-AUDIT (bounded listing): the findMany was UNCAPPED — one listing pulled
// EVERY theme row (each carrying a full JSON config) into memory and into the
// response. 200 matches the repo's inline admin-list caps (admin/ip-blocks,
// admin/bank-melli — no shared pagination constant exists); `total` +
// `truncated` report the cut truthfully instead of silently hiding rows.
const THEMES_LIST_CAP = 200;

/** GET /api/admin/themes/list — list saved themes.
 *  Access: any authenticated user. Admin sees all; user sees own + system themes. */
export async function GET() {
  const auth = await resolveThemesViewer();
  if (!auth.ok) return apiError(auth.code, auth.message, auth.status);

  // Admin sees all themes. Users see their own themes PLUS system themes
  // (userId=null) so they can browse the default/template themes.
  const where = auth.mode === "admin"
    ? undefined
    : { OR: [{ userId: auth.userId }, { userId: null }] };

  const [themes, total] = await Promise.all([
    db.emailTheme.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: THEMES_LIST_CAP,
    }),
    db.emailTheme.count({ where }),
  ]);
  return apiOk({
    themes: themes.map((th) => {
      // RE-AUDIT (guarded parse): th.config was parsed with a BARE
      // JSON.parse — one corrupt row (partially-written / hand-edited data)
      // threw and 500'd the ENTIRE listing. Mirroring the guarded parse in
      // themes/save/route.ts, the failure is contained: the corrupt row
      // STAYS listed (id/name visible so an operator can find it) with
      // config:null + configCorrupt:true — truthful, not silently skipped.
      let config: unknown = null;
      let configCorrupt = false;
      try {
        config = JSON.parse(th.config);
      } catch {
        configCorrupt = true;
      }
      return {
        id: th.id,
        userId: th.userId,
        name: th.name,
        templateId: th.templateId,
        isPro: th.isPro,
        isActive: th.isActive,
        purpose: th.purpose,
        config,
        ...(configCorrupt ? { configCorrupt: true } : {}),
        createdAt: th.createdAt,
        updatedAt: th.updatedAt,
        // Whether the current requester can modify this theme (ownership).
        canModify: auth.mode === "admin" || th.userId === auth.userId,
      };
    }),
    total,
    truncated: total > themes.length,
  });
}
