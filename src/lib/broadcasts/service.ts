/**
 * Phase 10 — Broadcast service.
 *
 * Central service for all broadcast lifecycle operations:
 *   - Draft CRUD (create, get, list, update, delete)
 *   - Audience preview (DB-side aggregation — no N+1, no unbounded lists)
 *   - Launch (DB-side INSERT...SELECT audience snapshot + freeze content +
 *     review threshold check + Idempotency-Key dedup)
 *   - Cancel (idempotent + Idempotency-Key dedup)
 *   - Recipient claiming (atomic CAS, stale recovery — processing only)
 *   - Dispatch state (processing → dispatching CAS before provider call;
 *     stale dispatching → terminal failed, NEVER auto-requeued)
 *   - Send processing (eligibility re-check + render + provider dispatch)
 *   - Finalization (0 pending + 0 processing + 0 dispatching → completed)
 *
 * INVARIANTS:
 *   1. Audience membership is snapshotted at launch via DB-side INSERT...SELECT.
 *      No full-audience ID array is materialized in Node memory.
 *   2. Consent/suppression is NOT snapshotted — it's re-checked immediately
 *      before provider dispatch via `getMarketingEligibility()`.
 *   3. Counts are DERIVED from BroadcastRecipient rows (no retry-sensitive counters).
 *   4. Content is frozen at launch — no editing after draft status.
 *   5. Structural tenant isolation via composite FK on (userId, broadcastId).
 *   6. BROADCAST_EMAILS quota consumed exactly once per actual provider attempt.
 *      Skipped recipients consume no quota. Idempotent replays consume no second quota.
 *   7. BROADCAST_EMAILS access is enforced centrally in this service (in addition
 *      to CONTACTS at the route boundary). Null-owner/system v1 keys cannot act
 *      as Broadcast tenants.
 *   8. The `dispatching` state is the durable exclusive dispatch marker — only
 *      the worker that wins the `processing → dispatching` CAS may call
 *      `provider.send()`. Stale dispatching rows become terminal `failed` with
 *      errorCode=provider_outcome_unknown; they are NEVER auto-requeued.
 *   9. Contact deletion → recipient row survives (contactId nullable + ON DELETE
 *      SET NULL). processRecipient handles contactId === null → skipped with
 *      contact_not_found.
 */
import { db } from "@/lib/db";
import { randomUUID, createHash } from "crypto";
import {
  BROADCAST_STATUSES,
  REVIEW_STATUSES,
  RECIPIENT_STATUSES,
  SKIP_REASONS,
  AUDIENCE_TYPES,
  CANCELLABLE_STATUSES,
  EDITABLE_STATUSES,
  BROADCAST_BATCH_SIZE,
  BROADCAST_STALE_LOCK_TIMEOUT_MS,
  BROADCAST_DISPATCH_TIMEOUT_MS,
  BROADCAST_UNKNOWN_HARD_AGE_MS,
  BROADCAST_REVIEW_THRESHOLD,
  SEND_ERROR_CODES,
  IDEMPOTENCY_KEY_MIN,
  IDEMPOTENCY_KEY_MAX,
  MAX_RECIPIENT_ATTEMPTS,
  type BroadcastStatus,
  type AudienceType,
} from "./constants";
import {
  validateFullDraft,
  validateBroadcastContent,
  renderBroadcastContent,
  buildUnsubscribeUrl,
  buildListUnsubscribeHeader,
} from "./content";
import { canAccess, checkUsage, refundUsage } from "@/lib/entitlements/engine";
import { FEATURE_KEYS } from "@/lib/entitlements/config";
import { getMarketingEligibility } from "@/lib/consent/service";
import { mintUnsubscribeToken } from "@/lib/consent/token";
import { getEmailProviderForService } from "@/lib/messaging/providers/factory";
import type { EmailProvider } from "@/lib/messaging/providers/provider";
import { ProviderError } from "@/lib/messaging/providers/provider";
import {
  createDelivery,
  acquireDelivery,
  updateDeliveryAfterProviderSend,
  markDeliveryFailed,
  markDeliveryUnknown,
  recordSynchronousSmtpBounce,
  DELIVERY_SOURCES,
  DELIVERY_STATUSES,
  type DeliveryTransitionResult,
} from "@/lib/deliverability/service";
import { __getDeliverabilityTestFault } from "@/lib/deliverability/test-fault";
import { loadSmtpConfig } from "@/lib/messaging/providers/service-types";
import { assertMarketingPostalAddress } from "@/lib/broadcasts/content";

// ---- Types ----------------------------------------------------------------

export interface CreateBroadcastInput {
  userId: number;
  name: string;
  subject: string;
  htmlContent: string;
  textContent?: string | null;
  audienceType: AudienceType;
  targetGroupId?: number | null;
}

export interface BroadcastSummary {
  id: number;
  broadcastId: string;
  userId: number;
  name: string;
  subject: string;
  audienceType: string;
  targetGroupId: number | null;
  status: string;
  reviewStatus: string;
  scheduledAt: string | null;
  launchedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
  // Derived counts (from BroadcastRecipient rows)
  totalRecipients: number;
  pendingCount: number;
  processingCount: number;
  dispatchingCount: number;
  sentCount: number;
  skippedCount: number;
  failedCount: number;
  // H11 (deep audit): admin review preview signals — set ONLY by
  // listPendingReviews (the admin review list). A bounded content excerpt +
  // link inventory count so the reviewer gets a risk signal at list level;
  // the FULL content lives in getBroadcastReviewDetail.
  contentPreview?: string | null;
  linkCount?: number;
}

export interface PreviewResult {
  total: number;
  eligible: number;
  unknown: number;
  unsubscribed: number;
  suppressed: number;
}

export interface LaunchResult {
  launched: boolean;
  broadcastId: string;
  status: string;
  reviewStatus: string;
  recipientCount: number;
  requiresReview: boolean;
}

export class BroadcastValidationError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "BroadcastValidationError";
  }
}

/**
 * Thrown when a retried request carries the same idempotency key but a
 * different mutable payload than the original. Route handlers should map this
 * to a 409 `idempotency_conflict` response.
 */
export class IdempotencyConflictError extends Error {
  constructor(message = "Idempotency key reused with conflicting request payload.") {
    super(message);
    this.name = "IdempotencyConflictError";
  }
}

// ---- Capability gate (BROADCAST_EMAILS) -----------------------------------

/**
 * Enforce BROADCAST_EMAILS capability at the service boundary. This is the
 * CENTRAL gate — Dashboard and v1 routes cannot diverge.
 *
 * Null-owner/system v1 keys (userId === null) cannot act as Broadcast tenants.
 * The CONTACTS gate at the route boundary is in ADDITION to this, not a
 * replacement.
 */
async function requireBroadcastAccess(userId: number): Promise<void> {
  const access = await canAccess(userId, FEATURE_KEYS.BROADCAST_EMAILS);
  if (!access.allowed) {
    throw new BroadcastValidationError("Broadcasts not available on your plan.");
  }
}

/**
 * For group audience, also require GROUPS entitlement.
 */
async function requireGroupsAccess(userId: number): Promise<void> {
  const access = await canAccess(userId, FEATURE_KEYS.GROUPS);
  if (!access.allowed) {
    throw new BroadcastValidationError("Groups feature not available on your plan.");
  }
}

// ---- Idempotency helpers --------------------------------------------------

function hashIdempotencyKey(userId: number, operation: string, key: string): string {
  return createHash("sha256").update(`${userId}:${operation}:${key}`).digest("hex");
}

function hashRequestFingerprint(payload: unknown): string {
  // Canonical JSON: stable property order via JSON.stringify (deterministic
  // for primitive key order in V8). Sufficient for detecting same-key-different-body.
  const json = JSON.stringify(payload ?? null);
  return createHash("sha256").update(json).digest("hex");
}

function validateIdempotencyKey(key: string | undefined): string | null {
  if (!key) return null;
  if (key.length < IDEMPOTENCY_KEY_MIN || key.length > IDEMPOTENCY_KEY_MAX) {
    throw new BroadcastValidationError(`Idempotency-Key must be ${IDEMPOTENCY_KEY_MIN}-${IDEMPOTENCY_KEY_MAX} chars.`);
  }
  return key;
}

/**
 * Derive a 64-bit lock key for idempotency serialization.
 * Packs: high 32 bits = userId, low 32 bits = hash(operation + keyHash).
 * Same (userId, operation, keyHash) → same lock key → serialized.
 * Different tenants/operations/keys → independent locks.
 */
function canonicalIdempotencyLockKey(userId: number, operation: string, keyHash: string): bigint {
  const tenant = BigInt(userId) & BigInt("0xffffffff");
  const opHashHex = createHash("sha256").update(`${operation}:${keyHash}`).digest("hex").slice(0, 8);
  const opHash = BigInt(parseInt(opHashHex, 16)) & BigInt("0xffffffff");
  return (tenant << BigInt(32)) | opHash;
}

// ---- Draft CRUD -----------------------------------------------------------

export async function createBroadcast(input: CreateBroadcastInput): Promise<BroadcastSummary> {
  const { userId, name, subject, htmlContent, textContent, audienceType, targetGroupId } = input;

  // Central BROADCAST_EMAILS capability gate (in addition to CONTACTS at route).
  await requireBroadcastAccess(userId);
  if (audienceType === AUDIENCE_TYPES.GROUP) {
    await requireGroupsAccess(userId);
  }

  // Full draft-content validation (used by create AND update — same rules).
  const validation = await validateFullDraft(
    { name, subject, htmlContent, textContent, audienceType, targetGroupId },
    {
      userId,
      verifyGroupOwnership: async (gid, uid) => {
        const g = await db.group.findFirst({ where: { id: gid, userId: uid }, select: { id: true } });
        return !!g;
      },
    },
  );
  if (!validation.valid) {
    throw new BroadcastValidationError(validation.error!);
  }

  const broadcast = await db.broadcast.create({
    data: {
      userId,
      name: name.trim(),
      subject,
      htmlContent,
      textContent: textContent ?? null,
      audienceType,
      targetGroupId: targetGroupId ?? null,
      status: BROADCAST_STATUSES.DRAFT,
      reviewStatus: REVIEW_STATUSES.NOT_REQUIRED,
    },
  });

  return toSummary(broadcast, { totalRecipients: 0, pendingCount: 0, processingCount: 0, dispatchingCount: 0, sentCount: 0, skippedCount: 0, failedCount: 0 });
}

export async function getBroadcast(userId: number, broadcastId: string): Promise<BroadcastSummary | null> {
  // Central access gate (read-only access still requires the capability).
  await requireBroadcastAccess(userId);
  const broadcast = await db.broadcast.findFirst({
    where: { broadcastId, userId },
  });
  if (!broadcast) return null;
  return toSummary(broadcast, await deriveCounts(broadcast.id));
}

export async function listBroadcasts(
  userId: number,
  opts: { page?: number; pageSize?: number; status?: string } = {},
): Promise<{ broadcasts: BroadcastSummary[]; total: number; page: number; pageSize: number }> {
  await requireBroadcastAccess(userId);
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(50, Math.max(1, opts.pageSize ?? 20));
  const where: Record<string, unknown> = { userId };
  if (opts.status) where.status = opts.status;

  const [rows, total] = await Promise.all([
    db.broadcast.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    db.broadcast.count({ where }),
  ]);

  const summaries: BroadcastSummary[] = [];
  for (const row of rows) {
    summaries.push(toSummary(row, await deriveCounts(row.id)));
  }
  return { broadcasts: summaries, total, page, pageSize };
}

