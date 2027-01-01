/**
 * deep-audit M-DUI-8 — API playground safety contract (source-scan):
 *
 *   (a) the DISPLAYED snippet is generated with maskKey: true — the real
 *       API key never renders in the UI; the copy-to-clipboard handler is
 *       the ONLY place the real key is substituted back in;
 *   (b) every REAL request (the send button) is preceded by a confirmation
 *       dialog with a localized message about consuming plan quota — no
 *       request without confirmation;
 *   (c) no physical-direction residue: text-right → text-end, right-2 →
 *       end-2 (logical classes, correct in RTL).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const page = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "page.tsx"),
  "utf-8",
);

describe("API playground — displayed snippet never contains the real key (M-DUI-8a)", () => {
  it("the displayed snippet is generated with maskKey: true", () => {
    expect(page).toContain("maskKey: true");
  });

  it("only the clipboard path substitutes the real key back in", () => {
    expect(page).toContain("MASKED_API_KEY_PLACEHOLDER");
    expect(page).toMatch(/snippet\.replaceAll\(MASKED_API_KEY_PLACEHOLDER,\s*apiKey\)/);
  });

  it("the confirmation key exists in BOTH dictionaries", () => {
    const en = readFileSync(resolve(process.cwd(), "src/i18n/en.ts"), "utf-8");
    const fa = readFileSync(resolve(process.cwd(), "src/i18n/fa.ts"), "utf-8");
    expect(en).toContain("confirmRealRequest:");
    expect(fa).toContain("confirmRealRequest:");
  });
});

describe("API playground — no REAL request without confirmation (M-DUI-8b)", () => {
  it("sendRequest opens a localized confirm() before any fetch", () => {
    // The confirm gate is at the top of sendRequest, before the fetch call.
    const confirmIdx = page.indexOf('window.confirm(t("dashboard.playground.confirmRealRequest"))');
    const sendFnIdx = page.indexOf("async function sendRequest()");
    const fetchIdx = page.indexOf("const res = await fetch(endpoint.path");
    expect(sendFnIdx).toBeGreaterThanOrEqual(0);
    expect(confirmIdx).toBeGreaterThan(sendFnIdx);
    expect(fetchIdx).toBeGreaterThan(confirmIdx);
  });

  it("the confirm message states the request is REAL and consumes plan quota (localized)", () => {
    const en = readFileSync(resolve(process.cwd(), "src/i18n/en.ts"), "utf-8");
    expect(en).toContain("This will perform a REAL API request and consume your plan quota. Continue?");
  });
});

describe("API playground — logical (RTL-safe) classes only (M-DUI-8c)", () => {
  it("uses text-end / end-2 — no physical text-right / right-2 residue", () => {
    expect(page).toContain("text-end");
    expect(page).toContain("end-2");
    expect(page).not.toMatch(/text-right/);
    expect(page).not.toMatch(/bright-2|bright-3/);
    expect(page).not.toMatch(/\bright-2\b/);
  });
});
