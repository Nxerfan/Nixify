/**
 * Strict theme-config schema — unit tests (no DB).
 *
 * RE-AUDIT (theme cluster): the ThemeConfig contract was TS-only and the
 * save/preview routes accepted ANY JSON. These tests pin the runtime
 * contract: strict (unknown keys rejected at every object level), bounded
 * values, http(s)-only URLs, and a BOUNDED parse error (no raw zod dump).
 */
import { describe, it, expect } from "vitest";
import {
  parseThemeConfig,
  ThemeConfigInvalidError,
  configHasBrandingValues,
} from "./schema";
import { TEMPLATES } from "./templates";

const clone = (v: unknown) => structuredClone(v);

describe("parseThemeConfig — accepts valid configs", () => {
  it("accepts EVERY system template config (wire-format regression guard)", () => {
    for (const template of TEMPLATES) {
      const parsed = parseThemeConfig(clone(template.config));
      expect(parsed).toBeDefined();
      expect(parsed.header?.alignment).toBe(template.config.header.alignment);
      expect(parsed.otpCard?.style).toBe(template.config.otpCard.style);
    }
  });

  it("accepts an empty config (deep-partial friendly)", () => {
    expect(parseThemeConfig({})).toEqual({});
  });

  it("accepts partial overrides (gate probe shape)", () => {
    const parsed = parseThemeConfig({ branding: { primaryColor: "#112233" } });
    expect(parsed.branding?.primaryColor).toBe("#112233");
  });

  it("accepts the theme editor wire format (content + branding + components)", () => {
    const parsed = parseThemeConfig({
      content: { title: "Verify", footerText: "Footer" },
      branding: { appName: "Acme", website: "https://acme.example" },
      components: ["header", "otp-box", "footer"],
    });
    expect(parsed.content?.title).toBe("Verify");
    expect(parsed.branding?.appName).toBe("Acme");
    expect(parsed.components).toEqual(["header", "otp-box", "footer"]);
  });
});

describe("parseThemeConfig — rejects unknown keys at every object level", () => {
  it("rejects an unknown top-level key", () => {
    expect(() =>
      parseThemeConfig({ evilTopLevel: '"><script>alert(1)</script>' }),
    ).toThrow(ThemeConfigInvalidError);
  });

  it("rejects an unknown nested key", () => {
    expect(() =>
      parseThemeConfig({
        header: { backgroundColor: "#059669", injected: "x" },
      }),
    ).toThrow(ThemeConfigInvalidError);
  });

  it("rejects an unknown key inside socialLinks", () => {
    expect(() =>
      parseThemeConfig({
        footer: { socialLinks: { twitter: "https://x.example", mastodon: "y" } },
      }),
    ).toThrow(ThemeConfigInvalidError);
  });

  it("rejects non-object configs", () => {
    expect(() => parseThemeConfig(null)).toThrow(ThemeConfigInvalidError);
    expect(() => parseThemeConfig("theme")).toThrow(ThemeConfigInvalidError);
    expect(() => parseThemeConfig(42)).toThrow(ThemeConfigInvalidError);
  });
});

describe("parseThemeConfig — URL scheme allowlist", () => {
  it("rejects a javascript: footer.website", () => {
    expect(() =>
      parseThemeConfig({ footer: { website: "javascript:alert(1)" } }),
    ).toThrow(ThemeConfigInvalidError);
  });

  it("rejects a data: footer.website and branding.logoUrl", () => {
    expect(() =>
      parseThemeConfig({ footer: { website: "data:text/html;base64,PHNjcmlwdD4=" } }),
    ).toThrow(ThemeConfigInvalidError);
    expect(() =>
      parseThemeConfig({ branding: { logoUrl: "data:text/html;base64,PHNjcmlwdD4=" } }),
    ).toThrow(ThemeConfigInvalidError);
  });

  it("rejects a background image value that is not http(s)/data:image", () => {
    expect(() =>
      parseThemeConfig({ background: { type: "image", value: "javascript:alert(1)" } }),
    ).toThrow(ThemeConfigInvalidError);
  });

  it("accepts http(s) URLs and data:image background values", () => {
    expect(
      parseThemeConfig({ footer: { website: "https://example.com" } }).footer?.website,
    ).toBe("https://example.com");
    expect(
      parseThemeConfig({
        background: { type: "image", value: "data:image/png;base64,iVBORw0KGgo=" },
      }).background?.value,
    ).toBe("data:image/png;base64,iVBORw0KGgo=");
  });
});

