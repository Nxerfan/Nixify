import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

/**
 * RE-AUDIT L3 — 404 ownership BEFORE entitlement (source contract).
 *
 * DEFECT: many dashboard/v1 API routes checked the plan entitlement
 * (canAccess(userId, FEATURE_KEYS.X)) BEFORE running the tenant-scoped
 * resource query. For a plan-gated user, ANY id (foreign or nonexistent)
 * returned 403 feature_not_available instead of the uniform 404 the rest of
 * the API guarantees — the gate-first ordering defeats the uniform-404
 * contract and signals the gate's existence before ownership is proven.
 *
 * CONTRACT (fixed ordering, mirroring the already-fixed reference route
 * src/app/api/dashboard/webhooks/[id]/deliveries/[deliveryId]/replay/route.ts):
 * in every exported handler, the tenant-scoped ownership query (a Prisma
 * findFirst/findUnique carrying the id param, or the tenant-scoped service
 * resolver such as getContactById/getGroup/getTemplate/getVersion/
 * listMembers/listVersions/getDelivery/getConsentSummary/
 * getSuppressionByPublicId/getImport/getImportRows) must appear BEFORE the
 * entitlement check (canAccess). On a miss the handler returns the route's
 * existing 404 shape; only then may the plan gate return 403.
 *
 * This is a structural source assertion (the repo's established pattern — see
 * src/lib/auth/admin-user-id-isolation.test.ts). It iterates the static list
 * of route files fixed under this audit item and fails with a single message
 * listing every violating file. Handlers that legitimately contain no
 * entitlement gate or no resource lookup (collection endpoints such as
 * dashboard/deliveries/health) are not covered by this list.
 */

const REPO_ROOT = resolve(__dirname, "../../..");
const readSrc = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), "utf-8");

/** Strip block + line comments so structural assertions match CODE, not the
 * RE-AUDIT L3 explanatory comments that document the historical bug. */
const stripComments = (src: string) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

/**
 * For each fixed route file: the tenant-scoped ownership query marker(s) that
 * must precede canAccess( in every exported handler that contains the gate.
 * (A file may list several markers when different handlers resolve ownership
 * through different resolvers — e.g. GET lists members while POST probes the
 * group — or when a handler can take either resolution branch.)
 *
 * RE-AUDIT (theme cluster): `gate` is an OPTIONAL per-entry override for the
 * in-sync assertion below — used ONLY when the route's plan gate is not a
 * literal canAccess( call (e.g. admin/webhooks integrates its WEBHOOK_ENDPOINTS
 * access check into createResourceWithCapacity). The handler-ordering loop
 * still keys on canAccess(/checkPlanAccess( exclusively; handlers without
 * either token (DELETE handlers — no plan gate at all) are covered by the
 * dedicated DELETE probe-ordering test added at the bottom of this file.
 */
