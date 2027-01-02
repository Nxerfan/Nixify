import type { ThemeConfig, Language } from "./templates";
import { TRANSLATIONS, LANGUAGE_RTL } from "./templates";
import {
  CSS_COLOR_OR_TRANSPARENT_RE,
  FONT_FAMILY_RE,
  isLegacyBoxShadow,
  CSS_EXPRESSION_RE,
  HTTP_URL_RE,
  SAFE_IMAGE_URL_RE,
  EMAIL_RE,
} from "./schema";

/**
 * Render a ThemeConfig + OTP code into a complete HTML email.
 *
 * The HTML uses inline CSS (email-client compatible) and a table-based layout.
 * Dark mode is supported via both:
 *   - `prefers-color-scheme: dark` media query (for modern clients)
 *   - A `.dark-mode` class wrapper (for manual toggle in the preview)
 *
 * The renderer is deterministic — same config + code = same HTML.
 *
 * RE-AUDIT HARDENING (theme cluster):
 *   - escapeHtml also escapes `'` (single-quote attribute breakout).
 *   - EVERY color/style interpolation goes through `cssColor` (validates the
 *     color pattern, safe fallback otherwise) — previously raw config strings
 *     were interpolated into style attributes and the dark-mode CSS block.
 *   - `fontFamily` is pattern-validated (fallback "system-ui, sans-serif").
 *   - `box-shadow` accepts the none/sm/md/lg tokens or a strict legacy CSS
 *     shadow pattern; anything else renders "none".
 *   - `href` targets are http(s)-allowlisted; disallowed schemes (javascript:,
 *     data:) are DROPPED entirely (not echoed as text, not linked).
 *   - image backgrounds accept ONLY http(s)/data:image URLs, with quotes,
 *     backslashes and control characters stripped before url('…') embedding.
 *   - numeric fields are clamped to safe ranges.
 *   - the config itself is OPTIONAL-per-section (deep-partial): a missing or
 *     malformed section falls back to safe defaults instead of throwing, so
 *     partial configs and legacy rows can never crash a send.
 */

export interface RenderOptions {
  code: string;
  email: string;
  expiresAt: Date;
  language?: Language;
  appName?: string;
  logoUrl?: string;
  /** Force a specific mode for preview ("light" | "dark" | "auto"). */
  mode?: "light" | "dark" | "auto";
}

// ─── Sanitization helpers ───────────────────────────────────────────────────

const DEFAULT_COLOR = "#f8fafc";
const FALLBACK_FONT_STACK = "system-ui, sans-serif";

/** Escape for HTML text content AND double- or single-quoted attributes. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Validate a CSS color value (hex 3/6/8, rgb(a), hsl(a) or "transparent").
 * Anything else — including injected markup/CSS — yields the fallback.
 */
export function cssColor(value: unknown, fallback: string = DEFAULT_COLOR): string {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  return v.length <= 40 && CSS_COLOR_OR_TRANSPARENT_RE.test(v) ? v : fallback;
}

/** Validate a font-family stack token; unsafe/missing → safe default stack. */
export function cssFontFamily(value: unknown, fallback: string = FALLBACK_FONT_STACK): string {
  if (typeof value !== "string") return fallback;
  const v = value.trim();
  return v.length > 0 && v.length <= 80 && FONT_FAMILY_RE.test(v) ? v : fallback;
}

/** Shadow tokens → concrete CSS (keeps template output stable). */
const SHADOW_TOKEN_CSS: Record<string, string> = {
  none: "none",
  sm: "0 1px 2px rgba(0,0,0,0.05)",
  md: "0 1px 3px rgba(0,0,0,0.1)",
  lg: "0 4px 12px rgba(0,0,0,0.15)",
};

/** Box-shadow: spec tokens, strict legacy pattern (no CSS-function
 *  injection), or "none". */
export function cssBoxShadow(value: unknown): string {
  if (typeof value !== "string") return SHADOW_TOKEN_CSS.none;
  const v = value.trim();
  if (v in SHADOW_TOKEN_CSS) return SHADOW_TOKEN_CSS[v];
  if (isLegacyBoxShadow(v)) return v;
  return SHADOW_TOKEN_CSS.none;
}

/** http(s) URL suitable for an href; everything else → null (not rendered). */
export function safeHref(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return v.length > 0 && v.length <= 500 && HTTP_URL_RE.test(v) ? v : null;
}

