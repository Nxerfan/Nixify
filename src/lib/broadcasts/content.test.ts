/**
 * Marketing footer contract tests (postal address + unsubscribe).
 *
 * Pins the CAN-SPAM postal-address footer behavior:
 *   - MARKETING_POSTAL_ADDRESS set → the line appears in broadcast HTML/text
 *     footers and in the marketing-automation system footer (HTML-escaped).
 *   - unset → footer omits the postal line (send still works — safe fallback),
 *     and a single structured warning is logged per process.
 *
 * Pure unit tests — no DB, no network. Runs in the "Code Quality" CI job.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  getMarketingPostalAddress,
  ensureUnsubscribeFooter,
  ensureTextUnsubscribeFooter,
  appendMarketingSystemFooter,
  appendMarketingSystemTextFooter,
  renderBroadcastContent,
} from "@/lib/broadcasts/content";

describe("marketing postal address footer", () => {
  const ORIGINAL = process.env.MARKETING_POSTAL_ADDRESS;

  beforeEach(() => {
    vi.restoreAllMocks();
    delete process.env.MARKETING_POSTAL_ADDRESS;
  });

  afterEach(() => {
    if (ORIGINAL === undefined) {
      delete process.env.MARKETING_POSTAL_ADDRESS;
    } else {
      process.env.MARKETING_POSTAL_ADDRESS = ORIGINAL;
    }
  });

  describe("getMarketingPostalAddress", () => {
    it("returns null when unset", () => {
      expect(getMarketingPostalAddress()).toBeNull();
    });

    it("returns null for empty/whitespace values", () => {
      process.env.MARKETING_POSTAL_ADDRESS = "   ";
      expect(getMarketingPostalAddress()).toBeNull();
    });

    it("returns the trimmed address when set", () => {
      process.env.MARKETING_POSTAL_ADDRESS = "  123 Main St, Springfield  ";
      expect(getMarketingPostalAddress()).toBe("123 Main St, Springfield");
    });
  });

  describe("broadcast HTML system footer", () => {
    it("includes the postal line when configured", () => {
      process.env.MARKETING_POSTAL_ADDRESS = "123 Main St, Springfield";
      const html = ensureUnsubscribeFooter("<p>Hello</p>");
      expect(html).toContain("Our mailing address: 123 Main St, Springfield");
      expect(html).toContain("{{unsubscribe_url}}");
      expect(html).toContain('data-unsubscribe="system"');
    });

    it("omits the postal line when unset (safe fallback)", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const html = ensureUnsubscribeFooter("<p>Hello</p>");
      expect(html).not.toContain("mailing address");
      expect(html).toContain("{{unsubscribe_url}}");
      // The compliance warning fired exactly once for the process.
      expect(warn).toHaveBeenCalledTimes(1);
      // Second call does not re-warn (once per process).
      ensureUnsubscribeFooter("<p>Again</p>");
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("HTML-escapes the operator-provided address", () => {
      process.env.MARKETING_POSTAL_ADDRESS = '<script>alert("x")</script> & Co';
      const html = ensureUnsubscribeFooter("<p>Hello</p>");
      expect(html).not.toContain("<script>");
      expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; Co");
    });

    it("strips author unsubscribe markers and re-appends the system footer", () => {
      process.env.MARKETING_POSTAL_ADDRESS = "1 Test Way";
      const html = ensureUnsubscribeFooter(
        '<div data-unsubscribe="author"><a href="#">fake</a></div><p>Body</p>',
      );
      expect(html).not.toContain('data-unsubscribe="author"');
      expect(html).not.toContain("fake");
      expect(html).toContain('data-unsubscribe="system"');
      expect(html).toContain("1 Test Way");
    });
  });

  describe("broadcast text system footer", () => {
    it("includes the postal line when configured", () => {
      process.env.MARKETING_POSTAL_ADDRESS = "123 Main St, Springfield";
      const text = ensureTextUnsubscribeFooter("Hello");
      expect(text).toContain("Our mailing address: 123 Main St, Springfield");
      expect(text).toContain("Unsubscribe: {{unsubscribe_url}}");
    });

    it("omits the postal line when unset", () => {
      const text = ensureTextUnsubscribeFooter("Hello");
      expect(text).not.toContain("mailing address");
      expect(text).toContain("Unsubscribe: {{unsubscribe_url}}");
    });
  });

  describe("marketing automation footer (appendMarketingSystemFooter)", () => {
    it("appends postal + unsubscribe link when both available", () => {
      process.env.MARKETING_POSTAL_ADDRESS = "123 Main St, Springfield";
      const html = appendMarketingSystemFooter("<p>Welcome!</p>", {
        unsubscribeUrl: "https://app.example.com/unsubscribe?token=abc",
      });
      expect(html).toContain("Our mailing address: 123 Main St, Springfield");
      expect(html).toContain('href="https://app.example.com/unsubscribe?token=abc"');
      expect(html).toContain(">Unsubscribe</a>");
    });

    it("appends before </body> when present", () => {
      process.env.MARKETING_POSTAL_ADDRESS = "1 Way";
      const html = appendMarketingSystemFooter(
        "<html><body><p>Hi</p></body></html>",
        { unsubscribeUrl: null },
      );
      expect(html.indexOf("1 Way")).toBeLessThan(html.lastIndexOf("</body>"));
      expect(html).toContain("Our mailing address: 1 Way");
    });

    it("returns html unchanged when no postal address and no unsubscribe URL", () => {
      const html = "<p>Plain</p>";
      expect(appendMarketingSystemFooter(html, {})).toBe(html);
    });

    it("works with postal-only (unsubscribe URL build failed fallback)", () => {
      process.env.MARKETING_POSTAL_ADDRESS = "2 Test Ave";
      const html = appendMarketingSystemFooter("<p>Hi</p>", {
        unsubscribeUrl: null,
      });
      expect(html).toContain("2 Test Ave");
      expect(html).not.toContain("Unsubscribe");
    });

    it("escapes an unsafe unsubscribe URL", () => {
      delete process.env.MARKETING_POSTAL_ADDRESS;
      const html = appendMarketingSystemFooter("<p>Hi</p>", {
        unsubscribeUrl: 'https://x.example/a" onclick="evil()',
      });
      expect(html).not.toContain('onclick="evil');
      expect(html).toContain("&quot; onclick=&quot;evil()");
    });

    it("text counterpart includes postal + unsubscribe lines", () => {
      process.env.MARKETING_POSTAL_ADDRESS = "3 Test Rd";
      const text = appendMarketingSystemTextFooter("Welcome", {
        unsubscribeUrl: "https://app.example.com/unsubscribe?token=t",
      });
      expect(text).toContain("Our mailing address: 3 Test Rd");
      expect(text).toContain("Unsubscribe: https://app.example.com/unsubscribe?token=t");
    });

    it("text counterpart returns unchanged when nothing to append", () => {
      expect(appendMarketingSystemTextFooter("Welcome", {})).toBe("Welcome");
    });
  });

  describe("renderBroadcastContent end-to-end with postal address", () => {
    it("renders the postal line into the final per-recipient content", () => {
      process.env.MARKETING_POSTAL_ADDRESS = "999 Render Way";
      const result = renderBroadcastContent({
        subject: "Hello",
        htmlContent: "<p>Hi {{contact_name}}</p>",
        textContent: "Hi {{contact_name}}",
        contactId: 1,
        contactEmail: "contact@example.com",
        contactName: "Sara",
        unsubscribeUrl: "https://app.example.com/unsubscribe?token=tok",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("render failed");
      expect(result.html).toContain("999 Render Way");
      expect(result.html).toContain("https://app.example.com/unsubscribe?token=tok");
      expect(result.text).toContain("999 Render Way");
    });
  });
});
