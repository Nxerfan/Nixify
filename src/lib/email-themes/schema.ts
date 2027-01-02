/**
 * Strict runtime validation for EmailTheme configs (RE-AUDIT: theme cluster).
 *
 * WHY: `ThemeConfig` (templates.ts) was a TS-interface ONLY contract — erased
 * at runtime. The save/preview routes accepted `z.record(z.string(),
 * z.unknown())` (ANY JSON) and persisted it raw, so arbitrary strings flowed
 * into the email renderer's style attributes / CSS / hrefs. This schema is
 * now the DB boundary for user-submitted theme configs.
 *
 * SHAPE CONTRACT — "deep-partial friendly":
 *   Every object level is `.strict()` (UNKNOWN KEYS REJECTED, not stripped)
 *   and every field is OPTIONAL, mirroring DeepPartial<ThemeConfig>. The
 *   theme editor submits full template-cloned configs, but partial overrides
 *   (and the entitlement-gate probe `{ branding: { primaryColor: ... } }`)
 *   must stay valid; the renderer (renderer.ts) is fail-safe and defaults
 *   every missing field, so a partial config renders safely.
 *
 * SPEC DEVIATIONS (task spec was written against an idealized field list;
 * each is deliberate — the real wire format must keep validating):
 *   - `background.type` uses the ACTUAL enum ["solid","gradient","image"]
 *     ("solid", not "color" — every template + the theme editor use "solid").
 *   - `typography.fontFamily` allows `,` and `.`: real font stacks are
 *     "Inter, sans-serif", "-apple-system, SF Pro, sans-serif" — the task's
 *     /^[A-Za-z0-9 _"'-]+$/ would reject every system template.
 *   - `otpCard.fontSize` bounds 10..64 (code digits render 28–36 in system
 *     templates; the 10..24 bound is typography body-text size).
 *   - `otpCard.shadow` accepts the spec tokens ["none","sm","md","lg"] AND a
 *     strict legacy pattern: every system template and every already-stored
 *     theme uses raw CSS shadows ("0 1px 3px rgba(0,0,0,0.1)") — enum-only
 *     would 400 every save and brick rendering of existing themes.
 *   - `components` (bounded token array) is accepted: the theme editor sends
 *     it (theme-builder order) even though the TS interface omits it.
 *   - `borderWidth` from the spec does NOT exist on the real ThemeConfig (the
 *     renderer hardcodes a 1px border) — not invented here.
 *   - Disallowed-scheme URLs (javascript:/data: on website/logoUrl) are
 *     REJECTED here and additionally DROPPED at render time (renderer does
 *     not echo them as text — defense in depth).
 */

import { z } from "zod";
import type { ThemeConfig } from "./templates";

// ─── Primitive patterns ─────────────────────────────────────────────────────

/** hex 3/6/8 or rgb(a)/hsl(a) functional literal — NOT raw CSS (no quotes,
 *  semicolons, braces, url(), calc() …). Length is additionally capped ≤40. */
export const CSS_COLOR_RE =
  /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$|^(?:rgba?|hsla?)\(\s*\d{1,3}(?:\.\d+)?%?(?:deg)?\s*(?:,\s*\d{1,3}(?:\.\d+)?%?(?:deg)?\s*){2,3}\)$/;

export const CSS_COLOR_OR_TRANSPARENT_RE =
  /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|transparent|(?:rgba?|hsla?)\(\s*\d{1,3}(?:\.\d+)?%?(?:deg)?\s*(?:,\s*\d{1,3}(?:\.\d+)?%?(?:deg)?\s*){2,3}\))$/;

/** Font stack token: letters/digits/space/underscore/quotes/dash/dot/comma.
 *  Commas are REQUIRED for real stacks ("Inter, sans-serif"); leading dashes
 *  ("-apple-system") are allowed. No parens/backslashes/colons/semicolons. */
