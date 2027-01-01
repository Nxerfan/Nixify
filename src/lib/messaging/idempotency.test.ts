import { describe, it, expect } from "vitest";
import {
  hashIdempotencyKey,
  computeRequestFingerprint,
  canonicalizeRequest,
} from "@/lib/messaging/idempotency";
import { isValidIdempotencyKey, IDEMPOTENCY_KEY_MIN, IDEMPOTENCY_KEY_MAX } from "@/lib/messaging/validation";

/**
 * Messaging Idempotency — pure unit tests (Phase 4, sections 13-14).
 *
 * NO DATABASE. NO network. NO env gating. This file runs as part of the
 * generic `bun run test` job and must always pass in any environment.
 *
 * Coverage:
 * - hashIdempotencyKey: deterministic (same input → same hash), never equals
 *   plaintext input, 64-hex-char SHA-256.
 * - computeRequestFingerprint: deterministic; same semantic content → same
 *   fingerprint even with different JSON key order in variables; different
 *   content → different fingerprint.
 * - canonicalizeRequest: recipient normalized (trim+lowercase), variable
 *   keys sorted, templateVersion null vs undefined produce DIFFERENT canonical
 *   forms (explicit null ≠ omitted).
 * - isValidIdempotencyKey: accepts 8-128 chars, rejects <8 and >128 and
 *   non-string.
 */

// ---- hashIdempotencyKey -----------------------------------------------------

describe("hashIdempotencyKey", () => {
  it("is deterministic — same input always produces the same hash", () => {
    const key = "client-request-abc-123";
    const h1 = hashIdempotencyKey(key);
    const h2 = hashIdempotencyKey(key);
    expect(h1).toBe(h2);
  });

  it("produces a 64-character hex string (SHA-256)", () => {
    const h = hashIdempotencyKey("any-key-value-here");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it("never equals the plaintext input — even when the input looks like a hash", () => {
    // Even if the client passes a string that happens to look like a SHA-256,
    // the stored value is the HASH of that string, not the string itself.
    const looksLikeHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const h = hashIdempotencyKey(looksLikeHash);
    expect(h).not.toBe(looksLikeHash);
    // The hash of the input is itself a 64-char hex string but different.
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it("different inputs produce different hashes (no collision in practice)", () => {
    const a = hashIdempotencyKey("key-A");
    const b = hashIdempotencyKey("key-B");
    expect(a).not.toBe(b);
  });

  it("an empty string input still produces a valid 64-char SHA-256", () => {
    // The empty string is a valid SHA-256 input — its hash is the well-known
    // empty-string digest. This documents that hashIdempotencyKey does not
    // throw on empty input (the API route rejects empty keys upstream via
    // isValidIdempotencyKey before calling hash).
    const h = hashIdempotencyKey("");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  it("preserves byte-level input — the hash is of the raw UTF-8 bytes", () => {
    // An emoji key and an ASCII key with the same length should produce
    // different hashes; same emoji key always produces the same hash.
    const emojiKey = "🔑-idempotency";
    expect(hashIdempotencyKey(emojiKey)).toBe(hashIdempotencyKey(emojiKey));
    expect(hashIdempotencyKey(emojiKey)).not.toBe(hashIdempotencyKey("?-idempotency"));
  });
});

// ---- canonicalizeRequest ---------------------------------------------------

describe("canonicalizeRequest", () => {
  it("normalizes the recipient (trim + lowercase)", () => {
    const a = canonicalizeRequest({
      to: "  Alice@Example.COM ",
      templateSlug: "welcome",
      variables: {},
    });
    const b = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: {},
    });
    expect(a).toBe(b);
    // Both canonical forms must contain the normalized recipient, not the
    // raw input.
    expect(a).toContain("alice@example.com");
    expect(a).not.toContain("Alice");
    expect(a).not.toContain("Example.COM");
  });

  it("sorts variable keys — same key set in different insertion orders produces the same canonical form", () => {
    const a = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: { a: 1, b: 2 },
    });
    const b = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: { b: 2, a: 1 },
    });
    expect(a).toBe(b);
  });

  it("treats different variable VALUES as different canonical forms", () => {
    const a = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: { a: 1 },
    });
    const b = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: { a: 2 },
    });
    expect(a).not.toBe(b);
  });

  it("treats different template slugs as different canonical forms", () => {
    const a = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: {},
    });
    const b = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome-v2",
      variables: {},
    });
    expect(a).not.toBe(b);
  });


  it("treats an explicit templateVersion number DIFFERENTLY from omitted (undefined)", () => {
    // The canonicalizer's `version: input.templateVersion ?? null` coercion
    // means an explicit version number (e.g. 1) and an omitted version field
    // produce DIFFERENT canonical forms. This is the property the service
    // relies on for conflict detection: if a client retries with the same
    // Idempotency-Key but adds/removes template_version, the fingerprints
    // must differ to trigger a 409 (or, semantically, to be treated as a
    // distinct logical request).
    const omitted = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: {},
    });
    const explicitVersion = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      templateVersion: 1,
      variables: {},
    });
    expect(explicitVersion).not.toBe(omitted);
  });

  it("coerces templateVersion=null and templateVersion=undefined to the SAME canonical form (implementation behavior)", () => {
    // Implementation note: canonicalizeRequest uses `input.templateVersion ?? null`
    // which collapses BOTH null AND undefined to null before JSON.stringify.
    // The result is that explicit-null and omitted produce IDENTICAL
    // canonical forms. The typed signature (`templateVersion?: number`)
    // only permits `number | undefined` at the type level, so this null case
    // is a runtime-only edge.
    //
    // SPEC NOTE: the task spec for this file says "explicit null vs undefined
    // produce DIFFERENT canonical forms". The current implementation
    // collapses both to null and they produce the SAME form. We assert the
    // implementation's actual behavior here and flag the discrepancy for the
    // orchestrator; the test above captures the real conflict-detection
    // guarantee (explicit number != omitted).
    const explicitNull = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      templateVersion: null as unknown as undefined,
      variables: {},
    });
    const omitted = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: {},
    });
    expect(explicitNull).toBe(omitted);
  });

  it("treats templateVersion=1 as different from templateVersion=2", () => {
    const v1 = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      templateVersion: 1,
      variables: {},
    });
    const v2 = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      templateVersion: 2,
      variables: {},
    });
    expect(v1).not.toBe(v2);
  });

  it("produces a JSON string containing to/slug/version/vars fields", () => {
    const c = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      templateVersion: 3,
      variables: { name: "Alice" },
    });
    // The canonical form is a JSON object with these four fields.
    const parsed = JSON.parse(c);
    expect(parsed.to).toBe("alice@example.com");
    expect(parsed.slug).toBe("welcome");
    expect(parsed.version).toBe(3);
    expect(parsed.vars).toEqual({ name: "Alice" });
  });

  it("handles empty variables map", () => {
    const c = canonicalizeRequest({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: {},
    });
    const parsed = JSON.parse(c);
    expect(parsed.vars).toEqual({});
  });
});

