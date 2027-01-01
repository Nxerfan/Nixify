/**
 * Messaging validation (Phase 4, section 12).
 *
 * Public v1 send request schema + recipient normalization. The client CANNOT
 * control `from`, `replyTo`, headers, SMTP options, or provider choice — the
 * schema only accepts `to`, `template_slug`, optional `template_version`, and
 * `variables` (scalar values only — validated via the Phase 3 helper).
 */
import { z } from "zod";
import {
  MAX_VARIABLE_KEYS,
  MAX_VARIABLE_VALUE_LENGTH,
  MAX_VARIABLES_TOTAL_BYTES,
} from "@/lib/transactional-templates/validation";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---- Bounded variables map (deep-audit M-TCI-2) -----------------------------

/**
 * deep-audit M-TCI-2 — the `variables` object is BOUNDED at the schema layer.
 * Previously `z.record(z.string(), z.unknown())` accepted an arbitrarily
 * large map (millions of keys, multi-megabyte string values), which the
 * service then hashed, copied and substituted. Bounds (identical to the
 * shared validateVariableValues helper, so the route layer and the service
 * layer enforce the same contract):
 *   - at most MAX_VARIABLE_KEYS (100) keys
 *   - each STRING value at most MAX_VARIABLE_VALUE_LENGTH (10,000) characters
 *     (numbers/booleans/null are fine)
 *   - the whole map at most MAX_VARIABLES_TOTAL_BYTES (200 KB) serialized
 */
const boundedVariablesSchema = z
  .record(z.string(), z.unknown())
  .superRefine((map, ctx) => {
    const keys = Object.keys(map);
    if (keys.length > MAX_VARIABLE_KEYS) {
      ctx.addIssue({
        code: "custom",
        message: `variables must contain at most ${MAX_VARIABLE_KEYS} keys (got ${keys.length}).`,
      });
      return;
    }
    for (const [key, value] of Object.entries(map)) {
      if (
        typeof value === "string" &&
        value.length > MAX_VARIABLE_VALUE_LENGTH
      ) {
        ctx.addIssue({
          code: "custom",
          message: `Variable "${key}" exceeds ${MAX_VARIABLE_VALUE_LENGTH} characters.`,
        });
        return;
      }
    }
    if (
      Buffer.byteLength(JSON.stringify(map), "utf8") > MAX_VARIABLES_TOTAL_BYTES
    ) {
      ctx.addIssue({
        code: "custom",
        message: `variables must be at most ${MAX_VARIABLES_TOTAL_BYTES} bytes when serialized.`,
      });
    }
  });

/** Public v1 send body (section 12). */
export const sendV1Schema = z.object({
  to: z
    .string()
    .trim()
    .toLowerCase()
    .min(1, "Recipient email is required.")
    .max(254, "Recipient email must be at most 254 characters.")
    .refine((v) => EMAIL_RE.test(v), "Enter a valid email address."),
  template_slug: z
    .string()
    .trim()
    .min(1, "template_slug is required.")
    .max(80, "template_slug must be at most 80 characters."),
  template_version: z.number().int().positive().optional(),
  // deep-audit M-TCI-2 — bounded variables map (see boundedVariablesSchema).
  variables: boundedVariablesSchema.default({}),
});

/** Dashboard test-send body (section 20). */
export const dashboardTestSendSchema = z.object({
  to: z
    .string()
    .trim()
    .toLowerCase()
    .min(1, "Recipient email is required.")
    .max(254, "Recipient email must be at most 254 characters.")
    .refine((v) => EMAIL_RE.test(v), "Enter a valid email address."),
  // deep-audit M-TCI-2 — bounded variables map (see boundedVariablesSchema).
  variables: boundedVariablesSchema.default({}),
});

/** Normalize recipient: trim + lowercase (same rule as contacts). */
export function normalizeRecipient(email: string): string {
  return email.trim().toLowerCase();
}

/** Idempotency-Key header validation (section 13). */
export const IDEMPOTENCY_KEY_MIN = 8;
export const IDEMPOTENCY_KEY_MAX = 128;

/**
 * Subject line-break predicate — the ONE CRLF check the REAL-send pipeline
 * uses (section 16: preview strips CR/LF; real send REJECTS). Exported so
 * tests assert the production regex, not a re-declared copy of it.
 */
export function subjectHasLineBreak(subject: string): boolean {
  return /[\r\n]/.test(subject);
}

export function isValidIdempotencyKey(key: string): boolean {
  if (typeof key !== "string") return false;
  const len = key.length;
  return len >= IDEMPOTENCY_KEY_MIN && len <= IDEMPOTENCY_KEY_MAX;
}

export type SendV1Input = z.infer<typeof sendV1Schema>;
export type DashboardTestSendInput = z.infer<typeof dashboardTestSendSchema>;