const FIXED_ROUTES: Array<{ file: string; ownership: string[]; note: string; gate?: string }> = [
  // Reference route (already fixed before this sweep) — pinned here too.
  {
    file: "src/app/api/dashboard/webhooks/[id]/deliveries/[deliveryId]/replay/route.ts",
    ownership: ["resolveOwnedDelivery("],
    note: "reference: ownership probe precedes the WEBHOOK_ENDPOINTS gate",
  },

  // ─── Dashboard contacts ───
  { file: "src/app/api/dashboard/contacts/[id]/route.ts", ownership: ["getContactById("], note: "GET/PATCH/DELETE" },
  { file: "src/app/api/dashboard/contacts/[id]/subscribe/route.ts", ownership: ["getContactById("], note: "POST" },
  { file: "src/app/api/dashboard/contacts/[id]/unsubscribe/route.ts", ownership: ["getContactById("], note: "POST" },
  { file: "src/app/api/dashboard/contacts/[id]/consent/route.ts", ownership: ["getConsentSummary("], note: "GET" },

  // ─── Dashboard groups ───
  { file: "src/app/api/dashboard/groups/[groupId]/route.ts", ownership: ["getGroup("], note: "GET/PATCH/DELETE" },
  { file: "src/app/api/dashboard/groups/[groupId]/members/route.ts", ownership: ["getGroup(", "listMembers("], note: "GET (listMembers) + POST (getGroup probe)" },
  { file: "src/app/api/dashboard/groups/[groupId]/members/[contactId]/route.ts", ownership: ["getGroup("], note: "DELETE" },

  // ─── Dashboard transactional templates ───
  { file: "src/app/api/dashboard/templates/[id]/route.ts", ownership: ["getTemplate("], note: "GET/PATCH/DELETE" },
  { file: "src/app/api/dashboard/templates/preview/route.ts", ownership: ["getVersion(", "getTemplate("], note: "POST — stored-template resolution precedes the gate" },
  { file: "src/app/api/dashboard/templates/[id]/test-send/route.ts", ownership: ["transactionalTemplate.findFirst("], note: "POST" },
  { file: "src/app/api/dashboard/templates/[id]/versions/route.ts", ownership: ["listVersions("], note: "GET" },
  { file: "src/app/api/dashboard/templates/[id]/versions/[version]/route.ts", ownership: ["getVersion("], note: "GET" },

  // ─── Dashboard suppressions / deliveries ───
  { file: "src/app/api/dashboard/suppressions/[suppressionId]/route.ts", ownership: ["getSuppressionByPublicId("], note: "GET + POST lift" },
  { file: "src/app/api/dashboard/deliveries/[deliveryId]/route.ts", ownership: ["getDelivery("], note: "GET" },

  // ─── Dashboard broadcasts ───
  // The main route resolves ownership through the shared resolveOwnedBroadcast
  // helper (whose body is the db.broadcast.findFirst probe); the subroutes
  // inline the probe in each handler.
  { file: "src/app/api/dashboard/broadcasts/[broadcastId]/route.ts", ownership: ["resolveOwnedBroadcast(", "db.broadcast.findFirst("], note: "GET/PATCH/DELETE" },
  { file: "src/app/api/dashboard/broadcasts/[broadcastId]/cancel/route.ts", ownership: ["db.broadcast.findFirst("], note: "POST" },
  { file: "src/app/api/dashboard/broadcasts/[broadcastId]/launch/route.ts", ownership: ["db.broadcast.findFirst("], note: "POST" },
  { file: "src/app/api/dashboard/broadcasts/[broadcastId]/preview/route.ts", ownership: ["db.broadcast.findFirst("], note: "POST" },
  { file: "src/app/api/dashboard/broadcasts/[broadcastId]/recipients/route.ts", ownership: ["db.broadcast.findFirst("], note: "GET" },

  // ─── Dashboard contact imports ───
  { file: "src/app/api/dashboard/contacts/imports/[importId]/route.ts", ownership: ["getImport("], note: "GET/DELETE" },
  { file: "src/app/api/dashboard/contacts/imports/[importId]/confirm/route.ts", ownership: ["getImport("], note: "POST" },
  { file: "src/app/api/dashboard/contacts/imports/[importId]/rows/route.ts", ownership: ["getImportRows("], note: "GET" },

  // ─── v1 contacts ───
  { file: "src/app/api/v1/contacts/[id]/route.ts", ownership: ["getContactById("], note: "GET/PATCH/DELETE" },
  { file: "src/app/api/v1/contacts/[id]/subscribe/route.ts", ownership: ["getContactById("], note: "POST" },
  { file: "src/app/api/v1/contacts/[id]/unsubscribe/route.ts", ownership: ["getContactById("], note: "POST" },
  { file: "src/app/api/v1/contacts/[id]/consent/route.ts", ownership: ["getConsentSummary("], note: "GET" },

  // ─── v1 groups ───
  { file: "src/app/api/v1/groups/[groupId]/route.ts", ownership: ["getGroup("], note: "GET/PATCH/DELETE" },
  { file: "src/app/api/v1/groups/[groupId]/contacts/route.ts", ownership: ["getGroup(", "listMembers("], note: "GET (listMembers) + POST (getGroup probe)" },
  { file: "src/app/api/v1/groups/[groupId]/contacts/[contactId]/route.ts", ownership: ["getGroup("], note: "DELETE" },

  // ─── v1 suppressions / deliveries ───
  { file: "src/app/api/v1/suppressions/[suppressionId]/route.ts", ownership: ["getSuppressionByPublicId("], note: "GET/DELETE" },
  { file: "src/app/api/v1/deliveries/[deliveryId]/route.ts", ownership: ["getDelivery("], note: "GET" },

  // ─── v1 broadcasts ───
  { file: "src/app/api/v1/broadcasts/[broadcastId]/route.ts", ownership: ["db.broadcast.findFirst("], note: "GET/PATCH/DELETE" },
  { file: "src/app/api/v1/broadcasts/[broadcastId]/cancel/route.ts", ownership: ["db.broadcast.findFirst("], note: "POST" },
  { file: "src/app/api/v1/broadcasts/[broadcastId]/launch/route.ts", ownership: ["db.broadcast.findFirst("], note: "POST" },
  { file: "src/app/api/v1/broadcasts/[broadcastId]/preview/route.ts", ownership: ["db.broadcast.findFirst("], note: "POST" },

  // ─── Admin email themes + webhooks (RE-AUDIT: theme cluster) ───
  // themes/save POST: the ownership probe (404 nonexistent / 403 foreign) must
  // precede the EMAIL_CONTENT + BRANDING_VISUAL gates — previously a gated
  // user got a gate-first 403 for any foreign/nonexistent id. NOTE the marker
  // is the EXACT bare probe call: themes/save also calls
  // db.emailTheme.findUnique with a `select: { config: true }` to feed the
  // content-diff gate, and that read legitimately precedes the gate — only
  // the bare ownership probe is contract-bound to run first. DELETE has no
  // plan gate at all (probe-first is asserted by the DELETE test below).
  {
    file: "src/app/api/admin/themes/save/route.ts",
    ownership: ["db.emailTheme.findUnique({ where: { id: data.id } })"],
    note: "POST update: bare ownership probe (404/403) precedes the EMAIL_CONTENT/BRANDING_VISUAL gates; DELETE has no gate (probe-first pinned separately)",
  },
  { file: "src/app/api/admin/themes/active/route.ts", ownership: ["db.emailTheme.findUnique("], note: "POST activate: ownership probe precedes the DYNAMIC_THEME_RULES gate" },
  // webhooks DELETE: ownership probe precedes the ownership 403 (canModify).
  // The file has NO literal canAccess( — its WEBHOOK_ENDPOINTS access check is
  // integrated into createResourceWithCapacity (POST create path), hence the
  // per-entry `gate` override for the in-sync assertion.
  { file: "src/app/api/admin/webhooks/route.ts", ownership: ["db.webhookEndpoint.findUnique("], gate: "createResourceWithCapacity(", note: "DELETE: ownership probe precedes the ownership 403; POST plan gate is integrated (createResourceWithCapacity)" },
];