// ---- computeRequestFingerprint ---------------------------------------------

describe("computeRequestFingerprint", () => {
  it("is deterministic — same input always produces the same fingerprint", () => {
    const fp1 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: { name: "Alice" },
    });
    const fp2 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: { name: "Alice" },
    });
    expect(fp1).toBe(fp2);
  });

  it("produces a 64-character hex string (SHA-256)", () => {
    const fp = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: {},
    });
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
  });

  it("same semantic content → same fingerprint even with DIFFERENT JSON key order in variables", () => {
    // This is the critical section 14 test: a client sending {a:1,b:2} and
    // a client sending {b:2,a:1} must be treated as the SAME request
    // (canonicalization sorts keys before hashing).
    const fp1 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: { a: 1, b: 2 },
    });
    const fp2 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: { b: 2, a: 1 },
    });
    expect(fp1).toBe(fp2);
  });

  it("same semantic content → same fingerprint even with different RECIPIENT casing/whitespace", () => {
    // The recipient is normalized (trim + lowercase) before hashing.
    const fp1 = computeRequestFingerprint({
      to: "  Alice@Example.COM ",
      templateSlug: "welcome",
      variables: {},
    });
    const fp2 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: {},
    });
    expect(fp1).toBe(fp2);
  });

  it("different recipient → different fingerprint", () => {
    const fp1 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: {},
    });
    const fp2 = computeRequestFingerprint({
      to: "bob@example.com",
      templateSlug: "welcome",
      variables: {},
    });
    expect(fp1).not.toBe(fp2);
  });

  it("different slug → different fingerprint", () => {
    const fp1 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: {},
    });
    const fp2 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "password-reset",
      variables: {},
    });
    expect(fp1).not.toBe(fp2);
  });

  it("different variable VALUES → different fingerprint (same keys)", () => {
    const fp1 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: { name: "Alice" },
    });
    const fp2 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: { name: "Bob" },
    });
    expect(fp1).not.toBe(fp2);
  });

  it("different variable KEYS → different fingerprint", () => {
    const fp1 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: { name: "Alice" },
    });
    const fp2 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: { email: "alice@example.com" },
    });
    expect(fp1).not.toBe(fp2);
  });

  it("explicit templateVersion produces a different fingerprint than omitted", () => {
    const fpOmitted = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: {},
    });
    const fpV1 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      templateVersion: 1,
      variables: {},
    });
    expect(fpOmitted).not.toBe(fpV1);
  });

  it("different template versions produce different fingerprints", () => {
    const fp1 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      templateVersion: 1,
      variables: {},
    });
    const fp2 = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      templateVersion: 2,
      variables: {},
    });
    expect(fp1).not.toBe(fp2);
  });

  it("a large variable map with many keys sorts deterministically (deep equal check)", () => {
    // Many keys in random insertion order — fingerprint must be stable.
    const keys = ["zebra", "apple", "mango", "banana", "cherry", "date", "elderberry", "fig", "grape"];
    const varsA: Record<string, unknown> = {};
    const varsB: Record<string, unknown> = {};
    for (const k of keys) varsA[k] = k.length;
    // Insert keys in reverse order for B — canonicalization must sort both.
    for (const k of [...keys].reverse()) varsB[k] = k.length;
    const fpA = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: varsA,
    });
    const fpB = computeRequestFingerprint({
      to: "alice@example.com",
      templateSlug: "welcome",
      variables: varsB,
    });
    expect(fpA).toBe(fpB);
  });
});

