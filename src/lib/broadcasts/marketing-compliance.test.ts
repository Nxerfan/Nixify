/**
 * STRICT-RECHECK ITEM 19 — marketing compliance is FAIL-CLOSED.
 *
 * Previously marketing mail (broadcasts + marketing-class automation sends)
 * was sent WITHOUT the physical postal address when
 * MARKETING_POSTAL_ADDRESS was unset (fail-open). Now every marketing send
 * path refuses with a clear error.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "fs";
import {
  getMarketingPostalAddress,
  assertMarketingPostalAddress,
  MarketingPostalAddressMissingError,
} from "@/lib/broadcasts/content";

describe("marketing postal address — fail-closed (strict recheck item 19)", () => {
  const KEY = "MARKETING_POSTAL_ADDRESS";
  const BACKUP = process.env[KEY];

  beforeEach(() => {
    delete process.env[KEY];
  });

  afterEach(() => {
    if (BACKUP === undefined) delete process.env[KEY];
    else process.env[KEY] = BACKUP;
  });

  it("unset → assertMarketingPostalAddress THROWS (marketing mail is refused, never sent without the footer)", () => {
    expect(() => assertMarketingPostalAddress()).toThrow(MarketingPostalAddressMissingError);
    expect(() => assertMarketingPostalAddress()).toThrow(/MARKETING_POSTAL_ADDRESS/);
  });

  it("whitespace-only → still refused", () => {
    process.env[KEY] = "   ";
    expect(() => assertMarketingPostalAddress()).toThrow(MarketingPostalAddressMissingError);
  });

  it("configured → passes and returns the trimmed address", () => {
    process.env[KEY] = "  123 Vali-e-Asr St, Tehran, Iran  ";
    expect(assertMarketingPostalAddress()).toBeUndefined();
    expect(getMarketingPostalAddress()).toBe("123 Vali-e-Asr St, Tehran, Iran");
  });

  it("the broadcast LAUNCH path refuses when unset (structural)", () => {
    const src = readFileSync("src/lib/broadcasts/service.ts", "utf-8");
    expect(src).toContain("assertMarketingPostalAddress();");
  });

  it("the messaging marketing path refuses when unset (structural)", () => {
    const src = readFileSync("src/lib/messaging/service.ts", "utf-8");
    // The marketing footer section (6.5) — bounded by its section headers so
    // the split cannot be confused by the earlier `mailClass === "marketing"`
    // suppression/cross-tenant checks.
    const footerSection = src.split("---- 6.5 Marketing footer")[1]?.split("---- 7")[0] ?? "";
    expect(footerSection).not.toBe("");
    expect(footerSection).toContain('if (mailClass === "marketing") {');
    expect(footerSection).toContain("assertMarketingPostalAddress();");
  });
});

describe("automation marketing mail carries RFC 8058 headers (strict recheck item 19)", () => {
  it("the messaging provider.send call includes List-Unsubscribe headers for marketing class", () => {
    const src = readFileSync("src/lib/messaging/service.ts", "utf-8");
    expect(src).toContain('"List-Unsubscribe-Post": "List-Unsubscribe=One-Click"');
    expect(src).toContain("buildListUnsubscribeHeader(req.marketingUnsubscribeToken)");
  });

  it("the automation processor passes the one-click token (REQUIRED — no token, no send)", () => {
    const src = readFileSync("src/lib/automation/processor.ts", "utf-8");
    expect(src).toContain("marketingUnsubscribeToken,");
    // The token mint failure now FAILS the job instead of sending without a
    // working unsubscribe mechanism.
    expect(src).toMatch(/unsubscribe_url_build_failed[\s\S]{0,400}failJob/);
  });
});
