import { defineConfig } from "vitest/config";
import { resolve } from "path";
import { config } from "dotenv";

// Re-audit B9 — capture the INHERITED environment BEFORE dotenv runs:
// config({ override: true }) MUTATES process.env with the .env values, so a
// raw shell-exported remote DATABASE_URL would be invisible to the guard
// below (overwritten by the local .env value before it is read).
const RAW_ENV_DATABASE_URL = process.env.DATABASE_URL;
const RAW_ENV_TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

// Load .env with override=true so our .env takes precedence over Bun's cached env
const result = config({ override: true });

// Re-audit B9 — PROD-DB DANGER GUARD (fail closed). The config injects
// DATABASE_URL into every vitest worker. If a developer's stray .env (e.g.
// copied from Vercel) carries a REMOTE production URL, unit runs silently
// connected to production; the `test:*` integration scripts only gate on
// non-emptiness, so `prisma migrate deploy` in a local workflow could run
// against production too. Tests may ONLY ever point at localhost/loopback
// (CI's Postgres service, the local PGlite wire server) or a file: URL
// (PGlite embedded). Anything else REFUSES to run.
{
  const guard = (name: string, value: string | undefined) => {
    if (!value) return;
    const isLocal =
      /^(localhost|127\.0\.0\.1|\[::1\]|::1)(:\d+)?(\/|\?|$)/.test(
        value.replace(/^postgres(ql)?:\/\//, "").replace(/^.*@/, ""),
      ) || value.startsWith("file:");
    if (!isLocal) {
      throw new Error(
        `${name} points at a non-local database — refusing to run tests against anything but localhost/file:. Remove the variable or point it at a local instance.`,
      );
    }
  };
  // Check BOTH sources independently: the .env value AND the inherited
  // environment (a shell-exported remote URL is as dangerous as a .env one).
  guard("DATABASE_URL (.env)", result.parsed?.DATABASE_URL);
  guard("DATABASE_URL (env)", RAW_ENV_DATABASE_URL);
  guard("TEST_DATABASE_URL (env)", RAW_ENV_TEST_DATABASE_URL);
}

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "src/**/*.test.ts",
      "src/**/*.test.tsx",
      "sdk/nodejs/test/**/*.test.js",
      "scripts/**/*.test.mjs",
    ],
    exclude: ["node_modules", ".next"],
    env: {
      // Force DATABASE_URL from .env (Bun may cache a stale value)
      DATABASE_URL: result.parsed?.DATABASE_URL ?? process.env.DATABASE_URL ?? "",
      OTP_PEPPER: result.parsed?.OTP_PEPPER ?? process.env.OTP_PEPPER ?? "vitest-local-otp-pepper-a1b2c3d4e5f6-not-for-production",
      JWT_SECRET: result.parsed?.JWT_SECRET ?? process.env.JWT_SECRET ?? "vitest-local-jwt-secret-a1b2c3d4e5f6-not-for-production",
      // STRICT-RECHECK ITEM 19 — the automation welcome path now ALWAYS mints a
      // per-contact unsubscribe token + builds an absolute HTTPS URL from
      // NEXT_PUBLIC_APP_URL (getAppOrigin throws when unset outside production
      // too). Unit tests that exercise the processor need a valid origin.
      NEXT_PUBLIC_APP_URL: result.parsed?.NEXT_PUBLIC_APP_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? "https://test.example.com",
    },
  },
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
});
