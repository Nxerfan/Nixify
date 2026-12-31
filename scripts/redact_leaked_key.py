#!/usr/bin/env python3
"""Redact the leaked live production API key from worklog.md and any local
tool-result artifacts. Never prints the key value. Idempotent.

Item 1 (PR: strict recheck security criticals): the key value stays in git
HISTORY (the owner purges history + revokes/rotates separately — we do NOT
rewrite history); this script removes it from the CURRENT file contents.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
KEY_RE = re.compile(r"mg_live_[A-Za-z0-9_\-]{15,}")
# The well-known DEV key is documented on purpose (dev-only, publicly known).
WELL_KNOWN_DEV_KEY = "mg_test_devkey_0000000000000000000000"
REDACTION = "<redacted: live production API key removed 2026-12-31 — owner must revoke/rotate>"


def main() -> int:
    changed = 0
    targets = [ROOT / "worklog.md"]
    tool_results = ROOT / "tool-results"
    if tool_results.is_dir():
        targets.extend(tool_results.glob("*.txt"))
    for path in targets:
        try:
            text = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        new_text, n = KEY_RE.subn(REDACTION, text)
        # Guard: never touch the well-known dev key or the redaction marker.
        if WELL_KNOWN_DEV_KEY in new_text or "mg_live_" in new_text:
            leftovers = KEY_RE.findall(new_text)
            if leftovers:
                print(f"ERROR: unexpected leftover mg_live_ values in {path}", file=sys.stderr)
                return 1
        if n:
            path.write_text(new_text, encoding="utf-8")
            changed += n
            print(f"{path.relative_to(ROOT)}: redacted {n} occurrence(s)")
    print(f"total redacted: {changed}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
