/**
 * STRICT-RECHECK ITEM 16 — docs/guide truthfulness.
 *
 * The public API docs previously presented ONLY the three OTP endpoints as
 * the entire API, while the v1 surface is a full resource API. These tests
 * pin the corrected contract:
 *   - every real v1 route in the codebase appears in the public API docs;
 *   - the false "Three endpoints" presentation claim is gone;
 *   - templates are explicitly documented dashboard-only (there is no
 *     /api/v1/templates route and the docs say so);
 *   - the changelog reflects the documentation change;
 *   - the AI prompt helper does not describe the API as three endpoints.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { resolve, join } from "path";

const DOCS = readFileSync("src/app/docs/DocsContent.tsx", "utf-8");

/** Collect every real v1 route path from src/app/api/v1. */
function collectV1Routes(): string[] {
  const root = resolve(__dirname, "../../../src/app/api/v1");
  const routes: string[] = [];
  function walk(dir: string, prefix: string) {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full, `${prefix}/${entry}`);
      } else if (entry === "route.ts") {
        routes.push(prefix);
      }
    }
  }
  walk(root, "");
  return routes.sort();
}

/** Map a route directory to the documented path form: /api/v1[/a/{param}/...]. */
function documentedForm(route: string): string {
  const segments = route
    .split("/")
    .filter(Boolean)
    .map((s) => (s.startsWith("[") && s.endsWith("]") ? `{${s.slice(1, -1)}}` : s));
  return `/api/v1/${segments.join("/")}`;
}

describe("docs truth — the public API reference documents the REAL surface (strict recheck item 16)", () => {
  const routes = collectV1Routes();

  it("found the real v1 routes (sanity: > 20 routes)", () => {
    expect(routes.length).toBeGreaterThan(20);
  });

  it("every real v1 route appears in the public API reference", () => {
    const missing: string[] = [];
    for (const route of routes) {
      const doc = documentedForm(route);
      if (!DOCS.includes(doc)) missing.push(doc);
    }
    expect(missing).toEqual([]);
  });

  it("the docs no longer present the API as only three endpoints", () => {
    expect(DOCS).not.toContain("Three endpoints, one purpose");
    expect(DOCS).not.toMatch(/three endpoints\s*[,.]?\s*one purpose/i);
  });

  it("templates are explicitly documented DASHBOARD-ONLY (no public templates endpoint exists)", () => {
    expect(DOCS).toMatch(/Dashboard-only/i);
    expect(DOCS).toMatch(/no public templates endpoint/i);
    // And there really is no templates v1 route (the doc claim matches code).
    expect(routes.some((r) => r.includes("templates"))).toBe(false);
  });

  it("the changelog documents the corrected API reference", () => {
    expect(DOCS).toContain("v1.3");
    expect(DOCS).toContain("COMPLETE v1 REST surface");
  });

  it("the AI prompt helper describes the full surface, not three endpoints", () => {
    const promptSection = DOCS.split('id="ai-prompt"')[1]?.split('id="authentication"')[0] ?? "";
    expect(promptSection).not.toMatch(/three endpoints/i);
    expect(promptSection).not.toMatch(/only (three|3) endpoints/i);
  });

  it("messages/send documents the Idempotency-Key requirement", () => {
    const messagesRow = DOCS.match(/POST[^`]*\/api\/v1\/messages\/send[^<]*/)?.[0] ?? "";
    expect(messagesRow).toMatch(/Idempotency-Key/i);
  });
});

describe("docs truth — guide matches the real broadcast UI (strict recheck item 16)", () => {
  it("the broadcasts page really offers group targeting (guide claim is true)", () => {
    const page = readFileSync(
      resolve(__dirname, "../../../src/app/dashboard/broadcasts/page.tsx"),
      "utf-8",
    );
    expect(page).toContain("targetGroupId");
    expect(page).toContain("Specific group");
    // And the API the page calls accepts it.
    const api = readFileSync(
      resolve(__dirname, "../../../src/app/api/dashboard/broadcasts/route.ts"),
      "utf-8",
    );
    expect(api).toContain("targetGroupId");
  });

  it("the groups list route referenced by the sidebar exists (guide nav claim is true)", () => {
    const page = readFileSync(
      resolve(__dirname, "../../../src/app/dashboard/groups/page.tsx"),
      "utf-8",
    );
    expect(page).toContain("/api/dashboard/groups");
    expect(page).toMatch(/search/i);
    expect(page).toMatch(/pagination/i);
    expect(page).toMatch(/createGroupTitle|addGroup/);
  });
});
