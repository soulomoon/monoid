#!/usr/bin/env python3
"""The handle tables' lock stays off the lookups (pion/station/packages/sqlite_ffi/native/station_sqlite.c, its head
says why): only the functions that change a table take `g_table_lock`, and none on the hot path does.

Every top-level function of the file is read, its signature on one line or several; one the parse cannot name, or a
function station_sqlite.h exports that the parse did not find, fails the check rather than going unread.

`--self-test` checks the check: a lookup given the lock back fails it, a signature over several lines is read, and a
header export the parse misses is said."""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "pion/station/packages/sqlite_ffi/native/station_sqlite.c"
HEADER = ROOT / "pion/station/packages/sqlite_ffi/native/station_sqlite.h"
LOCK = "stq_lock(&g_table_lock)"
# The only functions that take the table's lock: they change a table, or read its counts.
TABLE_WRITERS = {"stq_open", "stq_close", "stq_prepare", "stq_finalize", "stq_table_use"}
# The hot path: every step, bind, column read, reset, and the lookups each of them makes. Each must be in the file.
HOT = {"lookup_db", "lookup_stmt", "stq_step", "stq_reset", "stq_clear_bindings", "stq_meter_note", "stq_meter_note_exec"}
HOT_PREFIXES = ("stq_column_", "stq_bind_")
NOT_FUNCTIONS = re.compile(r"^\s*(typedef|struct|enum|union|static\s+const|const)\b|=")


def blank(text):
    """Comments, strings and preprocessor lines blanked out (same length), so braces in them are not counted."""
    out = list(text)
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if text.startswith("//", i) or (c == "#" and (i == 0 or text[i - 1] == "\n")):
            j = text.find("\n", i)
            j = n if j < 0 else j
            while c == "#" and j < n and text[j - 1] == "\\":
                k = text.find("\n", j + 1)
                j = n if k < 0 else k
            for k in range(i, j):
                out[k] = " "
            i = j
        elif text.startswith("/*", i):
            j = text.find("*/", i + 2)
            j = n if j < 0 else j + 2
            for k in range(i, j):
                if out[k] != "\n":
                    out[k] = " "
            i = j
        elif c in "\"'":
            j = i + 1
            while j < n and text[j] != c:
                j += 2 if text[j] == "\\" else 1
            for k in range(i + 1, min(j, n)):
                out[k] = " "
            i = j + 1
        else:
            i += 1
    return "".join(out)


def functions(text):
    """Each top-level function's name and body, and the top-level headers that looked like one but could not be named."""
    clean = blank(text)
    fns, unnamed = {}, []
    depth, item_start, i = 0, 0, 0
    while i < len(clean):
        c = clean[i]
        if c == "{":
            if depth == 0:
                header = clean[item_start:i]
                body_start = i + 1
                d, j = 1, i + 1
                while j < len(clean) and d:
                    d += {"{": 1, "}": -1}.get(clean[j], 0)
                    j += 1
                if "(" in header and not NOT_FUNCTIONS.search(header.strip()):
                    m = re.search(r"\b([A-Za-z_]\w*)\s*\((?:[^()]|\([^()]*\))*\)\s*$", header.strip())
                    if m:
                        fns[m.group(1)] = text[body_start:j - 1]
                    else:
                        unnamed.append(header.strip().splitlines()[-1] if header.strip() else "?")
                i = j
                item_start = j
                continue
            depth += 1
        elif c == "}":
            depth -= 1
        elif c == ";" and depth == 0:
            item_start = i + 1
        i += 1
    return fns, unnamed


def exported(header_text):
    """The functions station_sqlite.h declares (a declaration may run over several lines)."""
    return set(re.findall(r"\b(stq_\w+)\s*\(", blank(header_text)))


def problems(text, header_text):
    fns, unnamed = functions(text)
    out = [f"a top-level function the check cannot name: {u!r}" for u in unnamed]
    for name in sorted(exported(header_text) - set(fns)):
        out.append(f"{name} is exported by station_sqlite.h but not read here: the parse of station_sqlite.c missed it")
    for name in sorted(HOT):
        if name not in fns:
            out.append(f"hot path function {name} is gone: update scripts/sqlite-table-lock.py")
    hot = {n for n in fns if n in HOT or n.startswith(HOT_PREFIXES)}
    if not any(n.startswith("stq_column_") for n in hot) or not any(n.startswith("stq_bind_") for n in hot):
        out.append("no stq_column_* or stq_bind_* found: the parse of station_sqlite.c is broken")
    for name, body in sorted(fns.items()):
        if LOCK in body and name not in TABLE_WRITERS:
            kind = "a hot path function" if name in hot else "a function that does not change a table"
            out.append(f"{name} takes g_table_lock, {kind}: only {', '.join(sorted(TABLE_WRITERS))} may")
    return out


def main():
    text, header_text = SOURCE.read_text(), HEADER.read_text()
    if "--self-test" in sys.argv:
        broken = text.replace("    // (no lock: the file's head says why)\n", "    " + LOCK + ";\n", 1)
        assert broken != text and problems(broken, header_text), "a lookup given the lock back must fail the check"
        wrapped = text + "\nint32_t stq_bind_wrapped(\n    int64_t stmt_h,\n    int32_t idx) {\n    " + LOCK + ";\n    return 0;\n}\n"
        assert any("stq_bind_wrapped takes g_table_lock" in p for p in problems(wrapped, header_text)), "a signature over lines must be read"
        missing = header_text + "\nint32_t stq_not_in_the_source(int64_t h);\n"
        assert any("stq_not_in_the_source" in p for p in problems(text, missing)), "an export the parse misses must be said"
        assert not problems(text, header_text), problems(text, header_text)
        print("sqlite-table-lock self-test: ok")
        return 0
    found = problems(text, header_text)
    for p in found:
        print(f"{SOURCE.relative_to(ROOT)}: {p}", file=sys.stderr)
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main())
