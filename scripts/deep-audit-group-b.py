#!/usr/bin/env python3
"""Deep-audit Group B patcher — applies H5, H6, H7, H8, H10 to the
consent/deliverability/broadcasts services. Idempotent: each hunk checks
whether it is already applied. Safe to re-run after sandbox resets."""
import sys

def patch(path, old, new, count=1, tag="", marker=None):
    with open(path) as f:
        s = f.read()
    if marker and marker in s:
        print(f"  {tag}: already applied")
        return True
    if marker is None and new[:120] in s:
        print(f"  {tag}: already applied (naive)")
        return True
    if old not in s:
        print(f"  {tag}: PATTERN NOT FOUND in {path}")
        return False
    s = s.replace(old, new, count)
    with open(path, "w") as f:
        f.write(s)
    print(f"  {tag}: applied")
    return True

ok = True

# ── H5: unsubscribeContact never downgrades a stronger active suppression ──
ok &= patch("src/lib/consent/service.ts",
"""      // Upsert current-state suppression entry.
      const suppression = await tx.suppressionEntry.upsert({
        where: { userId_email: { userId, email: contact.email } },
        create: {
          userId,
          email: contact.email,
          reason: SUPPRESSION_REASONS.UNSUBSCRIBE,
          source,
          active: true,
        },
        update: {
          reason: SUPPRESSION_REASONS.UNSUBSCRIBE,
          source,
          active: true,
          liftedAt: null,
        },
        select: { id: true, suppressionId: true },
      });""",
"""      // Upsert current-state suppression entry.
      //
      // H5 (deep audit): an unsubscribe click must NEVER downgrade an ACTIVE
      // stronger suppression (complaint / hard_bounce) to the liftable
      // "unsubscribe" reason — the provider-event path (suppressEmailInTx)
      // already enforces isDowngradeBlocked; the contact-routed path must
      // enforce the SAME invariant, or a bounced/complained contact could
      // click ANY unsubscribe link and later resubscribe past the bounce.
      const existingSuppression = await tx.suppressionEntry.findUnique({
        where: { userId_email: { userId, email: contact.email } },
        select: { id: true, reason: true, active: true, liftedAt: true },
      });
      const blockedDowngrade =
        !!existingSuppression &&
        existingSuppression.active &&
        isDowngradeBlocked(existingSuppression.reason, SUPPRESSION_REASONS.UNSUBSCRIBE);
      const suppression = await tx.suppressionEntry.upsert({
        where: { userId_email: { userId, email: contact.email } },
        create: {
          userId,
          email: contact.email,
          reason: SUPPRESSION_REASONS.UNSUBSCRIBE,
          source,
          active: true,
        },
        update: blockedDowngrade
          ? {
              // Stronger ACTIVE reason stays untouched — only the source
              // bookkeeping is refreshed; reason/active/liftedAt are NOT
              // downgraded. The unsubscribe is still recorded on the
              // contact (marketingStatus) + the audit event below.
              source,
            }
          : {
              reason: SUPPRESSION_REASONS.UNSUBSCRIBE,
              source,
              active: true,
              liftedAt: null,
            },
        select: { id: true, suppressionId: true },
      });""",
tag="H5 guard", marker="H5 (deep audit): an unsubscribe click must NEVER downgrade")

# export isDowngradeBlocked
ok &= patch("src/lib/consent/service.ts",
"function isDowngradeBlocked(active: string, incoming: string): boolean {",
"export function isDowngradeBlocked(active: string, incoming: string): boolean {",
tag="export isDowngradeBlocked", marker="export function isDowngradeBlocked")

# ── H10: truthful replay + re-click-after-resubscribe intent ──
ok &= patch("src/lib/consent/service.ts",
"""      if (existingIdem) {
        verifyFingerprint(existingIdem.requestFingerprint, requestFingerprint);
        if (existingIdem.resultEventId === null) {
          return {
            status: "idempotent_replay" as const,
            previousStatus,
            newStatus: previousStatus,
            eventId: null,
            contactNotFound: false,
          };
        }
        return {
          status: "idempotent_replay" as const,
          previousStatus,
          newStatus: MARKETING_STATUSES.UNSUBSCRIBED,
          eventId: existingIdem.resultEventId,
          contactNotFound: false,
        };
      }""",
"""      if (existingIdem) {
        verifyFingerprint(existingIdem.requestFingerprint, requestFingerprint);
        if (existingIdem.resultEventId === null) {
          return {
            status: "idempotent_replay" as const,
            previousStatus,
            newStatus: previousStatus,
            eventId: null,
            contactNotFound: false,
          };
        }
        // H10 (deep audit) — TRUTHFUL token replay semantics:
        // The OLD behavior hardcoded newStatus=UNSUBSCRIBED, so after a
        // resubscribe the SAME old unsubscribe link reported a FALSE
        // success while the user kept receiving marketing mail.
        //   - If the contact is CURRENTLY unsubscribed → plain truthful
        //     replay (no mutation).
        //   - If the contact RESUBSCRIBED since the original operation, the
        //     current state is NOT the original outcome — the click is
        //     treated as a NEW unsubscribe intent: fall through to the
        //     normal transition below (re-unsubscribe; a NEW consent event;
        //     the duplicate idempotency record is NOT re-persisted).
        if (previousStatus !== MARKETING_STATUSES.UNSUBSCRIBED) {
          // Re-click after resubscribe: new intent. Skip the duplicate
          // idempotency persist below via the shadowed key variable.
          idempotencyKeyHash = null;
        } else {
          return {
            status: "idempotent_replay" as const,
            previousStatus,
            newStatus: previousStatus, // truthful: CURRENT status
            eventId: existingIdem.resultEventId,
            contactNotFound: false,
          };
        }
      }""",
tag="H10 replay", marker="TRUTHFUL token replay semantics")

