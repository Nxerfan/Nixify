/**
 * Shared auth + scope resolver for Email Themes routes.
 *
 * Access model:
 *   - GET (list/templates/active/preview): any authenticated user (admin OR user).
 *   - Write (save/activate/delete): authenticated user; ownership enforced on writes.
 *
 * CRITICAL RULE (src/lib/auth/owner.ts): AdminUser.id is NOT User.id. Admin is
 * an authorization context, not a tenant — in admin mode `userId` is `null`
 * and admin-created themes are SYSTEM themes (userId=null). Admin can modify
 * any theme; regular users can only edit themes where userId === their id.
 *
 * This resolver previously returned `Number(admin.sub)` (an AdminUser id) as
 * `userId`, which silently bound admin writes to whichever User row happened
 * to share that numeric id (cross-tenant ownership corruption). It now returns
 * `userId: null` for admin mode, and every caller must handle that.
 */
import { getAdmin } from "@/lib/auth/admin";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { ERROR_CODES } from "@/lib/api-response";

export interface ThemesAuthOk {
  ok: true;
  mode: "admin" | "user";
  /** Admin's email when mode === "admin" (for audit `createdBy` fields). */
  adminEmail?: string;
  /**
   * The acting user's real User.id (user mode). `null` in admin mode — admin
   * does NOT own tenant resources and must not be attributed as a User.
   * Callers doing per-user plan/entitlement checks MUST guard on null
   * (admin bypasses user-plan gates — see owner.ts).
   */
  userId: number | null;
  /** For list queries: admin = no filter, user = own + system themes. */
  scope: { userId?: number };
  /** Returns true if this requester owns the given theme (or is admin). */
  canModify: (themeOwnerUserId: number | null) => boolean;
}

export interface ThemesAuthErr {
  ok: false;
  status: number;
  code: typeof ERROR_CODES.UNAUTHORIZED | typeof ERROR_CODES.FORBIDDEN;
  message: string;
}

/**
 * Resolve the requester for themes routes. Admin OR any authenticated user.
 * Use this for GET routes (list, templates, active, preview).
 */
export async function resolveThemesViewer(): Promise<ThemesAuthOk | ThemesAuthErr> {
  // Try admin first.
  const admin = await getAdmin();
  if (admin) {
    return {
      ok: true,
      mode: "admin",
      userId: null, // AdminUser.id is NOT a User.id — admin owns nothing.
      adminEmail: admin.email,
      scope: {}, // admin sees all themes
      canModify: () => true, // admin can modify any theme
    };
  }

  // Fall back to user session.
  const user = await getAuthenticatedUser();
  if (!user) {
    return {
      ok: false,
      status: 401,
      code: ERROR_CODES.UNAUTHORIZED,
      message: "Login required.",
    };
  }
  return {
    ok: true,
    mode: "user",
    userId: user.id,
    scope: { userId: user.id }, // user sees only their own themes
    canModify: (themeOwnerUserId) => themeOwnerUserId === user.id,
  };
}

/**
 * Resolve the requester for themes WRITE routes (save/activate/delete).
 * Same as resolveThemesViewer but semantically distinct for clarity.
 * Ownership is checked against the specific theme in the route handler.
 */
export const resolveThemesEditor = resolveThemesViewer;