/** Split a (comment-stripped) route file into handler segments keyed by the
 * exported handler name. Covers both handler styles used in this repo:
 *   export async function GET(...) { ... }        (dashboard routes)
 *   export const GET = withApiKey("read", ...)    (v1 routes)
 */
function splitHandlers(code: string): Array<{ name: string; body: string }> {
  const re = /export\s+(?:async\s+function|const)\s+(GET|POST|PATCH|DELETE|PUT)\b/g;
  const handlers: Array<{ name: string; body: string }> = [];
  const matches = [...code.matchAll(re)];
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index!;
    const end = i + 1 < matches.length ? matches[i + 1].index! : code.length;
    handlers.push({ name: matches[i][1], body: code.slice(start, end) });
  }
  return handlers;
}

describe("RE-AUDIT L3: 404 ownership resolves BEFORE the entitlement gate", () => {
  it("every fixed handler queries the tenant-scoped resource before canAccess", () => {
    const violations: string[] = [];

    for (const { file, ownership, note } of FIXED_ROUTES) {
      let code: string;
      try {
        code = stripComments(readSrc(file));
      } catch {
        violations.push(`${file} — file listed in the L3 contract is missing`);
        continue;
      }

      const handlers = splitHandlers(code);
      if (handlers.length === 0) {
        violations.push(`${file} — no exported GET/POST/PATCH/DELETE handler found (${note})`);
        continue;
      }

      for (const { name, body } of handlers) {
        // The plan gate appears either as a direct canAccess( call (dashboard
        // routes) or via the shared checkPlanAccess( helper (v1 routes where
        // it is split from the tenant-identity guard).
        const gateIdx = Math.min(
          ...["canAccess(", "checkPlanAccess("]
            .map((m) => body.indexOf(m))
            .filter((i) => i >= 0),
        );
        if (!Number.isFinite(gateIdx)) continue; // handler without a plan gate — not in contract

        const present = ownership.filter((m) => body.includes(m));
        if (present.length === 0) {
          violations.push(
            `${file} [${name}] — entitlement gate present but no tenant-scoped ownership query ` +
              `(${ownership.join(" / ")}) found; RE-AUDIT L3 requires ownership → 404 → gate → 403 (${note})`,
          );
          continue;
        }

        for (const marker of present) {
          if (body.indexOf(marker) > gateIdx) {
            violations.push(
              `${file} [${name}] — entitlement (canAccess) precedes the ownership query (${marker}); ` +
                `RE-AUDIT L3 requires ownership → 404 → gate → 403 (${note})`,
            );
          }
        }
      }
    }

    expect(
      violations,
      `L3 ownership-before-entitlement contract violated in:\n  ${violations.join("\n  ")}`,
    ).toEqual([]);
  });

  it("DELETE handlers (no plan gate) still probe ownership first: nonexistent → 404 BEFORE the ownership 403", () => {
    // RE-AUDIT (theme cluster): DELETE handlers carry no entitlement gate, so
    // the handler loop above skips them. Their L3 obligation is still the
    // uniform-404 contract: the id-carrying ownership probe must precede the
    // ownership 403 (canModify), so a nonexistent id always 404s and a
    // foreign id gets the ownership rejection — never anything else first.
    const DELETE_PROBE_ROUTES: Array<{ file: string; ownership: string; note: string }> = [
      { file: "src/app/api/admin/themes/save/route.ts", ownership: "db.emailTheme.findUnique(", note: "admin themes save DELETE" },
      { file: "src/app/api/admin/webhooks/route.ts", ownership: "db.webhookEndpoint.findUnique(", note: "admin webhooks DELETE" },
    ];
    const problems: string[] = [];
    for (const { file, ownership, note } of DELETE_PROBE_ROUTES) {
      let code: string;
      try {
        code = stripComments(readSrc(file));
      } catch {
        problems.push(`${file} — missing (${note})`);
        continue;
      }
      const deletes = splitHandlers(code).filter((h) => h.name === "DELETE");
      if (deletes.length === 0) {
        problems.push(`${file} — no exported DELETE handler found (${note})`);
        continue;
      }
      for (const { body } of deletes) {
        const probeIdx = body.indexOf(ownership);
        if (probeIdx < 0) {
          problems.push(`${file} [DELETE] — the ownership probe (${ownership}) is missing (${note})`);
          continue;
        }
        const ownership403Idx = body.indexOf("canModify(");
        if (ownership403Idx >= 0 && ownership403Idx < probeIdx) {
          problems.push(
            `${file} [DELETE] — the ownership 403 (canModify) precedes the ownership probe (${ownership}); ` +
              `nonexistent ids must resolve to the probe's 404 first (${note})`,
          );
        }
      }
    }
    expect(
      problems,
      `L3 DELETE probe-first contract violated in:\n  ${problems.join("\n  ")}`,
    ).toEqual([]);
  });

  it("the contract list stays in sync — every listed file exists and mentions its ownership query and the gate", () => {
    const problems: string[] = [];
    for (const { file, ownership, note, gate } of FIXED_ROUTES) {
      let src: string;
      try {
        src = readSrc(file);
      } catch {
        problems.push(`${file} — missing (${note})`);
        continue;
      }
      for (const marker of ownership) {
        if (!src.includes(marker)) {
          problems.push(`${file} — ownership marker "${marker}" no longer present (${note})`);
        }
      }
      // gate override: routes whose plan check is integrated (see FIXED_ROUTES
      // docs) — defaults to either entitlement-gate form.
      // RE-AUDIT ROUND-2 CORRECTION: the gate may be canAccess (engine) or
      // checkRetainedAccess (the retained read-only layer, which delegates to
      // canAccess internally and adds the downgrade write gate) — both ARE
      // the L3 "entitlement after ownership" gate.
      const gateMarker = gate ?? "canAccess(";
      const gatePresent =
        src.includes(gateMarker) || (!gate && src.includes("checkRetainedAccess("));
      if (!gatePresent) {
        problems.push(`${file} — the entitlement gate (${gateMarker}) is no longer present (${note})`);
      }
    }
    expect(problems, `L3 contract list out of sync:\n  ${problems.join("\n  ")}`).toEqual([]);
  });
});