# make the const let (for the replay fall-through)
with open("src/lib/consent/service.ts") as f:
    s = f.read()
old_decl = "const idempotencyKeyHash = idempotencyKey ? hashIdempotencyKey(userId, operation, idempotencyKey) : null;"
new_decl = "let idempotencyKeyHash = idempotencyKey ? hashIdempotencyKey(userId, operation, idempotencyKey) : null;"
if new_decl in s:
    print("  H10 let: already applied")
elif old_decl in s:
    s = s.replace(old_decl, new_decl, 1)
    with open("src/lib/consent/service.ts", "w") as f:
        f.write(s)
    print("  H10 let: applied")
else:
    print("  H10 let: PATTERN NOT FOUND")
    ok = False

# ── H8 part 1: getMarketingEligibility honors cross-tenant suppression ──
# count=1 — getMarketingEligibility is the FIRST function with this tail.
ok &= patch("src/lib/consent/service.ts",
"""  const suppression = await db.suppressionEntry.findUnique({
    where: { userId_email: { userId, email: contact.email } },
    select: { active: true },
  });
  if (suppression?.active) {
    return {
      eligible: false,
      reason: "suppressed",
      contactId: contact.id,
      email: contact.email,
    };
  }
  return { eligible: true, contactId: contact.id, email: contact.email };
}""",
"""  const suppression = await db.suppressionEntry.findUnique({
    where: { userId_email: { userId, email: contact.email } },
    select: { active: true },
  });
  if (suppression?.active) {
    return {
      eligible: false,
      reason: "suppressed",
      contactId: contact.id,
      email: contact.email,
    };
  }
  // H8 (deep audit) — SHARED-SENDING-DOMAIN deliverability: a hard bounce
  // or complaint recorded by ANY tenant on this shared platform is a
  // cross-tenant deliverability suppression (same rationale as the
  // messaging path, which already calls getCrossTenantDeliverabilitySuppression).
  // Broadcast dispatch must honor it so tenant B cannot keep mailing an
  // address that hard-bounced/complained against tenant A. No tenant data
  // leaks — only the boolean decision.
  const cross = await getCrossTenantDeliverabilitySuppression(contact.email);
  if (cross) {
    return {
      eligible: false,
      reason: "suppressed",
      contactId: contact.id,
      email: contact.email,
    };
  }
  return { eligible: true, contactId: contact.id, email: contact.email };
}""",
tag="H8 eligibility", marker="SHARED-SENDING-DOMAIN deliverability")

# ── H8 part 2: preview SQL counts cross-tenant deliverability suppressions ──
ok &= patch("src/lib/broadcasts/service.ts",
"""  // DB-side count of active suppressions joined to the audience.
  const suppressionSql = broadcast.audienceType === AUDIENCE_TYPES.GROUP
    ? `SELECT COUNT(DISTINCT se."email")::int AS cnt FROM "SuppressionEntry" se
        INNER JOIN "Contact" c ON c."email" = se."email" AND c."userId" = se."userId"
        INNER JOIN "ContactGroupMembership" m ON m."contactId" = c."id" AND m."userId" = c."userId"
        WHERE c."userId" = $1 AND m."groupId" = $2 AND se."active" = true AND c."marketingStatus" = 'subscribed' `
    : `SELECT COUNT(DISTINCT se."email")::int AS cnt FROM "SuppressionEntry" se
        INNER JOIN "Contact" c ON c."email" = se."email" AND c."userId" = se."userId"
        WHERE c."userId" = $1 AND se."active" = true AND c."marketingStatus" = 'subscribed' `;""",
"""  // DB-side count of active suppressions joined to the audience.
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
          ) `;""",
tag="H8 preview SQL", marker="the join is deliberately NOT tenant-scoped")

