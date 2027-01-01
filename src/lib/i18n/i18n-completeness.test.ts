/**
 * i18n completeness checks — the CI gate for hardcoded user-facing English.
 *
 * Two always-on gates (no DB; runs in `bun run test` AND the Localization
 * Integration job):
 *
 * 1. DICTIONARY PARITY — the real en ↔ fa dictionaries must have identical
 *    leaf-key sets, and fa values must actually be translated (identical
 *    en/fa prose values fail unless explicitly allowlisted as a proper noun).
 *
 * 2. HARDCODED-PROSE SCANNER — the widget components, the analytics pages and
 *    the branding page (the areas that historically shipped hardcoded English)
 *    must contain NO user-facing English prose outside the dictionaries.
 *    New hardcoded strings in those areas FAIL CI instead of silently shipping.
 *
 *    Detection: JSX text nodes and label/title/placeholder/description/name/
 *    aria-label string-literal props containing English prose (2+ lowercase
 *    words). Dynamic `{...}` expressions are exempt (they flow through t()).
 *    Proper nouns and technical tokens (ALL-CAPS, URLs, code, px values) are
 *    exempt by the same heuristic the audit used.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";
import { en } from "@/i18n/en";
import { fa } from "@/i18n/fa";

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Flatten a nested dictionary into dotted-key → value leaves.
 * STRICT-RECHECK ITEM 26 — arrays flatten with index keys (key.0, key.1, …)
 * and non-string leaves (numbers/booleans) are stringified. The old flatten
 * silently DROPPED arrays: an array leaf could drift out of parity
 * (or disappear from one dictionary entirely) invisibly.
 */
function flatten(obj: unknown, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => Object.assign(out, flatten(v, prefix ? `${prefix}.${i}` : String(i))));
    return out;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object") {
      Object.assign(out, flatten(v, key));
    } else if (v !== undefined && v !== null) {
      out[key] = String(v);
    }
  }
  return out;
}

/**
 * STRICT-RECHECK ITEM 26 — extract {placeholders} from a dictionary value.
 * A placeholder present in en but missing in fa (or vice versa) breaks
 * interpolation SILENTLY at runtime (the translated string renders without
 * the variable). Both directions are asserted in the parity suite below.
 */
function placeholdersOf(value: string): string[] {
  return Array.from(value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)).map((m) => m[1]).sort();
}

// ─── 1. Dictionary parity ─────────────────────────────────────────────────

describe("i18n completeness — en/fa dictionary parity", () => {
  const enFlat = flatten(en as unknown as Record<string, unknown>);
  const faFlat = flatten(fa as unknown as Record<string, unknown>);
  const enKeys = Object.keys(enFlat);
  const faKeys = Object.keys(faFlat);

  it("every en key exists in fa and vice versa (no drift)", () => {
    const onlyEn = enKeys.filter((k) => !(k in faFlat));
    const onlyFa = faKeys.filter((k) => !(k in enFlat));
    expect(onlyEn).toEqual([]);
    expect(onlyFa).toEqual([]);
  });

  /**
   * Keys whose en and fa values are LEGITIMATELY identical (proper nouns /
   * technical tokens that are not translated in Persian either).
   * Each entry must have a justification in the map value.
   */
  const IDENTICAL_VALUE_ALLOWLIST: Record<string, string> = {
    "dashboard.brandingExtras.inboxClients.outlook": "Product name",
    "dashboard.brandingExtras.inboxClients.appleMail": "Product name",
    "dashboard.deliveries.source_otp": "Technical term",
    "dashboard.widgets.usageChart.otpCount": "Template around {count}",
    "dashboard.widgets.usageChart.otpCountPlural": "Template around {count}",
    "dashboard.widgets.quickActions.readTheDocs": "Reviewed translation choice (fa reads as transliteration)",
  };

  it("no fa value is a copy of the English prose (untranslated string)", () => {
    const untranslated: string[] = [];
    for (const key of enKeys) {
      if (!(key in faFlat)) continue;
      const enVal = enFlat[key];
      const faVal = faFlat[key];
      if (enVal !== faVal) continue;
      if (key in IDENTICAL_VALUE_ALLOWLIST) continue;
      // Identical values are only suspicious when they are English PROSE
      // (2+ lowercase words) — single tokens like "API" match legitimately.
      if (/[a-z]+ [a-z]+/.test(enVal)) {
        untranslated.push(`${key} = "${enVal.slice(0, 50)}"`);
      }
    }
    expect(untranslated).toEqual([]);
  });

  it("the extraction actually covers the widget/analytics/branding areas", () => {
    // Guards against the dictionaries being renamed/moved silently.
    for (const section of [
      "dashboard.widgets.stats.otpSentToday",
      "dashboard.widgets.statusBar.systemHealthy",
      "dashboard.widgets.quickActions.title",
      "dashboard.widgets.recentActivity.title",
      "dashboard.widgets.tips.tip1",
      "dashboard.widgets.usageChart.title",
      "dashboard.analyticsPage.proFeatures.trends",
      "dashboard.analyticsDashboard.title",
      "dashboard.brandingExtras.languages.fa",
      "dashboard.brandingExtras.toasts.previewLimited",
    ]) {
      expect(enFlat[section]).toBeTruthy();
      expect(faFlat[section]).toBeTruthy();
    }
  });
});

