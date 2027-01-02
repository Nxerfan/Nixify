import { db } from "@/lib/db";
import { apiOk, apiError, ERROR_CODES } from "@/lib/api-response";
import { getAdmin } from "@/lib/auth/admin";
import { adminLockAccount, adminUnlockAccount } from "@/lib/security";
import { z } from "zod";
import { parseBody } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  email: z.string().email(),
  action: z.enum(["lock", "unlock"]),
});

/** GET /api/admin/account-lock?email=... — view lock status. */
export async function GET(req: Request) {
  if (!(await getAdmin())) {
    return apiError(ERROR_CODES.UNAUTHORIZED, "Admin login required.", 401);
  }
  const url = new URL(req.url);
  const email = url.searchParams.get("email");
  if (!email) return apiError(ERROR_CODES.VALIDATION_FAILED, "Missing ?email=", 400);
  const user = await db.user.findUnique({
    where: { email },
    select: { email: true, lockedReason: true, lockedUntil: true, lockedAt: true },
  });
  if (!user) return apiError(ERROR_CODES.NOT_FOUND, "User not found.", 404);
  const now = new Date();
  const isActive = user.lockedUntil && user.lockedUntil > now;
  const isPermanent = !user.lockedUntil && !!user.lockedReason;
  return apiOk({
    email: user.email,
    locked: !!isActive || isPermanent,
    reason: user.lockedReason,
    until: user.lockedUntil,
    at: user.lockedAt,
  });
}

/** POST /api/admin/account-lock — lock or unlock an account manually. */
export async function POST(req: Request) {
  if (!(await getAdmin())) {
    return apiError(ERROR_CODES.UNAUTHORIZED, "Admin login required.", 401);
  }
  const [data, err] = await parseBody(req as any, schema);
  if (err) return err;
  // RE-AUDIT (admin lock CAS / false success): the pre-fix route returned
  // 200 "Account <email> locked." even for a NONEXISTENT email — the
  // updateMany {count} was ignored. Now a 0-row update is probed for
  // existence: unknown email → 404 (the same contract as GET), a known
  // account that is not locked → truthful no-change response.
  if (data.action === "lock") {
    const { locked } = await adminLockAccount(data.email);
    if (!locked) {
      const exists = await db.user.findUnique({ where: { email: data.email }, select: { id: true } });
      if (!exists) return apiError(ERROR_CODES.NOT_FOUND, "User not found.", 404);
      return apiOk({ message: `Account ${data.email} is already locked — nothing changed.`, changed: false });
    }
    return apiOk({ message: `Account ${data.email} locked.`, changed: true });
  } else {
    const { unlocked } = await adminUnlockAccount(data.email);
    if (!unlocked) {
      const exists = await db.user.findUnique({ where: { email: data.email }, select: { id: true } });
      if (!exists) return apiError(ERROR_CODES.NOT_FOUND, "User not found.", 404);
      return apiOk({ message: `Account ${data.email} was not locked — nothing changed.`, changed: false });
    }
    return apiOk({ message: `Account ${data.email} unlocked.`, changed: true });
  }
}