export async function updateBroadcast(
  userId: number,
  broadcastId: string,
  updates: { name?: string; subject?: string; htmlContent?: string; textContent?: string | null; audienceType?: AudienceType; targetGroupId?: number | null },
): Promise<BroadcastSummary | null> {
  await requireBroadcastAccess(userId);

  const broadcast = await db.broadcast.findFirst({
    where: { broadcastId, userId },
    select: { id: true, status: true, name: true, subject: true, htmlContent: true, textContent: true, audienceType: true, targetGroupId: true },
  });
  if (!broadcast) return null;

  if (!EDITABLE_STATUSES.has(broadcast.status)) {
    throw new BroadcastValidationError("Broadcast content can only be edited while in draft status.");
  }

  // Build the MERGED draft state and validate the entire resulting state.
  const merged: {
    name: string;
    subject: string;
    htmlContent: string;
    textContent: string | null;
    audienceType: string;
    targetGroupId: number | null;
  } = {
    name: updates.name !== undefined ? updates.name.trim() : broadcast.name,
    subject: updates.subject !== undefined ? updates.subject : broadcast.subject,
    htmlContent: updates.htmlContent !== undefined ? updates.htmlContent : broadcast.htmlContent,
    textContent: updates.textContent !== undefined ? updates.textContent : broadcast.textContent,
    audienceType: updates.audienceType !== undefined ? updates.audienceType : broadcast.audienceType,
    targetGroupId:
      updates.targetGroupId !== undefined
        ? updates.targetGroupId ?? null
        : broadcast.targetGroupId,
  };

  // If audienceType=group in the merged state, also require GROUPS access.
  if (merged.audienceType === AUDIENCE_TYPES.GROUP) {
    await requireGroupsAccess(userId);
  }

  const validation = await validateFullDraft(merged, {
    userId,
    verifyGroupOwnership: async (gid, uid) => {
      const g = await db.group.findFirst({ where: { id: gid, userId: uid }, select: { id: true } });
      return !!g;
    },
  });
  if (!validation.valid) {
    throw new BroadcastValidationError(validation.error!);
  }

  // If audienceType=all_contacts, force targetGroupId to null.
  const data: Record<string, unknown> = {
    name: merged.name,
    subject: merged.subject,
    htmlContent: merged.htmlContent,
    textContent: merged.textContent,
    audienceType: merged.audienceType,
    targetGroupId: merged.audienceType === AUDIENCE_TYPES.ALL_CONTACTS ? null : merged.targetGroupId,
  };

  // ATOMIC edit guard (audited TOCTOU fix): the status filter lives in the
  // UPDATE's WHERE clause, not in a prior read. A concurrent launch that
  // flips draft → queued between our read and this write can no longer land
  // content edits on a non-draft campaign — the CAS simply matches zero rows
  // and we re-read to produce the correct error.
  const updatedCount = await db.broadcast.updateMany({
    where: { id: broadcast.id, userId, status: { in: [...EDITABLE_STATUSES] } },
    data,
  });
  if (updatedCount.count === 0) {
    const current = await db.broadcast.findUnique({
      where: { id: broadcast.id },
      select: { status: true },
    });
    if (!current) return null; // deleted concurrently — same as not found
    throw new BroadcastValidationError("Broadcast content can only be edited while in draft status.");
  }
  const updated = await db.broadcast.findUniqueOrThrow({ where: { id: broadcast.id } });
  return toSummary(updated, await deriveCounts(updated.id));
}

export async function deleteBroadcast(userId: number, broadcastId: string): Promise<boolean> {
  await requireBroadcastAccess(userId);
  const broadcast = await db.broadcast.findFirst({
    where: { broadcastId, userId },
    select: { id: true, status: true },
  });
  if (!broadcast) return false;
  if (broadcast.status !== BROADCAST_STATUSES.DRAFT) {
    throw new BroadcastValidationError("Only draft broadcasts can be deleted. Use cancel instead.");
  }

  // ATOMIC draft-only delete (audited TOCTOU fix): the status filter lives in
  // the DELETE's WHERE clause. A concurrent launch that flips draft → queued
  // between the read above and this write can no longer cascade-delete a
  // queued/sending campaign's recipient snapshot — the CAS matches zero rows
  // and we re-read to produce the correct error.
  const deleted = await db.broadcast.deleteMany({
    where: { id: broadcast.id, userId, status: BROADCAST_STATUSES.DRAFT },
  });
  if (deleted.count === 1) return true;

  // Zero rows matched — either deleted by a concurrent request (idempotent
  // not-found) or its status changed (concurrent launch/review downgrade).
  const current = await db.broadcast.findUnique({
    where: { id: broadcast.id },
    select: { status: true },
  });
  if (!current) return false;
  throw new BroadcastValidationError("Only draft broadcasts can be deleted. Use cancel instead.");
}

// ---- Preview (DB-side aggregation) ---------------------------------------

/**
 * Preview the audience for a broadcast WITHOUT mutating any state.
 * Returns derived eligibility counts based on CURRENT contact consent state.
 *
 * DB-SIDE AGGREGATION: no N+1, no unbounded contact ID lists in memory.
 * Uses a single GROUP BY query on Contact.marketingStatus, plus a single
 * suppression count query that joins Contact ↔ SuppressionEntry.
 *
 * NOTE: preview eligibility may differ from send-time eligibility — consent
 * can change between preview and actual send.
 */
export async function previewBroadcast(userId: number, broadcastId: string): Promise<PreviewResult | null> {
  await requireBroadcastAccess(userId);
  const broadcast = await db.broadcast.findFirst({
    where: { broadcastId, userId },
    select: { id: true, audienceType: true, targetGroupId: true },
  });
  if (!broadcast) return null;

  // DB-side GROUP BY marketingStatus. For group audience, join ContactGroupMembership.
  // We use $queryRawUnsafe with parameterized queries — never string interpolation.
  const groupBySql = broadcast.audienceType === AUDIENCE_TYPES.GROUP
    ? `SELECT c."marketingStatus" AS "marketingStatus", COUNT(*)::int AS cnt FROM "Contact" c
        INNER JOIN "ContactGroupMembership" m ON m."contactId" = c."id" AND m."userId" = c."userId"
        WHERE c."userId" = $1 AND m."groupId" = $2
        GROUP BY c."marketingStatus"`
    : `SELECT "marketingStatus", COUNT(*)::int AS cnt FROM "Contact"
        WHERE "userId" = $1
        GROUP BY "marketingStatus"`;

  const statusRows: { marketingStatus: string; cnt: number }[] = broadcast.audienceType === AUDIENCE_TYPES.GROUP
    ? await db.$queryRawUnsafe(groupBySql, userId, broadcast.targetGroupId)
    : await db.$queryRawUnsafe(groupBySql, userId);

  let total = 0;
  let subscribedCount = 0;
  let unsubscribed = 0;
  let unknown = 0;       // unknown + any other
  for (const row of statusRows) {
    total += row.cnt;
    if (row.marketingStatus === "subscribed") subscribedCount += row.cnt;
    else if (row.marketingStatus === "unsubscribed") unsubscribed += row.cnt;
    else unknown += row.cnt;
  }

  // DB-side count of active suppressions joined to the audience.
  // H8 (deep audit): the join is deliberately NOT tenant-scoped on the
  // SuppressionEntry side for deliverability reasons — an active
  // hard_bounce/complaint recorded by ANY tenant counts (shared sending
  // domain: cross-tenant deliverability suppressions must exclude the
  // recipient from THIS tenant's broadcast too). Same-tenant entries of ANY
  // reason (unsubscribe etc.) still match via the tenant clause.
  const suppressionSql = broadcast.audienceType === AUDIENCE_TYPES.GROUP
    ? `SELECT COUNT(DISTINCT c."email")::int AS cnt FROM "Contact" c
        INNER JOIN "ContactGroupMembership" m ON m."contactId" = c."id" AND m."userId" = c."userId"
        WHERE c."userId" = $1 AND m."groupId" = $2 AND c."marketingStatus" = 'subscribed'
          AND EXISTS (
            SELECT 1 FROM "SuppressionEntry" se
            WHERE se."email" = c."email" AND se."active" = true
              AND (se."userId" = c."userId" OR se."reason" IN ('hard_bounce', 'complaint'))
          ) `
    : `SELECT COUNT(DISTINCT c."email")::int AS cnt FROM "Contact" c
        WHERE c."userId" = $1 AND c."marketingStatus" = 'subscribed'
          AND EXISTS (
            SELECT 1 FROM "SuppressionEntry" se
            WHERE se."email" = c."email" AND se."active" = true
              AND (se."userId" = c."userId" OR se."reason" IN ('hard_bounce', 'complaint'))
          ) `;

  const supRows: { cnt: number }[] = broadcast.audienceType === AUDIENCE_TYPES.GROUP
    ? await db.$queryRawUnsafe(suppressionSql, userId, broadcast.targetGroupId)
    : await db.$queryRawUnsafe(suppressionSql, userId);
  const suppressed = supRows[0]?.cnt ?? 0;

  // MUTUAL EXCLUSION: suppressed contacts are subtracted from eligible.
  // A subscribed + suppressed contact is counted as suppressed, NOT eligible.
  // Categories are mutually exclusive: total = eligible + suppressed + unsubscribed + unknown.
  const eligible = Math.max(0, subscribedCount - suppressed);

  return { total, eligible, unknown, unsubscribed, suppressed };
}

// ---- Launch (DB-side INSERT...SELECT snapshot + freeze) -------------------

/**
 * Launch a broadcast: snapshot the audience (DB-side INSERT...SELECT), freeze
 * content, check review threshold, and transition to queued (or review_pending
 * if over threshold).
 *
 * Idempotent: if called again with the same broadcastId and the broadcast is
 * already launched/snapshotted, returns the existing state without re-snapshotting.
 *
 * Idempotency-Key: if provided, durably dedupes across retries. Same key +
 * different schedule → IdempotencyConflictError (409).
 */
