import { createHash, randomBytes, randomUUID } from "crypto";
import { db } from "@/lib/db";
import { isProductionLikeRuntime } from "@/lib/dx/runtime";

/**
 * API key generation, hashing, and verification.
 *
 * Key format: `mg_live_<24 chars>` (production) or `mg_test_<24 chars>` (development).
 * The full key is shown ONCE at creation; we store only SHA-256(key).
 * The first 12 chars (prefix) are stored for display so admins can identify
 * keys without the secret.
 */

export interface CreatedApiKey {
  id: number;
  key: string; // full key — shown ONCE
  prefix: string;
  name: string;
  environment: string;
  scopes: string;
  expiresAt: Date | null;
  createdAt: Date;
}

export interface ApiKeyRecord {
  id: number;
  prefix: string;
  name: string;
  environment: string;
  scopes: string;
  lastUsedAt: Date | null;
  lastUsedIp: string | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

// ─── RE-AUDIT round 2: scope allowlist + mandatory max expiry ─────────────

/**
 * The canonical scope tokens a key may be created with. Everything outside
 * this set is a dead label: hasScope() matches a stored scope EXACTLY against
 * the action each route declares ("read" / "full" / "otp:send" /
 * "otp:verify"), so a free-form value like "admin:everything" or "*" grants
 * nothing but LOOKS privileged in the admin UI and in audit exports. The
 * create path rejects unknown tokens so the stored surface stays truthful.
 * (Enforcement itself is unchanged: hasScope() is exact-match, so tightening
 * creation cannot widen any existing key's power.)
 */
export const API_KEY_SCOPE_ALLOWLIST: readonly string[] = [
  "full",
  "read_only",
  "otp:send",
  "otp:verify",
];

/**
 * Mandatory max tenure: an API key can NEVER be created with an expiry more
 * than this far in the future, and a key created WITHOUT an explicit expiry
 * gets exactly this tenure. Long-lived non-expiring keys are a standing
 * breach-amplifier (a leaked key never dies on its own).
 */
export const API_KEY_MAX_TENURE_DAYS = 365;

/** Failed scope/expiry policy validation (mapped to 400 by callers). */
export class ApiKeyPolicyError extends Error {
  constructor(public readonly policy: string, message: string) {
    super(message);
    this.name = "ApiKeyPolicyError";
  }
}

/**
 * Validate a requested scopes string against the allowlist. "full" and
 * "read_only" are standalone (mixing them with narrower tokens is either
 * redundant or contradictory); any comma-separated token list must consist
 * entirely of allowlisted tokens.
 */
export function validateApiKeyScopes(scopes: string): void {
  const tokens = scopes.split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (tokens.length === 0) {
    throw new ApiKeyPolicyError("scopes_empty", "scopes must contain at least one scope token.");
  }
  const broad = tokens.filter((t) => t === "full" || t === "read_only");
  if (broad.length > 0 && tokens.length > 1) {
    throw new ApiKeyPolicyError(
      "scopes_mixed",
      `'${broad.join("/")}' is a standalone scope and cannot be mixed with narrower tokens.`,
    );
  }
  for (const t of tokens) {
    if (!API_KEY_SCOPE_ALLOWLIST.includes(t)) {
      throw new ApiKeyPolicyError(
        "scope_not_allowlisted",
        `Scope '${t}' is not in the allowlist (${API_KEY_SCOPE_ALLOWLIST.join(", ")}).`,
      );
    }
  }
}

/**
 * RE-AUDIT round 2: generate, hash, and persist a new key under the
 * scope-allowlist + mandatory-max-expiry policy.
 *
 * Expiry policy: `expiresAt` is REQUIRED in effect — an absent value gets
 * exactly API_KEY_MAX_TENURE_DAYS of tenure (so the dashboard dialog's
 * current empty field cannot mint a never-expiring key), and an explicitly
 * requested expiry beyond the max is rejected rather than silently clamped
 * (the caller must see that their request cannot be honored).
 */
export async function createApiKey(opts: {
  name: string;
  environment: "development" | "production";
  scopes?: string; // default "full"
  expiresAt?: Date | null;
  createdBy?: string;
  userId?: number | null; // owner scope (null = admin-managed system key)
}): Promise<CreatedApiKey> {
  // Scope allowlist (defense in depth: the route also validates — this is
  // the ONE choke point every creation path flows through).
  const scopes = opts.scopes ?? "full";
  validateApiKeyScopes(scopes);

  // Mandatory max expiry (see docstring).
  const now = Date.now();
  const maxExpiry = new Date(now + API_KEY_MAX_TENURE_DAYS * 24 * 60 * 60 * 1000);
  let expiresAt: Date;
  if (opts.expiresAt === undefined || opts.expiresAt === null) {
    expiresAt = maxExpiry; // default tenure when the caller sends none
  } else {
    if (opts.expiresAt.getTime() > maxExpiry.getTime()) {
      throw new ApiKeyPolicyError(
        "expiry_too_far",
        `API keys cannot live longer than ${API_KEY_MAX_TENURE_DAYS} days — shorten the requested expiry.`,
      );
    }
    expiresAt = opts.expiresAt;
  }

  const env = opts.environment;
  const prefixEnv = env === "production" ? "mg_live_" : "mg_test_";
  const secret = randomBytes(18).toString("base64url"); // ~24 url-safe chars
  const fullKey = prefixEnv + secret;
  const keyHash = hashKey(fullKey);
  const prefix = fullKey.slice(0, 12); // "mg_live_XXXX" for display

  const created = await db.apiKey.create({
    data: {
      keyHash,
      prefix,
      name: opts.name,
      environment: env,
      scopes,
      expiresAt,
      createdBy: opts.createdBy ?? null,
      userId: opts.userId ?? null,
    },
  });

  return {
    id: created.id,
    key: fullKey,
    prefix,
    name: created.name,
    environment: created.environment,
    scopes: created.scopes,
    expiresAt: created.expiresAt,
    createdAt: created.createdAt,
  };
}

/** Hash a full API key for storage/lookup. SHA-256. */
export function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export interface VerifiedKey {
  ok: boolean;
  keyId?: number;
  /** Owning user id (resolved at verify time). `null` for system/admin-managed keys. */
  userId?: number | null;
  environment?: string;
  scopes?: string;
  reason?: "not_found" | "revoked" | "expired" | "invalid_format" | "env_mismatch" | "account_locked";
}

/**
 * Verify an API key (from the Authorization header). Updates lastUsedAt.
 *
 * ENVIRONMENT GATE (audit fix): a key created for the "development" environment
 * (including the well-known seeded dev key) is REJECTED whenever the server
 * itself runs in production. Development keys exist for the sandbox API surface
 * (e.g. plaintext OTP codes in responses) — that surface must never be
 * reachable on a production deployment, regardless of how such a row ended up
 * in the database (stale seed, import, admin mistake).
 */
export async function verifyApiKey(rawKey: string, ip?: string): Promise<VerifiedKey> {
  if (!rawKey || (!rawKey.startsWith("mg_live_") && !rawKey.startsWith("mg_test_"))) {
    return { ok: false, reason: "invalid_format" };
  }
  const keyHash = hashKey(rawKey);
  const record = await db.apiKey.findUnique({ where: { keyHash } });
  if (!record) return { ok: false, reason: "not_found" };
  if (record.revokedAt) return { ok: false, reason: "revoked" };
  if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) {
    return { ok: false, reason: "expired" };
  }
  // Fail closed: dev/test keys are unusable against a production-like runtime.
  // (Vercel sets NODE_ENV=production for both production AND preview builds —
  // and VERCEL_ENV=preview must ALSO reject dev keys INDEPENDENT of NODE_ENV,
  // e.g. a preview deploy running with NODE_ENV unset/development. Preview
  // deployments are equally public URLs and get the same gate. Strict recheck
  // item 5.)
  if (record.environment === "development" && isProductionLikeRuntime()) {
    return { ok: false, reason: "env_mismatch", keyId: record.id };
  }
  // ACCOUNT-STATE ENFORCEMENT (deep-audit H3): every API-key request must
  // honor the owning user's account state. A locked account (brute-force OR
  // admin permanent lock) loses programmatic access immediately — keys are
  // not a side door around the lock. Load only the lock fields (one extra
  // indexed PK lookup). Ownerless system keys (userId = null) have no user
  // state to enforce here and are quota-gated in the request context.
  if (record.userId !== null && record.userId !== undefined) {
    const owner = await db.user.findUnique({
      where: { id: record.userId },
      select: { lockedReason: true, lockedUntil: true },
    });
    if (owner) {
      const permanentlyLocked = owner.lockedReason === "admin" && owner.lockedUntil === null;
      const temporarilyLocked =
        owner.lockedUntil !== null && owner.lockedUntil.getTime() > Date.now();
      if (permanentlyLocked || temporarilyLocked) {
        return { ok: false, reason: "account_locked", keyId: record.id };
      }
    } else {
      // Owner deleted — the key is an orphan credential. Fail closed.
      return { ok: false, reason: "revoked", keyId: record.id };
    }
  }
  // Update last-used (best-effort, non-blocking).
  db.apiKey.update({
    where: { id: record.id },
    data: { lastUsedAt: new Date(), lastUsedIp: ip ?? null },
  }).catch(() => {});
  return {
    ok: true,
    keyId: record.id,
    userId: record.userId,
    environment: record.environment,
    scopes: record.scopes,
  };
}