# ── H6: attempt-scoped synchronous-bounce event id ──
ok &= patch("src/lib/deliverability/service.ts",
"""export async function recordSynchronousSmtpBounce(
  userId: number,
  delivery: { id: number; deliveryId: string },
  error: unknown,
): Promise<{ recorded: boolean; bounceType: "hard" | "soft" | null }> {
  const bounceType = extractSmtpBounceType(error);
  if (!bounceType) {
    return { recorded: false, bounceType: null };
  }
  try {
    const result = await ingestProviderEvent({
      userId,
      provider: "smtp",
      deliveryId: delivery.deliveryId,
      providerEventId: `smtp-reject:${delivery.deliveryId}`,
      type: PROVIDER_EVENT_TYPES.BOUNCED,
      bounceType,
      occurredAt: new Date(),
      safeMetadata: { source: "smtp_synchronous" },
    });""",
"""export async function recordSynchronousSmtpBounce(
  userId: number,
  delivery: { id: number; deliveryId: string },
  error: unknown,
): Promise<{ recorded: boolean; bounceType: "hard" | "soft" | null }> {
  const bounceType = extractSmtpBounceType(error);
  if (!bounceType) {
    return { recorded: false, bounceType: null };
  }
  try {
    // H6 (deep audit): the attempt ordinal = prior bounce events on this
    // delivery row + 1 (the row is re-armed on the SAME id for bounded
    // re-attempts, so a row-scoped counter must come from the event
    // history). The event id is ATTEMPT-SCOPED — the old
    // per-row-deterministic id made the SECOND attempt's materially-new
    // bounce (e.g. soft→hard) hit the (provider, providerEventId) dedupe as
    // "duplicate": no transition, no suppression, delivery stranded.
    const priorBounces = await db.emailDeliveryEvent.count({
      where: { userId, deliveryId: delivery.id, type: PROVIDER_EVENT_TYPES.BOUNCED },
    });
    const attempt = priorBounces + 1;
    const result = await ingestProviderEvent({
      userId,
      provider: "smtp",
      deliveryId: delivery.deliveryId,
      providerEventId: `smtp-reject:${delivery.deliveryId}#a${attempt}`,
      type: PROVIDER_EVENT_TYPES.BOUNCED,
      bounceType,
      occurredAt: new Date(),
      safeMetadata: { source: "smtp_synchronous", attempt },
    });""",
tag="H6 attempt scope", marker="ATTEMPT-SCOPED")