export const FONT_FAMILY_RE = /^[A-Za-z0-9 _"'\-.,]+$/;

/** Legacy raw box-shadow (system templates + stored themes): digits, spaces,
 *  commas, dots, parens, percent, hex — no quotes/colons/semicolons/braces. */
export const LEGACY_SHADOW_RE = /^[0-9A-Za-z ,.()%#!-]+$/;

/** Gradient / shorthand background expression — same safe charclass as
 *  LEGACY_SHADOW (covers "linear-gradient(135deg,#667eea 0%,#764ba2 100%)"). */
export const CSS_EXPRESSION_RE = /^[0-9A-Za-z ,.()%#!-]+$/;

/** http(s) URL only — javascript:/data:/vbscript: etc. are rejected. */
export const HTTP_URL_RE = /^https?:\/\/[^\s"'`\\<>{};]+$/i;

/** http(s) OR data:image/* — for CSS url(...) image backgrounds. Semicolons
 *  are allowed (data URLs need `;base64,`); the value is always embedded
 *  single-QUOTED by the renderer, so `;` cannot terminate a CSS statement. */
export const SAFE_IMAGE_URL_RE = /^(?:https?:\/\/|data:image\/)[^\s"'`\\<>{}]+$/i;

/** Legacy box-shadow: safe charclass AND no CSS-function injection
 *  (url()/var()/calc()/expression() … — rgba()/hsla() stay allowed). */
export const CSS_FUNCTION_INJECTION_RE =
  /\b(?:url|var|calc|expression|eval|attr|image|element|paint|counter|cross-fade|min|max|clamp|env)\s*\(/i;

export function isLegacyBoxShadow(v: string): boolean {
  return v.length > 0 && v.length <= 60 && LEGACY_SHADOW_RE.test(v) && !CSS_FUNCTION_INJECTION_RE.test(v);
}

export const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

// ─── Field schemas ──────────────────────────────────────────────────────────

const cssColor = z
  .string()
  .max(40)
  .regex(CSS_COLOR_OR_TRANSPARENT_RE, "Must be a hex/rgb/hsl color or 'transparent'.");
/** Same, plus the empty string (a cleared field renders the safe default). */
const cssColorOrEmpty = z.union([cssColor, z.literal("")]);

const fontFamily = z
  .string()
  .max(80)
  .regex(FONT_FAMILY_RE, "fontFamily contains unsupported characters.");
const fontFamilyOrEmpty = z.union([fontFamily, z.literal("")]);

const httpUrlOrEmpty = z
  .string()
  .max(500)
  .refine((v) => v === "" || HTTP_URL_RE.test(v), "Must be an http(s) URL.");

const imageUrlOrEmpty = z
  .string()
  .max(500)
  .refine((v) => v === "" || SAFE_IMAGE_URL_RE.test(v), "Must be an http(s) or data:image URL.");

const emailOrEmpty = z
  .string()
  .max(200)
  .refine((v) => v === "" || EMAIL_RE.test(v), "Must be a valid email address.");

const boundedText = (max: number) =>
  z.string().max(max).refine((v) => !CONTROL_CHAR_RE.test(v), "Must not contain control characters.");

/** Shadow: the spec tokens OR a bounded legacy CSS shadow (see header note). */
const boxShadow = z.union([
  z.enum(["none", "sm", "md", "lg"]),
  z.string().max(60).refine(isLegacyBoxShadow, "Invalid box-shadow value."),
]);

const fontWeight = z.union([
  z.literal(300),
  z.literal(400),
  z.literal(500),
  z.literal(600),
  z.literal(700),
]);

// ─── Section schemas (every field optional, every object strict) ────────────

const contentSchema = z
  .object({
    title: boundedText(300).optional(),
    subtitle: boundedText(300).optional(),
    footerText: boundedText(300).optional(),
    ignoreText: boundedText(300).optional(),
  })
  .strict();

const brandingSchema = z
  .object({
    appName: boundedText(60).optional(),
    logoUrl: httpUrlOrEmpty.optional(),
    primaryColor: cssColorOrEmpty.optional(),
    secondaryColor: cssColorOrEmpty.optional(),
    accentColor: cssColorOrEmpty.optional(),
    website: httpUrlOrEmpty.optional(),
    supportEmail: emailOrEmpty.optional(),
    defaultFont: fontFamilyOrEmpty.optional(),
  })
  .strict();

const backgroundSchema = z
  .object({
    type: z.enum(["solid", "gradient", "image"]).optional(),
    value: z
      .union([cssColor, z.string().max(500).regex(CSS_EXPRESSION_RE), imageUrlOrEmpty])
      .optional(),
    darkValue: z
      .union([cssColor, z.string().max(500).regex(CSS_EXPRESSION_RE), imageUrlOrEmpty])
      .optional(),
  })
  .strict();

const headerSchema = z
  .object({
    logoPosition: z.enum(["left", "center", "right"]).optional(),
    alignment: z.enum(["left", "center"]).optional(),
    title: boundedText(200).optional(),
    subtitle: boundedText(200).optional(),
    backgroundColor: cssColorOrEmpty.optional(),
    darkBackgroundColor: cssColorOrEmpty.optional(),
    textColor: cssColorOrEmpty.optional(),
    darkTextColor: cssColorOrEmpty.optional(),
  })
  .strict();

const otpCardSchema = z
  .object({
    background: cssColorOrEmpty.optional(),
    darkBackground: cssColorOrEmpty.optional(),
    border: cssColorOrEmpty.optional(),
    darkBorder: cssColorOrEmpty.optional(),
    borderRadius: z.number().int().min(0).max(40).optional(),
    shadow: boxShadow.optional(),
    font: fontFamilyOrEmpty.optional(),
    // OTP digits render larger than body text (system templates use 28–36).
    fontSize: z.number().int().min(10).max(64).optional(),
    letterSpacing: z.number().min(0).max(16).optional(),
    textColor: cssColorOrEmpty.optional(),
    darkTextColor: cssColorOrEmpty.optional(),
    style: z.enum(["box", "underline", "pill", "mono"]).optional(),
  })
  .strict();

const footerSchema = z
  .object({
    companyName: boundedText(200).optional(),
    copyright: boundedText(200).optional(),
    supportEmail: emailOrEmpty.optional(),
    website: httpUrlOrEmpty.optional(),
    socialLinks: z
      .object({
        twitter: boundedText(200).optional(),
        github: boundedText(200).optional(),
        linkedin: boundedText(200).optional(),
      })
      .strict()
      .optional(),
    textColor: cssColorOrEmpty.optional(),
    darkTextColor: cssColorOrEmpty.optional(),
  })
  .strict();

const typographySchema = z
  .object({
    fontFamily: fontFamily.optional(),
    fontWeight: fontWeight.optional(),
    fontSize: z.number().int().min(10).max(24).optional(),
    lineHeight: z.number().min(1).max(2.2).optional(),
  })
  .strict();

/** Theme-builder component order — sent by the editor, never rendered. */
const componentsSchema = z
  .array(z.string().max(40).regex(/^[A-Za-z0-9_-]+$/))
  .max(30)
  .optional();

// ─── The config schema ──────────────────────────────────────────────────────

export const themeConfigSchema = z
  .object({
    content: contentSchema.optional(),
    branding: brandingSchema.optional(),
    background: backgroundSchema.optional(),
    header: headerSchema.optional(),
    otpCard: otpCardSchema.optional(),
    footer: footerSchema.optional(),
    typography: typographySchema.optional(),
    primaryColor: cssColorOrEmpty.optional(),
    secondaryColor: cssColorOrEmpty.optional(),
    accentColor: cssColorOrEmpty.optional(),
    components: componentsSchema,
  })
  .strict();

// ─── Bounded error + parse entry point ──────────────────────────────────────

export class ThemeConfigInvalidError extends Error {
  /** ≤3 bounded issue paths ("header.backgroundColor") — never a raw zod dump. */
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid theme config: ${issues.length > 0 ? issues.join(", ") : "(root)"}`);
    this.name = "ThemeConfigInvalidError";
    this.issues = issues;
  }
}

function formatIssuePath(path: ReadonlyArray<PropertyKey>): string {
  const parts = path
    .filter((p): p is string | number => typeof p === "string" || typeof p === "number")
    .map((p) => String(p).slice(0, 40));
  const joined = parts.join(".");
  return joined.length > 0 ? joined.slice(0, 120) : "(root)";
}

/**
 * Validate an untrusted theme config. Throws ThemeConfigInvalidError with a
 * BOUNDED message (≤3 issue paths — no raw zod error dump) on failure.
 *
 * Returns the parsed value typed as ThemeConfig: the schema is deep-partial,
 * so a passing config may omit sections — the renderer defaults every field
 * (fail-safe render), so partial configs are safe to render and store.
 */
export function parseThemeConfig(raw: unknown): ThemeConfig {
  const result = themeConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ThemeConfigInvalidError(
      result.error.issues.slice(0, 3).map((issue) => formatIssuePath(issue.path)),
    );
  }
  return result.data as unknown as ThemeConfig;
}

// ─── Branding-presence detection (plan gate) ────────────────────────────────

/**
 * True when the config CONTAINS any branding-affecting value (regardless of
 * whether it differs from the previously stored config — the old change-
 * detection gate failed open for re-saves). Used by the save route to enforce
 * BRANDING_VISUAL on the submitted config's PRESENCE, per the re-audit.
 *
 * Branding-affecting paths (mapped onto the REAL schema — every branding
 * subfield that exists): root primary/secondary/accent colors, branding.*
 * (all 8 fields), header colors + title/subtitle/alignment/logoPosition,
 * typography.*, otpCard colors/border/background/shadow/font/style/size
 * metrics, background.*, footer colors + companyName/copyright/website/
 * supportEmail/socialLinks{twitter,github,linkedin}. Empty strings do NOT
 * count (a cleared field carries no branding); presence is value-based per
 * the existing semantics — any non-empty/non-null value counts even when it
 * equals a template default (RE-AUDIT: the gate is PRESENCE-based by design,
 * not diff-based).
 *
 * RE-AUDIT FIX (plan-gate coverage): the predicate previously omitted
 * header.title/subtitle/alignment/logoPosition, footer.copyright/socialLinks,
 * and otpCard.font/shadow/style/fontSize/letterSpacing/borderRadius — a FREE
 * user could restyle those (e.g. otpCard.font or header.logoPosition) without
 * ever tripping the BRANDING_VISUAL gate. Non-branding structural fields
 * (content.*, components) stay excluded — matching the original semantics.
 */
export function configHasBrandingValues(config: unknown): boolean {
  if (typeof config !== "object" || config === null) return false;
  const c = config as Record<string, Record<string, unknown> | undefined>;
  const hasValue = (v: unknown) => v !== undefined && v !== null && v !== "";
  const branding = c.branding ?? {};
  const header = c.header ?? {};
  const typography = c.typography ?? {};
  const otpCard = c.otpCard ?? {};
  const background = c.background ?? {};
  const footer = c.footer ?? {};
  // socialLinks is a nested strict object (twitter/github/linkedin) — its
  // subfields are branding-affecting individually; an absent/empty object
  // contributes nothing (hasValue(undefined) === false).
  const socialLinks = footer.socialLinks as Record<string, unknown> | undefined;
  return [
    c.primaryColor,
    c.secondaryColor,
    c.accentColor,
    branding.appName,
    branding.logoUrl,
    branding.primaryColor,
    branding.secondaryColor,
    branding.accentColor,
    branding.website,
    branding.supportEmail,
    branding.defaultFont,
    // header — text/position fields added (colors were already covered):
    header.backgroundColor,
    header.darkBackgroundColor,
    header.textColor,
    header.darkTextColor,
    header.title,
    header.subtitle,
    header.alignment,
    header.logoPosition,
    typography.fontFamily,
    typography.fontWeight,
    typography.fontSize,
    typography.lineHeight,
    // otpCard — font/shape fields added (colors were already covered):
    otpCard.background,
    otpCard.darkBackground,
    otpCard.border,
    otpCard.darkBorder,
    otpCard.textColor,
    otpCard.darkTextColor,
    otpCard.font,
    otpCard.shadow,
    otpCard.style,
    otpCard.fontSize,
    otpCard.letterSpacing,
    otpCard.borderRadius,
    background.type,
    background.value,
    background.darkValue,
    // footer — copyright + socialLinks added (colors/name/url were covered):
    footer.textColor,
    footer.darkTextColor,
    footer.companyName,
    footer.website,
    footer.supportEmail,
    footer.copyright,
    socialLinks?.twitter,
    socialLinks?.github,
    socialLinks?.linkedin,
  ].some(hasValue);
}
