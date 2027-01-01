import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

/**
 * STRICT-RECHECK ITEM 24 — webhook signing secrets are ENCRYPTED AT REST.
 *
 * The WebhookEndpoint.secret column previously stored the raw HMAC signing
 * secret in plaintext. A database dump/backup leak exposed every tenant's
 * signing secret. Secrets are now stored as AES-256-GCM envelopes:
 *
 *   wenc:v1:<base64(iv)>:<base64(authTag)>:<base64(ciphertext)>
 *
 * Key resolution (first available wins):
 *   1. WEBHOOK_SECRET_ENCRYPTION_KEY — hex or base64, exactly 32 bytes.
 *      Use this to decouple webhook-secret encryption from OTP_PEPPER
 *      rotation (rotating OTP_PEPPER without this key re-encrypting first
 *      would make existing ciphertexts undecryptable).
 *   2. HKDF-style derivation from OTP_PEPPER (no new REQUIRED env var —
 *      every deployment already sets it; label-separated so the OTP pepper
 *      is never used raw as an AES key).
 *
 * LEGACY PLAINTEXT rows remain readable (lazy migration): every WRITE path
 * (endpoint create, rotate-secret) stores an encrypted value, and
 * rotate-secret re-encrypts on the next rotation. `isEncryptedWebhookSecret`
 * distinguishes the two forms.
 */

const PREFIX = "wenc:v1:";
const KEY_LABEL = "nixify/webhook-secret-encryption/v1";

function deriveKey(): Buffer {
  const explicit = process.env.WEBHOOK_SECRET_ENCRYPTION_KEY;
  if (explicit && explicit.trim()) {
    const raw = explicit.trim();
    const asBuffer = /^(?:[0-9a-f]{64}|[0-9a-fA-F]{64})$/.test(raw)
      ? Buffer.from(raw, "hex")
      : /^[A-Za-z0-9+/]{43}={0,2}$/.test(raw)
        ? Buffer.from(raw, "base64")
        : null;
    if (asBuffer && asBuffer.length === 32) return asBuffer;
    // An explicitly-configured but malformed key must FAIL LOUD, never
    // silently fall back to the derived key (the operator chose a key).
    throw new Error("webhook_secret_key_invalid");
  }
  const pepper = process.env.OTP_PEPPER;
  if (!pepper) {
    throw new Error("webhook_secret_key_unavailable");
  }
  return Buffer.from(
    createHash("sha256").update(`${KEY_LABEL}|${pepper}`).digest(),
  );
}

/** Is the stored value an encrypted envelope (vs legacy plaintext)? */
export function isEncryptedWebhookSecret(stored: string | null | undefined): boolean {
  return typeof stored === "string" && stored.startsWith(PREFIX);
}

/** Encrypt a plaintext signing secret for at-rest storage. */
export function encryptWebhookSecret(plaintext: string): string {
  if (isEncryptedWebhookSecret(plaintext)) return plaintext; // already an envelope
  const key = deriveKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return (
    PREFIX +
    iv.toString("base64") + ":" +
    tag.toString("base64") + ":" +
    ct.toString("base64")
  );
}

/**
 * Decrypt a stored signing secret. Legacy plaintext values pass through
 * unchanged (lazy migration of pre-encryption rows).
 */
export function decryptWebhookSecret(stored: string | null | undefined): string {
  if (!stored) return "";
  if (!isEncryptedWebhookSecret(stored)) return stored; // legacy plaintext
  const key = deriveKey();
  const parts = stored.slice(PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("webhook_secret_envelope_malformed");
  const [ivB64, tagB64, ctB64] = parts;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    const pt = Buffer.concat([
      decipher.update(Buffer.from(ctB64, "base64")),
      decipher.final(),
    ]);
    return pt.toString("utf8");
  } catch {
    // Auth failure = wrong key or tampered ciphertext — fail loud (the
    // signature would silently miss otherwise), never fall back.
    throw new Error("webhook_secret_decrypt_failed");
  }
}
