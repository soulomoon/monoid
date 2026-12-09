"""Part F: what in the Pion station's production code answers without doing the work.

Scanned: every non-test `.pion` of `pion/station-host`, `pion/station-main/packages` and `pion/station/packages`.
Comments and string literals are stripped before scanning code-level tokens (501 status codes, `not_implemented`
identifiers) so i18n catalogs, log messages and arbitrary strings never false-positive. Refusal/error payloads are
checked only inside actual error/reply constructors (`Err(`, `refusal(`, `said(`, `reply(`, `parts_err(`,
`finish_plain(`, `reply_error(`, `member_reply(`, `make_quota("unsupported"`).

Every finding is classified into one of 3 tiers:
- `stub`: real 501 / not_implemented / not_supported_yet / headless_unavailable / does_not_check stubs
- `needs_review`: hardcoded empty JSON/object/array fields or functions that need human review
- `runtime_guard`: legitimate runtime 503 availability/busy/lending/mode/capability guards"""

from __future__ import annotations

import bisect
import collections
import re
from pathlib import Path
from typing import Any

from .common import blank_comments, blank_strings, match_close, pion_prod_files, read_text, rel

TIERS = ("stub", "needs_review", "runtime_guard")


# Code-level patterns scanned on comment-stripped AND string-stripped source (zero i18n/log string false positives).
CODE_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("http_501", re.compile(r"\b501\b")),
    ("not_implemented", re.compile(r"\bnot_implemented\b")),
]

# Error/refusal string patterns scanned only on lines that actually construct an error/refusal/reply.
ERROR_CONSTRUCTOR = re.compile(
    r"\b(?:Err|refusal|said|said_json|reply|err_reply|parts_err|presets_error|finish_plain|reply_error|"
    r"member_reply|make_quota|attempt_elsewhere|answer|send|coded|coded_body|said_coded|generic|generic_body|no_route)\s*\("
)
LOG_CALL = re.compile(r"\b(?:io_eprintln|io_println|eprintln|println|log_\w+)\s*\(")

MSG_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("not_implemented", re.compile(r"not (?:yet )?implemented", re.I)),
    ("not_supported_yet", re.compile(r"(?:not (?:yet )?supported|unsupported)\b.*\byet\b|\byet\b.*(?:not supported|unsupported)", re.I)),
    ("not_lent", re.compile(r"\bnot lent\b", re.I)),
    ("does_not_check", re.compile(r"does not check", re.I)),
    ("headless_unavailable", re.compile(r"unavailable on headless", re.I)),
]

_HTTP_503_CTOR = re.compile(
    r"(?:\b(?:Err|refusal|said|said_json|reply|err_reply|parts_err|presets_error|finish_plain|reply_error|"
    r"member_reply|coded|generic)\s*\(\s*\(?|Reply::\{[^}]*status\s*:\s*)$"
)
_HTTP_503_MSG = re.compile(
    r'(?:"[^"]*(?:unavailable|not available|not supported|unsupported|not implemented|headless|not yet)[^"]*"'
    r'|#\|[^\n]*(?:unavailable|not available|not supported|unsupported|not implemented|headless|not yet)[^\n]*)',
    re.I,
)
UNSUPPORTED_KEY = re.compile(r'"station\.[\w.]*(?:Unsupported|NotYet|notYet)\w*"')
STATUS_TABLE = re.compile(r'^\d{3}\s*=>\s*"[A-Z][\w ]*"$')
CATALOG = re.compile(r"/i18n_catalog\.pion$")
UNSUPPORTED_REPLY = re.compile(r"(?:not supported|unsupported)", re.I)
REPLY_STATUS = re.compile(r"\b(?:404|405|409|501|503)\b")
EMPTY_FIELD = re.compile(r'\("(?:sharing|xshare|gpus|viewers|controlledBy|views)",\s*base_codec::json_(?:obj|arr)\(\[\]\)\)')
EMPTY_LITERAL = re.compile(r'parts_json_ok\(base_codec::json_(?:obj\(\[\]\)|bool\(false\))\)|"not shared"')
EMPTY_FN = re.compile(
    r'^[ \t]*(?:pub\s+)?fn\s+([\w:]+)[^\n{]*->\s*(?:Result\[|Option\[)?\s*(?:base_codec::Json|String|host_http::Reply|\(Int,\s*String\))[^\n{]*\{\s*'
    r'((?:return\s+)?(?:Ok\(|Some\()?\s*(?:base_codec::json_(?:obj|arr)\(\[\]\)|"\{\}"|"\[\]"|\w*json_ok\(base_codec::json_(?:obj|arr)\(\[\]\)\))\s*\)?)\s*\}',
    re.M,
)

