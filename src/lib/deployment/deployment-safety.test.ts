/**
 * Production deployment safety — regression tests.
 *
 * These tests inspect the REAL scripts, docs, workflows, and package.json in
 * the repository (via readFileSync) — NOT mock fixtures. They encode the
 * production-deployment contract from docs/engineering/reliability-protocol.md
 * §6 and DEPLOY.md:
 *
 *   - production schema evolution uses `prisma migrate deploy` ONLY;
 *   - `prisma db push` / `migrate reset` / `migrate dev` are forbidden as
 *     production commands (guarded + not in the CD/deploy path);
 *   - production deploy never auto-seeds;
 *   - production migrations run INSIDE the Vercel production build via
 *     scripts/migrate-production.mjs (`prisma migrate deploy`, gated on
 *     VERCEL_ENV=production, fail-closed) — cd.yml is verification-only;
 *   - DEPLOY.md does not instruct production `db push` or claim nonexistent
 *     cron jobs;
 *   - canonical production examples use `https://nixify.ir`.
 *
 * Pure tests (no DB, no network) — they read source files only.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "fs";
import { execSync } from "child_process";
import { resolve } from "path";

const ROOT = resolve(__dirname, "../../..");

function read(rel: string): string {
  return readFileSync(resolve(ROOT, rel), "utf-8");
}

describe("production deployment safety", () => {
  // ─── db-safety-guard.sh ──────────────────────────────────────────────────

  describe("db-safety-guard.sh", () => {
    const guard = read("scripts/db-safety-guard.sh");

    it("exists and is the production safety guard", () => {
      expect(existsSync(resolve(ROOT, "scripts/db-safety-guard.sh"))).toBe(true);
      expect(guard).toContain("db-safety-guard");
    });

    it("refuses when NODE_ENV=production", () => {
      expect(guard).toMatch(/NODE_ENV.*production/);
    });

    it("refuses when VERCEL_ENV=production", () => {
      expect(guard).toMatch(/VERCEL_ENV.*production/);
    });

    it("does NOT infer production from the DATABASE_URL hostname (Neon dev caveat)", () => {
      // The guard must not treat a Neon hostname as proof of production.
      expect(guard).toMatch(/does NOT infer production from the DATABASE_URL hostname/i);
      expect(guard).toMatch(/Neon/i);
    });

    it("lists the forbidden commands explicitly", () => {
      expect(guard).toContain("prisma db push");
      expect(guard).toContain("prisma migrate reset");
      expect(guard).toContain("prisma migrate dev");
      expect(guard).toContain("prisma db seed");
    });

    it("fails closed (exit 1) when production is detected", () => {
      expect(guard).toMatch(/exit 1/);
    });
  });

  // ─── package.json db:* scripts are guarded ───────────────────────────────

  describe("package.json db scripts", () => {
    const pkg = JSON.parse(read("package.json")) as Record<string, unknown>;
    const scripts = (pkg.scripts ?? {}) as Record<string, string>;

    const GUARDED = ["db:push", "db:reset", "db:migrate", "db:seed", "seed"];

    it.each(GUARDED)("%s sources the db-safety-guard", (name) => {
      expect(scripts[name], `script ${name} must exist`).toBeTruthy();
      expect(scripts[name]).toContain("db-safety-guard.sh");
    });

    it("db:deploy is plain `prisma migrate deploy` (the production path, unguarded)", () => {
      expect(scripts["db:deploy"]).toBe("prisma migrate deploy");
    });

    it("db:generate is plain `prisma generate` (safe, no DB contact)", () => {
      expect(scripts["db:generate"]).toBe("prisma generate");
    });
  });

  // ─── prepare-vercel.sh is non-destructive ────────────────────────────────

  describe("prepare-vercel.sh", () => {
    const script = read("scripts/prepare-vercel.sh");

    /** Only non-comment, executed command lines. */
    const execLines = script
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"))
      .filter((l) => l.trim().length > 0 && !l.trim().startsWith("echo"));

    it("does NOT run prisma db push", () => {
      const hits = execLines.filter((l) => /\b(bunx |bun run )?prisma db push\b/.test(l) || /\bbun run db:push\b/.test(l));
      expect(hits, `prepare-vercel.sh must not execute db push — found: ${JSON.stringify(hits)}`).toEqual([]);
    });

    it("does NOT run prisma migrate reset", () => {
      const hits = execLines.filter((l) => /\b(bunx |bun run )?prisma migrate reset\b/.test(l) || /\bbun run db:reset\b/.test(l));
      expect(hits, `prepare-vercel.sh must not execute migrate reset — found: ${JSON.stringify(hits)}`).toEqual([]);
    });

    it("does NOT automatically seed", () => {
      const hits = execLines.filter((l) => /\bbun run (db:)?seed\b/.test(l) || /\bbunx tsx prisma\/seed\b/.test(l) || /\bprisma db seed\b/.test(l));
      expect(hits, `prepare-vercel.sh must not auto-seed — found: ${JSON.stringify(hits)}`).toEqual([]);
    });

    it("does NOT modify production schema outside committed migrations", () => {
      const hits = execLines.filter((l) => /\b(bunx |bun run )?prisma db push\b/.test(l));
      expect(hits, `prepare-vercel.sh must not push schema — found: ${JSON.stringify(hits)}`).toEqual([]);
    });

    it("runs prisma generate (safe — no DB contact)", () => {
      expect(script).toMatch(/prisma generate/);
    });

    it("documents the migration-deploy procedure", () => {
      expect(script).toMatch(/prisma migrate deploy/);
    });
  });

  // ─── cd.yml — migration command + no auto-seed ──────────────────────────

  describe("cd.yml (CD workflow)", () => {
    const cd = read(".github/workflows/cd.yml");
    /** Non-comment `run:` step command lines (the first line of each run block). */
    const runSteps = cd
      .split(/^\s*run:\s*/m)
      .slice(1)
      .map((b) => b.split("\n")[0]);

    it("uses prisma migrate deploy (never db push) for production migrations", () => {
      expect(cd).toContain("prisma migrate deploy");
      // No run step may execute prisma db push.
      const hits = runSteps.filter((l) => /^\s*(bunx |bun run )?prisma db push\b/.test(l) || /^\s*bun run db:push\b/.test(l));
      expect(hits, `cd.yml must not run prisma db push — found: ${JSON.stringify(hits)}`).toEqual([]);
    });

    it("triggers only on push to main (not on PR/preview)", () => {
      expect(cd).toMatch(/on:\s*\n\s*push:\s*\n\s*branches:\s*\[main\]/);
      expect(cd).not.toMatch(/\bpull_request:/);
    });

    it("does NOT auto-seed production", () => {
      const hits = runSteps.filter((l) => /^\s*bun run (db:)?seed\b/.test(l) || /^\s*prisma db seed\b/.test(l) || /^\s*bunx tsx prisma\/seed\b/.test(l));
      expect(hits, `cd.yml must not auto-seed — found: ${JSON.stringify(hits)}`).toEqual([]);
    });

    it("does NOT run prisma migrate reset", () => {
      const hits = runSteps.filter((l) => /^\s*(bunx |bun run )?prisma migrate reset\b/.test(l) || /^\s*bun run db:reset\b/.test(l));
      expect(hits, `cd.yml must not run migrate reset — found: ${JSON.stringify(hits)}`).toEqual([]);
    });

    it("no longer runs migrations itself — they run inside the Vercel production build", () => {
      // The old migrate/deploy jobs required GitHub secrets that cannot
      // exist (the production DATABASE_URL is a write-only Vercel secret;
      // no Vercel-CLI token is configured). Migrations now run inside the
      // Vercel production build, before `next build`.
      expect(cd, "cd.yml must not define a migrate job").not.toMatch(/^\s+migrate:/m);
      expect(cd, "cd.yml must not define a Vercel CLI deploy job").not.toMatch(/Deploy to Vercel/);
      expect(cd, "cd.yml must not reference the unpopulatable DB secret at all").not.toContain("PRODUCTION_DATABASE_URL");
      expect(cd, "cd.yml must not reference a Vercel CLI token secret").not.toContain("secrets.VERCEL_TOKEN");
      expect(cd, "cd.yml must not use the Vercel CLI").not.toMatch(/bun add -g vercel|vercel deploy|vercel build/);
    });

    it("is verification-only: polls the Vercel production deployment to a terminal state", () => {
      // The Vercel Git integration creates a GitHub Deployment (environment
      // "Production") per push; CD must require it to become READY. NOTE:
      // the Deployments API ignores its ?sha= query parameter (verified
      // empirically), so CD must match the SHA client-side.
      expect(cd).toMatch(/deployments\?environment=Production/);
      expect(cd, "must match the deployment SHA client-side").toMatch(/select\(\.sha == /);
      expect(cd, "READY must be required for success").toMatch(/index\("success"\)/);
      expect(cd, "a failed production deployment must FAIL CD").toMatch(/index\("failure"\)/);
    });

    it("runs migrations inside the production build via the gated runner (before next build)", () => {
      const pkg = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
      const build = pkg.scripts?.build ?? "";
      const migrateAt = build.indexOf("node scripts/migrate-production.mjs");
      const nextAt = build.indexOf("next build");
      expect(migrateAt, "build script must run the migration runner").toBeGreaterThanOrEqual(0);
      expect(nextAt, "build script must run next build AFTER the runner").toBeGreaterThan(migrateAt);
      // The raw migration command must NOT be inlined into the build
      // command — the runner gates it on VERCEL_ENV=production so local/CI/
      // preview builds never migrate.
      expect(build).not.toContain("migrate deploy");
    });

    it("the build-time migration runner fails closed on a missing production DATABASE_URL", () => {
      // Equivalent safety property to the old CD fail-closed gate, moved
      // into the build: a production build without a migration credential
      // exits non-zero BEFORE `next build`, so no deployment can ship with
      // unapplied migrations. (Behavioral matrix: scripts/migrate-production.test.mjs.)
      const runner = read("scripts/migrate-production.mjs");
      expect(runner).toContain('VERCEL_ENV === "production"');
      expect(runner).toMatch(/database_url_missing/);
      expect(runner).toMatch(/FAIL CLOSED — DATABASE_URL is not set/);
      expect(runner).toMatch(/return 1/);
    });

    it("interpolates NO repository secrets into run shell commands (GITHUB_TOKEN via env: only)", () => {
      // The workflow needs no repository secrets at all. The default
      // GITHUB_TOKEN must be passed via the env: map — never interpolated
      // into a `run:` block's shell source.
      const lines = cd.split("\n");
      let inRun = false;
      let runIndent = -1;
      const violations: string[] = [];
      for (const line of lines) {
        const trimmed = line.trimStart();
        const indent = line.length - trimmed.length;
        if (inRun && indent < runIndent && trimmed.length > 0) inRun = false;
        if (/^run:\s*\|?\s*$/.test(trimmed)) {
          inRun = true;
          runIndent = indent + 2;
          continue;
        }
        if (inRun && /\$\{\{\s*secrets\./.test(line)) violations.push(line);
      }
      expect(violations, `run shell commands must not interpolate ANY secret expression — found: ${JSON.stringify(violations)}`).toEqual([]);
      // The only GitHub secret used is the default token, passed via env:.
      expect(cd).toMatch(/GH_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/);
    });

    it("no run step prints the DB secret value", () => {
      // No run step may echo the DATABASE_URL/PRODUCTION_DATABASE_URL
      // variable's expansion (which would print the secret value).
      for (const step of runSteps) {
        expect(step, `run step must not echo \$DATABASE_URL: ${step}`).not.toMatch(/echo.*\$DATABASE_URL/);
        expect(step, `run step must not echo \$PRODUCTION_DATABASE_URL: ${step}`).not.toMatch(/echo.*\$PRODUCTION_DATABASE_URL/);
        expect(step, `run step must not echo \${{ ... DATABASE_URL }}: ${step}`).not.toMatch(/echo.*\$\{\{.*DATABASE_URL.*\}\}/);
      }
    });
  });

  // ─── DEPLOY.md truth ─────────────────────────────────────────────────────

  describe("DEPLOY.md", () => {
    const deploy = read("DEPLOY.md");

    /**
     * Prose lines only — strips fenced code blocks. An "instruction" is prose
     * telling the operator to run a command, NOT a line inside a ```text or
     * ```bash block that documents forbidden commands.
     */
    const proseLines = (() => {
      const lines = deploy.split("\n");
      const out: string[] = [];
      let inFence = false;
      for (const l of lines) {
        if (/^\s*```/.test(l)) {
          inFence = !inFence;
          continue;
        }
        if (!inFence) out.push(l);
      }
      return out;
    })();

    it("does NOT instruct switching SQLite to PostgreSQL (no SQLite path exists)", () => {
      expect(deploy).not.toMatch(/switch.*sqlite.*to.*postgresql/i);
      expect(deploy).not.toMatch(/flip.*sqlite.*postgresql/i);
      expect(deploy).not.toMatch(/from `sqlite` to `postgresql`/i);
    });

    it("does NOT instruct production `prisma db push`", () => {
      // db push may appear in fenced "forbidden" code blocks or in prose that
      // describes the guard (descriptive). A forbidden INSTRUCTION is a prose
      // line telling the operator to RUN db push against production — i.e. it
      // mentions db push AND a run/push imperative AND production, WITHOUT a
      // negation (never/must not/do not).
      const instrLines = proseLines
        .filter((l) => /db push|db:push/.test(l))
        .filter((l) => /run|push|execute/i.test(l))
        .filter((l) => /production|prod/i.test(l))
        .filter((l) => !/forbidden|never|must not|do not|not.*run|not.*push|refuse|guard|protected|sourced by|are guarded/i.test(l));
      expect(instrLines, `DEPLOY.md prose must not instruct 'db push' against production — found: ${JSON.stringify(instrLines)}`).toEqual([]);
    });

    // RE-AUDIT ROUND-2 CORRECTION (old assertion encoded the defect): the doc
    // previously had to claim "Vercel Cron is not used" because imports
    // process/purge ran ONLY via the manual admin cleanup route — staged
    // import PII could sit forever with no in-repo scheduler. The import
    // process+purge paths are now declared in vercel.json crons and the doc
    // documents BOTH the Vercel Cron wiring and the self-host fallback.
    it("documents the scheduler truth: daily purge cron + jobs/process drain + self-host fallback", () => {
      const scheduledRow = deploy.split("\n").find((l) => l.includes("Scheduled jobs"));
      expect(scheduledRow, "DEPLOY.md must have a Scheduled jobs row").toBeTruthy();
      expect(scheduledRow!).toMatch(/Vercel Cron/i);
      expect(scheduledRow!).toMatch(/\/api\/internal\/imports\/purge/);
      expect(scheduledRow!).toMatch(/\/api\/internal\/jobs\/process/);
      expect(scheduledRow!).toMatch(/External cron service|self-host/i);
      expect(scheduledRow!).toMatch(/CRON_SECRET/);
    });

    it("uses the canonical production origin https://nixify.ir in examples", () => {
      expect(deploy).toContain("https://nixify.ir");
    });

    it("does NOT use stale your-app.vercel.app examples", () => {
      expect(deploy).not.toMatch(/your-app\.vercel\.app/);
    });

    it("documents prisma migrate deploy as the production migration path", () => {
      expect(deploy).toContain("prisma migrate deploy");
    });

    it("documents that production deploy does NOT auto-seed", () => {
      expect(deploy).toMatch(/never.*seed|does not.*seed|no automatic production seeding/i);
    });

    it("documents the health endpoint semantics distinctly", () => {
      expect(deploy).toMatch(/healthz/);
      expect(deploy).toMatch(/readyz/);
      expect(deploy).toMatch(/\/api\/health/);
    });

    it("documents forward-fix rollback (no migrate reset as prose instruction)", () => {
      expect(deploy).toMatch(/forward-fix|forward-fixed/i);
      expect(deploy).toContain("prisma migrate reset");
      // migrate reset must appear only in fenced "forbidden" blocks / warnings,
      // never as a prose instruction telling the operator to run it.
      const instrResetLines = proseLines
        .filter((l) => /migrate reset/.test(l))
        .filter((l) => !/forbidden|never|do not|not.*normal|not.*as|not.*use|without|must not/i.test(l))
        .filter((l) => /run|execute|\$|bunx |prisma |bun run/i.test(l));
      expect(instrResetLines, `DEPLOY.md prose must not instruct migrate reset — found: ${JSON.stringify(instrResetLines)}`).toEqual([]);
    });
  });

  // ─── vercel.json pins the build, still has NO cron ────────────────────────

  describe("vercel.json", () => {
    it("pins buildCommand to the npm build script (build-time migrations always run)", () => {
      // vercel.json's buildCommand takes precedence over any dashboard
      // override, so pinning it to `npm run build` guarantees the package.json
      // `build` script (migrate-production.mjs → next build) executes on
      // every Vercel deployment.
      // RE-AUDIT ROUND-2: buildCommand stays pinned; crons were added (see the
      // dedicated crons test) — the build pin itself is unchanged.
      const vj = JSON.parse(read("vercel.json")) as Record<string, unknown>;
      expect(vj.buildCommand).toBe("npm run build");
    });

    // RE-AUDIT ROUND-2 CORRECTION (old assertion encoded the defect): crons
    // are now REQUIRED in-repo (imports process/purge) — staged import rows
    // previously had no scheduler outside a manual admin route.
    it("declares the DAILY import purge cron (Hobby-plan compatible; nothing else)", () => {
      // CORRECTION (round 2 CI): the every-2-minute process cron exceeded the
      // Vercel Hobby plan's daily-only cron limits and REJECTED every
      // deployment at config validation (previews included — the live site
      // kept serving the previous build). The scheduled imports DRAIN now
      // rides the existing /api/internal/jobs/process tick (external cron,
      // 1-2 min, documented in DEPLOY.md); only the daily PII purge remains
      // a vercel.json cron, which Hobby allows.
      const vj = JSON.parse(read("vercel.json")) as Record<string, unknown>;
      expect(Object.keys(vj).sort()).toEqual(["buildCommand", "crons"]);
      const crons = vj.crons as Array<{ path: string; schedule: string }>;
      expect(crons).toHaveLength(1);
      expect(crons[0].path).toBe("/api/internal/imports/purge");
      expect(crons[0].schedule).toBe("0 3 * * *"); // daily — Hobby-compatible
    });

    it("the imports queue drain rides the existing jobs/process tick (in-repo scheduler)", () => {
      const route = read("src/app/api/internal/jobs/process/route.ts");
      expect(route).toMatch(/processImports/);
      // Best-effort: an imports outage must never fail the automation tick.
      const drainBlock = route.split("imports drain piggyback")[1]?.split("return NextResponse.json")[0] ?? "";
      expect(drainBlock).toContain("catch");
    });
  });

  // ─── prisma schema is PostgreSQL ─────────────────────────────────────────

  describe("prisma/schema.prisma", () => {
    it("uses the PostgreSQL provider (no SQLite path)", () => {
      const schema = read("prisma/schema.prisma");
      expect(schema).toMatch(/provider\s*=\s*"postgresql"/);
      expect(schema).not.toMatch(/provider\s*=\s*"sqlite"/);
    });
  });

  // ─── committed migrations exist ─────────────────────────────────────────

  describe("prisma/migrations", () => {
    it("has committed migrations (production schema evolution is migration-based)", () => {
      const migrationsDir = resolve(ROOT, "prisma/migrations");
      expect(existsSync(migrationsDir)).toBe(true);
      const lock = read("prisma/migrations/migration_lock.toml");
      expect(lock).toMatch(/postgresql/);
    });
  });

  // ─── forbidden production-pattern static audit ───────────────────────────
  // `prisma db push` / `prisma migrate reset` may exist ONLY in clearly
  // local/dev tooling with explicit production guards — never as production
  // instructions or production workflow commands.

  describe("forbidden production patterns (static audit)", () => {
    it("cd.yml contains no `prisma db push` or `prisma migrate reset` command", () => {
      const cd = read(".github/workflows/cd.yml");
      // These may appear in comments ("never use ...") but never as a `run:` command.
      const runBlocks = cd.split(/^\s*run:\s*/m).slice(1);
      for (const block of runBlocks) {
        const firstLine = block.split("\n")[0];
        expect(firstLine, `cd.yml run step must not be db push/reset: ${firstLine}`).not.toMatch(/^\s*(bunx )?prisma (db push|migrate reset|migrate dev)\b/);
        expect(firstLine, `cd.yml run step must not be bun run db:push/db:reset: ${firstLine}`).not.toMatch(/^\s*bun run (db:push|db:reset|db:seed|seed)\b/);
      }
    });

    it("prepare-vercel.sh contains no `prisma db push` or `prisma migrate reset` execution", () => {
      const script = read("scripts/prepare-vercel.sh");
      // Forbidden commands may appear in the "NEVER do" comment, but never as
      // an executed line (no leading bun/prisma invocation).
      const execLines = script
        .split("\n")
        .filter((l) => !l.trim().startsWith("#"))
        .filter((l) => /^\s*(bunx |bun run )?prisma (db push|migrate reset|migrate dev)\b/.test(l) || /^\s*bun run (db:push|db:reset|db:seed|seed)\b/.test(l));
      expect(execLines, `prepare-vercel.sh must not execute forbidden commands — found: ${JSON.stringify(execLines)}`).toEqual([]);
    });
  });

  describe("Caddyfile / reverse-proxy configs (deep-audit H4)", () => {
    it("the repo ships NO Caddyfile and no config exposing an arbitrary-port localhost proxy", () => {
      // H4: the old repo-root Caddyfile exposed `?XTransformPort=*` →
      // `reverse_proxy localhost:{query.XTransformPort}` on :81 — an
      // unauthenticated SSRF / internal port scanner for anyone who could
      // reach the host. No bundled script ever deployed it, so the safe fix
      // is removal + this guard: the repo must not ship any config that
      // proxies to a query-parameter-selected localhost port.
      const repoFiles = execSync("git ls-files", { cwd: process.cwd(), encoding: "utf8" })
        .split("\n")
        .map((f) => f.trim())
        .filter(Boolean);
      expect(
        repoFiles.filter((f) => /(^|\/)Caddyfile(\..*)?$/i.test(f)),
        "the repo must not ship a Caddyfile (the :81 ?XTransformPort proxy was an unauthenticated SSRF)",
      ).toEqual([]);
      const proxyConfigs = repoFiles.filter((f) =>
        /(^|\/)(Caddyfile|.*\.conf|nginx\..*|.*reverse[-_]?proxy.*)$/i.test(f) && !f.startsWith("docs/"),
      );
      for (const f of proxyConfigs) {
        const content = read(f);
        expect(
          content,
          `${f} must not contain a query-driven localhost port proxy (XTransformPort-style SSRF)`,
        ).not.toMatch(/XTransformPort|reverse_proxy\s+localhost:\{query\./i);
      }
    });
  });
});

// ─── DEEP-AUDIT H17 — CD wait-for-Ready ordering ──────────────────────────
// The /api/health probe (ITEM 27) MUST come AFTER the exact-SHA deployment
// reached READY, never before. Fail-old: the pre-H17 cd.yml ran the health
// probe FIRST — it verified the PREVIOUS deployment (false-pass) or failed
// while our build was still running (false-fail).

describe("DEEP-AUDIT H17 — cd.yml probes production only AFTER the exact-SHA deployment is Ready", () => {
  const cd = read(".github/workflows/cd.yml");

  it("the deployment-Ready wait step precedes the /api/health probe step", () => {
    const waitAt = cd.indexOf("- name: Wait for the Vercel production deployment to become Ready");
    const healthAt = cd.indexOf("- name: Verify the production app is actually healthy (/api/health)");
    expect(waitAt, "cd.yml must have a deployment-Ready wait step").toBeGreaterThanOrEqual(0);
    expect(healthAt, "cd.yml must have an /api/health verification step").toBeGreaterThanOrEqual(0);
    expect(waitAt, "READY-wait must come BEFORE the health probe (H17 ordering)").toBeLessThan(healthAt);
  });

  it("documents the H17 ordering rationale", () => {
    expect(cd).toContain("DEEP-AUDIT H17");
  });
});
