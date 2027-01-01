/**
 * Code snippet generator tests.
 *
 * Pins the Idempotency-Key support added for the playground's messages/send
 * flow: when an idempotency key is provided, EVERY language snippet includes
 * the header; when omitted, snippets are byte-identical to the previous
 * contract (no stray header).
 */
import { describe, it, expect } from "vitest";
import {
  generateSnippet,
  MASKED_API_KEY_PLACEHOLDER,
} from "@/lib/dx/code-snippets";

const BASE_INPUT = {
  method: "POST",
  path: "/api/v1/messages/send",
  apiKey: "mg_live_testkey",
  body: { to: "user@example.com", template_slug: "welcome", variables: { name: "Alice" } },
} as const;

const LANGUAGES = ["curl", "javascript", "typescript", "python", "php", "go", "java", "csharp"] as const;

describe("generateSnippet — Idempotency-Key support", () => {
  for (const language of LANGUAGES) {
    it(`${language}: includes the Idempotency-Key header when provided`, () => {
      const snippet = generateSnippet({
        ...BASE_INPUT,
        language,
        idempotencyKey: "my-unique-key-123",
      });
      expect(snippet).toContain("my-unique-key-123");
      expect(snippet.toLowerCase()).toContain("idempotency-key");
    });

    it(`${language}: omits the header when no key provided (unchanged contract)`, () => {
      const snippet = generateSnippet({ ...BASE_INPUT, language });
      expect(snippet.toLowerCase()).not.toContain("idempotency-key");
    });
  }

  it("curl snippet carries Authorization, Idempotency-Key, and Content-Type in the right order", () => {
    const snippet = generateSnippet({
      ...BASE_INPUT,
      language: "curl",
      idempotencyKey: "key-abc",
    });
    const authIdx = snippet.indexOf("Authorization: Bearer");
    const idemIdx = snippet.indexOf("Idempotency-Key: key-abc");
    const jsonIdx = snippet.indexOf("Content-Type: application/json");
    expect(authIdx).toBeGreaterThan(-1);
    expect(idemIdx).toBeGreaterThan(authIdx);
    expect(jsonIdx).toBeGreaterThan(idemIdx);
  });

  it("authorization + body are still present for every language", () => {
    for (const language of LANGUAGES) {
      const snippet = generateSnippet({ ...BASE_INPUT, language, idempotencyKey: "k" });
      expect(snippet).toContain("mg_live_testkey");
      expect(snippet).toContain("welcome");
    }
  });
});

// ─── deep-audit M-DUI-8 — displayed snippets never contain the real key ────

describe("generateSnippet — maskKey (deep-audit M-DUI-8)", () => {
  it("with maskKey, the DISPLAYED snippet never contains the real key (even when apiKey is provided) — in every language", () => {
    for (const language of LANGUAGES) {
      const masked = generateSnippet({ ...BASE_INPUT, language, maskKey: true });
      expect(masked, language).not.toContain("mg_live_testkey");
      expect(masked, language).toContain(MASKED_API_KEY_PLACEHOLDER);
      expect(masked, language).toContain("Bearer " + MASKED_API_KEY_PLACEHOLDER);
    }
  });

  it("with maskKey and NO apiKey, the default template key stays (nothing to leak)", () => {
    const { apiKey: _omit, ...noKey } = BASE_INPUT;
    const masked = generateSnippet({ ...noKey, language: "curl", maskKey: true });
    expect(masked).toContain("mg_live_xxxxxxxxxxxxxxxxxxxxxxxx");
    expect(masked).not.toContain(MASKED_API_KEY_PLACEHOLDER);
  });

  it("without maskKey, the real key is still embedded (unchanged contract for non-display uses)", () => {
    const snippet = generateSnippet({ ...BASE_INPUT, language: "curl" });
    expect(snippet).toContain("mg_live_testkey");
  });

  it("the masked placeholder is substitutable back into the real key (clipboard flow)", () => {
    const masked = generateSnippet({ ...BASE_INPUT, language: "javascript", maskKey: true });
    const clipboard = masked.replaceAll(MASKED_API_KEY_PLACEHOLDER, "mg_live_testkey");
    // The clipboard text is the runnable snippet with the REAL key.
    expect(clipboard).toContain("Bearer mg_live_testkey");
    expect(clipboard).not.toContain(MASKED_API_KEY_PLACEHOLDER);
  });

  it("maskKey keeps the Idempotency-Key header intact (masking is key-only)", () => {
    const masked = generateSnippet({
      ...BASE_INPUT,
      language: "curl",
      maskKey: true,
      idempotencyKey: "idem-42",
    });
    expect(masked).toContain("Idempotency-Key: idem-42");
    expect(masked).not.toContain("mg_live_testkey");
  });
});
