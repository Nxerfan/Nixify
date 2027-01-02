import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { db } from "@/lib/db";
import { getAdmin } from "@/lib/auth/admin";
import { isBankMelliPaymentsEnabled, expireStalePayments } from "@/lib/payments/bank-melli";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/admin/payments/bank-melli — manual receipt review list.
 * Admin-only. Shows matched (awaiting review), pending, and recently
 * terminal payments. NEVER exposes the SMS body — only the sanitized
 * smsReference. Feature flag OFF → 404.
 */
export async function GET() {
  if (!isBankMelliPaymentsEnabled()) {
    return apiError(ERROR_CODES.NOT_FOUND, "Not found.", 404);
  }
  const admin = await getAdmin();
  if (!admin) {
    return apiError(ERROR_CODES.UNAUTHORIZED, "Admin login required.", 401);
  }
  await expireStalePayments();
  // CORRECTION (audit — review queue cut before sort): the old query took the
  // newest 200 rows by createdAt and sorted review-first IN MEMORY afterwards,
  // so once ≥200 terminal (confirmed/rejected/expired) rows existed, an older
  // matched payment was TRUNCATED OUT of the window before the sort could
  // promote it — the review queue silently lost exactly the rows an admin
  // must act on. Review-first ordering now happens IN THE DATABASE: each
  // review class is fetched (bounded) independently and merged, so matched
  // rows are surfaced no matter how many terminal rows were created after.
  const reviewSelect = {
    id: true, userId: true, plan: true, interval: true,
    totalAmountMinor: true, status: true, expiresAt: true,
    matchedAt: true, smsReference: true, confirmedAt: true,
    rejectedAt: true, confirmedByAdminId: true, rejectedByAdminId: true,
    createdAt: true,
  } as const;
  const [matched, pending, terminal] = await Promise.all([
    db.cardPayment.findMany({
      where: { status: "matched" },
      orderBy: [{ matchedAt: "desc" }],
      take: 200,
      select: reviewSelect,
    }),
    db.cardPayment.findMany({
      where: { status: "pending" },
      orderBy: [{ createdAt: "desc" }],
      take: 200,
      select: reviewSelect,
    }),
    db.cardPayment.findMany({
      where: { status: { notIn: ["matched", "pending"] } },
      orderBy: [{ createdAt: "desc" }],
      take: 200,
      select: reviewSelect,
    }),
  ]);
  // Review-first ordering: matched (awaiting review) first, then pending,
  // then terminal rows — newest within each group. (The DB now guarantees
  // this ordering; the merge below is deterministic concatenation.)
  const payments = [...matched, ...pending, ...terminal];
  return apiOk({ payments });
}
