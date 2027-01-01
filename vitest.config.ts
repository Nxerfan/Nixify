import { defineConfig } from "vitest/config";
import { resolve } from "path";
import { config } from "dotenv";

// Load .env with override=true so our .env takes precedence over Bun's cached env
const result = config({ override: true });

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