# ── H7: suppression applies for every newly-recorded bounce/complaint ──
ok &= patch("src/lib/deliverability/service.ts",
"""      // 4. Update delivery row if state changed.
      let suppressedEmail: string | null = null;
      let suppressionApplied = false;

      if (shouldTransition) {
        const timestampField = STATUS_TO_TIMESTAMP_FIELD[newStatus];
        const updateData: Record<string, unknown> = {
          currentStatus: newStatus,
          lastProviderEventAt: opts.occurredAt,
          [timestampField]: opts.occurredAt,
        };
        if (newStatus === DELIVERY_STATUSES.BOUNCED || newStatus === DELIVERY_STATUSES.REJECTED || newStatus === DELIVERY_STATUSES.FAILED) {
          updateData.lastErrorCode = opts.bounceType ? `bounce_${opts.bounceType}` : opts.type;
        }
        await tx.emailDelivery.update({
          where: { id: delivery.id },
          data: updateData,
        });

        // 5. Apply suppression for hard bounce or complaint. Use
        //    suppressEmailInTx so the suppression commits/rolls back with
        //    the delivery event transaction (BLOCKER #1).
        if (newStatus === DELIVERY_STATUSES.BOUNCED && opts.bounceType === BOUNCE_TYPES.HARD) {
          const email = await lookupDeliveryEmail(tx, opts.userId, delivery.id);
          if (email) {
            // TEST-ONLY fault injection (see test-fault.ts). Fires AFTER the
            // event is inserted + state is updated + the email is resolved,
            // but BEFORE suppressEmailInTx runs. Proves the event + state
            // roll back when the suppression step fails. Structurally
            // unreachable in production (NODE_ENV guard).
            const fault = __getDeliverabilityTestFault();
            if (fault === "in-suppression-throw") {
              throw new Error("test fault: in-suppression-throw");
            }
            await suppressEmailInTx(tx, {
              userId: opts.userId,
              email,
              reason: SUPPRESSION_REASONS.HARD_BOUNCE,
              source: CONSENT_SOURCES.SYSTEM,
            });
            suppressedEmail = email;
            suppressionApplied = true;
            // TEST-ONLY fault injection (see test-fault.ts). Fires AFTER
            // suppressEmailInTx returns successfully but BEFORE the tx
            // commits. Proves event + state + suppression ALL roll back.
            if (fault === "post-suppression-throw") {
              throw new Error("test fault: post-suppression-throw");
            }
          }
        } else if (newStatus === DELIVERY_STATUSES.COMPLAINED) {
          const email = await lookupDeliveryEmail(tx, opts.userId, delivery.id);
          if (email) {
            // TEST-ONLY fault injection (see test-fault.ts). Same semantics
            // as the hard-bounce branch — fires before suppression.
            const fault = __getDeliverabilityTestFault();
            if (fault === "in-suppression-throw") {
              throw new Error("test fault: in-suppression-throw");
            }
            await suppressEmailInTx(tx, {
              userId: opts.userId,
              email,
              reason: SUPPRESSION_REASONS.COMPLAINT,
              source: CONSENT_SOURCES.SYSTEM,
            });
            suppressedEmail = email;
            suppressionApplied = true;
            // TEST-ONLY fault injection — fires after suppression succeeds.
            if (fault === "post-suppression-throw") {
              throw new Error("test fault: post-suppression-throw");
            }
          }
        }
      }""",
"""      // 4. Update delivery row if state changed.
      let suppressedEmail: string | null = null;
      let suppressionApplied = false;

      if (shouldTransition) {
        const timestampField = STATUS_TO_TIMESTAMP_FIELD[newStatus];
        const updateData: Record<string, unknown> = {
          currentStatus: newStatus,
          lastProviderEventAt: opts.occurredAt,
          [timestampField]: opts.occurredAt,
        };
        if (newStatus === DELIVERY_STATUSES.BOUNCED || newStatus === DELIVERY_STATUSES.REJECTED || newStatus === DELIVERY_STATUSES.FAILED) {
          updateData.lastErrorCode = opts.bounceType ? `bounce_${opts.bounceType}` : opts.type;
        }
        await tx.emailDelivery.update({
          where: { id: delivery.id },
          data: updateData,
        });
      }

      // 5. Apply suppression for hard bounce or complaint — H7 (deep audit):
      //    for every NEWLY-RECORDED event (this code only runs when the
      //    event row insert succeeded — the (provider, providerEventId)
      //    unique already rejected true replays), REGARDLESS of whether the
      //    delivery status transitions. The old `if (shouldTransition)`
      //    gating meant a NEW bounce/complaint event for a delivery already
      //    terminal (bounced/delivered/failed) silently skipped
      //    suppression — a bounced row stored without a suppression entry
      //    (legacy data, an earlier swallow, a delivered-then-complained
      //    race) never repaired itself. suppressEmailInTx is idempotent and
      //    rank-guarded (never downgrades), so applying it unconditionally
      //    for fresh hard-bounce/complaint events is safe AND closes the
      //    ordering/concurrency hole: the unique event insert serializes
      //    concurrent different-ID events, and the tx commits atomically.
      //    Use suppressEmailInTx so the suppression commits/rolls back with
      //    the delivery event transaction (BLOCKER #1).
      const isHardBounce = opts.type === PROVIDER_EVENT_TYPES.BOUNCED && opts.bounceType === BOUNCE_TYPES.HARD;
      const isComplaint = opts.type === PROVIDER_EVENT_TYPES.COMPLAINED;
      if (isHardBounce || isComplaint) {
        const email = await lookupDeliveryEmail(tx, opts.userId, delivery.id);
        if (email) {
          // TEST-ONLY fault injection (see test-fault.ts). Fires AFTER the
          // event is inserted + state is updated + the email is resolved,
          // but BEFORE suppressEmailInTx runs. Proves the event + state
          // roll back when the suppression step fails. Structurally
          // unreachable in production (NODE_ENV guard).
          const fault = __getDeliverabilityTestFault();
          if (fault === "in-suppression-throw") {
            throw new Error("test fault: in-suppression-throw");
          }
          await suppressEmailInTx(tx, {
            userId: opts.userId,
            email,
            reason: isHardBounce ? SUPPRESSION_REASONS.HARD_BOUNCE : SUPPRESSION_REASONS.COMPLAINT,
            source: CONSENT_SOURCES.SYSTEM,
          });
          suppressedEmail = email;
          suppressionApplied = true;
          // TEST-ONLY fault injection (see test-fault.ts). Fires AFTER
          // suppressEmailInTx returns successfully but BEFORE the tx
          // commits. Proves event + state + suppression ALL roll back.
          if (fault === "post-suppression-throw") {
            throw new Error("test fault: post-suppression-throw");
          }
        }
      }""",
tag="H7 hoist", marker="H7 (deep audit):\n      //    for every NEWLY-RECORDED event")

print("ALL OK" if ok else "FAILED")
sys.exit(0 if ok else 1)
