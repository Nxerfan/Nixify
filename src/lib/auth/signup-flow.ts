/**
 * SAFE CLAIMING for first-party signup (deep-audit H1 — signup
 * pre-hijacking).
 *
 * Threat model (OWASP "account pre-hijacking"):
 *   1. ATTACKER-FIRST: the attacker signs up victim@x with the attacker's
 *      password. If the account row stores that password, the victim's own
 *      later verification activates ATTACKER credentials.
 *   2. ATTACKER-SUPERSEDES: the victim signs up (T1, victim password); the
 *      attacker re-signs-up the same address (T2, attacker password). If the
 *      latest signup overwrites the live password, the victim's verification
 *      (the OTP lands in the VICTIM's inbox) activates ATTACKER credentials.
 *
 * Fix invariants (enforced here + by the routes):
 *   I1. NO signup-submitted password is EVER written to `User.passwordHash`
 *       before the signup OTP is consumed. New users are created with a
 *       per-row random unusable bcrypt hash (login is gated on
 *       emailVerified, so the placeholder can never be used).
 *   I2. Each signup stores its submitted credentials in a per-signup
 *       `SignupFlowCredential` row keyed by the OTP `requestId` issued for
 *       THAT signup (per-request records — a later signup can never erase or
 *       replace an earlier signup's stored credentials).
 *   I3. Credentials are applied at verification ONLY when BOTH hold:
 *       (a) a valid signup OTP for the account was consumed (proves the
 *           caller controls the email inbox), AND
 *       (b) the verify request carries the `signup_flow` httpOnly cookie that
 *           the signup route set on the browser that SUBMITTED those
 *           credentials (proves the browser is the one that chose them).
 *       The attacker's credentials live on the attacker's browser; the
 *       victim's verification (with or without their own cookie) can never
 *       apply them.
 *   I4. Verification without a matching flow cookie is activation-only:
 *       the account is verified, no credentials are applied, and the user
 *       sets a password via the existing forgot-password flow.
 *   I5. Enumeration resistance is unchanged — every signup outcome for an
 *       existing account returns the same 201 shape.
 */
import { createHmac, timingSafeEqual, randomBytes } from "crypto";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/password";
import { isLocalDevelopmentRuntime } from "@/lib/dx/runtime";
import { assertUsableSecret, SIGNUP_SECRET_MIN_LENGTH } from "@/lib/security/secret-strength";

/** httpOnly, SameSite=Lax cookie binding the verify request to the browser
 *  that submitted the signup credentials. Short-lived (matches the OTP TTL). */
export const SIGNUP_FLOW_COOKIE = "signup_flow";
/** The flow record must be consumed within this window of its creation. */
export const SIGNUP_FLOW_TTL_MS = 20 * 60 * 1000;
/** Flow records older than this are lazily purged (never applied). */
export const SIGNUP_FLOW_GC_MS = 24 * 60 * 60 * 1000;

/**
 * The HMAC key for flow cookies. RE-AUDIT (signup-flow secret fail-closed):
 * the pre-fix code fell back to `JWT_SECRET ?? ""` — with the secret unset,
 * HMAC-SHA256 under an EMPTY key is publicly computable, so the signup_flow
 * cookie was forgeable for any known requestId and invariant I3 (the cookie
 * proves which browser submitted the credentials) collapsed. The canonical
 * `assertUsableSecret` gate now THROWS on a missing/empty/placeholder/short
 * secret — the flow API fails closed (the signup route 500s rather than
 * issuing forgeable cookies). Mirrors getSecret() in src/lib/auth/jwt.ts.
 *
 * RE-AUDIT round 2 (32-char floor): the flow cookie binds CREDENTIALS for
 * account claiming — a strictly higher-value target than an ordinary session
 * — so the floor here is SIGNUP_SECRET_MIN_LENGTH (32), not the 16-char
 * session floor. A 17-char JWT_SECRET that passes the session gate now fails
 * closed for the signup flow.
 */
function flowSecret(): string {
  return assertUsableSecret("JWT_SECRET", process.env.JWT_SECRET, SIGNUP_SECRET_MIN_LENGTH);
}

/** Sign a requestId into an opaque, unforgeable cookie value. */
export function signFlowToken(requestId: string): string {
  const secret = flowSecret();
  const mac = createHmac("sha256", secret).update(`signup_flow:${requestId}`).digest("base64url");
  return `${requestId}.${mac}`;
}