export async function launchBroadcast(
  userId: number,
  broadcastId: string,
  opts: { scheduledAt?: Date | null; idempotencyKey?: string } = {},
): Promise<LaunchResult> {
  await requireBroadcastAccess(userId);

  // STRICT-RECHECK ITEM 19 — fail-closed compliance gate: a broadcast is
  // MARKETING mail and must never launch without a configured physical
  // postal address (CAN-SPAM §5(d)). Refuse BEFORE any state transition so
  // no recipient is ever contacted non-compliantly.
  assertMarketingPostalAddress();

  const idempotencyKey = validateIdempotencyKey(opts.idempotencyKey);
  const keyHash = idempotencyKey ? hashIdempotencyKey(userId, "launch", idempotencyKey) : null;
  const fingerprint = idempotencyKey ? hashRequestFingerprint({ scheduledAt: opts.scheduledAt ?? null }) : null;

  // Pre-check for replay (outside transaction — fast path).
  if (keyHash) {
    const existing = await db.broadcastMutationIdempotency.findUnique({
      where: { userId_operation_idempotencyKeyHash: { userId, operation: "launch", idempotencyKeyHash: keyHash } },
    });
    if (existing) {
      if (existing.targetBroadcastId !== broadcastId) {
        throw new IdempotencyConflictError("Idempotency key reused for a different broadcast.");
      }
      if (existing.requestFingerprint && existing.requestFingerprint !== fingerprint) {
        throw new IdempotencyConflictError("Idempotency key reused with conflicting schedule.");
      }
      // Replay the original outcome.
      const data = existing.resultData as { status?: string; reviewStatus?: string; recipientCount?: number; requiresReview?: boolean; launched?: boolean } | null;
      return {
        launched: data?.launched ?? false,
        broadcastId,
        status: data?.status ?? BROADCAST_STATUSES.QUEUED,
        reviewStatus: data?.reviewStatus ?? REVIEW_STATUSES.NOT_REQUIRED,
        recipientCount: data?.recipientCount ?? 0,
        requiresReview: data?.requiresReview ?? false,
      };
    }
  }

  const broadcast = await db.broadcast.findFirst({
    where: { broadcastId, userId },
    select: { id: true, status: true, audienceType: true, targetGroupId: true, subject: true, htmlContent: true, textContent: true },
  });
  if (!broadcast) {
    throw new BroadcastValidationError("Broadcast not found.");
  }

  // Idempotent: already launched (no idempotency key or key not seen before).
  if (broadcast.status !== BROADCAST_STATUSES.DRAFT) {
    const current = await getBroadcast(userId, broadcastId);
    return {
      launched: false,
      broadcastId,
      status: current?.status ?? broadcast.status,
      reviewStatus: current?.reviewStatus ?? REVIEW_STATUSES.NOT_REQUIRED,
      recipientCount: current?.totalRecipients ?? 0,
      requiresReview: current?.reviewStatus === REVIEW_STATUSES.PENDING,
    };
  }

  // Validate content one more time before launch.
  const contentValidation = validateBroadcastContent({
    subject: broadcast.subject,
    htmlContent: broadcast.htmlContent,
    textContent: broadcast.textContent,
  });
  if (!contentValidation.valid) {
    throw new BroadcastValidationError(contentValidation.error!);
  }

  // DB-side INSERT...SELECT snapshot inside the launch transaction.
  // No full-audience ID array in Node memory. We then count the actual
  // inserted rows for the review threshold check.
  const reviewThreshold = BROADCAST_REVIEW_THRESHOLD;
  const now = new Date();

  try {
    await db.$transaction(async (tx) => {
      // Acquire advisory lock for concurrent idempotency serialization.
      // This ensures two simultaneous calls with the SAME new key are serialized:
      // the first wins the CAS + persists the idempotency record; the second
      // sees the existing record inside the transaction and replays.
      if (keyHash) {
        // Derive a 64-bit lock key from (userId, "launch", keyHash).
        // Use a hash to fit in a single bigint.
        const lockKey = canonicalIdempotencyLockKey(userId, "launch", keyHash);
        await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock($1::bigint)", lockKey.toString());

        // Re-check idempotency INSIDE the transaction (after lock acquisition).
        const existingInside = await tx.broadcastMutationIdempotency.findUnique({
          where: { userId_operation_idempotencyKeyHash: { userId, operation: "launch", idempotencyKeyHash: keyHash } },
        });
        if (existingInside) {
          if (existingInside.targetBroadcastId !== broadcastId) {
            throw new IdempotencyConflictError("Idempotency key reused for a different broadcast.");
          }
          if (existingInside.requestFingerprint && existingInside.requestFingerprint !== fingerprint) {
            throw new IdempotencyConflictError("Idempotency key reused with conflicting schedule.");
          }
          // Replay — the other transaction already launched.
          const data = existingInside.resultData as { status?: string; reviewStatus?: string; recipientCount?: number; requiresReview?: boolean; launched?: boolean } | null;
          return {
            launched: data?.launched ?? false,
            broadcastId,
            status: data?.status ?? BROADCAST_STATUSES.QUEUED,
            reviewStatus: data?.reviewStatus ?? REVIEW_STATUSES.NOT_REQUIRED,
            recipientCount: data?.recipientCount ?? 0,
            requiresReview: data?.requiresReview ?? false,
          };
        }
      }

      // CAS: only transition draft → queued/review_pending.
      let claimed = await tx.broadcast.updateMany({
        where: { id: broadcast.id, status: BROADCAST_STATUSES.DRAFT },
        data: {
          // Tentatively queued — we'll downgrade to review_pending if the count
          // turns out to exceed the threshold.
          status: BROADCAST_STATUSES.QUEUED,
          reviewStatus: REVIEW_STATUSES.NOT_REQUIRED,
          launchedAt: now,
          scheduledAt: opts.scheduledAt ?? null,
        },
      });
      if (claimed.count === 0) {
        // CAS lost — a concurrent launch (different idempotency key, e.g. a
        // double-click where the dashboard minted a fresh key per click)
        // already flipped draft → queued/review_pending. The winner created
        // the recipient snapshot; this call must NOT error (the user's intent
        // — launch this campaign — is already satisfied). Return the CURRENT
        // state as a replay-style success instead of a misleading 400.
        const current = await tx.broadcast.findUnique({
          where: { id: broadcast.id },
          select: { status: true, reviewStatus: true },
        });
        const LAUNCHED_STATES = new Set<string>([
          BROADCAST_STATUSES.QUEUED,
          BROADCAST_STATUSES.REVIEW_PENDING,
          BROADCAST_STATUSES.SENDING,
          BROADCAST_STATUSES.PAUSED_QUOTA,
          BROADCAST_STATUSES.COMPLETED,
        ]);
        if (current && LAUNCHED_STATES.has(current.status)) {
          const recipientCount = await tx.broadcastRecipient.count({
            where: { broadcastId: broadcast.id },
          });
          return {
            launched: false, // we did not launch it — a concurrent request did
            broadcastId,
            status: current.status,
            reviewStatus: current.reviewStatus,
            recipientCount,
            requiresReview: current.status === BROADCAST_STATUSES.REVIEW_PENDING,
          };
        }
        // Re-audit BC-A5 — the CAS winner ABORTED (its transaction rolled
        // back and the row is still draft). The old code threw "Broadcast is
        // no longer in draft status (concurrent launch)" — a FALSE statement
        // about a still-draft broadcast. Retry the CAS once instead.
        if (current && current.status === BROADCAST_STATUSES.DRAFT) {
          claimed = await tx.broadcast.updateMany({
            where: { id: broadcast.id, status: BROADCAST_STATUSES.DRAFT },
            data: {
              status: BROADCAST_STATUSES.QUEUED,
              reviewStatus: REVIEW_STATUSES.NOT_REQUIRED,
              launchedAt: now,
              scheduledAt: opts.scheduledAt ?? null,
            },
          });
        }
        if (claimed.count === 0) {
          throw new BroadcastValidationError("Broadcast is no longer in draft status (concurrent launch).");
        }
      }

      // DB-side audience snapshot via INSERT...SELECT...ON CONFLICT DO NOTHING.
      if (broadcast.audienceType === AUDIENCE_TYPES.ALL_CONTACTS) {
        await tx.$executeRawUnsafe(
          `INSERT INTO "BroadcastRecipient" ("userId", "broadcastId", "contactOwnerUserId", "contactId", "status", "createdAt", "updatedAt")
           SELECT $1, $2, "userId", "id", 'pending', NOW(), NOW() FROM "Contact"
           WHERE "userId" = $1
           ON CONFLICT DO NOTHING`,
          userId,
          broadcast.id,
        );
      } else if (broadcast.audienceType === AUDIENCE_TYPES.GROUP && broadcast.targetGroupId) {
        await tx.$executeRawUnsafe(
          `INSERT INTO "BroadcastRecipient" ("userId", "broadcastId", "contactOwnerUserId", "contactId", "status", "createdAt", "updatedAt")
           SELECT $1, $2, m."userId", m."contactId", 'pending', NOW(), NOW()
           FROM "ContactGroupMembership" m
           INNER JOIN "Contact" c ON c."id" = m."contactId" AND c."userId" = m."userId"
           WHERE m."userId" = $1 AND m."groupId" = $3
           ON CONFLICT DO NOTHING`,
          userId,
          broadcast.id,
          broadcast.targetGroupId,
        );
      }

      // Count the actual inserted rows for the review threshold check.
      const recipientCount = await tx.broadcastRecipient.count({ where: { broadcastId: broadcast.id } });
      const requiresReview = recipientCount > reviewThreshold;

      if (requiresReview) {
        await tx.broadcast.update({
          where: { id: broadcast.id },
          data: {
            status: BROADCAST_STATUSES.REVIEW_PENDING,
            reviewStatus: REVIEW_STATUSES.PENDING,
          },
        });
      }

      // Persist the idempotency outcome (same transaction — atomic with state change).
      if (idempotencyKey) {
        const keyHash = hashIdempotencyKey(userId, "launch", idempotencyKey);
        const fingerprint = hashRequestFingerprint({ scheduledAt: opts.scheduledAt ?? null });
        try {
          await tx.broadcastMutationIdempotency.create({
            data: {
              userId,
              operation: "launch",
              targetBroadcastId: broadcastId,
              idempotencyKeyHash: keyHash,
              requestFingerprint: fingerprint,
              resultStatus: "applied",
              resultData: {
                launched: true,
                status: requiresReview ? BROADCAST_STATUSES.REVIEW_PENDING : BROADCAST_STATUSES.QUEUED,
                reviewStatus: requiresReview ? REVIEW_STATUSES.PENDING : REVIEW_STATUSES.NOT_REQUIRED,
                recipientCount,
                requiresReview,
              },
            },
          });
        } catch (err: any) {
          // P2002 — concurrent same-key insert races us. The tx is now dead,
          // so we let the error propagate OUT of $transaction; we'll handle
          // it below by reading the existing record.
          if (err?.code === "P2002") throw err;
          throw err;
        }
      }
    });
  } catch (err: any) {
    if (err?.code === "P2002" && idempotencyKey) {
      // Concurrent idempotency insert race — read the existing record.
      const keyHash = hashIdempotencyKey(userId, "launch", idempotencyKey);
      const existing = await db.broadcastMutationIdempotency.findUnique({
        where: { userId_operation_idempotencyKeyHash: { userId, operation: "launch", idempotencyKeyHash: keyHash } },
      });
      if (existing) {
        if (existing.targetBroadcastId !== broadcastId) {
          throw new IdempotencyConflictError("Idempotency key reused for a different broadcast.");
        }
        const data = existing.resultData as { status?: string; reviewStatus?: string; recipientCount?: number; requiresReview?: boolean; launched?: boolean } | null;
        return {
          launched: data?.launched ?? false,
          broadcastId,
          status: data?.status ?? BROADCAST_STATUSES.QUEUED,
          reviewStatus: data?.reviewStatus ?? REVIEW_STATUSES.NOT_REQUIRED,
          recipientCount: data?.recipientCount ?? 0,
          requiresReview: data?.requiresReview ?? false,
        };
      }
    }
    throw err;
  }

  // Read back the final state to return accurate counts.
  const finalBroadcast = await db.broadcast.findFirst({
    where: { id: broadcast.id },
    select: { status: true, reviewStatus: true },
  });
  const finalCount = await db.broadcastRecipient.count({ where: { broadcastId: broadcast.id } });
  const requiresReview = finalCount > reviewThreshold;

  return {
    launched: true,
    broadcastId,
    status: finalBroadcast?.status ?? (requiresReview ? BROADCAST_STATUSES.REVIEW_PENDING : BROADCAST_STATUSES.QUEUED),
    reviewStatus: finalBroadcast?.reviewStatus ?? (requiresReview ? REVIEW_STATUSES.PENDING : REVIEW_STATUSES.NOT_REQUIRED),
    recipientCount: finalCount,
    requiresReview,
  };
}

// ---- Cancel (idempotent) --------------------------------------------------

/**
 * Cancel a broadcast. Idempotent — cancelling an already-cancelled broadcast
 * is a no-op.
 *
 * Cancellable statuses: review_pending, queued, sending, paused_quota.
 * Already-terminal statuses (completed, cancelled, rejected, failed) return
 * the current state without error.
 *
 * Idempotency-Key: if provided, durably dedupes across retries.
 */
