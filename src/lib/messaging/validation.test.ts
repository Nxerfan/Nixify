import { describe, it, expect } from "vitest";
import {
  sendV1Schema,
  dashboardTestSendSchema,
  normalizeRecipient,
  subjectHasLineBreak,
  isValidIdempotencyKey,
} from "@/lib/messaging/validation";
import {
  MAX_VARIABLE_KEYS,
  MAX_VARIABLE_VALUE_LENGTH,
  MAX_VARIABLES_TOTAL_BYTES,
} from "@/lib/transactional-templates/validation";

/**
 * Messaging validation — pure unit tests.
 *
 * deep-audit M-TCI-2 — the `variables` map of both public schemas is BOUNDED:
 *   - at most 100 keys
 *   - each string value at most 10,000 characters (numbers/booleans fine)
 *   - the whole map at most 200 KB serialized
 * An oversized map must fail zod parsing (→ HTTP 400 at the route layer) —
 * previously `z.record(z.string(), z.unknown())` accepted any size.
 *
 * NO DATABASE. NO network. Runs in the generic test job.
 */

// ---- shared fixtures ---------------------------------------------------------

const validSendBody = {
  to: "recipient@example.com",
  template_slug: "welcome",
  variables: { name: "Alice" },
};

function keys(n: number): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  for (let i = 0; i < n; i++) map[`key_${i}`] = "v";
  return map;
}

// ---- sendV1Schema: base behavior ---------------------------------------------

describe("sendV1Schema (base contract — unchanged)", () => {
  it("accepts a minimal valid body and defaults variables to {}", () => {
    const r = sendV1Schema.safeParse({
      to: "recipient@example.com",
      template_slug: "welcome",
    });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.variables).toEqual({});
  });

  it("accepts an explicit template_version", () => {
    const r = sendV1Schema.safeParse({
      to: "recipient@example.com",
      template_slug: "welcome",
      template_version: 3,
      variables: {},
    });
    expect(r.success).toBe(true);
  });

  it("normalizes the recipient (trim + lowercase)", () => {
    const r = sendV1Schema.safeParse({
      to: "  Recipient@Example.COM ",
      template_slug: "welcome",
    });
    expect(r.success).toBe(true);
    if (!r.success) return;
    expect(r.data.to).toBe("recipient@example.com");
  });

  it("rejects an invalid recipient email", () => {
    expect(
      sendV1Schema.safeParse({
        to: "not-an-email",
        template_slug: "welcome",
      }).success,
    ).toBe(false);
  });
});

// ---- deep-audit M-TCI-2: bounded variables (sendV1Schema) --------------------

describe("sendV1Schema — bounded variables map (M-TCI-2)", () => {
  it("accepts a map with exactly 100 keys", () => {
    const r = sendV1Schema.safeParse({
      ...validSendBody,
      variables: keys(MAX_VARIABLE_KEYS),
    });
    expect(r.success).toBe(true);
  });

  it("REJECTS a map with 101 keys", () => {
    const r = sendV1Schema.safeParse({
      ...validSendBody,
      variables: keys(MAX_VARIABLE_KEYS + 1),
    });
    expect(r.success).toBe(false);
    if (r.success) return;
    const msg = r.error.issues.map((i) => i.message).join("; ");
    expect(msg).toContain("at most 100 keys");
    expect(msg).toContain("101");
  });

  it("accepts a string value of exactly 10,000 characters", () => {
    const r = sendV1Schema.safeParse({
      ...validSendBody,
      variables: { big: "a".repeat(MAX_VARIABLE_VALUE_LENGTH) },
    });
    expect(r.success).toBe(true);
  });

  it("REJECTS a string value of 10,001 characters", () => {
    const r = sendV1Schema.safeParse({
      ...validSendBody,
      variables: { big: "a".repeat(MAX_VARIABLE_VALUE_LENGTH + 1) },
    });
    expect(r.success).toBe(false);
    if (r.success) return;
    const msg = r.error.issues.map((i) => i.message).join("; ");
    expect(msg).toContain("big");
    expect(msg).toContain(`${MAX_VARIABLE_VALUE_LENGTH} characters`);
  });

  it("does NOT length-limit numbers/booleans/null values", () => {
    const r = sendV1Schema.safeParse({
      ...validSendBody,
      variables: { n: 1e300, b: false, z: null },
    });
    expect(r.success).toBe(true);
  });

  it("REJECTS a map whose serialized total exceeds 200 KB", () => {
    // 30 keys × 8,000 chars ≈ 240 KB serialized — each value is under the
    // per-value bound, so the TOTAL bound is what fires.
    const map: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) map[`key_${i}`] = "a".repeat(8_000);
    const r = sendV1Schema.safeParse({
      ...validSendBody,
      variables: map,
    });
    expect(r.success).toBe(false);
    if (r.success) return;
    const msg = r.error.issues.map((i) => i.message).join("; ");
    expect(msg).toContain(`${MAX_VARIABLES_TOTAL_BYTES} bytes`);
  });

  it("accepts a bounded total (~160 KB) map", () => {
    const map: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) map[`key_${i}`] = "a".repeat(8_000);
    const r = sendV1Schema.safeParse({
      ...validSendBody,
      variables: map,
    });
    expect(r.success).toBe(true);
  });
});

// ---- deep-audit M-TCI-2: bounded variables (dashboardTestSendSchema) ----------

describe("dashboardTestSendSchema — bounded variables map (M-TCI-2)", () => {
  const validTestBody = { to: "user@example.com", variables: { name: "Alice" } };

  it("accepts a minimal valid body", () => {
    expect(dashboardTestSendSchema.safeParse(validTestBody).success).toBe(true);
  });

  it("REJECTS a map with more than 100 keys", () => {
    const r = dashboardTestSendSchema.safeParse({
      to: "user@example.com",
      variables: keys(MAX_VARIABLE_KEYS + 1),
    });
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.issues.map((i) => i.message).join("; ")).toContain(
      "at most 100 keys",
    );
  });

  it("REJECTS an oversized string value", () => {
    const r = dashboardTestSendSchema.safeParse({
      to: "user@example.com",
      variables: { big: "a".repeat(MAX_VARIABLE_VALUE_LENGTH + 1) },
    });
    expect(r.success).toBe(false);
  });

  it("REJECTS a map over the 200 KB serialized total", () => {
    const map: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) map[`key_${i}`] = "a".repeat(8_000);
    const r = dashboardTestSendSchema.safeParse({
      to: "user@example.com",
      variables: map,
    });
    expect(r.success).toBe(false);
  });
});

// ---- existing helpers (pinned so the schema rewrite cannot regress them) ------

describe("shared helpers", () => {
  it("normalizeRecipient trims + lowercases", () => {
    expect(normalizeRecipient("  A@B.Co ")).toBe("a@b.co");
  });

  it("subjectHasLineBreak detects CR and LF", () => {
    expect(subjectHasLineBreak("a\rnb")).toBe(true);
    expect(subjectHasLineBreak("a\nb")).toBe(true);
    expect(subjectHasLineBreak("ab")).toBe(false);
  });

  it("isValidIdempotencyKey enforces 8..128 chars", () => {
    expect(isValidIdempotencyKey("12345678")).toBe(true);
    expect(isValidIdempotencyKey("a".repeat(128))).toBe(true);
    expect(isValidIdempotencyKey("1234567")).toBe(false);
    expect(isValidIdempotencyKey("a".repeat(129))).toBe(false);
    expect(isValidIdempotencyKey(undefined as unknown as string)).toBe(false);
  });
});
