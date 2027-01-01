/**
 * deep-audit M-DUI-6 — source-scan contract for the group detail page.
 *
 *   (a) the member-add flow accepts an EMAIL (POSTs {email}, validates an
 *       email shape) — the raw numeric contact-ID input is gone;
 *   (b) the remove-member aria-label is localized via t() (the old
 *       hardcoded English `Remove ${m.contact_email}` template is gone).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const pagePath = resolve(dirname(fileURLToPath(import.meta.url)), "page.tsx");
const src = readFileSync(pagePath, "utf-8");

const en = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../../../i18n/en.ts"), "utf-8");
const fa = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../../../i18n/fa.ts"), "utf-8");

describe("group detail page — email member-add + localized aria-label (deep-audit M-DUI-6)", () => {
  it("POSTs {email} to the members API (email contract)", () => {
    expect(src).toContain("JSON.stringify({ email })");
    expect(src).toContain("EMAIL_RE");
    expect(src).not.toContain("JSON.stringify({ contactId })");
  });

  it("the add-member input is an email input (no numeric contact-ID input)", () => {
    expect(src).toContain('type="email"');
    expect(src).not.toContain('inputMode="numeric"');
    expect(src).not.toContain('placeholder="e.g. 42"');
  });

  it("the remove-member aria-label is localized via t() with the member's email", () => {
    expect(src).toContain('aria-label={t("dashboard.groups.removeMemberAria")');
    expect(src).toContain('.replace("{email}", m.contact_email)');
    // The old hardcoded English template literal is gone.
    expect(src).not.toContain("Remove ${");
    expect(src).not.toMatch(/aria-label=\{`Remove/);
  });

  it("the aria-label key exists in BOTH dictionaries with the {email} placeholder", () => {
    expect(en).toContain('removeMemberAria: "Remove {email}"');
    expect(fa).toContain('removeMemberAria: "حذف {email}"');
  });

  it("the invalid-input toast uses the localized email key (old contact-ID key gone)", () => {
    expect(src).toContain('t("dashboard.toasts.enterValidEmail")');
    expect(src).not.toContain("enterValidContactId");
  });
});