// ─── 2. Hardcoded-prose scanner (STRICT-RECHECK ITEM 26 — v2) ─────────────

/** Directories whose user-facing copy must come from the dictionaries. */
const SCANNED_DIRS = [
  "src/app/dashboard/components",
  "src/app/dashboard/analytics",
  "src/app/admin/analytics",
  "src/app/dashboard/branding",
];

const TEXT_NODE = />([^<>{}\n]{3,})</g;
const STRING_PROPS = /\b(?:label|title|placeholder|description|name|aria-label)="([^"{}]+)"/g;
// STRICT-RECHECK ITEM 26 — the v1 scanner only caught JSX text and JSX string
// ATTRIBUTES. Toast calls and object-literal props (chart configs, alert
// objects, dialog descriptors) drifted freely. Both are scanned now:
const TOAST_CALL =
  /\btoast(?:\.(?:success|error|info|warning|loading|promise))?\(\s*["'`]([^"'`{}]+)["'`]/g;
const OBJ_PROPS =
  /\b(?:title|description|label|placeholder|aria-label)\s*:\s*["']([^"'{}]+)["']/g;

/**
 * Documented, line-anchored exemptions. Each entry MUST cite the dictionary
 * key that overrides the fallback at render time (or why the literal is not
 * user-facing copy). Keep this list SHORT — it is reviewed in CI failures.
 */
const ALLOWED_VIOLATIONS: ReadonlyArray<{
  file: string;
  contains: string;
  reason: string;
}> = [
  {
    file: "src/app/dashboard/branding/page.tsx",
    contains: "Verify your email",
    reason:
      "DEFAULT_CONFIG SSR-safe fallback; the component overrides at render with tr(\"dashboard.brandingExtras.defaults.headerTitle\") — see the localized-defaults useState initializer.",
  },
  {
    file: "src/app/dashboard/branding/page.tsx",
    contains: "Use the code below to complete verification",
    reason:
      "DEFAULT_CONFIG SSR-safe fallback; overridden at render with tr(\"dashboard.brandingExtras.defaults.headerSubtitle\").",
  },
];

/** English prose heuristic: two or more space-separated words with lowercase letters. */
function isEnglishProse(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 3) return false;
  if (!/[a-z]+ [a-z]+/.test(trimmed)) return false;
  // All-caps/proper-token strings (API KEY, SMTP, OTP Codes…) are exempt —
  // same heuristic family the audit used; real sentences always match.
  if (/^[A-Z0-9@:/_.\-+×…()|⌘,\s]+$/.test(trimmed)) return false;
  return true;
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (/\.(tsx|ts)$/.test(entry) && !/\.(test|spec)\./.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Scan one file's source for hardcoded English prose across ALL pattern
 * classes. Exported so the sensitivity tests below can prove each pattern is
 * actually detected (a scanner that matches nothing would pass forever).
 */
export function scanSourceForProse(relFile: string, src: string): string[] {
  const found: string[] = [];
  const check = (kind: string, m: RegExpMatchArray) => {
    if (!isEnglishProse(m[1])) return;
    const line = src.slice(0, m.index ?? 0).split("\n").length;
    const hit = `${relFile}:${line}: ${kind} "${m[1].trim().slice(0, 60)}"`;
    const exempt = ALLOWED_VIOLATIONS.some(
      (a) => relFile.endsWith(a.file) && a.contains === m[1].trim(),
    );
    if (!exempt) found.push(hit);
  };
  for (const m of src.matchAll(TEXT_NODE)) check("JSX text", m);
  for (const m of src.matchAll(STRING_PROPS)) check("string prop", m);
  for (const m of src.matchAll(TOAST_CALL)) check("toast literal", m);
  for (const m of src.matchAll(OBJ_PROPS)) check("object prop", m);
  return found;
}

describe("i18n completeness — no hardcoded English prose in widgets/analytics/branding", () => {
  const violations: string[] = [];

  beforeAllScan();

  function beforeAllScan() {
    for (const dir of SCANNED_DIRS) {
      for (const file of listTsFiles(dir)) {
        const src = readFileSync(file, "utf-8");
        violations.push(...scanSourceForProse(relative(process.cwd(), file), src));
      }
    }
  }

  it("no user-facing English prose outside the dictionaries (new strings fail CI)", () => {
    expect(violations).toEqual([]);
  });

  it("the scanner actually scans (sanity: finds the files it guards)", () => {
    let fileCount = 0;
    for (const dir of SCANNED_DIRS) fileCount += listTsFiles(dir).length;
    expect(fileCount).toBeGreaterThan(10);
  });

  // ─── STRICT-RECHECK ITEM 26 — sensitivity: prove EVERY pattern is caught ───

  it("sensitivity: JSX text node violations are detected", () => {
    expect(scanSourceForProse("fixture.tsx", '<p>Please enter your name below</p>')).toHaveLength(1);
  });

  it("sensitivity: JSX string-attribute violations are detected", () => {
    expect(scanSourceForProse("fixture.tsx", '<Input label="Your full name here" />')).toHaveLength(1);
  });

  it("sensitivity: toast(...) call literals are detected (the v1 gap)", () => {
    expect(scanSourceForProse("fixture.tsx", 'toast.error("Could not save your changes")')).toHaveLength(1);
    expect(scanSourceForProse("fixture.tsx", 'toast("Settings saved successfully")')).toHaveLength(1);
  });

  it("sensitivity: object-literal title/description/label props are detected (the v1 gap)", () => {
    expect(scanSourceForProse("fixture.tsx", 'const cfg = { title: "Monthly usage overview" };')).toHaveLength(1);
    expect(scanSourceForProse("fixture.tsx", 'alert({ description: "Something went wrong here" })')).toHaveLength(1);
  });

  it("sensitivity: dictionary calls and non-prose strings are NOT flagged", () => {
    expect(scanSourceForProse("fixture.tsx", 'const a = tr("dashboard.title.main")')).toHaveLength(0);
    expect(scanSourceForProse("fixture.tsx", '<span>API KEY</span>')).toHaveLength(0);
    expect(scanSourceForProse("fixture.tsx", '<span>OTP</span>')).toHaveLength(0);
    expect(scanSourceForProse("fixture.tsx", 'const url = "https://nixify.ir"')).toHaveLength(0);
  });

  it("sensitivity: the documented SSR-fallback exemptions apply ONLY to their exact literal", () => {
    // The exact fallback literal is exempt in branding/page.tsx…
    expect(
      scanSourceForProse(
        "src/app/dashboard/branding/page.tsx",
        'const x = { title: "Verify your email" }',
      ),
    ).toHaveLength(0);
    // …but a DIFFERENT prose literal in the same file is NOT exempt.
    expect(
      scanSourceForProse(
        "src/app/dashboard/branding/page.tsx",
        'const x = { title: "Enter your company name now" }',
      ),
    ).toHaveLength(1);
  });
});

// ─── 3. STRICT-RECHECK ITEM 26 — placeholder + deep-value parity ──────────

describe("i18n completeness — placeholder and deep-value parity (en ⇄ fa)", () => {
  const enFlat = flatten(en as unknown as Record<string, unknown>);
  const faFlat = flatten(fa as unknown as Record<string, unknown>);

  it("every {placeholder} in an en value exists in the fa value and vice versa", () => {
    const problems: string[] = [];
    for (const [key, enValue] of Object.entries(enFlat)) {
      const faValue = faFlat[key];
      if (faValue === undefined) continue; // key parity is asserted elsewhere
      const enP = placeholdersOf(enValue).join(",");
      const faP = placeholdersOf(faValue).join(",");
      if (enP !== faP) {
        problems.push(`${key}: en {${enP}} vs fa {${faP}}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("array-valued dictionary leaves have identical lengths in both dictionaries (deep parity)", () => {
    // The flatten indexes arrays (key.0, key.1, …) — find every array parent
    // and compare lengths; a drift that drops or adds an entry breaks parity.
    const enArrays = new Map<string, number>();
    for (const key of Object.keys(enFlat)) {
      const m = key.match(/^(.*)\.(\d+)$/);
      if (m) enArrays.set(m[1], Math.max(enArrays.get(m[1]) ?? 0, Number(m[2]) + 1));
    }
    const problems: string[] = [];
    for (const [parent, len] of enArrays) {
      let faLen = 0;
      for (let i = 0; ; i++) {
        if (faFlat[`${parent}.${i}`] === undefined) break;
        faLen = i + 1;
      }
      if (faLen !== len) problems.push(`${parent}: en has ${len} entries, fa has ${faLen}`);
    }
    expect(problems).toEqual([]);
  });
});
