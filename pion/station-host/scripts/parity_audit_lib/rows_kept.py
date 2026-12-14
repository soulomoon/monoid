"""Part R: the kept list of rows_parity (tests/e2e/rows-parity-baseline.json), held as to its form only. The tests
(rows-parity.test.ts, rows-parity-handover.test.ts) hold what differs to it; this audit starts no station, so it holds
only that every entry says why: each derived table which step fills it, why what it holds at a stop is a matter of
timing and what says it is done; each form's every difference a reason and how many times it is found (it covers
those alone); what a derived difference is said to follow
from a difference the same form holds, and of a derived table. What a form records of derived differences following
from none (`derivedUnexplained`) is a record the tests only say, never hold: it may be missing."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

BASELINE_REL = "pion/station-host/tests/e2e/rows-parity-baseline.json"
FORM_PARTS = ("differences", "derivedExplained")


def _table(key: str) -> str:
    return re.split(r"[.: ]", key, maxsplit=1)[0]


def _said(v: Any) -> bool:
    return isinstance(v, str) and v.strip() != ""


def check_rows_kept(kept: Any) -> list[str]:
    """What is wrong with a kept list's form, each said once; none for a list every entry of which says why."""
    errors: list[str] = []
    if not isinstance(kept, dict) or not isinstance(kept.get("derived"), dict) or not isinstance(kept.get("forms"), dict) or not kept["forms"]:
        return [f"{BASELINE_REL}: no derived tables or no forms"]
    derived = kept["derived"]
    for table, d in derived.items():
        if not isinstance(d, dict) or not all(_said(d.get(k)) for k in ("by", "why", "done")):
            errors.append(f"derived table {table!r} says not which step fills it, why that is timing, or what says it is done")
    for form, f in kept["forms"].items():
        if not isinstance(f, dict) or any(not isinstance(f.get(p), dict) for p in FORM_PARTS):
            errors.append(f"form {form!r} lacks one of {', '.join(FORM_PARTS)}")
            continue
        deferred = f.get("visibleDeferred", {})
        if not isinstance(deferred, dict):
            errors.append(f"form {form!r}: visibleDeferred is not a list by key")
            deferred = {}
        for part, items in (("differences", f["differences"]), ("visibleDeferred", deferred)):
            for key, held in items.items():
                if not isinstance(held, dict) or not _said(held.get("why")):
                    errors.append(f"form {form!r}: {part} {key!r} says not why")
                rows = held.get("rows") if isinstance(held, dict) else None
                if not isinstance(rows, int) or isinstance(rows, bool) or rows < 1:
                    errors.append(f"form {form!r}: {part} {key!r} says not how many times it is found")
        for key in deferred:
            if key in f["differences"]:
                errors.append(f"form {form!r}: {key!r} is both held and deferred")
        for key in f["derivedExplained"]:
            if _table(key) not in derived:
                errors.append(f"form {form!r}: {key!r} is of no derived table")
        for key, root in f["derivedExplained"].items():
            if root not in f["differences"]:
                errors.append(f"form {form!r}: {key!r} follows from {root!r}, which the form does not hold")
        for key in f["differences"]:
            if _table(key) in derived:
                errors.append(f"form {form!r}: {key!r} is of a derived table, held as a difference")
    return errors


def read_rows_kept(repo: Path) -> Any:
    return json.loads((repo / BASELINE_REL).read_text(encoding="utf-8"))