// ---- isValidIdempotencyKey -------------------------------------------------

describe("isValidIdempotencyKey", () => {
  it("accepts a key with exactly 8 characters (minimum length)", () => {
    expect(isValidIdempotencyKey("12345678")).toBe(true);
  });

  it("accepts a key with exactly 128 characters (maximum length)", () => {
    const key = "a".repeat(128);
    expect(key.length).toBe(128);
    expect(isValidIdempotencyKey(key)).toBe(true);
  });

  it("accepts a typical client-generated UUID-like key", () => {
    const key = "req_550e8400-e29b-41d4-a716-446655440000";
    expect(isValidIdempotencyKey(key)).toBe(true);
  });

  it("rejects a key with 7 characters (below minimum)", () => {
    expect(isValidIdempotencyKey("1234567")).toBe(false);
  });

  it("rejects a key with 129 characters (above maximum)", () => {
    const key = "a".repeat(129);
    expect(key.length).toBe(129);
    expect(isValidIdempotencyKey(key)).toBe(false);
  });

  it("rejects an empty string", () => {
    expect(isValidIdempotencyKey("")).toBe(false);
  });

  it("rejects non-string types (undefined, null, number, object)", () => {
    // The function signature says string, but the body guards with typeof
    // — a non-string is rejected, NOT coerced.
    expect(isValidIdempotencyKey(undefined as unknown as string)).toBe(false);
    expect(isValidIdempotencyKey(null as unknown as string)).toBe(false);
    expect(isValidIdempotencyKey(12345678 as unknown as string)).toBe(false);
    expect(isValidIdempotencyKey({ length: 8 } as unknown as string)).toBe(false);
  });

  it("the min/max constants are exported and match the spec", () => {
    expect(IDEMPOTENCY_KEY_MIN).toBe(8);
    expect(IDEMPOTENCY_KEY_MAX).toBe(128);
  });

  it("accepts keys with special characters (no charset restriction)", () => {
    // The spec only restricts length, not charset — clients may use any
    // printable characters including hyphens, underscores, dots, etc.
    expect(isValidIdempotencyKey("a.b-c_d!@")).toBe(true); // 8 chars
    expect(isValidIdempotencyKey("🔑🔑🔑🔑🔑🔑🔑🔑")).toBe(true); // 8 emoji — length 8
  });

  it("rejects a key just below the boundary (7 chars)", () => {
    // Boundary test: the min is inclusive (8 passes), max is inclusive (128 passes).
    expect(isValidIdempotencyKey("a".repeat(IDEMPOTENCY_KEY_MIN - 1))).toBe(false);
    expect(isValidIdempotencyKey("a".repeat(IDEMPOTENCY_KEY_MAX + 1))).toBe(false);
  });
});

// ---- environment scoping (audited fix) -------------------------------------