/** http(s) or data:image URL suitable for CSS url('…'); else null. */
export function safeImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  if (v.length === 0 || v.length > 500 || !SAFE_IMAGE_URL_RE.test(v)) return null;
  // Strip quotes/backslashes/control characters — a url('…') breakout is then
  // impossible even before the HTML-attribute-level escaping.
  return v.replace(/['"\\\u0000-\u001f\u007f]/g, "");
}

/** Bounded email for the mailto: link; invalid/missing → null (not rendered). */
function safeEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  return v.length > 0 && v.length <= 200 && EMAIL_RE.test(v) ? v : null;
}

/** Numeric clamp with fallback (non-finite → fallback). */
function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  return Math.round(clampNumber(value, min, max, fallback));
}

/** Bounded free-text guard: strings only, sliced to the bound. */
function safeText(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

/** #rrggbb/#rgb → same hue with the given 2-digit alpha suffix (pill tint). */
function withAlphaSuffix(color: string, suffix: string): string {
  if (/^#[0-9a-fA-F]{6}$/.test(color)) return color + suffix;
  if (/^#[0-9a-fA-F]{3}$/.test(color)) {
    const [r, g, b] = color.slice(1).split("");
    return `#${r}${r}${g}${g}${b}${b}${suffix}`;
  }
  // 8-digit hex already carries alpha; rgb()/hsl()/transparent used as-is.
  return color;
}

// ─── Renderer ───────────────────────────────────────────────────────────────

export function renderThemeHtml(config: ThemeConfig, opts: RenderOptions): string {
  const lang = opts.language ?? "en";
  const t = TRANSLATIONS[lang];
  const rtl = LANGUAGE_RTL[lang];
  const dir = rtl ? "rtl" : "ltr";
  const code = escapeHtml(safeText(opts.code, 12));
  const appName = escapeHtml(
    opts.appName ?? safeText(config.footer?.companyName, 200) ?? "",
  );
  const email = escapeHtml(opts.email);

  const title = escapeHtml(t.title);
  const subtitle = escapeHtml(t.subtitle);
  const codeLabel = escapeHtml(t.codeLabel);
  const expiresIn = escapeHtml(t.expiresIn.replace("10", "10"));
  const expiresFriendly = escapeHtml(formatExpiry(opts.expiresAt, lang));

  // ---- Resolved (sanitized) style values — every field has a safe default ----
  // alignment comes from UNTRUSTED JSON (the interface says left|center but
  // the runtime value is whatever was stored) — allowlist via unknown-typed
  // comparison instead of a literal-typed one.
  const rawAlignment: unknown = config.header?.alignment;
  const headerAlign =
    rawAlignment === "left" || rawAlignment === "right" ? rawAlignment : "center";
  const headerBg = cssColor(config.header?.backgroundColor, "#059669");
  const headerBgDark = cssColor(config.header?.darkBackgroundColor, "#047857");
  const headerText = cssColor(config.header?.textColor, "#ffffff");
  const headerTextDark = cssColor(config.header?.darkTextColor, "#ffffff");
  const showTitle = safeText(config.header?.title, 200) !== "";
  const showSubtitle = safeText(config.header?.subtitle, 200) !== "";

  const cardBg = cssColor(config.otpCard?.background, "#ffffff");
  const cardBgDark = cssColor(config.otpCard?.darkBackground, "#1e293b");
  const cardBorder = cssColor(config.otpCard?.border, "#e2e8f0");
  const cardBorderDark = cssColor(config.otpCard?.darkBorder, "#334155");
  const cardRadius = clampInt(config.otpCard?.borderRadius, 0, 40, 12);
  const cardShadow = cssBoxShadow(config.otpCard?.shadow);
  const cardFont = cssFontFamily(
    config.otpCard?.font,
    "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  );
  const cardFontSize = clampInt(config.otpCard?.fontSize, 10, 64, 32);
  const cardLetterSpacing = clampNumber(config.otpCard?.letterSpacing, 0, 16, 8);
  const cardText = cssColor(config.otpCard?.textColor, "#059669");
  const cardTextDark = cssColor(config.otpCard?.darkTextColor, "#34d399");
  const cardStyle = config.otpCard?.style === "underline" || config.otpCard?.style === "pill" || config.otpCard?.style === "mono"
    ? config.otpCard.style
    : "box";

  const bgType = config.background?.type === "gradient" || config.background?.type === "image"
    ? config.background.type
    : "solid";

  const footerColor = cssColor(config.footer?.textColor, "#64748b");
  const footerColorDark = cssColor(config.footer?.darkTextColor, "#94a3b8");
  const primaryColor = cssColor(config.primaryColor, "#059669");
  const companyName = safeText(config.footer?.companyName, 200);
  const copyright = safeText(config.footer?.copyright, 200);
  const websiteHref = safeHref(config.footer?.website);
  const supportEmailAddress = safeEmail(config.footer?.supportEmail);

  const fontFamily = cssFontFamily(config.typography?.fontFamily);
  const fontWeight = clampInt(config.typography?.fontWeight, 300, 700, 400);
  const bodyFontSize = clampInt(config.typography?.fontSize, 10, 24, 15);
  const bodyLineHeight = clampNumber(config.typography?.lineHeight, 1, 2.2, 1.6);

  const otpStyle = otpCardStyle({
    background: cardBg,
    border: cardBorder,
    borderRadius: cardRadius,
    shadow: cardShadow,
  });
  const headerStyle = `background-color:${headerBg};text-align:${headerAlign};padding:24px 28px;`;
  const bgStyle = backgroundStyle(config.background);
  const bgDarkValue = safeDarkBackgroundCss(config.background?.darkValue, bgType);

  // Logo HTML: opts.logoUrl must be a safe image URL; anything else falls
  // back to the text wordmark (no img tag → no src injection).
  const safeLogoUrl = safeImageUrl(opts.logoUrl);
  const logoHtml = safeLogoUrl
    ? `<img src="${escapeHtml(safeLogoUrl)}" alt="${appName}" style="height:36px;max-width:180px;display:inline-block;" />`
    : `<span style="font-size:20px;font-weight:700;color:${headerText};">${appName}</span>`;

  // OTP code rendering based on style
  const codeHtml = renderOtpCode(code, {
    style: cardStyle,
    font: cardFont,
    fontSize: cardFontSize,
    letterSpacing: cardLetterSpacing,
    textColor: cardText,
  });

  // Footer website/support links: http(s)-allowlisted. Disallowed schemes
  // (javascript:/data:) are dropped entirely — no link, no echoed URL.
  const footerLinkHtml = websiteHref
    ? `<p style="margin:4px 0 0 0;font-size:12px;"><a href="${escapeHtml(websiteHref)}" style="color:${primaryColor};text-decoration:none;">${escapeHtml(websiteHref)}</a>${supportEmailAddress ? ` · <a href="mailto:${escapeHtml(supportEmailAddress)}" style="color:${primaryColor};text-decoration:none;">${escapeHtml(supportEmailAddress)}</a>` : ""}</p>`
    : "";

  return `<!DOCTYPE html>
<html lang="${lang}" dir="${dir}">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="color-scheme" content="light dark"/>
<meta name="supported-color-schemes" content="light dark"/>
<title>${title}</title>
<style>
  @media (prefers-color-scheme: dark) {
    .mg-bg { background: ${bgDarkValue} !important; }
    .mg-header { background-color: ${headerBgDark} !important; }
    .mg-header-text, .mg-header-text * { color: ${headerTextDark} !important; }
    .mg-card { background: ${cardBgDark} !important; border-color: ${cardBorderDark} !important; }
    .mg-code { color: ${cardTextDark} !important; }
    .mg-footer, .mg-footer * { color: ${footerColorDark} !important; }
  }
  .dark-mode .mg-bg { background: ${bgDarkValue} !important; }
  .dark-mode .mg-header { background-color: ${headerBgDark} !important; }
  .dark-mode .mg-header-text, .dark-mode .mg-header-text * { color: ${headerTextDark} !important; }
  .dark-mode .mg-card { background: ${cardBgDark} !important; border-color: ${cardBorderDark} !important; }
  .dark-mode .mg-code { color: ${cardTextDark} !important; }
  .dark-mode .mg-footer, .dark-mode .mg-footer * { color: ${footerColorDark} !important; }
</style>
</head>
<body class="${opts.mode === "dark" ? "dark-mode" : ""}" style="margin:0;padding:0;font-family:${fontFamily};font-weight:${fontWeight};font-size:${bodyFontSize}px;line-height:${bodyLineHeight};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="mg-bg" style="${bgStyle};padding:24px 0;">
<tr><td align="center">
<table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;background-color:transparent;">
<tr><td class="mg-header" style="${headerStyle}">
  ${logoHtml}
  ${showTitle ? `<h1 class="mg-header-text" style="margin:16px 0 4px 0;font-size:22px;font-weight:700;color:${headerText};">${title}</h1>` : ""}
  ${showSubtitle ? `<p class="mg-header-text" style="margin:0;font-size:14px;color:${headerText};opacity:0.9;">${subtitle}</p>` : ""}
</td></tr>
<tr><td style="padding:28px 28px 8px 28px;text-align:${headerAlign};">
  <p style="margin:0 0 16px 0;font-size:13px;color:${footerColor};">${codeLabel}</p>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
    <div class="mg-card" style="${otpStyle}">${codeHtml}</div>
  </td></tr></table>
  <p style="margin:16px 0 0 0;font-size:12px;color:${footerColor};">${expiresIn} (${expiresFriendly})</p>
</td></tr>
<tr><td style="padding:8px 28px 24px 28px;text-align:${headerAlign};">
  <p style="margin:0;font-size:13px;color:${footerColor};">${escapeHtml(t.ignoreText)}</p>
</td></tr>
<tr><td class="mg-footer" style="padding:18px 28px;border-top:1px solid ${cardBorder};">
  <p style="margin:0 0 4px 0;font-size:12px;color:${footerColor};">${escapeHtml(t.footerText)} <strong>${email}</strong>.</p>
  <p style="margin:0;font-size:12px;color:${footerColor};">${escapeHtml(companyName)} · ${escapeHtml(copyright)}</p>
  ${footerLinkHtml}
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

/** Render the OTP code digits based on the card style. */
function renderOtpCode(
  code: string,
  card: {
    style: "box" | "underline" | "pill" | "mono";
    font: string;
    fontSize: number;
    letterSpacing: number;
    textColor: string;
  },
): string {
  const style = `font-family:${card.font};font-size:${card.fontSize}px;letter-spacing:${card.letterSpacing}px;font-weight:700;color:${card.textColor};`;
  switch (card.style) {
    case "underline":
      return `<span class="mg-code" style="${style}border-bottom:3px solid ${card.textColor};padding-bottom:8px;">${code}</span>`;
    case "pill":
      return `<span class="mg-code" style="${style}background:${withAlphaSuffix(card.textColor, "20")};padding:12px 32px;border-radius:9999px;">${code}</span>`;
    case "mono":
      return `<span class="mg-code" style="${style}">${code}</span>`;
    case "box":
    default:
      return `<span class="mg-code" style="${style}">${code}</span>`;
  }
}

function otpCardStyle(card: {
  background: string;
  border: string;
  borderRadius: number;
  shadow: string;
}): string {
  return `display:inline-block;background:${card.background};border:1px solid ${card.border};border-radius:${card.borderRadius}px;box-shadow:${card.shadow};padding:20px 32px;margin:0 auto;`;
}

/** Safe inline style for the page background, by mode (RE-AUDIT hardened). */
function backgroundStyle(bg: ThemeConfig["background"] | undefined): string {
  const type = bg?.type === "gradient" || bg?.type === "image" ? bg.type : "solid";
  switch (type) {
    case "gradient": {
      if (typeof bg?.value === "string") {
        const v = bg.value.trim();
        if (v.length > 0 && v.length <= 500 && CSS_EXPRESSION_RE.test(v)) return `background:${v};`;
      }
      return `background-color:${DEFAULT_COLOR};`;
    }
    case "image": {
      const url = safeImageUrl(bg?.value);
      // ONLY http(s)/data:image URLs reach url('…'); quotes/backslashes/control
      // characters are stripped by safeImageUrl, and the attribute-level
      // escaping below keeps the surrounding style attribute intact.
      return url
        ? `background-image:url('${escapeHtml(url)}');background-size:cover;background-position:center;`
        : `background-color:${DEFAULT_COLOR};`;
    }
    case "solid":
    default:
      return `background-color:${cssColor(bg?.value, DEFAULT_COLOR)};`;
  }
}

/** Safe dark-mode `background:` value for the .mg-bg CSS rules. */
function safeDarkBackgroundCss(
  value: unknown,
  type: "solid" | "gradient" | "image",
): string {
  if (type === "image") {
    const url = safeImageUrl(value);
    return url ? `url('${escapeHtml(url)}')` : "#0f172a";
  }
  if (type === "gradient") {
    if (typeof value === "string") {
      const v = value.trim();
      if (v.length > 0 && v.length <= 500 && CSS_EXPRESSION_RE.test(v)) return v;
    }
    return "#0f172a";
  }
  return cssColor(value, "#0f172a");
}

function formatExpiry(date: Date, lang: Language): string {
  try {
    const locale = lang === "fa" ? "fa-IR" : lang === "ar" ? "ar-SA" : lang === "tr" ? "tr-TR" : lang === "de" ? "de-DE" : "en-US";
    return date.toLocaleString(locale);
  } catch {
    return date.toUTCString();
  }
}

/** Generate a plain-text version of the email (multipart/alternative). */
export function renderThemeText(config: ThemeConfig, opts: RenderOptions): string {
  const lang = opts.language ?? "en";
  const t = TRANSLATIONS[lang];
  return [
    safeText(config.footer?.companyName, 200),
    "",
    t.title,
    "",
    `${t.codeLabel}: ${opts.code}`,
    "",
    `${t.expiresIn}.`,
    "",
    t.ignoreText,
    "",
    `${t.footerText} ${opts.email}`,
  ].join("\n");
}