_STUB_KINDS = frozenset({"http_501", "not_implemented", "not_supported_yet", "headless_unavailable", "does_not_check"})
_GUARD_KINDS = frozenset({"http_503_stub", "not_lent", "unsupported_words", "unsupported_reply"})


_GUARD_CONTEXT = re.compile(r"\b(?:if|match|else)\b|=>")


def _has_503_guard_context(code_lines: list[str], idx: int) -> bool:
    """Whether a 503 reply at 1-based line `idx` sits inside an enclosing conditional/match guard (tracking `{}` brace
    nesting both on the same line before `503` and across preceding lines, so `if verbose { log(); }; return said(503)`
    never counts as an enclosing guard)."""
    cur = code_lines[idx - 1] if 0 < idx <= len(code_lines) else ""
    at_503 = cur.find("503")
    before = cur[:at_503] if at_503 >= 0 else cur
    if _GUARD_CONTEXT.search(before):
        # On the same line, `=>` after any closed `}` or an unclosed `{` from `if`/`else`/`match` is an active guard.
        if before.count("{") > before.count("}"):
            return True
        tail = before.rsplit("}", 1)[-1] if "}" in before else before
        if "=>" in tail or ("{" not in before and _GUARD_CONTEXT.search(tail)):
            return True
    # Walk backward tracking net `{` vs `}`: a line only encloses `idx` when it opens an unclosed block (`depth > 0`).
    depth = before.count("{") - before.count("}")
    for j in range(idx - 2, -1, -1):
        ln = code_lines[j]
        opens = ln.count("{")
        closes = ln.count("}")
        depth += opens - closes
        if re.match(r"^\s*(?:pub(?:\([a-z]+\))?\s+)?fn\b", ln):
            return False
        if depth > 0 and opens > closes and _GUARD_CONTEXT.search(ln):
            return True
    return False


def _enclosing_stmt(code_lines: list[str], idx: int) -> str:
    """The current statement/call containing 1-based line `idx`, walking backward only while parentheses/brackets are
    unclosed (skipping blank lines inside a multiline call, never crossing into a completed preceding statement)."""
    cur = code_lines[idx - 1] if 0 < idx <= len(code_lines) else ""
    parts = [cur]
    depth = cur.count(")") - cur.count("(")
    j = idx - 2
    while j >= 0:
        ln = code_lines[j]
        if not ln.strip():
            j -= 1
            continue
        if depth > 0 or ln.rstrip().endswith("(") or ln.rstrip().endswith(","):
            parts.append(ln)
            depth += ln.count(")") - ln.count("(")
            if depth <= 0 and not ln.rstrip().endswith(","):
                break
            j -= 1
            continue
        break
    return "\n".join(reversed(parts))


def _is_501_comparison(code_only: str, start: int, end: int) -> bool:
    """Whether a `501` literal is only an equality/inequality check (e.g. `status == 501`, `501 != status`) rather than
    constructing or returning an HTTP 501 response."""
    before = code_only[:start].rstrip()
    after = code_only[end:].lstrip()
    return (
        before.endswith("==")
        or before.endswith("!=")
        or after.startswith("==")
        or after.startswith("!=")
    )


def tier_of(kind: str, guarded: bool = True) -> str:
    if kind in _STUB_KINDS:
        return "stub"
    if kind == "http_503_stub" and not guarded:
        return "needs_review"
    if kind in _GUARD_KINDS:
        return "runtime_guard"
    return "needs_review"


