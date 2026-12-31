/**
 * Code snippet generator tests.
 *
 * Pins the Idempotency-Key support added for the playground's messages/send
 * flow: when an idempotency key is provided, EVERY language snippet includes
 * the header; when omitted, snippets are byte-identical to the previous
 * contract (no stray header).
 */
import { describe, it, expect } from "vitest";
import { generateSnippet } from "@/lib/dx/code-snippets";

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