describe("parseThemeConfig — color pattern enforcement", () => {
  it("rejects markup/CSS injected into a color field", () => {
    expect(() =>
      parseThemeConfig({ header: { backgroundColor: '#fff"><img src=x onerror=alert(1)>' } }),
    ).toThrow(ThemeConfigInvalidError);
    expect(() =>
      parseThemeConfig({ otpCard: { textColor: "red; behavior:url(evil)" } }),
    ).toThrow(ThemeConfigInvalidError);
  });

  it("accepts hex-3/6/8, rgb(a) and hsl(a) literals, and transparent", () => {
    const parsed = parseThemeConfig({
      header: { backgroundColor: "#059669", textColor: "#ffffffff" },
      otpCard: { background: "rgb(255, 255, 255)", textColor: "hsl(152, 66%, 41%)" },
      footer: { textColor: "transparent" },
    });
    expect(parsed.header?.backgroundColor).toBe("#059669");
    expect(parsed.otpCard?.background).toBe("rgb(255, 255, 255)");
    expect(parsed.footer?.textColor).toBe("transparent");
  });

  it("rejects malformed hex (wrong length)", () => {
    expect(() => parseThemeConfig({ header: { backgroundColor: "#12345" } })).toThrow(
      ThemeConfigInvalidError,
    );
  });
});

describe("parseThemeConfig — bounded values", () => {
  it("rejects oversized free text (header/footer/branding)", () => {
    expect(() =>
      parseThemeConfig({ header: { title: "a".repeat(201) } }),
    ).toThrow(ThemeConfigInvalidError);
    expect(() =>
      parseThemeConfig({ footer: { companyName: "a".repeat(201) } }),
    ).toThrow(ThemeConfigInvalidError);
    expect(() =>
      parseThemeConfig({ branding: { appName: "a".repeat(61) } }),
    ).toThrow(ThemeConfigInvalidError);
  });

  it("rejects oversized background values (>500)", () => {
    expect(() =>
      parseThemeConfig({ background: { value: "a".repeat(501) } }),
    ).toThrow(ThemeConfigInvalidError);
  });

  it("rejects oversized/illegal fontFamily and out-of-range numerics", () => {
    expect(() =>
      parseThemeConfig({ typography: { fontFamily: "a".repeat(81) } }),
    ).toThrow(ThemeConfigInvalidError);
    expect(() => parseThemeConfig({ typography: { fontSize: 9 } })).toThrow(ThemeConfigInvalidError);
    expect(() => parseThemeConfig({ typography: { fontSize: 25 } })).toThrow(ThemeConfigInvalidError);
    expect(() => parseThemeConfig({ typography: { lineHeight: 2.3 } })).toThrow(ThemeConfigInvalidError);
    expect(() => parseThemeConfig({ typography: { fontWeight: 350 } })).toThrow(ThemeConfigInvalidError);
    expect(() => parseThemeConfig({ otpCard: { borderRadius: 41 } })).toThrow(ThemeConfigInvalidError);
    expect(() => parseThemeConfig({ otpCard: { fontSize: 65 } })).toThrow(ThemeConfigInvalidError);
    expect(() => parseThemeConfig({ otpCard: { shadow: "0 0 0 url(evil)" } })).toThrow(
      ThemeConfigInvalidError,
    );
    // Template-typical values stay valid.
    expect(
      parseThemeConfig({
        typography: { fontWeight: 500, fontSize: 15, lineHeight: 1.6 },
        otpCard: { fontSize: 32, letterSpacing: 8, borderRadius: 12, shadow: "0 1px 3px rgba(0,0,0,0.1)" },
      }),
    ).toBeDefined();
  });
});

