import { db } from "@/lib/db";
import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { resolveThemesViewer } from "@/lib/themes-auth";
import { getTemplate, type ThemeConfig } from "@/lib/email-themes/templates";
import { parseThemeConfig, configHasBrandingValues, ThemeConfigInvalidError } from "@/lib/email-themes/schema";
import { z } from "zod";
import { parseBody } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const saveSchema = z.object({
  id: z.number().optional(),
  name: z.string().min(1).max(100),
  templateId: z.string().min(1),
  purpose: z
    .enum(["signup", "login", "reset", "verification", "2fa", "all"])
    .default("all"),
  config: z.record(z.string(), z.unknown()),
});

/** POST /api/admin/themes/save — create or update a theme.
 *  Access: any authenticated user. Ownership enforced on updates. Plan-gated. */
export async function POST(req: Request) {
  const auth = await resolveThemesViewer();
  if (!auth.ok) return apiError(auth.code, auth.message, auth.status);

  const [data, err] = await parseBody(req as any, saveSchema);
  if (err) return err;

  // RE-AUDIT (strict schema): `config` was previously accepted as ANY JSON
  // (z.record(z.string(), z.unknown())) and stored raw. It must now pass the
  // strict themeConfigSchema BEFORE any gate/persistence work — invalid configs
  // get 400 validation_failed with a bounded detail message (≤3 issue paths,
  // never a raw zod dump).
  let config: ThemeConfig;
  try {
    config = parseThemeConfig(data.config);
  } catch (e) {
    if (e instanceof ThemeConfigInvalidError) {
      return apiError(ERROR_CODES.VALIDATION_FAILED, e.message, 400);
    }
    throw e;
  }

  const template = getTemplate(data.templateId);
  if (!template) {
    return apiError(ERROR_CODES.VALIDATION_FAILED, "Unknown template.", 400);
  }

  // ---- RE-AUDIT L3: ownership resolves BEFORE any entitlement gate ----
  // The UPDATE path previously ran the EMAIL_CONTENT/BRANDING_VISUAL gates
  // FIRST and only probed ownership afterwards, so a foreign/nonexistent
  // theme id returned a gate-first 403 ("Custom branding is not available on
  // your plan") instead of the uniform ownership-404 the API guarantees —
  // and the gate's existence leaked before ownership was proven. Ordering
  // ONLY: the gate logic below is unchanged, and legitimately-owned
  // non-entitled users still get the exact same gate 403s after the probe.
  let existing: { userId: number | null; config: string } | null = null;
  if (data.id) {
    existing = await db.emailTheme.findUnique({ where: { id: data.id } });
    if (!existing) {
      return apiError(ERROR_CODES.NOT_FOUND, "Theme not found.", 404);
    }
    if (!auth.canModify(existing.userId)) {
      return apiError(ERROR_CODES.FORBIDDEN, "You do not own this theme.", 403);
    }
  }

  // ---- Fetch existing config (for update path) ----
  // Reuses the ownership row fetched above (same value the old separate
  // `select: { config: true }` read returned — one query instead of two).
  let existingConfig: Record<string, unknown> | null = null;
  if (existing) {
    try {
      existingConfig = JSON.parse(existing.config);
    } catch {
      existingConfig = null;
    }
  }

  // Entitlement: separate checks for text content vs. visual branding.
  // All plans can edit text content (title, subtitle, etc.);
  // Visual branding (colors, logo, company name) is PRO+ only.
  const { canAccess } = await import("@/lib/entitlements/engine");
  const { createResourceWithCapacity, checkResourceCapacity } = await import("@/lib/entitlements/resource-capacity");
  const { FEATURE_KEYS: FK } = await import("@/lib/entitlements/config");

  // ---- Helper: detect whether TEXT CONTENT fields changed in the config ----
  // RE-AUDIT: this function no longer detects BRANDING changes. Branding is
  // gated on the PRESENCE of branding-affecting values in the submitted
  // (post-parse) config via configHasBrandingValues() — the old change-based
  // detection failed OPEN: a FREE user RE-saving an existing theme whose
  // stored config already contained branding values triggered NO gate (new ==
  // old for every branding field). Content gating stays change-based by
  // design (re-saving your own copy must not require an upgrade).
  function contentChanged(
    newConfig: ThemeConfig,
    oldConfig: Record<string, unknown> | null,
  ): boolean {
    // Content fields (text copy) — editable by all plans
    const contentFields = ["title", "subtitle", "footerText", "ignoreText"];
    const newContent = (newConfig.content ?? {}) as Record<string, unknown>;
    const oldContent = ((oldConfig?.content ?? {}) as Record<string, unknown>);
    return contentFields.some((field) => {
      const v = newContent[field];
      if (v === undefined || v === "") return false;
      if (!oldConfig) return true; // create path: any non-empty copy counts
      return v !== oldContent[field];
    });
  }

  // ---- Check content access (if user changed text content) ----
  // Admin (userId=null) bypasses user-plan gates — admin manages SYSTEM themes
  // and is the platform operator, not a tenant subject to plan limits.
  if (contentChanged(config, existingConfig) && auth.userId !== null) {
    const contentAccess = await canAccess(auth.userId, FK.EMAIL_CONTENT);
    if (!contentAccess.allowed) {
      return apiError(
        ERROR_CODES.FORBIDDEN,
        "Editing email content is not available on your plan.",
        403,
      );
    }
  }

  // ---- Check branding access: PRESENCE-based gate (RE-AUDIT) ----
  // The gate now fires whenever the submitted (post-schema-parse) config
  // CONTAINS any branding-affecting value — header/footer/otpCard/background
  // colors, typography, appName, footer company name / website / support
  // email, logoUrl — regardless of whether those values differ from the
  // stored config (which previously failed open on re-saves). Admin
  // (userId=null) bypasses as today.
  if (auth.userId !== null && configHasBrandingValues(config)) {
    const brandingAccess = await canAccess(auth.userId, FK.BRANDING_VISUAL);
    if (!brandingAccess.allowed) {
      return apiError(
        ERROR_CODES.FORBIDDEN,
        "Custom branding is not available on your plan.",
        403,
      );
    }
  }

  // UPDATE path — ownership already enforced above (L3 ordering: the probe
  // and its 404/403 precede the gates; see the block after template parsing).
  if (data.id) {
    const updated = await db.emailTheme.update({
      where: { id: data.id },
      data: {
        name: data.name,
        templateId: data.templateId,
        isPro: template.isPro,
        purpose: data.purpose,
        // Persist the SCHEMA-PARSED config (never the raw body) — stored
        // configs are guaranteed schema-valid for the render-time parse.
        config: JSON.stringify(config),
      },
    });
    return apiOk({
      theme: { id: updated.id, name: updated.name },
      message: "Theme updated",
    });
  }

  // CREATE path — enforce resource cardinality (NOT consumable usage).
  // EMAIL_TEMPLATES is a resource-count limit. Uses a concurrency-safe
  // transaction with a row lock.
  //
  // ADMIN MODE: admin creates SYSTEM themes (userId=null) and is not subject
  // to any user's plan capacity (AdminUser.id is NOT a User.id — resolving a
  // plan from it would either fail-closed on a missing user or silently charge
  // an unrelated colliding user's quota).
  let created;
  if (auth.userId === null) {
    created = await db.emailTheme.create({
      data: {
        userId: null,
        name: data.name,
        templateId: data.templateId,
        isPro: template.isPro,
        purpose: data.purpose,
        config: JSON.stringify(config),
      },
    });
    return apiOk(
      { theme: { id: created.id, name: created.name }, message: "Theme created" },
      201,
    );
  }
  try {
    created = await createResourceWithCapacity(
      auth.userId,
      FK.EMAIL_TEMPLATES,
      async (tx) => {
        return tx.emailTheme.create({
          data: {
            userId: auth.userId!,
            name: data.name,
            templateId: data.templateId,
            isPro: template.isPro,
            purpose: data.purpose,
            config: JSON.stringify(config),
          },
        });
      },
    );
  } catch (e: any) {
    if (e?.reason === "not_available_on_plan" || e?.message?.includes("not available on your plan")) {
      return apiError(ERROR_CODES.FORBIDDEN, "Email templates are not available on your plan.", 403);
    }
    if (e?.reason === "quota_exhausted" || e?.message?.includes("Resource limit reached")) {
      return apiError(ERROR_CODES.FORBIDDEN, "Template limit reached. Delete an existing template or upgrade.", 402);
    }
    throw e;
  }
  return apiOk(
    { theme: { id: created.id, name: created.name }, message: "Theme created" },
    201,
  );
}

/** DELETE /api/admin/themes/save?id=X — delete a theme.
 *  Access: any authenticated user. Ownership enforced. */
export async function DELETE(req: Request) {
  const auth = await resolveThemesViewer();
  if (!auth.ok) return apiError(auth.code, auth.message, auth.status);

  const url = new URL(req.url);
  const id = Number(url.searchParams.get("id"));
  if (!id) return apiError(ERROR_CODES.VALIDATION_FAILED, "Missing ?id=", 400);

  const existing = await db.emailTheme.findUnique({ where: { id } });
  if (!existing) {
    return apiError(ERROR_CODES.NOT_FOUND, "Theme not found.", 404);
  }
  if (!auth.canModify(existing.userId)) {
    return apiError(ERROR_CODES.FORBIDDEN, "You do not own this theme.", 403);
  }

  await db.emailTheme.delete({ where: { id } });
  return apiOk({ message: "Theme deleted" });
}