export async function cancelBroadcast(
  userId: number,
  broadcastId: string,
  opts: { idempotencyKey?: string } = {},
): Promise<{ cancelled: boolean; broadcastId: string; status: string }> {
  await requireBroadcastAccess(userId);

  const idempotencyKey = validateIdempotencyKey(opts.idempotencyKey);
  const keyHash = idempotencyKey ? hashIdempotencyKey(userId, "cancel", idempotencyKey) : null;

  if (idempotencyKey) {
    const keyHash = hashIdempotencyKey(userId, "cancel", idempotencyKey);
    const fingerprint = hashRequestFingerprint({});
    const existing = await db.broadcastMutationIdempotency.findUnique({
      where: { userId_operation_idempotencyKeyHash: { userId, operation: "cancel", idempotencyKeyHash: keyHash } },
    });
    if (existing) {
      if (existing.targetBroadcastId !== broadcastId) {
        throw new IdempotencyConflictError("Idempotency key reused for a different broadcast.");
      }
      // Ignore requestFingerprint for cancel — payload is empty.
      const data = existing.resultData as { cancelled?: boolean; status?: string } | null;
      return { cancelled: data?.cancelled ?? false, broadcastId, status: data?.status ?? BROADCAST_STATUSES.CANCELLED };
    }
  }

  const broadcast = await db.broadcast.findFirst({
    where: { broadcastId, userId },
    select: { id: true, status: true },
  });
  if (!broadcast) {
    throw new BroadcastValidationError("Broadcast not found.");
  }

  const now = new Date();
  let cancelled = false;
  let newStatus = broadcast.status;

  // Everything happens inside ONE transaction with the advisory lock held.
  // The idempotency outcome is persisted BEFORE commit, eliminating the
  // post-lock race where Worker B could see no idempotency record while
  // Worker A hasn't yet persisted it.
  try {
    await db.$transaction(async (tx) => {
      if (keyHash) {
        const lockKey = canonicalIdempotencyLockKey(userId, "cancel", keyHash);
        await tx.$executeRawUnsafe("SELECT pg_advisory_xact_lock($1::bigint)", lockKey.toString());

        // Re-check idempotency INSIDE the transaction (after lock acquisition).
        const existingInside = await tx.broadcastMutationIdempotency.findUnique({
          where: { userId_operation_idempotencyKeyHash: { userId, operation: "cancel", idempotencyKeyHash: keyHash } },
        });
        if (existingInside) {
          if (existingInside.targetBroadcastId !== broadcastId) {
            throw new IdempotencyConflictError("Idempotency key reused for a different broadcast.");
          }
          const data = existingInside.resultData as { cancelled?: boolean; status?: string } | null;
          cancelled = data?.cancelled ?? false;
          newStatus = data?.status ?? BROADCAST_STATUSES.CANCELLED;
          return;
        }
      }

      // Evaluate current Broadcast state inside the locked transaction.
      const currentBroadcast = await tx.broadcast.findFirst({
        where: { id: broadcast.id },
        select: { status: true },
      });
      if (!currentBroadcast || !CANCELLABLE_STATUSES.has(currentBroadcast.status)) {
        // Already terminal — no-op. Persist the no-op outcome under the lock.
        cancelled = false;
        newStatus = currentBroadcast?.status ?? broadcast.status;
      } else {
        const result = await tx.broadcast.updateMany({
          where: { id: broadcast.id, status: { in: [...CANCELLABLE_STATUSES] } },
          data: {
            status: BROADCAST_STATUSES.CANCELLED,
            cancelledAt: now,
          },
        });
        cancelled = result.count === 1;
        newStatus = cancelled ? BROADCAST_STATUSES.CANCELLED : currentBroadcast.status;
      }

      // Re-audit BC-A5 — a cancelled campaign must not leave PENDING
      // recipients behind: they can never be claimed (the scheduler never
      // selects a cancelled campaign), so pendingCount stayed > 0 forever and
      // the derived recipient counts lied about the campaign. Terminal-ize
      // them INSIDE the same transaction (never re-claimed, never sent).
      if (cancelled) {
        await tx.broadcastRecipient.updateMany({
          where: { broadcastId: broadcast.id, status: RECIPIENT_STATUSES.PENDING },
          data: {
            status: RECIPIENT_STATUSES.SKIPPED,
            skipReason: SKIP_REASONS.BROADCAST_CANCELLED,
            updatedAt: now,
          },
        });
      }

      // Persist idempotency outcome INSIDE the same transaction, while the lock is held.
      if (keyHash) {
        await tx.broadcastMutationIdempotency.create({
          data: {
            userId,
            operation: "cancel",
            targetBroadcastId: broadcastId,
            idempotencyKeyHash: keyHash,
            requestFingerprint: hashRequestFingerprint({}),
            resultStatus: "applied",
            resultData: { cancelled, status: newStatus },
          },
        });
      }
    });
  } catch (err: any) {
    if (err instanceof IdempotencyConflictError) throw err;
    // P2002 means a concurrent cancel with the same key already committed
    // — re-read and replay.
    if (err?.code === "P2002" && keyHash) {
      const existing = await db.broadcastMutationIdempotency.findUnique({
        where: { userId_operation_idempotencyKeyHash: { userId, operation: "cancel", idempotencyKeyHash: keyHash } },
      });
      if (existing) {
        const data = existing.resultData as { cancelled?: boolean; status?: string } | null;
        return { cancelled: data?.cancelled ?? false, broadcastId, status: data?.status ?? BROADCAST_STATUSES.CANCELLED };
      }
    }
    throw err;
  }

  return { cancelled, broadcastId, status: newStatus };
}


// ---- Recipient claiming (atomic CAS) --------------------------------------

/**
 * Atomically claim a batch of pending recipients for processing.
 * Uses CAS (updateMany WHERE status=pending) + row-level locking.
 *
 * Only successfully claimed rows may be processed. Stale locks are recovered
 * by `recoverStaleRecipients()` (processing only — NOT dispatching).
 */
export async function claimRecipientBatch(broadcastId: number, workerId: string, batchSize: number = BROADCAST_BATCH_SIZE): Promise<number[]> {
  // Re-audit BC-A1-b — capped rows are not claim candidates at all (belt and
  // braces alongside recoverStaleRecipients' terminal-fail at the cap).
  const candidates = await db.broadcastRecipient.findMany({
    where: { broadcastId, status: RECIPIENT_STATUSES.PENDING, attempts: { lt: MAX_RECIPIENT_ATTEMPTS } },
    orderBy: { id: "asc" },
    take: batchSize,
    select: { id: true },
  });

  const claimedIds: number[] = [];
  const now = new Date();
  for (const candidate of candidates) {
    const result = await db.broadcastRecipient.updateMany({
      where: { id: candidate.id, status: RECIPIENT_STATUSES.PENDING },
      data: {
        status: RECIPIENT_STATUSES.PROCESSING,
        lockedAt: now,
        lockedBy: workerId,
      },
    });
    if (result.count === 1) {
      claimedIds.push(candidate.id);
    }
  }
  return claimedIds;
}

/**
 * Recover stale PROCESSING claims: processing → pending WHERE lockedAt < cutoff.
 * A stale worker must NEVER overwrite a newer worker's terminal result.
 *
 * This function ONLY recovers `processing` rows — it MUST NOT recover
 * `dispatching` rows. Dispatching rows have entered the durable exclusive
 * dispatch state and may have called the provider — auto-requeue could
 * double-send. Stale dispatching rows are handled by recoverAbandonedDispatches().
 */
export async function recoverStaleRecipients(): Promise<number> {
  const cutoff = new Date(Date.now() - BROADCAST_STALE_LOCK_TIMEOUT_MS);
  const stale = await db.broadcastRecipient.findMany({
    where: { status: RECIPIENT_STATUSES.PROCESSING, lockedAt: { lt: cutoff } },
    select: { id: true, attempts: true },
  });
  let recovered = 0;
  const now = new Date();
  for (const row of stale) {
    // Re-audit BC-A1-b — the re-pend is ATTEMPTS-BOUNDED. Pre-dispatch
    // exceptions (JWE mint failure, eligibility DB error, ...) used to leave
    // the row in `processing` with attempts untouched (attempts was only
    // incremented at the dispatching CAS), so recoverStaleRecipients
    // re-pended it unconditionally and claimRecipientBatch re-claimed it:
    // a PERSISTENT pre-dispatch failure looped claim→throw→stale-repend
    // every cycle forever, wedging the campaign in `sending` with no
    // diagnostic. Claim-phase failures now consume attempt slots too; at
    // the cap the row goes TERMINAL failed (never re-queued).
    if (row.attempts >= MAX_RECIPIENT_ATTEMPTS) {
      const failed = await db.broadcastRecipient.updateMany({
        where: { id: row.id, status: RECIPIENT_STATUSES.PROCESSING, lockedAt: { lt: cutoff } },
        data: {
          status: RECIPIENT_STATUSES.FAILED,
          errorCode: SEND_ERROR_CODES.UNKNOWN,
          attemptedAt: now,
          failedAt: now,
        },
      });
      if (failed.count === 1) recovered++;
      continue;
    }
    const result = await db.broadcastRecipient.updateMany({
      where: { id: row.id, status: RECIPIENT_STATUSES.PROCESSING, lockedAt: { lt: cutoff } },
      data: {
        status: RECIPIENT_STATUSES.PENDING,
        lockedAt: null,
        lockedBy: null,
        attempts: { increment: 1 },
      },
    });
    if (result.count === 1) recovered++;
  }
  return recovered;
}

/**
 * Recover abandoned DISPATCHING rows: dispatching → failed WHERE lockedAt <
 * dispatchTimeout. NEVER auto-requeue — the outcome is ambiguous (provider
 * may have been called). Transition to terminal `failed` with
 * errorCode=provider_outcome_unknown.
 *
 * BLOCKER #3 — SKIP `unknown` DELIVERY RECIPIENTS:
 *   If a stale DISPATCHING recipient has an EmailDelivery row in `unknown`
 *   state, the provider.send() SUCCEEDED but DB persistence failed. The
 *   external email MAY have been delivered. Auto-failing the recipient
 *   would incorrectly count it as a provider failure. We skip these
 *   recipients — they stay in DISPATCHING and require manual intervention
 *   (or a future webhook event that advances the EmailDelivery to a
 *   concrete terminal state). The `unknown` state is never auto-retried.
 *
 * This function is SEPARATE from recoverStaleRecipients() and uses a longer
 * timeout (30 min) to give even slow providers time to complete.
 */
export async function recoverAbandonedDispatches(): Promise<number> {
  const cutoff = new Date(Date.now() - BROADCAST_DISPATCH_TIMEOUT_MS);
  const stale = await db.broadcastRecipient.findMany({
    where: { status: RECIPIENT_STATUSES.DISPATCHING, lockedAt: { lt: cutoff } },
    select: { id: true, userId: true },
  });
  let recovered = 0;
  const now = new Date();
  for (const row of stale) {
    // BLOCKER #3: skip recipients whose EmailDelivery is in `unknown` state.
    // Provider.send() succeeded but DB persistence failed — the email may
    // have been delivered. Auto-failing would be incorrect.
    //
    // Re-audit BC-A1 — the skip is TIME-BOUNDED. No operator surface resolves
    // `unknown` rows and (with the default SMTP provider) no webhook ever
    // advances them: the recipient stayed DISPATCHING forever, the campaign
    // never finalized, and the scheduler selected the zombie campaign every
    // cron tick. After BROADCAST_UNKNOWN_HARD_AGE_MS the recipient goes
    // TERMINAL failed/provider_outcome_unknown (audit fields preserved —
    // never re-queued, never re-sent; the ambiguous outcome is disclosed in
    // the errorCode).
    const unknownDelivery = await db.emailDelivery.findFirst({
      where: {
        userId: row.userId,
        broadcastRecipientId: row.id,
        currentStatus: DELIVERY_STATUSES.UNKNOWN,
      },
      select: { id: true, createdAt: true },
    });
    const unknownStillPending =
      unknownDelivery !== null &&
      Date.now() - unknownDelivery.createdAt.getTime() < BROADCAST_UNKNOWN_HARD_AGE_MS;
    if (unknownStillPending) {
      // Skip — leave in DISPATCHING for manual intervention. The recipient
      // is NOT retried (dispatching is terminal w.r.t. auto-requeue).
      continue;
    }

    const result = await db.broadcastRecipient.updateMany({
      where: { id: row.id, status: RECIPIENT_STATUSES.DISPATCHING, lockedAt: { lt: cutoff } },
      data: {
        status: RECIPIENT_STATUSES.FAILED,
        errorCode: SEND_ERROR_CODES.PROVIDER_OUTCOME_UNKNOWN,
        attemptedAt: now,
        failedAt: now,
        // Leave lockedBy/lockedAt intact for audit — the row is now terminal.
      },
    });
    if (result.count === 1) recovered++;
  }
  return recovered;
}

// ---- Send processing ------------------------------------------------------

export interface ProcessResult {
  processed: number;
  sent: number;
  skipped: number;
  failed: number;
  quotaPaused: boolean;
  /**
   * True iff the broadcast transitioned to `completed` during this invocation.
   * Cron accounting counts this flag, NOT `processed === 0`.
   */
  finalized: boolean;
}

/**
 * Deterministic, starvation-free selection of due campaigns for the queue
 * processor.
 *
 * Contract (audited defects fixed here):
 *   1. STABLE ORDERING — createdAt asc, id asc (launch order). A Postgres
 *      unordered LIMIT is not FIFO: with more due campaigns than the batch
 *      size, some campaigns could be starved indefinitely.
 *   2. QUOTA-PAUSED STABILITY — a `paused_quota` campaign with a FUTURE
 *      `quotaResumeAt` is EXCLUDED. It stays in its stable paused state
 *      (no per-tick status flip-flop, no 2 writes + full pipeline per minute
 *      for up to a month) and does not occupy selection slots that active
 *      queued campaigns need.
 *   3. SCHEDULING GATE — future-scheduled campaigns are excluded (same as
 *      the per-campaign re-check inside processBroadcast).
 */