describe("parseThemeConfig — bounded error contract", () => {
  it("throws ThemeConfigInvalidError with at most 3 issue paths and no raw zod dump", () => {
    let caught: unknown;
    try {
      parseThemeConfig({
        unknownKey: "x",
        footer: { website: "javascript:alert(1)" },
        header: { title: 5 },
        typography: { fontSize: 999 },
        otpCard: { borderRadius: 999 },
        background: { value: 9 },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ThemeConfigInvalidError);
    const err = caught as ThemeConfigInvalidError;
    expect(err.issues.length).toBe(3);
    // Bounded message: short, path-only, no raw zod error dump.
    expect(err.message).toMatch(/^Invalid theme config: /);
    expect(err.message.length).toBeLessThan(300);
    expect(err.message).not.toMatch(/expected|received|invalid_type|zod/i);
  });

  it("uses '(root)' when the failure is at the top level", () => {
    try {
      parseThemeConfig(null);
      expect.unreachable("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(ThemeConfigInvalidError);
      expect((e as ThemeConfigInvalidError).message).toContain("(root)");
    }
  });
});

describe("configHasBrandingValues — presence-based plan gate input", () => {
  it("is false for empty / content-only configs", () => {
    expect(configHasBrandingValues({})).toBe(false);
    expect(configHasBrandingValues({ content: { title: "Verify" } })).toBe(false);
    expect(configHasBrandingValues(null)).toBe(false);
  });

  it("is true for branding values anywhere in the config (even previously-stored ones)", () => {
    expect(configHasBrandingValues({ branding: { primaryColor: "#112233" } })).toBe(true);
    expect(configHasBrandingValues({ footer: { companyName: "Acme" } })).toBe(true);
    expect(configHasBrandingValues({ header: { backgroundColor: "#059669" } })).toBe(true);
    expect(configHasBrandingValues({ typography: { fontSize: 15 } })).toBe(true);
    expect(configHasBrandingValues({ otpCard: { border: "#e2e8f0" } })).toBe(true);
    expect(configHasBrandingValues({ background: { value: "#f8fafc" } })).toBe(true);
    expect(configHasBrandingValues({ primaryColor: "#059669" })).toBe(true);
  });

  it("ignores empty strings (cleared fields carry no branding)", () => {
    expect(configHasBrandingValues({ footer: { companyName: "" } })).toBe(false);
    expect(configHasBrandingValues({ branding: { appName: "" } })).toBe(false);
  });

  // RE-AUDIT FIX (plan-gate coverage): the predicate previously omitted the
  // fields below, so a FREE user could restyle them without tripping the
  // BRANDING_VISUAL gate. Each case sets ONLY the field under test (others
  // absent) — every assertion below FAILS on the pre-fix predicate (returned
  // false), which is the fail-old property for this regression block.
  describe("newly covered branding fields (each alone must gate)", () => {
    const singleFieldCases: Array<{ path: string; config: Record<string, unknown> }> = [
      { path: "header.title", config: { header: { title: "Verify your account" } } },
      { path: "header.subtitle", config: { header: { subtitle: "Welcome aboard" } } },
      { path: "header.alignment", config: { header: { alignment: "center" } } },
      { path: "header.logoPosition", config: { header: { logoPosition: "right" } } },
      { path: "footer.copyright", config: { footer: { copyright: "© 2025 Acme" } } },
      { path: "footer.socialLinks.twitter", config: { footer: { socialLinks: { twitter: "acme" } } } },
      { path: "footer.socialLinks.github", config: { footer: { socialLinks: { github: "acme" } } } },
      { path: "footer.socialLinks.linkedin", config: { footer: { socialLinks: { linkedin: "acme" } } } },
      { path: "otpCard.font", config: { otpCard: { font: "Inter, sans-serif" } } },
      { path: "otpCard.shadow", config: { otpCard: { shadow: "0 1px 3px rgba(0,0,0,0.1)" } } },
      { path: "otpCard.style", config: { otpCard: { style: "pill" } } },
      { path: "otpCard.fontSize", config: { otpCard: { fontSize: 32 } } },
      { path: "otpCard.letterSpacing", config: { otpCard: { letterSpacing: 8 } } },
      { path: "otpCard.borderRadius", config: { otpCard: { borderRadius: 12 } } },
    ];

    for (const { path, config } of singleFieldCases) {
      it(`detects a config with ONLY ${path} set`, () => {
        expect(configHasBrandingValues(config)).toBe(true);
      });
    }

    it("keeps non-branding structural fields excluded (existing semantics)", () => {
      expect(configHasBrandingValues({ content: { title: "Verify" } })).toBe(false);
      expect(configHasBrandingValues({ components: ["header", "footer"] })).toBe(false);
    });

    it("is PRESENCE-based (consistent with existing code): a value equal to a template default still counts", () => {
      // Existing semantics: any non-empty/non-null value gates, regardless of
      // whether it differs from the stored config (the old diff-based gate
      // failed open for re-saves — see the function docstring).
      expect(configHasBrandingValues({ header: { alignment: "center" } })).toBe(true);
      expect(configHasBrandingValues({ otpCard: { fontSize: 28 } })).toBe(true);
    });

    it("empty socialLinks subfields carry no branding (empty-string semantics)", () => {
      expect(configHasBrandingValues({ footer: { socialLinks: { twitter: "" } } })).toBe(false);
      expect(configHasBrandingValues({ footer: { socialLinks: {} } })).toBe(false);
    });
  });
});