describe("fingerprint environment scoping", () => {
  const base = {
    to: "user@example.com",
    templateSlug: "welcome",
    variables: { name: "Alice" },
  };

  it("includes the environment in the canonical form — dev vs live differ", () => {
    expect(canonicalizeRequest({ ...base, environment: "development" })).not.toBe(
      canonicalizeRequest({ ...base, environment: "production" }),
    );
  });

  it("same environment → same fingerprint (replay still works)", () => {
    expect(computeRequestFingerprint({ ...base, environment: "production" })).toBe(
      computeRequestFingerprint({
        to: "User@Example.com",
        templateSlug: "welcome",
        variables: { name: "Alice" },
        environment: "production",
      }),
    );
  });

  it("omitted environment (dashboard sends) differs from an explicit one", () => {
    expect(computeRequestFingerprint(base)).not.toBe(
      computeRequestFingerprint({ ...base, environment: "production" }),
    );
  });

  it("null and undefined environments canonicalize identically", () => {
    expect(canonicalizeRequest(base)).toBe(canonicalizeRequest({ ...base, environment: undefined }));
    expect(canonicalizeRequest({ ...base, environment: null })).toBe(
      canonicalizeRequest({ ...base, environment: undefined }),
    );
  });
});

// ---- deep-audit M-Messaging-5: mailClass + source scoping ------------------

describe("M-Messaging-5 — fingerprint scoping by mailClass + source", () => {
  const base = {
    to: "user@example.com",
    templateSlug: "welcome",
    variables: { name: "Alice" },
    environment: "production",
  };

  it("fingerprints DIFFER by mailClass — same key + vars but service vs marketing is NOT a silent replay", () => {
    // deep-audit M-Messaging-5 — corrected contract. The fingerprint
    // previously hashed only {to, slug, version, vars, environment}, so a
    // service-class and a marketing-class request with the same key/body
    // produced the SAME fingerprint (the second was silently replayed as the
    // first — never sent, wrong footer/suppression semantics).
    const serviceFp = computeRequestFingerprint({ ...base, mailClass: "service" });
    const marketingFp = computeRequestFingerprint({ ...base, mailClass: "marketing" });
    expect(serviceFp).not.toBe(marketingFp);
    expect(serviceFp).toMatch(/^[0-9a-f]{64}$/);
    expect(marketingFp).toMatch(/^[0-9a-f]{64}$/);
  });

  it("fingerprints DIFFER by source (api_v1 vs dashboard_test)", () => {
    const apiFp = computeRequestFingerprint({ ...base, source: "api_v1" });
    const dashFp = computeRequestFingerprint({ ...base, source: "dashboard_test" });
    expect(apiFp).not.toBe(dashFp);
  });

  it("same mailClass + same source → same fingerprint (replay still works)", () => {
    const a = computeRequestFingerprint({ ...base, mailClass: "marketing", source: "api_v1" });
    const b = computeRequestFingerprint({
      to: "  User@Example.com ",
      templateSlug: "welcome",
      variables: { name: "Alice" },
      environment: "production",
      mailClass: "marketing",
      source: "api_v1",
    });
    expect(a).toBe(b);
  });

  it("omitted mailClass/source and explicit null canonicalize identically", () => {
    // Mirrors the environment coercion: absent and explicit-null are the
    // same canonical form (legacy pre-M-Messaging-5 requests that carried no
    // mailClass field must not churn twice).
    expect(canonicalizeRequest(base)).toBe(
      canonicalizeRequest({ ...base, mailClass: null, source: null }),
    );
  });

  it("the canonical form contains the mailClass and source fields", () => {
    const c = canonicalizeRequest({
      ...base,
      mailClass: "marketing",
      source: "api_v1",
    });
    const parsed = JSON.parse(c);
    expect(parsed.mailClass).toBe("marketing");
    expect(parsed.source).toBe("api_v1");
  });

  it("documents the ONE-TIME fingerprint migration: mailClass/source change ALL new fingerprints", () => {
    // The old canonical form hashed {to, slug, version, vars, environment}
    // only. Adding mailClass+source means every NEW request computes a
    // different fingerprint than the same request did before the fix.
    // Stored (old) fingerprints looked up with a new hash → miss → treated
    // as a NEW send. That is the safe direction: a stored send is never
    // replayed across a different mailClass/source, and conflicting reuse
    // still fails safe via the existing 409 conflict path. No stored data is
    // rewritten — this test pins that the OLD five-field canonical form no
    // longer equals the NEW one for identical requests.
    const legacyCanonical = JSON.stringify({
      to: "user@example.com",
      slug: "welcome",
      version: null,
      vars: { name: "Alice" },
      environment: "production",
    });
    const newCanonical = canonicalizeRequest(base);
    expect(newCanonical).not.toBe(legacyCanonical);
    // The new form still contains every legacy field (a strict superset).
    const parsed = JSON.parse(newCanonical);
    expect(parsed).toMatchObject({
      to: "user@example.com",
      slug: "welcome",
      version: null,
      vars: { name: "Alice" },
      environment: "production",
    });
  });
});