/**
 * Check whether a key's scopes permit an action.
 *
 * Stored scopes remain "full" and "read_only" — no new scopes are introduced.
 *
 * "full" → allowed for everything.
 * "read_only" → allowed for read actions (GET), denied for write actions.
 * Comma-separated custom scopes → checked by exact match.
 *
 * To support read_only GET access without changing the stored scope values,
 * we treat the action "read" as implicitly allowed for both "full" and
 * "read_only" keys. Routes that need read access pass "read" as the
 * requiredScope. Routes that need write access pass "full".
 *
 * Existing OTP routes are unaffected — they pass "otp:send" / "otp:verify"
 * which are only satisfied by "full" (or comma-separated custom scopes).
 */
export function hasScope(scopes: string, action: string): boolean {
  if (scopes === "full") return true;
  if (scopes === "read_only") return action === "read";
  return scopes.split(",").map((s) => s.trim()).includes(action);
}

/** List all API keys (for management dashboard). Never returns the hash.
 *  If `userId` is provided, only keys owned by that user are returned.
 *  If `includeSystem` is true (admin), system keys (userId=null) are also included. */
export async function listApiKeys(opts?: {
  userId?: number;
  includeSystem?: boolean;
}): Promise<ApiKeyRecord[]> {
  const where = opts?.userId
    ? opts.includeSystem
      ? { OR: [{ userId: opts.userId }, { userId: null }] }
      : { userId: opts.userId }
    : undefined;
  const keys = await db.apiKey.findMany({ where, orderBy: { createdAt: "desc" } });
  return keys.map((k) => ({
    id: k.id, prefix: k.prefix, name: k.name, environment: k.environment,
    scopes: k.scopes, lastUsedAt: k.lastUsedAt, lastUsedIp: k.lastUsedIp,
    expiresAt: k.expiresAt, revokedAt: k.revokedAt, createdAt: k.createdAt,
  }));
}

/** Revoke an API key (soft delete — keyHash retained for audit). */
export async function revokeApiKey(id: number): Promise<void> {
  await db.apiKey.update({ where: { id }, data: { revokedAt: new Date() } });
}

/** Generate a new request ID (UUID v4). */
export function newRequestId(): string {
  return randomUUID();
}
