/**
 * Renderer sanitization — unit tests (no DB).
 *
 * RE-AUDIT (theme cluster): the renderer interpolated raw config strings into
 * style attributes, the dark-mode CSS block, url('…') values and hrefs. These
 * tests feed a config carrying the audit's exact payloads DIRECTLY into
 * renderThemeHtml (bypassing the schema — defense in depth: even an
 * unvalidated config must not inject) and assert the payloads do not survive.
 */
import { describe, it, expect } from "vitest";
import { renderThemeHtml, cssColor, escapeHtml } from "./renderer";
import { getTemplate, type ThemeConfig } from "./templates";

const opts = {
  code: "123456",
  email: "user@example.com",
  expiresAt: new Date("2026-01-01T00:00:00Z"),
  language: "en" as const,
  mode: "auto" as const,
};

const base = structuredClone(getTemplate("minimal")!.config) as ThemeConfig;

/** A config that carries every audit payload — NOT schema-valid (by design:
 *  this exercises the renderer's own hardening, not the schema). */
const malicious: ThemeConfig = {
  ...base,
  header: {
    ...base.header,
    // Attribute breakout payload in a color field → cssColor must replace it.
    backgroundColor: '#fff"><img src=x onerror=alert(1)>',
    textColor: "#ffffff; behavior:url(evil)",
  },
  typography: {
    ...base.typography,
    // Style-block breakout payload in fontFamily → must be replaced.
    fontFamily: "x}</style><script>alert(1)</script>",
  },
  footer: {
    ...base.footer,
    // javascript: scheme → must not render as a link (nor as text).
    website: "javascript:alert(1)",
    // Single-quote breakout attempt in a text field.
    companyName: "Acme' onmouseover='alert(1)",
    supportEmail: "not-an-email",
  },
  background: {
    type: "image",
    // javascript: url() breakout attempt.
    value: "javascript:alert(1)",
    darkValue: "#0a0a0a",
  },
  otpCard: {
    ...base.otpCard,
    textColor: "#059669; behavior:url(evil)",
    shadow: "none; behavior:url(evil)",
    font: "x}</style><script>alert(1)</script>",
  },
};

describe("renderThemeHtml — XSS payload neutralization", () => {
  const html = renderThemeHtml(malicious, opts);

  it("never emits the color-field payloads (attribute + CSS injection)", () => {
    expect(html).not.toContain("onerror=alert(1)");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("behavior:url(evil)");
  });

  it("never emits the fontFamily payloads (</style>/<script> breakout)", () => {
    expect(html).not.toContain("<script>");
    // The payload's </style> escape sequence is absent — the document's own
    // legitimate closing tag is "</style>\n</head>" (payload-free).
    expect(html).not.toContain("x}</style>");
    expect(html).not.toContain("x}");
    // Safe fallback stack is present instead.
    expect(html).toContain("system-ui, sans-serif");
  });

  it("renders no link (and no echoed URL) for a javascript: website", () => {
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain("mailto:");
    expect(html).not.toContain("javascript:alert(1)");
    // The supportEmail was invalid too — no mailto link either.
    expect(html).not.toContain("<a ");
  });

  it("never embeds a javascript: URL into a CSS url('…') background", () => {
    expect(html).not.toContain("url('javascript:");
    expect(html).not.toContain("url(\"javascript:");
    // Invalid image URL degrades to the safe solid color.
    expect(html).toContain("background-color:#f8fafc");
    expect(html).not.toContain("background-image:url(");
  });

  it("neutralizes the shadow payload (token/pattern allowlist → 'none')", () => {
    expect(html).not.toContain("box-shadow:none; behavior:url(evil)");
    expect(html).toContain("box-shadow:none;");
  });
});

describe("renderThemeHtml — single-quote breakout", () => {
  it("escapes ' in text fields so it cannot break out of a quoted attribute", () => {
    const html = renderThemeHtml(
      {
        ...base,
        footer: { ...base.footer, companyName: `x' onmouseover='alert(1)` },
      },
      opts,
    );
    // Raw breakout sequence is absent…
    expect(html).not.toContain(`onmouseover='alert(1)`);
    // …and the quote is entity-escaped.
    expect(html).toContain("&#39;");
  });

  it("rejects (not strips-then-renders) quote-bearing image URLs, so url('…') breakout is impossible", () => {
    const html = renderThemeHtml(
      {
        ...base,
        background: {
          type: "image",
          value: `https://img.example/a.png' onerror='alert(1)`,
          darkValue: "#0a0a0a",
        },
      },
      opts,
    );
    // The quote-bearing URL fails the strict image-URL allowlist entirely —
    // no url() is emitted at all and the safe solid color is used instead.
    expect(html).not.toContain(`' onerror='`);
    expect(html).not.toContain("background-image:url(");
    expect(html).toContain("background-color:#f8fafc");
  });

  it("emits url('…') only for allowlisted http(s)/data:image values", () => {
    const html = renderThemeHtml(
      {
        ...base,
        background: {
          type: "image",
          value: "https://img.example/background.png",
          darkValue: "#0a0a0a",
        },
      },
      opts,
    );
    expect(html).toContain("background-image:url('https://img.example/background.png');");
  });
});

describe("renderThemeHtml — valid configs still render theme markup", () => {
  it("renders the system template unchanged (dark-mode class, code, links)", () => {
    const html = renderThemeHtml(base, opts);
    expect(html).toContain("dark-mode");
    expect(html).toContain("123456");
    expect(html).toContain('href="https://nixify.ir"');
    expect(html).toContain("mailto:support@nixify.ir");
    expect(html).not.toContain("background-image:none");
    expect(html).toContain('lang="en"');
  });
});

describe("cssColor / escapeHtml — unit contract", () => {
  it("cssColor passes valid colors and falls back otherwise", () => {
    expect(cssColor("#059669")).toBe("#059669");
    expect(cssColor("rgb(1, 2, 3)")).toBe("rgb(1, 2, 3)");
    expect(cssColor('"><img src=x onerror=alert(1)>')).toBe("#f8fafc");
    expect(cssColor(undefined, "#abc")).toBe("#abc");
  });

  it("escapeHtml escapes &, <, >, \", and '", () => {
    expect(escapeHtml(`a&b<c>d"e'f`)).toBe("a&amp;b&lt;c&gt;d&quot;e&#39;f");
  });
});
