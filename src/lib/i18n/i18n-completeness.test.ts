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

/** Flatten a nested dictionary into dotted-key → value leaves. */
function flatten(obj: Record<string, unknown>, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      Object.assign(out, flatten(v as Record<string, unknown>, key));
    } else if (typeof v === "string") {
      out[key] = v;
    }
  }
  return out;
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

// ─── 2. Hardcoded-prose scanner ───────────────────────────────────────────

/** Directories whose user-facing copy must come from the dictionaries. */
const SCANNED_DIRS = [
  "src/app/dashboard/components",
  "src/app/dashboard/analytics",
  "src/app/admin/analytics",
  "src/app/dashboard/branding",
];

const TEXT_NODE = />([^<>{}\n]{3,})</g;
const STRING_PROPS = /\b(?:label|title|placeholder|description|name|aria-label)="([^"{}]+)"/g;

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

describe("i18n completeness — no hardcoded English prose in widgets/analytics/branding", () => {
  const violations: string[] = [];

  beforeAllScan();

  function beforeAllScan() {
    for (const dir of SCANNED_DIRS) {
      for (const file of listTsFiles(dir)) {
        const src = readFileSync(file, "utf-8");
        for (const m of src.matchAll(TEXT_NODE)) {
          if (isEnglishProse(m[1])) {
            violations.push(
              `${relative(process.cwd(), file)}: JSX text "${m[1].trim().slice(0, 60)}"`,
            );
          }
        }
        for (const m of src.matchAll(STRING_PROPS)) {
          if (isEnglishProse(m[1])) {
            violations.push(
              `${relative(process.cwd(), file)}: string prop "${m[1].trim().slice(0, 60)}"`,
            );
          }
        }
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
});
