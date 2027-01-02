import { db } from "@/lib/db";
import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { resolveThemesViewer } from "@/lib/themes-auth";
import { HTTP_URL_RE, FONT_FAMILY_RE } from "@/lib/email-themes/schema";
import { z } from "zod";
import { parseBody } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const brandKitSchema = z.object({
  // appName is interpolated into email subjects — control characters (CR/LF
  // and friends) are rejected at the boundary instead of relying on the
  // transport's wire-level scrubbing.
  appName: z
    .string()
    .min(1)
    .max(100)
    .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), "App name must not contain control characters.")
    .optional(),
  // RE-AUDIT (scheme gate): zod's `.url()` accepted ANY scheme — `javascript:`
  // and `data:` URLs were stored and later flowed into email HTML links/img
  // src. The scheme must now be http(s) (kept deliberately simple, matching
  // the SDK baseUrl policy: no localhost/dev carve-outs, no data: URIs).
  logoUrl: z
    .string()
    .max(500)
    .refine((v) => HTTP_URL_RE.test(v), "logoUrl must be an http(s) URL.")
    .nullable()
    .optional(),
  primaryColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  secondaryColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  accentColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  website: z
    .string()
    .max(500)
    .refine((v) => HTTP_URL_RE.test(v), "website must be an http(s) URL.")
    .nullable()
    .optional(),
  supportEmail: z.string().email().nullable().optional(),
  // RE-AUDIT: defaultFont was `z.string().optional()` — ANY string (e.g.
  // 'Comic Sans";drop') was persisted and later flowed into the email
  // renderer's font-family CSS. Constrain it with the SAME font-stack
  // allowlist the email-themes schema enforces for branding.defaultFont
  // (FONT_FAMILY_RE — imported, NOT duplicated: letters/digits/space/quotes/
  // dash/dot/comma; no parens/backslashes/colons/semicolons ⇒ no CSS
  // injection). Bounded at 80 like the schema's fontFamily field. Empty
  // string is rejected — unlike the deep-partial theme config, a brand-kit
  // font is a concrete value (the route itself defaults to "Inter").
  defaultFont: z
    .string()
    .max(80)
    .regex(FONT_FAMILY_RE, "defaultFont contains unsupported characters.")
    .optional(),
});

/** GET /api/admin/brand-kit — get the brand kit for the current user.
 *
 * BrandKit is a per-USER resource (1:1 with User). Admin mode (mg_admin cookie)
 * has NO User row — AdminUser.id is NOT a User.id, and using it here would read
 * or overwrite an unrelated user's brand kit on an id collision. Admin gets a
 * clear 403; brand kit customization requires a user session. */
export async function GET() {
  const auth = await resolveThemesViewer();
  if (!auth.ok) return apiError(auth.code, auth.message, auth.status);

  if (auth.userId === null) {
    return apiError(
      ERROR_CODES.FORBIDDEN,
      "Brand Kit is a per-account resource — sign in with a user account to manage it.",
      403,
    );
  }

  let kit = await db.brandKit.findUnique({
    where: { userId: auth.userId },
  });

  // If no brand kit exists, create a default one.
  if (!kit) {
    kit = await db.brandKit.create({
      data: {
        userId: auth.userId,
        appName: "",
        primaryColor: "#059669",
        secondaryColor: "#0f172a",
        accentColor: "#f59e0b",
        defaultFont: "Inter",
      },
    });
  }

  return apiOk({ brandKit: kit });
}

/** POST /api/admin/brand-kit — update the brand kit for the current user.
 *  Access: any authenticated user. PRO+ entitlement enforced via BRAND_KIT
 *  (the dedicated feature key for the BrandKit resource — equivalent to
 *  CUSTOM_BRANDING / BRANDING_VISUAL but tied to this specific resource). */
export async function POST(req: Request) {
  const auth = await resolveThemesViewer();
  if (!auth.ok) return apiError(auth.code, auth.message, auth.status);

  if (auth.userId === null) {
    return apiError(
      ERROR_CODES.FORBIDDEN,
      "Brand Kit is a per-account resource — sign in with a user account to manage it.",
      403,
    );
  }

  // Entitlement: Brand Kit is PRO+ only (access-gated). The BRAND_KIT
  // feature key has identical access semantics to CUSTOM_BRANDING and
  // BRANDING_VISUAL (FREE=false, PRO=true, MAX=true) but is the canonical
  // gate for this resource — see src/lib/entitlements/config.ts.
  const { canAccess } = await import("@/lib/entitlements/engine");
  const { FEATURE_KEYS: FK } = await import("@/lib/entitlements/config");
  const access = await canAccess(auth.userId!, FK.BRAND_KIT);
  if (!access.allowed) {
    return apiError(
      ERROR_CODES.FORBIDDEN,
      "Brand Kit is not available on your plan. Upgrade to PRO to customize your branding.",
      403,
    );
  }

  const [data, err] = await parseBody(req as any, brandKitSchema);
  if (err) return err;

  // Upsert: update if exists, create if not.
  const kit = await db.brandKit.upsert({
    where: { userId: auth.userId },
    update: data as any,
    create: {
      userId: auth.userId,
      appName: data.appName ?? "",
      primaryColor: data.primaryColor ?? "#059669",
      secondaryColor: data.secondaryColor ?? "#0f172a",
      accentColor: data.accentColor ?? "#f59e0b",
      defaultFont: data.defaultFont ?? "Inter",
      ...data,
    },
  });

  return apiOk({ brandKit: kit, message: "Brand kit saved" });
}
