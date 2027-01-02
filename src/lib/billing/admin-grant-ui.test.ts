import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

/**
 * RE-AUDIT HIGH (purchase UI / admin grant UI): the pricing page truthfully
 * discloses "Paid plan activation is currently handled manually" — but
 * before this fix there was NO operator surface for that manual activation
 * (the grant API existed; the UI did not) and the dashboard's upgrade toasts
 * were dead ends with no path to /pricing. These structural tests pin the
 * wiring:
 *
 *   - the admin dashboard carries the Plan Management panel wired to the
 *     REAL endpoints (lookup + grant, no fake checkout anywhere);
 *   - the grant panel requires a reason (the H16 audit-trail contract);
 *   - the branding upgrade banner links to /pricing (the truthful upgrade
 *     path is visible where the paywall bites).
 */

describe("admin plan-grant surface (RE-AUDIT HIGH)", () => {
  const page = readFileSync("src/app/admin/page.tsx", "utf-8");

  it("the admin dashboard wires the plan panel to the REAL endpoints", () => {
    expect(page).toContain("Plan Management");
    // Lookup: the bounded identity+plan endpoint.
    expect(page).toContain("/api/admin/users?email=");
    // Grant: the H16 real plan-change endpoint (audit trail, FOR UPDATE).
    expect(page).toContain("/api/admin/users/${planUser.id}/plan");
    // Interval selector is disabled when revoking to FREE (FREE clears the
    // expiry — no interval is meaningful).
    expect(page).toMatch(/disabled=\{grantPlan === "FREE"\}/);
  });

  it("the grant panel enforces a non-empty reason (audit trail)", () => {
    // The Apply button stays disabled without a reason, and the fallback
    // reason is an explicit manual-activation label (never an empty string).
    expect(page).toMatch(/disabled=\{grantBusy \|\| !grantReason\.trim\(\)\}/);
    expect(page).toContain("manual activation (admin dashboard)");
  });

  it("no fake checkout: the panel never references payment endpoints", () => {
    expect(page).not.toContain("/api/payments/");
  });

  it("the branding upgrade banner links to /pricing (no dead-end paywall)", () => {
    const branding = readFileSync("src/app/dashboard/branding/page.tsx", "utf-8");
    expect(branding).toContain('href="/pricing"');
  });

  it("the pricing page still truthfully discloses manual activation (both locales)", () => {
    const en = readFileSync("src/i18n/en.ts", "utf-8");
    const fa = readFileSync("src/i18n/fa.ts", "utf-8");
    expect(en).toContain("manualActivation");
    expect(fa).toContain("manualActivation");
  });
});
