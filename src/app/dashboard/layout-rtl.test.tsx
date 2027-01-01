/**
 * @vitest-environment jsdom
 *
 * deep-audit L8 — the mobile drawer is LOGICALLY anchored (RTL-aware).
 *
 * The old implementation physically anchored the drawer with left-0 and
 * animated from x:-300, so in FA (RTL) it opened from the LEFT edge while
 * the hamburger is on the START (right) side — the drawer opened opposite
 * the trigger. Corrected contract:
 *   - anchor class is start-0 (logical; left in EN, right in FA);
 *   - the slide-in offset is dir-conditional: -300 in LTR (identical EN
 *     behavior to before), +300 in RTL;
 *   - no physical left-0 / x:-300 residue.
 *
 * Also pins that the unused src/components/ui/drawer.tsx (the unreferenced
 * vaul wrapper) stays deleted.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const layoutSrc = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "layout.tsx"),
  "utf-8",
);

describe("dashboard layout — RTL-aware mobile drawer (deep-audit L8)", () => {
  it("anchors the drawer with the LOGICAL start-0 (no physical left-0 in any className)", () => {
    expect(layoutSrc).toContain("fixed start-0 top-0");
    // No physical anchoring in any rendered class (comments may explain it).
    expect(layoutSrc).not.toMatch(/className="[^"]*\bleft-0/);
    expect(layoutSrc).not.toContain("fixed left-0");
  });

  it("the slide-in offset is dir-conditional (LTR keeps the identical -300)", () => {
    expect(layoutSrc).toContain('const drawerOffset = dir === "rtl" ? 300 : -300;');
    expect(layoutSrc).toContain("initial={{ x: drawerOffset }}");
    expect(layoutSrc).toContain("exit={{ x: drawerOffset }}");
    // The physical hardcoded -300 animation is gone.
    expect(layoutSrc).not.toMatch(/initial=\{\{ x: -300 \}\}/);
    expect(layoutSrc).not.toMatch(/exit=\{\{ x: -300 \}\}/);
  });

  it("reads the direction from the locale context (useLocale)", () => {
    expect(layoutSrc).toContain("useLocale()");
    expect(layoutSrc).toContain('dir === "rtl"');
  });
});

describe("the unreferenced vaul drawer wrapper stays removed (deep-audit L8)", () => {
  it("src/components/ui/drawer.tsx does not exist and nothing imports it", async () => {
    const drawerPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../components/ui/drawer.tsx",
    );
    expect(existsSync(drawerPath)).toBe(false);
    // Belt and braces: no source file imports the deleted wrapper.
    const { execFileSync } = await import("node:child_process");
    let grepOutput = "";
    try {
      grepOutput = execFileSync(
        "grep",
        ["-r", "--include=*.ts", "--include=*.tsx", "-l", "ui/drawer", "src"],
        { cwd: resolve(dirname(fileURLToPath(import.meta.url)), "../.."), encoding: "utf-8" },
      );
    } catch {
      grepOutput = ""; // grep exits 1 when there are no matches — that's the pass case
    }
    expect(grepOutput.trim()).toBe("");
  });
});