export async function selectDueBroadcastIds(limit = 10): Promise<number[]> {
  const now = new Date();
  const rows = await db.broadcast.findMany({
    where: {
      AND: [
        { status: { in: [BROADCAST_STATUSES.QUEUED, BROADCAST_STATUSES.PAUSED_QUOTA, BROADCAST_STATUSES.SENDING] } },
        // Future-scheduled campaigns are not due yet.
        { OR: [{ scheduledAt: null }, { scheduledAt: { lte: now } }] },
        // Quota-paused campaigns retry only at/after their resume time.
        {
          OR: [
            { status: { not: BROADCAST_STATUSES.PAUSED_QUOTA } },
            { quotaResumeAt: null },
            { quotaResumeAt: { lte: now } },
          ],
        },
      ],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true },
    take: limit, // Bounded per invocation.
  });
  return rows.map((r) => r.id);
}

/**
 * Compute the bounded quota-retry time when a campaign pauses for quota
 * exhaustion.
 *
 * - Normal case: the entitlements engine's `resetAt` (next quota period
 *   start) — the campaign resumes exactly when quota is available again.
 * - Unknown resetAt (engine could not determine it): a bounded 1-hour
 *   backoff instead of an unbounded retry loop.
 * - Floor of 5 minutes: even if resetAt is (stale-)in the past, the next
 *   retry is at least 5 minutes away — never a per-tick hot loop.
 */
export function computeQuotaResumeAt(resetAt: Date | null, now = new Date()): Date {
  const target = resetAt ? resetAt.getTime() : now.getTime() + 60 * 60 * 1000;
  const floored = Math.max(target, now.getTime() + 5 * 60 * 1000);
  return new Date(floored);
}

/**
 * Process a single broadcast: claim a batch, send each recipient, finalize.
 *
 * Per-recipient flow:
 *   1. Verify parent broadcast not cancelled.
 *   2. Re-read Contact (may have been deleted → contactId null).
 *   3. Check Phase 9 marketing eligibility (subscribed AND not suppressed).
 *   4. Generate per-recipient unsubscribe token (JWE).
 *   5. Render content with per-recipient variables.
 *   6. CAS processing → dispatching WHERE lockedBy=workerId (durable exclusive dispatch).
 *   7. Reserve BROADCAST_EMAILS quota (atomic CAS) — AFTER dispatching CAS but
 *      BEFORE provider call.
 *      - If quota denied with reason=quota_exhausted → pause broadcast +
 *        transition dispatching → pending (no external attempt occurred).
 *      - If quota denied with reason=rate_limited → recipient stays pending,
 *        broadcast stays in `sending` state.
 *      - DB/entitlement errors → terminal `failed` with safe error code.
 *   8. Dispatch via provider abstraction.
 *   9. Terminal CAS: dispatching → sent|skipped|failed WHERE lockedBy=workerId.
 *
 * Quota: skipped recipients consume NO quota. A real provider attempt
 * consumes exactly 1. Idempotent replays consume no second quota.
 */
export async function processBroadcast(broadcastId: number, provider?: EmailProvider): Promise<ProcessResult> {
  const result: ProcessResult = { processed: 0, sent: 0, skipped: 0, failed: 0, quotaPaused: false, finalized: false };

  // Recover stale processing rows (NOT dispatching — those are ambiguous).
  await recoverStaleRecipients();
  // Recover abandoned dispatching rows (terminal failed, no auto-requeue).
  await recoverAbandonedDispatches();

  const workerId = randomUUID();
  const broadcast = await db.broadcast.findUnique({
    where: { id: broadcastId },
    select: { id: true, userId: true, status: true, scheduledAt: true, subject: true, htmlContent: true, textContent: true },
  });
  if (!broadcast) return result;

  // Don't process cancelled broadcasts.
  if (broadcast.status === BROADCAST_STATUSES.CANCELLED) return result;

  // Don't process review_pending or rejected broadcasts.
  if (broadcast.status === BROADCAST_STATUSES.REVIEW_PENDING || broadcast.status === BROADCAST_STATUSES.REJECTED) return result;

  // Don't process future-scheduled broadcasts.
  if (broadcast.scheduledAt && broadcast.scheduledAt.getTime() > Date.now()) return result;

  // Transition queued/paused_quota → sending (CAS). Clearing quotaResumeAt on
  // resume: the campaign is leaving its stable paused state and will either
  // send (quota reset — the intended resume path) or re-pause with a FRESH,
  // monotonic resume time (bounded backoff).
  if (broadcast.status === BROADCAST_STATUSES.QUEUED || broadcast.status === BROADCAST_STATUSES.PAUSED_QUOTA) {
    await db.broadcast.updateMany({
      where: { id: broadcast.id, status: { in: [BROADCAST_STATUSES.QUEUED, BROADCAST_STATUSES.PAUSED_QUOTA] } },
      data: { status: BROADCAST_STATUSES.SENDING, startedAt: new Date(), quotaResumeAt: null },
    });
  }

  // Claim a batch.
  const recipientIds = await claimRecipientBatch(broadcast.id, workerId, BROADCAST_BATCH_SIZE);
  if (recipientIds.length === 0) {
    // Maybe finalize.
    result.finalized = await tryFinalizeBroadcast(broadcast.id, workerId);
    return result;
  }

  const emailProvider = provider ?? getEmailProviderForService("broadcast");

  // STRICT-RECHECK ITEM 19 (belt-and-braces): launchBroadcast already refuses
  // to launch without a configured physical postal address, but enforce again
  // at DISPATCH time so a long-running campaign (or an operator unsetting the
  // env after launch) can never emit a marketing email without the CAN-SPAM
  // §5(d) footer. Fail-closed: this tick throws, the queue route isolates
  // the failure per campaign, and the campaign resumes when the operator
  // configures the address.
  assertMarketingPostalAddress();

  for (let idx = 0; idx < recipientIds.length; idx++) {
    const recipientId = recipientIds[idx];
    result.processed++;
    // STRICT-RECHECK ITEM 20 — ERROR ISOLATION: one recipient's unexpected
    // exception must NEVER abort the remaining batch (previously a single
    // throw — e.g. a JWE mint failure or a DB write error — skipped every
    // remaining recipient until the next cron tick and made the whole-tick
    // handler fail). The thrown-for recipient stays in its claimed state:
    // processing rows are re-pended by recoverStaleRecipients(); dispatching
    // rows are terminal-failed by recoverAbandonedDispatches() — exactly the
    // worker-crash semantics the recovery machinery already owns.
    try {
      await processRecipient(broadcast, recipientId, workerId, emailProvider, result);
    } catch {
      console.error("[broadcast] safe_error_code: recipient_processing_error", {
        broadcastId: broadcast.id,
        recipientId,
      });
    }
    // Quota exhausted mid-batch: STOP. The campaign is paused and the pause
    // path has re-pended the triggering recipient — but the REMAINING
    // claimed recipients of THIS batch are still `processing`/locked by this
    // worker. They must be re-pended too (deep-audit M-BA-3: the old code
    // left them claimed until the 10-minute stale-recovery sweep — invisible
    // in-flight state during the pause; the campaign could never finalize
    // cleanly after quota reset). Then break with a clear resume condition
    // (quotaResumeAt) instead of churning the rest of the batch through
    // contact reads + eligibility + mint + render + quota transactions just
    // to be denied again.
    if (result.quotaPaused) {
      const remaining = recipientIds.slice(idx + 1);
      if (remaining.length > 0) {
        await db.broadcastRecipient.updateMany({
          where: {
            id: { in: remaining },
            status: RECIPIENT_STATUSES.PROCESSING,
            lockedBy: workerId,
          },
          data: {
            status: RECIPIENT_STATUSES.PENDING,
            lockedBy: null,
            lockedAt: null,
          },
        });
      }
      break;
    }
  }

  // Try to finalize after the batch.
  result.finalized = await tryFinalizeBroadcast(broadcast.id, workerId);

  return result;
}

