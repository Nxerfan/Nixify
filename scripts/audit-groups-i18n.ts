/* Key-existence audit for dashboard groups pages (strict recheck item 10).
 * Run with: bun run scripts/audit-groups-i18n.ts */
import { translations } from "../src/i18n";
import { readFileSync } from "fs";

function get(obj: unknown, key: string): unknown {
  let cur: unknown = obj;
  for (const part of key.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function usedKeys(file: string): string[] {
  return Array.from(new Set(
    [...readFileSync(file, "utf8").matchAll(/(?<![a-zA-Z])t\(\s*"([^"]+)"/g)].map((m) => m[1]),
  )).sort();
}

const files = [
  "src/app/dashboard/groups/page.tsx",
  "src/app/dashboard/groups/[groupId]/page.tsx",
];

for (const locale of ["en", "fa"] as const) {
  const dict = translations[locale] as unknown;
  const missing: string[] = [];
  for (const f of files) {
    for (const k of usedKeys(f)) {
      const v = get(dict, k);
      if (v === undefined) missing.push(k);
      else if (typeof v === "string" && v.trim() === "") missing.push(`${k} (EMPTY)`);
    }
  }
  console.log(`=== ${locale}: ${missing.length} missing ===`);
  for (const m of missing) console.log("  ✗", m);
}
