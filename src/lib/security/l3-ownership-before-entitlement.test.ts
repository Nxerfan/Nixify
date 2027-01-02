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
 */
const FIXED_ROUTES: Array<{ file: string; ownership: string[]; note: string }> = [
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

  it("the contract list stays in sync — every listed file exists and mentions its ownership query and the gate", () => {
    const problems: string[] = [];
    for (const { file, ownership, note } of FIXED_ROUTES) {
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
      if (!src.includes("canAccess(")) {
        problems.push(`${file} — the entitlement gate (canAccess) is no longer present (${note})`);
      }
    }
    expect(problems, `L3 contract list out of sync:\n  ${problems.join("\n  ")}`).toEqual([]);
  });
});