async function processRecipient(
  broadcast: { id: number; userId: number; subject: string; htmlContent: string; textContent: string | null },
  recipientId: number,
  workerId: string,
  provider: EmailProvider,
  result: ProcessResult,
): Promise<void> {
  const recipient = await db.broadcastRecipient.findUnique({
    where: { id: recipientId },
    // attempts is part of the identity for the attempt-scoped refund tokens
    // (RE-AUDIT round 2 — see the requeue/cap refund blocks below).
    select: { id: true, userId: true, broadcastId: true, contactId: true, contactOwnerUserId: true, status: true, lockedBy: true, attempts: true },
  });
  if (!recipient || recipient.status !== RECIPIENT_STATUSES.PROCESSING || recipient.lockedBy !== workerId) {
    return; // Lost ownership — stale worker.
  }

  // Re-check parent broadcast state.
  const parent = await db.broadcast.findUnique({
    where: { id: broadcast.id },
    select: { status: true },
  });
  if (parent?.status === BROADCAST_STATUSES.CANCELLED) {
    const won = await markRecipientSkipped(recipientId, workerId, SKIP_REASONS.BROADCAST_CANCELLED);
    if (won) result.skipped++;
    return;
  }

  // Handle null Contact reference (Contact was deleted after snapshot).
  // The composite FK nullified (contactOwnerUserId, contactId) on Contact deletion.
  // CHECK constraint ensures both are null or both are present — one check suffices.
  if (recipient.contactId === null || recipient.contactOwnerUserId === null) {
    const won2 = await markRecipientSkipped(recipientId, workerId, SKIP_REASONS.CONTACT_NOT_FOUND);
    if (won2) result.skipped++;
    return;
  }

  const contact = await db.contact.findFirst({
    where: { id: recipient.contactId, userId: recipient.contactOwnerUserId },
    select: { id: true, email: true, name: true },
  });
  if (!contact) {
    const won = await markRecipientSkipped(recipientId, workerId, SKIP_REASONS.CONTACT_NOT_FOUND);
    if (won) result.skipped++;
    return;
  }

  // Check Phase 9 marketing eligibility immediately before dispatch.
  const eligibility = await getMarketingEligibility(recipient.userId, recipient.contactId);
  if (!eligibility.eligible) {
    const reason = eligibility.reason === "suppressed" ? SKIP_REASONS.SUPPRESSED : SKIP_REASONS.NOT_SUBSCRIBED;
    const won3 = await markRecipientSkipped(recipientId, workerId, reason);
    if (won3) result.skipped++;
    return;
  }

  // Generate per-recipient unsubscribe token (JWE).
  const token = await mintUnsubscribeToken({
    userId: recipient.userId,
    contactId: contact.id,
    email: contact.email,
  });
  const unsubscribeUrl = buildUnsubscribeUrl(token);
  const listUnsubscribeHeader = buildListUnsubscribeHeader(token);

  // Render content with per-recipient variables + final sanitization.
  const rendered = renderBroadcastContent({
    subject: broadcast.subject,
    htmlContent: broadcast.htmlContent,
    textContent: broadcast.textContent,
    contactId: contact.id,
    contactEmail: contact.email,
    contactName: contact.name,
    unsubscribeUrl,
  });
  if (!rendered.ok) {
    const won4 = await markRecipientFailed(recipientId, workerId, SEND_ERROR_CODES.CONTENT_RENDER_ERROR);
    if (won4) result.failed++;
    return;
  }

  // Reserve BROADCAST_EMAILS quota (atomic CAS) AFTER the dispatching CAS but
  // BEFORE the provider call.
  //
  // Order rationale:
  //   1. CAS processing → dispatching WHERE lockedBy=workerId (durable exclusive
  //      dispatch state). ONLY the winner of this CAS may proceed.
  //   2. checkUsage() (atomic CAS — consumes quota if allowed). If the winner
  //      is denied quota, it transitions dispatching → pending safely (no
  //      external attempt occurred).
  //   3. provider.send() — only if both 1 and 2 succeed.
  //
  // Stale-worker safety:
  //   - The dispatching CAS uniquely assigns the recipient to one worker. A
  //     stale worker CANNOT re-enter dispatching (the row is already there).
  //   - recoverStaleRecipients() does NOT touch dispatching rows.
  //   - recoverAbandonedDispatches() transitions stale dispatching → terminal
  //     `failed` with errorCode=provider_outcome_unknown — never to pending.
  //
  // Quota correctness:
  //   - Only the dispatching winner consumes quota (the loser doesn't even
  //     reach the checkUsage call).
  //   - If quota is denied AFTER the CAS, the winner transitions dispatching →
  //     pending safely (no provider call) — the recipient is re-claimable
  //     when quota resets.

  // CAS processing → dispatching WHERE lockedBy=workerId (durable exclusive dispatch).
  // ONLY the worker that wins this CAS may call provider.send().
  // Refresh lockedAt so the dispatch timeout measures from dispatch start,
  // not from the earlier processing claim.
  // STRICT-RECHECK ITEM 20 — attempts increments HERE (one per real provider
  // dispatch), so the bounded re-queue below is capped by
  // MAX_RECIPIENT_ATTEMPTS total provider attempts per recipient.
  const dispatchingCas = await db.broadcastRecipient.updateMany({
    where: { id: recipientId, status: RECIPIENT_STATUSES.PROCESSING, lockedBy: workerId },
    data: {
      status: RECIPIENT_STATUSES.DISPATCHING,
      lockedAt: new Date(),
      attempts: { increment: 1 },
    },
  });
  if (dispatchingCas.count !== 1) {
    // Lost the CAS — another worker already took over, or row is no longer in
    // processing state. This worker must NOT consume quota or call provider.send().
    return;
  }

  // Re-check parent cancellation AFTER winning dispatching CAS, BEFORE quota/provider.
  // This minimizes the cancellation race window.
  const parentAfterDispatch = await db.broadcast.findUnique({
    where: { id: broadcast.id },
    select: { status: true },
  });
  if (parentAfterDispatch?.status === BROADCAST_STATUSES.CANCELLED) {
    const won = await markRecipientSkippedFromDispatching(recipientId, workerId, SKIP_REASONS.BROADCAST_CANCELLED);
    if (won) result.skipped++;
    return;
  }

  // Re-audit BC-A4 — POST-CLAIM SUPPRESSION RECHECK (mirrors M-Messaging-4 on
  // the transactional path). The pre-claim eligibility check (above) ran
  // BEFORE the JWE mint, the render, and the dispatching CAS; an unsubscribe
  // or suppression that commits during that window used to be ignored and
  // the email still went out. Re-run the SAME gate now — after the dispatching
  // CAS (single-flight: no concurrent worker can slip past) and BEFORE quota
  // consumption (no unit to refund on a late block). Runs from the dispatching
  // state, so the skip transition is the dispatching-scoped one.
  {
    // Re-audit BC-A4 TEST-ONLY fault: the recheck observes an ineligible
    // recipient deterministically (the pre-CAS window race cannot be
    // interleaved externally). NODE_ENV-guarded (see test-fault.ts).
    const fault = __getDeliverabilityTestFault();
    const postCasEligibility =
      fault === "broadcast-post-cas-suppressed"
        ? { eligible: false, reason: "suppressed" as const }
        : await getMarketingEligibility(recipient.userId, recipient.contactId);
    if (!postCasEligibility.eligible) {
      const reason =
        postCasEligibility.reason === "suppressed" ? SKIP_REASONS.SUPPRESSED : SKIP_REASONS.NOT_SUBSCRIBED;
      const won = await markRecipientSkippedFromDispatching(recipientId, workerId, reason);
      if (won) result.skipped++;
      return;
    }
  }

  // We are now the exclusive dispatcher. Consume quota.
  const usage = await checkUsage(recipient.userId, FEATURE_KEYS.BROADCAST_EMAILS);
  if (!usage.allowed) {
    if (usage.reason === "quota_exhausted") {
      // Quota exhausted — pause the broadcast, transition dispatching → pending
      // (no provider call has happened, so safe to re-queue).
      // quotaResumeAt is set at pause time (computed from the entitlements
      // resetAt with a bounded floor) — the queue selection skips this
      // campaign until then, so it stays in a stable paused state instead of
      // hot-looping every cron tick.
      // Only set quotaPaused if the Broadcast actually transitions sending → paused_quota.
      const pauseResult = await db.broadcast.updateMany({
        where: { id: broadcast.id, status: BROADCAST_STATUSES.SENDING },
        data: {
          status: BROADCAST_STATUSES.PAUSED_QUOTA,
          quotaResumeAt: computeQuotaResumeAt(usage.resetAt ?? null),
          // Surface the pause reason on the campaign record (observability —
          // was previously never written anywhere).
          lastError: "quota_exhausted",
        },
      });
      await db.broadcastRecipient.updateMany({
        where: { id: recipientId, status: RECIPIENT_STATUSES.DISPATCHING, lockedBy: workerId },
        data: {
          status: RECIPIENT_STATUSES.PENDING,
          lockedAt: null,
          lockedBy: null,
          // Re-audit BC-A5 — a quota pause is NOT a provider dispatch attempt.
          // Undo the dispatching-CAS increment so the cap stays meaningful for
          // genuine provider re-queues (a recipient paused 3x by quota used to
          // burn the whole attempts budget and later be denied a legitimate
          // provider_retryable re-queue).
          attempts: { decrement: 1 },
        },
      });
      // Set quotaPaused only if we actually won the sending → paused_quota CAS,
      // OR if a re-read confirms the Broadcast is already paused for quota.
      if (pauseResult.count === 1) {
        result.quotaPaused = true;
      } else {
        const recheck = await db.broadcast.findUnique({ where: { id: broadcast.id }, select: { status: true, quotaResumeAt: true } });
        if (recheck?.status === BROADCAST_STATUSES.PAUSED_QUOTA) {
          result.quotaPaused = true;
          // A concurrent worker paused first but (older code path) without a
          // resume time — backfill a bounded one so the campaign cannot
          // hot-loop.
          if (!recheck.quotaResumeAt) {
            await db.broadcast.updateMany({
              where: { id: broadcast.id, status: BROADCAST_STATUSES.PAUSED_QUOTA, quotaResumeAt: null },
              data: { quotaResumeAt: computeQuotaResumeAt(usage.resetAt ?? null) },
            });
          }
        }
      }
      return;
    }
    if (usage.reason === "rate_limited") {
      // Rate limited — recipient stays pending, broadcast stays in `sending` state.
      // No provider call, no quota consumed (rate limit is checked before quota
      // consume in checkUsage()).
      await db.broadcastRecipient.updateMany({
        where: { id: recipientId, status: RECIPIENT_STATUSES.DISPATCHING, lockedBy: workerId },
        data: {
          status: RECIPIENT_STATUSES.PENDING,
          lockedAt: null,
          lockedBy: null,
          // Re-audit BC-A5 — a rate-limit pause is NOT a provider dispatch
          // attempt either (see the quota-pause note above).
          attempts: { decrement: 1 },
        },
      });
      return;
    }
    // DB/entitlement error — terminal `failed` with safe error code.
    const quotaFailWon = await markRecipientFailedFromDispatching(recipientId, workerId, SEND_ERROR_CODES.QUOTA_ERROR);
    if (quotaFailWon) result.failed++;
    return;
  }

  // Dispatch via provider. Stale from here → recoverAbandonedDispatches.
  const now = new Date();

  // Phase 11: create an EmailDelivery row BEFORE the provider call so we have
  // a durable record of the attempt regardless of the provider call outcome
  // (success, failure, crash, timeout). The row is created in `queued` state
  // and updated to `provider_accepted` / `failed` after the provider call.
  //
  // `broadcastRecipientId` correlation lets future provider webhooks (when a
  // webhook-capable provider is configured) resolve the delivery row by
  // (provider, providerMessageId) and update its state. For SMTP
  // (deliveryWebhooks=false) the row stays in `provider_accepted` — there is
  // no upstream feedback loop to advance it.
  //
  // STRICT-RECHECK ITEM 20 — acquireDelivery() REUSES + RE-ARMS the existing
  // delivery row on a bounded re-attempt (the DB's partial unique index
  // allows only ONE row per (userId, broadcastRecipientId); a re-queued
  // recipient re-entering dispatch must not insert a second one).
  const delivery = await acquireDelivery({
    userId: recipient.userId,
    sourceType: DELIVERY_SOURCES.BROADCAST,
    broadcastRecipientId: recipient.id,
    provider: provider.name,
  });

  // Phase A: Provider call (separate catch scope).
  let sendResult;
  try {
    sendResult = await provider.send({
      to: contact.email,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      headers: {
        "List-Unsubscribe": listUnsubscribeHeader,
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      },
    });
  } catch (err: any) {
    // ONLY actual provider/network call errors reach here.
    // The provider did NOT accept the message — safe to classify as failure.
    let errorCode = classifySendError(err);
    // Synchronous SMTP bounce (RFC 5321 5xx/4xx reject): record a real bounce
    // event on the delivery state machine. A hard (5xx) reject suppresses the
    // contact's address exactly like an async provider bounce webhook would.
    // When the event is recorded, the EmailDelivery is `bounced`/`deferred` and
    // markDeliveryFailed is skipped (it would lose the CAS on the
    // already-transitioned row).
    const smtpBounceRecorded = await recordSynchronousSmtpBounce(
      recipient.userId,
      delivery,
      err,
    );
    let deliveryFailEvidence: DeliveryTransitionResult | null = null;
    if (!smtpBounceRecorded.recorded) {
      // Phase 11 audit — CAS EVIDENCE (no empty catch):
      // Attempt the queued → failed transition and consume the evidence. If the
      // CAS lost, log the canonical state — do NOT pretend the delivery was
      // marked failed. If the DB write threw, log a safe structured error.
      try {
        deliveryFailEvidence = await markDeliveryFailed(recipient.userId, delivery.id, errorCode);
      } catch (dbErr) {
        console.error("[broadcast] safe_error_code: delivery_mark_failed_error", {
          deliveryId: delivery.id,
          errorCode,
        });
      }
      if (deliveryFailEvidence && !deliveryFailEvidence.changed) {
        console.error("[broadcast] safe_error_code: delivery_cas_lost", {
          deliveryId: delivery.id,
          canonicalStatus: deliveryFailEvidence.currentStatus,
        });
      }
    }
    if (smtpBounceRecorded.bounceType) {
      errorCode = smtpBounceRecorded.bounceType === "hard" ? "bounce_hard" : "bounce_soft";
    }
    // STRICT-RECHECK ITEM 20 — BOUNDED RETRY + QUOTA REFUND. A provably-
    // not-sent failure (provider_retryable: connection never established /
    // envelope refused) re-queues the recipient (dispatching → pending CAS,
    // attempts already incremented at the dispatching CAS, guarded by the
    // MAX_RECIPIENT_ATTEMPTS cap) and refunds the consumed BROADCAST_EMAILS
    // unit — the next tick re-claims it with a fresh quota unit. A 4xx soft
    // bounce (greylisting) re-queues under the same cap but is NOT refunded
    // (the recipient's server did real delivery work). Ambiguous mid-session
    // failures (provider_error) and hard bounces stay TERMINAL failed — the
    // mail may have been delivered; re-sending could duplicate it.
    const requeueEligible =
      errorCode === SEND_ERROR_CODES.PROVIDER_RETRYABLE ||
      errorCode === "bounce_soft";
    if (requeueEligible) {
      const requeued = await db.broadcastRecipient.updateMany({
        where: {
          id: recipientId,
          status: RECIPIENT_STATUSES.DISPATCHING,
          lockedBy: workerId,
          attempts: { lt: MAX_RECIPIENT_ATTEMPTS },
        },
        data: {
          status: RECIPIENT_STATUSES.PENDING,
          errorCode,
          attemptedAt: now,
          lockedAt: null,
          lockedBy: null,
        },
      });
      if (requeued.count === 1) {
        if (errorCode === SEND_ERROR_CODES.PROVIDER_RETRYABLE) {
          // RE-AUDIT round 2: recipient+ATTEMPT-scoped idempotency token.
          // Each re-attempt consumes a NEW quota unit (the dispatching CAS
          // increments attempts per real provider attempt), so the token
          // MUST include the attempt ordinal: a recipient-scoped token alone
          // would block attempt 2's legitimate refund (exactly the CI
          // failure this fixes — net usage 1 instead of 0 at the cap). The
          // attempt ordinal is stable for THIS attempt (set by the
          // dispatching CAS), so a racing sweep refunds the same unit once.
          const refunded = await refundUsage(recipient.userId, FEATURE_KEYS.BROADCAST_EMAILS, {
            refundToken: `bc-requeue:${recipientId}:a${recipient.attempts}`,
          });
          if (!refunded) {
            console.error("[broadcast] safe_error_code: quota_refund_failed", {
              recipientId,
              errorCode,
            });
          }
        }
        return;
      }
      // CAS lost or attempts cap reached — fall through to terminal failed.
    }
    const failWon = await markRecipientFailedFromDispatching(recipientId, workerId, errorCode);
    if (failWon) {
      result.failed++;
      // Attempts cap reached on a provably-not-sent failure: the unit was
      // consumed but nothing was sent and nothing will be — refund it.
      if (errorCode === SEND_ERROR_CODES.PROVIDER_RETRYABLE) {
        // RE-AUDIT round 2: recipient+stage-scoped idempotency token — the
        // cap path fires once per recipient; a requeued retry cannot
        // double-refund this consumption.
        const refunded = await refundUsage(recipient.userId, FEATURE_KEYS.BROADCAST_EMAILS, {
          refundToken: `bc-cap-retryable:${recipientId}`,
        });
        if (!refunded) {
          console.error("[broadcast] safe_error_code: quota_refund_failed", {
            recipientId,
            errorCode,
          });
        }
      }
    }
    return;
  }

  // Phase B: Post-provider DB persistence (provider ALREADY returned — may be
  // accepted OR rejected). Any DB failure here is persistence ambiguity, NOT
  // a provider failure. The provider side effect is known/possibly committed
  // — do NOT enter the provider-failure branch. Do NOT resend.
  let deliveryTransition: DeliveryTransitionResult;
  try {
    deliveryTransition = await updateDeliveryAfterProviderSend(recipient.userId, delivery.id, {
      accepted: sendResult.accepted,
      messageId: sendResult.messageId,
      responseClassification: sendResult.responseClassification,
    });
  } catch (deliveryPersistErr) {
    console.error("[broadcast] safe_error_code: delivery_persistence_error", {
      deliveryId: delivery.id,
    });
    let unknownEvidence: DeliveryTransitionResult | null = null;
    try {
      unknownEvidence = await markDeliveryUnknown(recipient.userId, delivery.id, "persistence_error");
    } catch (dbErr) {
      console.error("[broadcast] safe_error_code: mark_unknown_failed", { deliveryId: delivery.id });
    }
    if (unknownEvidence && !unknownEvidence.changed) {
      console.error("[broadcast] safe_error_code: unknown_cas_lost", {
        deliveryId: delivery.id,
        canonicalStatus: unknownEvidence.currentStatus,
      });
    }
    // The recipient stays in DISPATCHING (terminal w.r.t. auto-requeue).
    // recoverAbandonedDispatches will skip it if EmailDelivery is `unknown`.
    // Do NOT mark the recipient as sent.
    return;
  }

  // Phase 11 audit — accepted=false must NOT be persisted as sent.
  // A resolved provider promise is NOT the same as provider acceptance.
  // The provider returned a normalized rejection (accepted=false). The
  // EmailDelivery is already `rejected` (via updateDeliveryAfterProviderSend).
  // The recipient MUST NOT become `sent`. Use a terminal `failed` with
  // errorCode=provider_rejected. Do NOT consume a second quota unit. Do NOT
  // retry blindly. Do NOT enter the exception path (this is a normalized
  // rejection, not an error).
  if (sendResult.accepted === false) {
    const rejectWon = await markRecipientFailedFromDispatching(
      recipientId,
      workerId,
      SEND_ERROR_CODES.PROVIDER_REJECTED,
    );
    if (rejectWon) {
      result.failed++;
      // STRICT-RECHECK ITEM 20 — the provider explicitly refused: nothing was
      // sent, so the consumed BROADCAST_EMAILS unit is refunded (best-effort,
      // structured logging on failure — never masks the outcome).
      // RE-AUDIT round 2: recipient-scoped idempotency token — replayed
      // provider rejections refund exactly once.
      const refunded = await refundUsage(recipient.userId, FEATURE_KEYS.BROADCAST_EMAILS, {
        refundToken: `bc-rejected:${recipientId}`,
      });
      if (!refunded) {
        console.error("[broadcast] safe_error_code: quota_refund_failed", {
          recipientId,
          errorCode: SEND_ERROR_CODES.PROVIDER_REJECTED,
        });
      }
    }
    return;
  }

  // accepted=true — provider accepted the envelope.
  if (!deliveryTransition.changed) {
    // CAS lost — a webhook already advanced the delivery past `queued`.
    console.error("[broadcast] safe_error_code: delivery_cas_lost_on_accept", {
      deliveryId: delivery.id,
      canonicalStatus: deliveryTransition.currentStatus,
    });
  }

  // Phase 11 audit — TEST-ONLY fault injection (see test-fault.ts). Fires
  // AFTER provider acceptance + EmailDelivery persistence, but BEFORE the
  // BroadcastRecipient dispatching→sent terminal CAS. Proves recovery never
  // re-dispatches the recipient. Structurally unreachable in production.
  const fault = __getDeliverabilityTestFault();
  if (fault === "post-provider-recipient-cas-fail") {
    throw new Error("test fault: post-provider-recipient-cas-fail");
  }

  // Terminal CAS: dispatching → sent WHERE lockedBy=workerId.
  // Only increment counter if the CAS actually succeeds (count === 1).
  // If the CAS fails, the external email may already have been delivered,
  // but this worker did NOT record the terminal state — do NOT increment.
  // If THIS DB write fails, the error propagates — the recipient stays in
  // DISPATCHING (no resend — dispatching is terminal w.r.t. auto-requeue).
  const sentResult = await db.broadcastRecipient.updateMany({
    where: { id: recipientId, status: RECIPIENT_STATUSES.DISPATCHING, lockedBy: workerId },
    data: {
      status: RECIPIENT_STATUSES.SENT,
      providerMessageId: sendResult.messageId ?? null,
      attemptedAt: now,
      sentAt: now,
      lockedAt: null,
      lockedBy: null,
    },
  });
  if (sentResult.count === 1) result.sent++;
}