def scan_stubs_of(files: list[tuple[str, str]]) -> dict[str, Any]:
    findings: list[dict[str, Any]] = []
    seen: set[tuple[str, int, str]] = set()

    def add(f: str, line: int, kind: str, snippet: str, guarded: bool = True) -> None:
        if (f, line, kind) in seen:
            return
        seen.add((f, line, kind))
        findings.append({"file": f, "line": line, "kind": kind, "tier": tier_of(kind, guarded), "snippet": snippet[:180]})

    msg_needles = {
        "not_implemented": "implemented",
        "not_supported_yet": "yet",
        "not_lent": "lent",
        "does_not_check": "does not check",
        "headless_unavailable": "headless",
    }

    for f, raw in files:
        if CATALOG.search(f):
            continue
        clean = blank_comments(raw, ts=False)
        code_only = blank_strings(clean)
        lines = raw.splitlines()
        code_lines = code_only.splitlines()
        starts = [0]
        for ln in lines:
            starts.append(starts[-1] + len(ln) + 1)

        def line_at(off: int) -> int:
            return bisect.bisect_right(starts, off)

        hits: set[tuple[int, str]] = set()
        # 1. Code-level patterns (comments AND string literals stripped).
        for kind, pat in CODE_PATTERNS:
            if (kind == "http_501" and "501" not in code_only) or (kind == "not_implemented" and "not_implemented" not in code_only):
                continue
            for m in pat.finditer(code_only):
                if kind == "http_501" and _is_501_comparison(code_only, m.start(), m.end()):
                    continue
                hits.add((line_at(m.start()), kind))

        # 2. Refusal/error-message patterns (multiline-aware: checks enclosing call window, excludes pure log calls).
        low = clean.lower()
        for kind, pat in MSG_PATTERNS:
            if msg_needles[kind] not in low:
                continue
            for m in pat.finditer(clean):
                idx = line_at(m.start())
                cln = code_lines[idx - 1] if idx - 1 < len(code_lines) else ""
                win = _enclosing_stmt(code_lines, idx)
                if LOG_CALL.search(cln) and not ERROR_CONSTRUCTOR.search(win):
                    continue
                if ERROR_CONSTRUCTOR.search(win) or (kind in ("not_implemented", "headless_unavailable") and "return" in win):
                    hits.add((idx, kind))

        if "503" in code_only:
            for m in re.finditer(r"\b503\b", code_only):
                pos = m.start()
                # Bound the message search to an enclosing HTTP error/reply call `(...)` or `Reply::{status:503,...}`.
                open_p = -1
                depth = 0
                for k in range(pos - 1, -1, -1):
                    ch = code_only[k]
                    if ch == ")":
                        depth += 1
                    elif ch == "(":
                        if depth == 0:
                            open_p = k
                            break
                        depth -= 1
                    elif ch in "{};" and depth == 0:
                        break
                if open_p >= 0:
                    prefix = code_only[max(0, open_p - 40):open_p + 1]
                    if not _HTTP_503_CTOR.search(prefix):
                        continue
                    end_pos = match_close(code_only, open_p)
                else:
                    prefix = code_only[max(0, pos - 40):pos]
                    if not _HTTP_503_CTOR.search(prefix):
                        continue
                    open_b = code_only.rfind("{", max(0, pos - 40), pos)
                    if open_b >= 0:
                        end_pos = match_close(code_only, open_b)
                    else:
                        nl = code_only.find("\n", pos)
                        end_pos = nl if nl >= 0 else len(code_only)
                if _HTTP_503_MSG.search(clean[pos:end_pos]):
                    hits.add((line_at(pos), "http_503_stub"))

        if "station." in clean:
            for m in UNSUPPORTED_KEY.finditer(clean):
                hits.add((line_at(m.start()), "unsupported_words"))

        if "support" in low:
            for m in UNSUPPORTED_REPLY.finditer(clean):
                idx = line_at(m.start())
                cln = code_lines[idx - 1] if idx - 1 < len(code_lines) else ""
                if REPLY_STATUS.search(cln):
                    hits.add((idx, "unsupported_reply"))

        empties = "([])" in clean
        for m in EMPTY_FIELD.finditer(clean) if empties else ():
            hits.add((line_at(m.start()), "hardcoded_empty_stub"))
        for m in EMPTY_LITERAL.finditer(clean) if (empties or "not shared" in clean) else ():
            hits.add((line_at(m.start()), "hardcoded_empty_stub"))

        for idx, kind in sorted(hits):
            st = lines[idx - 1].strip()
            if STATUS_TABLE.match(st):
                continue
            guarded = _has_503_guard_context(code_lines, idx) if kind == "http_503_stub" else True
            add(f, idx, kind, st, guarded=guarded)

        for m in EMPTY_FN.finditer(clean) if (empties or '"{}"' in clean or '"[]"' in clean) else ():
            add(f, line_at(m.start()), "hardcoded_empty_fn", f"fn {m.group(1)}: {m.group(2).strip()}")

    findings.sort(key=lambda x: (x["file"], x["line"], x["kind"]))
    by_tier = {t: sum(1 for x in findings if x["tier"] == t) for t in TIERS}
    return {
        "scanned_roots": ["pion/station-host", "pion/station-main/packages", "pion/station/packages"],
        "total_findings": len(findings),
        "by_tier": by_tier,
        "by_kind": dict(sorted(collections.Counter(x["kind"] for x in findings).items())),
        "by_root": dict(sorted(collections.Counter("/".join(x["file"].split("/")[:2]) for x in findings).items())),
        "findings": findings,
    }


def audit_stubs(repo: Path) -> dict[str, Any]:
    return scan_stubs_of([(rel(repo, p), read_text(p)) for p in pion_prod_files(repo)])
