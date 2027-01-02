/**
 * RE-AUDIT round 2 — instrumentation.ts now delegates to
 * runStartupBootSequence (src/lib/db/boot-sequence.ts) with per-step failure
 * isolation. These tests pin the safety contract that the old single
 * try/catch violated.
 */
import { describe, it, expect, vi } from "vitest";
import { runStartupBootSequence, type BootSequenceDeps } from "@/lib/db/boot-sequence";

function makeDeps(overrides: Partial<BootSequenceDeps> = {}): BootSequenceDeps & {
  seedAdmin: ReturnType<typeof vi.fn>;
  seedDisposableBlocklist: ReturnType<typeof vi.fn>;
  cleanupDevApiKey: ReturnType<typeof vi.fn>;
  disablePlaceholderAdminsIfPresent: ReturnType<typeof vi.fn>;
  seedDevApiKey: ReturnType<typeof vi.fn>;
  isProductionRuntime: ReturnType<typeof vi.fn>;
} {
  return {
    seedAdmin: vi.fn(async () => {}),
    seedDisposableBlocklist: vi.fn(async () => {}),
    cleanupDevApiKey: vi.fn(async () => {}),
    disablePlaceholderAdminsIfPresent: vi.fn(async () => 0),
    seedDevApiKey: vi.fn(async () => {}),
    isProductionRuntime: vi.fn(() => true),
    ...overrides,
  } as never;
}

describe("runStartupBootSequence — per-step failure isolation", () => {
  it("disablePlaceholderAdminsIfPresent STILL runs when seedAdmin throws (the pre-fix hole)", async () => {
    const deps = makeDeps({
      seedAdmin: vi.fn(async () => {
        throw new Error("admin_bootstrap_config_invalid");
      }),
    });
    await expect(runStartupBootSequence(deps)).resolves.toBeUndefined();
    expect(deps.disablePlaceholderAdminsIfPresent).toHaveBeenCalledTimes(1);
    expect(deps.cleanupDevApiKey).toHaveBeenCalledTimes(1);
  });

  it("the disable still runs when EVERY upstream step throws", async () => {
    const deps = makeDeps({
      seedAdmin: vi.fn(async () => {
        throw new Error("db unreachable");
      }),
      seedDisposableBlocklist: vi.fn(async () => {
        throw new Error("db unreachable");
      }),
      cleanupDevApiKey: vi.fn(async () => {
        throw new Error("db unreachable");
      }),
    });
    await expect(runStartupBootSequence(deps)).resolves.toBeUndefined();
    expect(deps.disablePlaceholderAdminsIfPresent).toHaveBeenCalledTimes(1);
  });

  it("the disable runs FIRST-line even when it throws (never crashes the server)", async () => {
    const deps = makeDeps({
      disablePlaceholderAdminsIfPresent: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    await expect(runStartupBootSequence(deps)).resolves.toBeUndefined();
  });

  it("development runtime seeds the dev key and skips the production-only steps", async () => {
    const deps = makeDeps({ isProductionRuntime: vi.fn(() => false) });
    await runStartupBootSequence(deps);
    expect(deps.seedDevApiKey).toHaveBeenCalledTimes(1);
    expect(deps.cleanupDevApiKey).not.toHaveBeenCalled();
    expect(deps.disablePlaceholderAdminsIfPresent).not.toHaveBeenCalled();
  });

  it("the production steps run in the security-correct order (cleanup before disable is irrelevant; disable MUST be reached)", async () => {
    const order: string[] = [];
    const deps = makeDeps({
      cleanupDevApiKey: vi.fn(async () => {
        order.push("cleanup");
      }),
      disablePlaceholderAdminsIfPresent: vi.fn(async () => {
        order.push("disable");
      }),
    });
    await runStartupBootSequence(deps);
    expect(order).toEqual(["cleanup", "disable"]);
  });
});