function classifySendError(err: any): string {
  // STRICT-RECHECK ITEM 20 — classify from the provider's own classification,
  // never from raw message text (which can contain host/credential fragments
  // and is locale-dependent). Provably-not-sent failures (the provider's
  // retryable flag — connection never established / envelope or message
  // explicitly refused) get the dedicated provider_retryable code, eligible
  // for the bounded re-queue and quota refund. Everything else keeps the
  // ambiguous provider_error / configuration_error buckets: terminal, never
  // re-sent (double-send risk), never refunded (except the explicit
  // configuration_error-with-retryable case which maps to provider_retryable
  // above — nothing was sent when our own SMTP setup failed).
  if (err instanceof ProviderError) {
    if (err.retryable === true && err.smtpBounceType !== "soft") {
      return SEND_ERROR_CODES.PROVIDER_RETRYABLE;
    }
    return err.classification === "configuration_error"
      ? SEND_ERROR_CODES.CONFIGURATION_ERROR
      : SEND_ERROR_CODES.PROVIDER_ERROR;
  }
  // Non-ProviderError throws (unexpected internal errors): ambiguous by
  // default — terminal failed, never auto-re-sent.
  return SEND_ERROR_CODES.PROVIDER_ERROR;
}

async function markRecipientSkipped(recipientId: number, workerId: string, reason: string): Promise<boolean> {
  const now = new Date();
  const result = await db.broadcastRecipient.updateMany({
    where: { id: recipientId, status: RECIPIENT_STATUSES.PROCESSING, lockedBy: workerId },
    data: {
      status: RECIPIENT_STATUSES.SKIPPED,
      skipReason: reason,
      attemptedAt: now,
      lockedAt: null,
      lockedBy: null,
    },
  });
  return result.count === 1;
}

async function markRecipientFailed(recipientId: number, workerId: string, errorCode: string): Promise<boolean> {
  const now = new Date();
  const result = await db.broadcastRecipient.updateMany({
    where: { id: recipientId, status: RECIPIENT_STATUSES.PROCESSING, lockedBy: workerId },
    data: {
      status: RECIPIENT_STATUSES.FAILED,
      errorCode,
      attemptedAt: now,
      failedAt: now,
      lockedAt: null,
      lockedBy: null,
    },
  });
  return result.count === 1;
}

/**
 * Terminal CAS from dispatching state (provider threw). Verifies lockedBy=workerId.
 * Returns true only if the CAS succeeded (count === 1).
 */
async function markRecipientFailedFromDispatching(recipientId: number, workerId: string, errorCode: string): Promise<boolean> {
  const now = new Date();
  const result = await db.broadcastRecipient.updateMany({
    where: { id: recipientId, status: RECIPIENT_STATUSES.DISPATCHING, lockedBy: workerId },
    data: {
      status: RECIPIENT_STATUSES.FAILED,
      errorCode,
      attemptedAt: now,
      failedAt: now,
      lockedAt: null,
      lockedBy: null,
    },
  });
  return result.count === 1;
}

/**
 * Skip a recipient from the DISPATCHING state (e.g. broadcast cancelled after
 * dispatch CAS but before provider call). No external I/O has occurred, so
 * this is safe — the recipient was never sent to the provider.
 * Returns true only if the CAS succeeded.
 */
async function markRecipientSkippedFromDispatching(recipientId: number, workerId: string, reason: string): Promise<boolean> {
  const now = new Date();
  const result = await db.broadcastRecipient.updateMany({
    where: { id: recipientId, status: RECIPIENT_STATUSES.DISPATCHING, lockedBy: workerId },
    data: {
      status: RECIPIENT_STATUSES.SKIPPED,
      skipReason: reason,
      attemptedAt: now,
      lockedAt: null,
      lockedBy: null,
    },
  });
  return result.count === 1;
}

// ---- Finalization ---------------------------------------------------------

/**
 * Finalize a broadcast: transition sending → completed ONLY when there are
 * 0 pending, 0 processing, AND 0 dispatching recipient rows remaining.
 *
 * A campaign may be completed with some failed/skipped recipients — that's
 * reflected in derived counts.
 *
 * Returns true iff the broadcast transitioned to `completed` during this call.
 */
export async function tryFinalizeBroadcast(broadcastId: number, _workerId: string): Promise<boolean> {
  const nonTerminal = await db.broadcastRecipient.count({
    where: {
      broadcastId,
      status: { in: [RECIPIENT_STATUSES.PENDING, RECIPIENT_STATUSES.PROCESSING, RECIPIENT_STATUSES.DISPATCHING] },
    },
  });
  if (nonTerminal > 0) return false;

  const result = await db.broadcast.updateMany({
    where: { id: broadcastId, status: BROADCAST_STATUSES.SENDING },
    data: {
      status: BROADCAST_STATUSES.COMPLETED,
      completedAt: new Date(),
    },
  });
  return result.count === 1;
}

// ---- Derived counts -------------------------------------------------------

async function deriveCounts(broadcastId: number): Promise<{
  totalRecipients: number;
  pendingCount: number;
  processingCount: number;
  dispatchingCount: number;
  sentCount: number;
  skippedCount: number;
  failedCount: number;
}> {
  const [total, pending, processing, dispatching, sent, skipped, failed] = await Promise.all([
    db.broadcastRecipient.count({ where: { broadcastId } }),
    db.broadcastRecipient.count({ where: { broadcastId, status: RECIPIENT_STATUSES.PENDING } }),
    db.broadcastRecipient.count({ where: { broadcastId, status: RECIPIENT_STATUSES.PROCESSING } }),
    db.broadcastRecipient.count({ where: { broadcastId, status: RECIPIENT_STATUSES.DISPATCHING } }),
    db.broadcastRecipient.count({ where: { broadcastId, status: RECIPIENT_STATUSES.SENT } }),
    db.broadcastRecipient.count({ where: { broadcastId, status: RECIPIENT_STATUSES.SKIPPED } }),
    db.broadcastRecipient.count({ where: { broadcastId, status: RECIPIENT_STATUSES.FAILED } }),
  ]);
  return {
    totalRecipients: total,
    pendingCount: pending,
    processingCount: processing,
    dispatchingCount: dispatching,
    sentCount: sent,
    skippedCount: skipped,
    failedCount: failed,
  };
}