/** Constant-time verification of a flow cookie value; returns the requestId. */
export function verifyFlowToken(value: string | undefined | null): string | null {
  if (!value) return null;
  const idx = value.lastIndexOf(".");
  if (idx <= 0) return null;
  const requestId = value.slice(0, idx);
  const mac = value.slice(idx + 1);
  let expected: string;
  try {
    const secret = flowSecret();
    expected = createHmac("sha256", secret).update(`signup_flow:${requestId}`).digest("base64url");
  } catch {
    // Fail CLOSED: without a usable secret nothing can have been signed
    // legitimately — every cookie is unverifiable, never accepted.
    return null;
  }
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return requestId;
}

/**
 * A per-row random, never-guessable bcrypt hash. Used as the placeholder
 * password for freshly created (unverified) accounts — invariant I1. Login
 * requires emailVerified, so this hash is unusable by design; it exists only
 * to satisfy the NOT NULL column until verification applies real credentials.
 */
export async function unusablePlaceholderHash(): Promise<string> {
  return hashPassword(randomBytes(32).toString("hex"));
}

/**
 * Store one signup's submitted credentials, keyed by the OTP requestId that
 * signup issued (invariant I2). Called by the signup route AFTER issueOtp
 * succeeds. Lazily purges this user's stale records (> SIGNUP_FLOW_GC_MS).
 */
export async function storeSignupFlow(params: {
  requestId: string;
  userId: number;
  passwordHash: string;
  fullName?: string;
}): Promise<void> {
  const gcCutoff = new Date(Date.now() - SIGNUP_FLOW_GC_MS);
  await db.$transaction([
    db.signupFlowCredential.deleteMany({
      where: { userId: params.userId, createdAt: { lt: gcCutoff } },
    }),
    db.signupFlowCredential.create({
      data: {
        requestId: params.requestId,
        userId: params.userId,
        passwordHash: params.passwordHash,
        fullName: params.fullName ?? null,
      },
    }),
  ]);
}

/**
 * Resolve the credential to apply at verification (invariant I3).
 *
 * Returns the flow record for the cookie's requestId when it belongs to the
 * verifying user, is unconsumed, and is within the apply window — or null
 * (activation-only verification).
 *
 * NOTE: the consumed OTP's requestId does NOT have to equal the cookie's
 * requestId — the OTP proves inbox control, the cookie proves which
 * submitted credentials to apply. A user who clicked "resend" gets a new
 * OTP while their browser cookie (from their own signup) still selects
 * THEIR credentials.
 */
export async function resolveSignupFlowForVerify(params: {
  cookieValue: string | undefined | null;
  userId: number;
}): Promise<{ passwordHash: string; fullName: string | null } | null> {
  const requestId = verifyFlowToken(params.cookieValue);
  if (!requestId) return null;
  const record = await db.signupFlowCredential.findUnique({ where: { requestId } });
  if (!record || record.userId !== params.userId || record.consumedAt) return null;
  if (Date.now() - record.createdAt.getTime() > SIGNUP_FLOW_TTL_MS) return null;
  return { passwordHash: record.passwordHash, fullName: record.fullName };
}

/** Mark a flow record consumed (one-time apply) + clear stale records. */
export async function consumeSignupFlow(
  requestId: string,
  tx?: Parameters<Parameters<typeof db.$transaction>[0]>[0],
): Promise<void> {
  // Re-audit B8-obs — optional transaction client so the verify-email route
  // can commit the credential APPLY and the one-time CONSUME atomically.
  const client = tx ?? db;
  await client.signupFlowCredential.updateMany({
    where: { requestId, consumedAt: null },
    data: { consumedAt: new Date() },
  });
}

/** Cookie attributes for the flow cookie (shared by set + clear). */
function flowCookieAttrs(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    secure: !isLocalDevelopmentRuntime(),
    sameSite: "lax" as const,
    path: "/api/auth",
    maxAge: maxAgeSeconds,
  };
}

/**
 * Set the httpOnly flow cookie on the SIGNUP response (the route already
 * builds a NextResponse; this attaches the cookie to it).
 */
export function applySignupFlowCookie(
  res: import("next/server").NextResponse,
  requestId: string,
): void {
  res.cookies.set(SIGNUP_FLOW_COOKIE, signFlowToken(requestId), {
    ...flowCookieAttrs(Math.floor(SIGNUP_FLOW_TTL_MS / 1000)),
  });
}

/** Clear the flow cookie on the verification response (one-time apply). */
export function clearSignupFlowCookie(
  res: import("next/server").NextResponse,
): void {
  res.cookies.set(SIGNUP_FLOW_COOKIE, "", { ...flowCookieAttrs(0) });
}

/**
 * Read the raw flow cookie value from a Request's Cookie header. Route
 * handlers pass their `req` — no next/headers request-store dependency
 * (works identically in production and in route-level vitest runs).
 */
export function readSignupFlowCookieFromRequest(req: Request): string | undefined {
  const header = req.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === SIGNUP_FLOW_COOKIE) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}