// ---- Recipient listing (handles deleted contacts) -------------------------

export interface RecipientRow {
  id: number;
  contactId: number | null;
  contactEmail: string | null;
  contactName: string | null;
  status: string;
  skipReason: string | null;
  errorCode: string | null;
  attemptedAt: string | null;
  sentAt: string | null;
  failedAt: string | null;
}

export async function listRecipients(
  userId: number,
  broadcastId: string,
  opts: { page?: number; pageSize?: number; status?: string } = {},
): Promise<{ recipients: RecipientRow[]; total: number; page: number; pageSize: number } | null> {
  await requireBroadcastAccess(userId);
  const broadcast = await db.broadcast.findFirst({
    where: { broadcastId, userId },
    select: { id: true },
  });
  if (!broadcast) return null;

  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 50));
  const where: Record<string, unknown> = { broadcastId: broadcast.id };
  if (opts.status) where.status = opts.status;

  const [rows, total] = await Promise.all([
    db.broadcastRecipient.findMany({
      where,
      orderBy: { id: "asc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: { contact: { select: { email: true, name: true } } },
    }),
    db.broadcastRecipient.count({ where }),
  ]);

  return {
    recipients: rows.map((r) => ({
      id: r.id,
      contactId: r.contactId,
      // contact may be null when the contact was deleted (contactId is now
      // null after ON DELETE SET NULL).
      contactEmail: r.contact?.email ?? null,
      contactName: r.contact?.name ?? null,
      status: r.status,
      skipReason: r.skipReason,
      errorCode: r.errorCode,
      attemptedAt: r.attemptedAt?.toISOString() ?? null,
      sentAt: r.sentAt?.toISOString() ?? null,
      failedAt: r.failedAt?.toISOString() ?? null,
    })),
    total,
    page,
    pageSize,
  };
}

// ---- Admin review ---------------------------------------------------------

/**
 * H11 (deep audit) — bounded link extraction for the admin review payload.
 * An admin must be able to SEE where a campaign's links point before
 * approving it (phishing/redirect review signal). The list is bounded and
 * de-duplicated; hrefs are returned verbatim (scheme and all) so the reviewer
 * can spot javascript:/data: schemes too.
 */
function extractBroadcastLinks(html: string, max = 50): string[] {
  const seen = new Set<string>();
  const links: string[] = [];
  for (const m of html.matchAll(/href\s*=\s*["']([^"' ]+)["']/gi)) {
    const href = m[1];
    if (href.startsWith("#") || href.toLowerCase().startsWith("mailto:")) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    links.push(href.slice(0, 500));
    if (links.length >= max) break;
  }
  return links;
}

/** The canonical sender identity a broadcast dispatch will carry. */
function resolveBroadcastSender(): { from: string | null; transport: string } {
  const transport = (process.env.MAIL_TRANSPORT ?? "smtp").toLowerCase();
  if (transport === "console") {
    return { from: null, transport: "console" };
  }
  try {
    // loadSmtpConfig IS the canonical resolution (service-specific
    // broadcast lane when configured, legacy config otherwise) — the same
    // resolution the real transport construction performs. Never expose
    // credentials: only the From identity.
    const config = loadSmtpConfig("broadcast");
    return { from: config.from ?? null, transport };
  } catch {
    // Unresolved/misconfigured sender — the reviewer must see that too.
    return { from: null, transport };
  }
}

export interface BroadcastReviewDetail {
  id: number;
  broadcastId: string;
  userId: number;
  ownerEmail: string | null;
  name: string;
  subject: string;
  // FULL content — the exact strings the dispatch will send.
  htmlContent: string;
  textContent: string | null;
  htmlLength: number;
  textLength: number;
  // Risk signals for the reviewer.
  links: string[];
  linkCount: number;
  // Sender + schedule + audience.
  sender: { from: string | null; transport: string };
  scheduledAt: string | null;
  audienceType: string;
  targetGroupId: number | null;
  targetGroupName: string | null;
  status: string;
  reviewStatus: string;
  createdAt: string;
  // Recipient counts (materialized rows — 0 until approval materializes
  // them) + the LIVE audience analysis (previewBroadcast) so the reviewer
  // sees how many recipients the campaign WOULD reach right now.
  totalRecipients: number;
  pendingCount: number;
  processingCount: number;
  dispatchingCount: number;
  sentCount: number;
  skippedCount: number;
  failedCount: number;
  audience: { total: number; eligible: number; suppressed: number; unsubscribed: number; unknown: number };
}

/**
 * H11 (deep audit) — admin review DETAIL. The old review flow exposed only
 * name/subject/audience/counts: an admin approved or rejected campaigns they
 * could not actually read. The reviewer now sees the FULL content (the exact
 * html/text the dispatch will send), the resolved sender identity, the
 * schedule, the audience (incl. the target group name), the owner tenant,
 * and bounded risk signals (link inventory).
 */
export async function getBroadcastReviewDetail(broadcastId: string): Promise<BroadcastReviewDetail | null> {
  const row = await db.broadcast.findUnique({
    where: { broadcastId },
  });
  if (!row) return null;

  const [counts, owner, group, audience] = await Promise.all([
    deriveCounts(row.id),
    db.user.findUnique({ where: { id: row.userId }, select: { email: true } }),
    row.targetGroupId != null
      ? db.group.findFirst({ where: { id: row.targetGroupId, userId: row.userId }, select: { name: true } })
      : Promise.resolve(null),
    previewBroadcast(row.userId, row.broadcastId),
  ]);
  const sender = resolveBroadcastSender();

  return {
    id: row.id,
    broadcastId: row.broadcastId,
    userId: row.userId,
    ownerEmail: owner?.email ?? null,
    name: row.name,
    subject: row.subject,
    htmlContent: row.htmlContent,
    textContent: row.textContent,
    htmlLength: row.htmlContent.length,
    textLength: row.textContent?.length ?? 0,
    links: extractBroadcastLinks(row.htmlContent),
    linkCount: extractBroadcastLinks(row.htmlContent, Number.MAX_SAFE_INTEGER).length,
    sender,
    scheduledAt: row.scheduledAt?.toISOString() ?? null,
    audienceType: row.audienceType,
    targetGroupId: row.targetGroupId,
    targetGroupName: group?.name ?? null,
    status: row.status,
    reviewStatus: row.reviewStatus,
    createdAt: row.createdAt.toISOString(),
    ...counts,
    audience: {
      total: audience?.total ?? 0,
      eligible: audience?.eligible ?? 0,
      suppressed: audience?.suppressed ?? 0,
      unsubscribed: audience?.unsubscribed ?? 0,
      unknown: audience?.unknown ?? 0,
    },
  };
}

/**
 * Admin: list broadcasts pending review.
 * Returns broadcasts with reviewStatus=pending across ALL tenants.
 */
export async function listPendingReviews(opts: { page?: number; pageSize?: number } = {}): Promise<{ broadcasts: BroadcastSummary[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(50, Math.max(1, opts.pageSize ?? 20));
  const where = { reviewStatus: REVIEW_STATUSES.PENDING, status: BROADCAST_STATUSES.REVIEW_PENDING };

  const [rows, total] = await Promise.all([
    db.broadcast.findMany({
      where,
      orderBy: { createdAt: "asc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    db.broadcast.count({ where }),
  ]);

  const summaries: BroadcastSummary[] = [];
  for (const row of rows) {
    const summary = toSummary(row, await deriveCounts(row.id));
    // H11 (deep audit): the ADMIN review list carries a bounded content
    // excerpt + link count — the old list exposed only name/subject/audience,
    // so an admin queued approvals blind. (The tenant-facing dashboard list
    // at listBroadcasts is untouched — this is the listPendingReviews loop.)
    const textSource = row.textContent ?? row.htmlContent.replace(/<[^>]+>/g, " ");
    summary.contentPreview = textSource.replace(/\s+/g, " ").trim().slice(0, 280) || null;
    summary.linkCount = extractBroadcastLinks(row.htmlContent, Number.MAX_SAFE_INTEGER).length;
    summaries.push(summary);
  }
  return { broadcasts: summaries, total, page, pageSize };
}

/**
 * Admin: approve a pending broadcast. Transitions review_pending → queued.
 * Does NOT mutate campaign content/audience.
 *
 * The adminId MUST be a real AdminUser.id (FK enforced at DB level).
 */
export async function approveBroadcast(broadcastId: string, adminId: number): Promise<{ approved: boolean; broadcastId: string; status: string }> {
  const now = new Date();
  const result = await db.broadcast.updateMany({
    where: { broadcastId, reviewStatus: REVIEW_STATUSES.PENDING, status: BROADCAST_STATUSES.REVIEW_PENDING },
    data: {
      reviewStatus: REVIEW_STATUSES.APPROVED,
      reviewedAt: now,
      reviewedByAdminId: adminId,
      status: BROADCAST_STATUSES.QUEUED,
    },
  });
  if (result.count === 0) {
    return { approved: false, broadcastId, status: "not_pending" };
  }
  return { approved: true, broadcastId, status: BROADCAST_STATUSES.QUEUED };
}

/**
 * Admin: reject a pending broadcast. Transitions review_pending → rejected.
 * Prevents send.
 *
 * The adminId MUST be a real AdminUser.id (FK enforced at DB level).
 */
export async function rejectBroadcast(broadcastId: string, adminId: number, reason: string): Promise<{ rejected: boolean; broadcastId: string; status: string }> {
  const now = new Date();
  const result = await db.broadcast.updateMany({
    where: { broadcastId, reviewStatus: REVIEW_STATUSES.PENDING, status: BROADCAST_STATUSES.REVIEW_PENDING },
    data: {
      reviewStatus: REVIEW_STATUSES.REJECTED,
      reviewedAt: now,
      reviewedByAdminId: adminId,
      reviewReason: reason.slice(0, 500),
      status: BROADCAST_STATUSES.REJECTED,
    },
  });
  if (result.count === 0) {
    return { rejected: false, broadcastId, status: "not_pending" };
  }
  return { rejected: true, broadcastId, status: BROADCAST_STATUSES.REJECTED };
}

// ---- Helpers --------------------------------------------------------------

function toSummary(
  broadcast: any,
  counts: {
    totalRecipients: number;
    pendingCount: number;
    processingCount: number;
    dispatchingCount: number;
    sentCount: number;
    skippedCount: number;
    failedCount: number;
  },
): BroadcastSummary {
  return {
    id: broadcast.id,
    broadcastId: broadcast.broadcastId,
    userId: broadcast.userId,
    name: broadcast.name,
    subject: broadcast.subject,
    audienceType: broadcast.audienceType,
    targetGroupId: broadcast.targetGroupId,
    status: broadcast.status,
    reviewStatus: broadcast.reviewStatus,
    scheduledAt: broadcast.scheduledAt?.toISOString() ?? null,
    launchedAt: broadcast.launchedAt?.toISOString() ?? null,
    startedAt: broadcast.startedAt?.toISOString() ?? null,
    completedAt: broadcast.completedAt?.toISOString() ?? null,
    cancelledAt: broadcast.cancelledAt?.toISOString() ?? null,
    createdAt: broadcast.createdAt.toISOString(),
    updatedAt: broadcast.updatedAt.toISOString(),
    totalRecipients: counts.totalRecipients,
    pendingCount: counts.pendingCount,
    processingCount: counts.processingCount,
    dispatchingCount: counts.dispatchingCount,
    sentCount: counts.sentCount,
    skippedCount: counts.skippedCount,
    failedCount: counts.failedCount,
  };
}
