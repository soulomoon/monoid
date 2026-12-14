#!/usr/bin/env python3
"""Hold pion/app/scripts' shell scripts to what macOS's own shells parse.

macOS's /bin/bash, and /bin/sh, which is the same bash in POSIX mode, are bash 3.2. A script Linux's bash 5 or dash
reads cleanly can still stop there before its first line runs: bash 3.2 finds a command substitution's end by
matching parentheses and quotes without knowing heredocs, so a heredoc inside `$( ... )` whose body has a lone `'` or
`)` is a syntax error (a release script once failed so), and bash 4+'s syntax is one too, or worse, a command not
found halfway through.

For each `*.sh` (or each path given):
  1. `sh -n` for a `sh` shebang, `bash -n` for a `bash` one or none (the sourced files are read by bash scripts);
  2. a heredoc (`<<WORD`, `<<'WORD'`, `<<-WORD`) inside a command substitution (`$( ... )` or backquotes);
  3. syntax bash 3.2 does not have: `declare`/`local`/`typeset -A`, `-n` or `-g`, `mapfile`, `readarray`, `coproc`,
     `|&`, `&>>`, `${x,,}`/`${x^^}`/`${x,}`/`${x^}`, `${x@Q}`, case fall-through `;&`/`;;&`, `[[ -v x ]]`,
     `wait -n`, `{fd}>` redirections, negative array subscripts, `shopt -s globstar`/`lastpipe`, `$EPOCHSECONDS`.

Comments, single-quoted strings and heredoc bodies are never matched. Prints `path:line: what` for each finding and
exits 1 if there is any.

  python3 pion/app/scripts/check-shell-syntax.py               # pion/app/scripts/*.sh
  python3 pion/app/scripts/check-shell-syntax.py --root DIR    # DIR/*.sh
  python3 pion/app/scripts/check-shell-syntax.py a.sh b.sh     # these files
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent

HEREDOC_IN_SUBST = "heredoc inside a command substitution (bash 3.2, macOS's /bin/bash and /bin/sh, cannot parse it): write the heredoc to a file or a variable first"

BASH4 = [
    (re.compile(r"(?:^|[\s;&|({])(?:declare|typeset|local|readonly)\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*[Ang][a-zA-Z]*(?=\s|$)"), "declare/local -A, -n or -g (bash 4+)"),
    (re.compile(r"(?:^|[\s;&|({])(?:mapfile|readarray|coproc)(?=\s|$)"), "mapfile/readarray/coproc (bash 4+)"),
    (re.compile(r"\|&"), "|& (bash 4+): write 2>&1 |"),
    (re.compile(r"&>>"), "&>> (bash 4+): write >> file 2>&1"),
    (re.compile(r"\$\{[#!]?[A-Za-z_][A-Za-z0-9_]*(?:\[[^]]*\])?(?:,,|\^\^|,|\^)"), "${x,,}/${x^^} case change (bash 4+): use tr"),
    (re.compile(r"\$\{[A-Za-z_][A-Za-z0-9_]*(?:\[[^]]*\])?@[QEPAaUuLKk]\}"), "${x@...} transform (bash 4.4+)"),
    (re.compile(r";;&|(?<![;&]);&(?!&)"), "case fall-through ;& or ;;& (bash 4+)"),
    (re.compile(r"\[\[\s+(?:!\s+)?-v\s"), "[[ -v x ]] (bash 4.2+): use [ -n \"${x+set}\" ]"),
    (re.compile(r"(?:^|[\s;&|(])wait\s+-[a-z]*[np]"), "wait -n/-p (bash 4.3+)"),
    (re.compile(r"(?<![$\w])\{[A-Za-z_][A-Za-z0-9_]*\}[<>]"), "{fd}> redirection (bash 4.1+)"),
    (re.compile(r"\[\s*-[0-9]+\s*\]\}"), "negative array subscript (bash 4.3+)"),
    (re.compile(r"(?:^|[\s;&|(])shopt\s+-s\b[^;\n]*\b(?:globstar|lastpipe|direxpand|globasciiranges|inherit_errexit)\b"), "shopt option bash 3.2 does not have"),
    (re.compile(r"\$\{?(?:EPOCHSECONDS|EPOCHREALTIME|SRANDOM|BASH_ARGV0)\b"), "variable bash 3.2 does not have"),
]

CODE = ("top", "subst", "bq", "paren")


def _word_start(text: str, i: int) -> bool:
    return i == 0 or text[i - 1] in " \t\n;&|()"


def scan(text: str) -> tuple[str, list[tuple[int, str]]]:
    """The text with comments, single-quoted strings and heredoc bodies blanked (lines kept), and the heredocs
    found inside a command substitution, as (line, what)."""
    out = list(text)
    found: list[tuple[int, str]] = []
    stack: list[list] = [["top", 0]]  # [kind, open parentheses]
    pending: list[tuple[str, bool]] = []  # heredocs whose bodies start at the next line: (delimiter, strip tabs)
    n = len(text)
    i = 0

    def blank(a: int, b: int) -> None:
        for k in range(a, min(b, n)):
            if out[k] != "\n":
                out[k] = " "

    def line_of(k: int) -> int:
        return text.count("\n", 0, k) + 1

    while i < n:
        kind = stack[-1][0]
        c = text[i]
        two = text[i : i + 2]
        three = text[i : i + 3]

        if c == "\n" and pending and kind != "dq":
            i += 1
            for delim, strip in pending:
                while i < n:
                    j = text.find("\n", i)
                    end = n if j < 0 else j
                    line = text[i:end]
                    body = line.lstrip("\t") if strip else line
                    blank(i, end)
                    i = end + 1
                    if body == delim:
                        break
            pending.clear()
            continue

        if kind in ("dq",):
            if c == "\\":
                i += 2
            elif c == '"':
                stack.pop()
                i += 1
            elif three == "$((":
                stack.append(["arith", 0])
                i += 3
            elif two == "$(":
                stack.append(["subst", 0])
                i += 2
            elif two == "${":
                stack.append(["brace", 0])
                i += 2
            elif c == "`":
                stack.append(["bq", 0])
                i += 1
            else:
                i += 1
            continue

        if kind == "arith":
            if c == "(":
                stack[-1][1] += 1
            elif c == ")":
                if stack[-1][1] > 0:
                    stack[-1][1] -= 1
                elif text[i + 1 : i + 2] == ")":
                    stack.pop()
                    i += 2
                    continue
            elif two == "$(" and three != "$((":
                stack.append(["subst", 0])
                i += 2
                continue
            i += 1
            continue

        # code-like contexts: top, subst, bq, paren-less brace
        if c == "\\":
            i += 2
            continue
        if c == "#" and kind != "brace" and _word_start(text, i):
            j = text.find("\n", i)
            j = n if j < 0 else j
            blank(i, j)
            i = j
            continue
        if c == "'":
            j = text.find("'", i + 1)
            j = n - 1 if j < 0 else j
            blank(i + 1, j)
            i = j + 1
            continue
        if two == "$'":
            j = i + 2
            while j < n and text[j] != "'":
                j += 2 if text[j] == "\\" else 1
            blank(i + 2, j)
            i = j + 1
            continue
        if c == '"':
            stack.append(["dq", 0])
            i += 1
            continue
        if three == "$((":
            stack.append(["arith", 0])
            i += 3
            continue
        if two == "((" and kind != "brace" and _word_start(text, i):
            stack.append(["arith", 0])
            i += 2
            continue
        if two == "$(":
            stack.append(["subst", 0])
            i += 2
            continue
        if two == "${":
            stack.append(["brace", 0])
            i += 2
            continue
        if c == "`":
            if kind == "bq":
                stack.pop()
            else:
                stack.append(["bq", 0])
            i += 1
            continue
        if kind == "brace":
            if c == "}":
                stack.pop()
            i += 1
            continue
        if c == "(":
            stack[-1][1] += 1
            i += 1
            continue
        if c == ")":
            if stack[-1][1] > 0:
                stack[-1][1] -= 1
            elif kind == "subst":
                stack.pop()
            i += 1
            continue
        if two == "<<":
            if three == "<<<":
                i += 3
                continue
            j = i + 2
            strip = j < n and text[j] == "-"
            if strip:
                j += 1
            while j < n and text[j] in " \t":
                j += 1
            k = j
            delim = []
            while k < n and text[k] not in " \t\n;&|<>()":
                ch = text[k]
                if ch in "'\"":
                    q = text.find(ch, k + 1)
                    q = n if q < 0 else q
                    delim.append(text[k + 1 : q])
                    k = q + 1
                elif ch == "\\":
                    delim.append(text[k + 1 : k + 2])
                    k += 2
                else:
                    delim.append(ch)
                    k += 1
            word = "".join(delim)
            if word:
                pending.append((word, strip))
                if any(f[0] in ("subst", "bq") for f in stack):
                    found.append((line_of(i), HEREDOC_IN_SUBST))
                i = k
                continue
            i += 2
            continue
        i += 1

    return "".join(out), found


def shell_of(text: str) -> str:
    first = text.split("\n", 1)[0]
    if first.startswith("#!"):
        parts = first[2:].split()
        prog = Path(parts[0]).name if parts else ""
        if prog == "env" and len(parts) > 1:
            prog = parts[1]
        if prog in ("sh", "dash"):
            return "sh"
        if prog == "bash":
            return "bash"
        return prog
    return "bash"


def check_text(text: str) -> list[tuple[int, str]]:
    code, found = scan(text)
    for no, line in enumerate(code.split("\n"), 1):
        for rx, what in BASH4:
            if rx.search(line):
                found.append((no, what))
    return sorted(set(found))


def check_file(path: Path, run_shell: bool = True) -> list[str]:
    text = path.read_text(encoding="utf-8")
    errs = [f"{path}:{no}: {what}" for no, what in check_text(text)]
    sh = shell_of(text)
    if run_shell and sh in ("sh", "bash"):
        r = subprocess.run([sh, "-n", str(path)], capture_output=True, text=True)
        if r.returncode != 0:
            errs.append(f"{path}: {sh} -n failed: {(r.stderr or r.stdout).strip()}")
    return errs


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("--root", type=Path, default=SCRIPTS, help="check DIR/*.sh (default: pion/app/scripts)")
    ap.add_argument("paths", nargs="*", type=Path)
    a = ap.parse_args(argv)
    paths = a.paths or sorted(a.root.glob("*.sh"))
    if not paths:
        print(f"check-shell-syntax: no *.sh under {a.root}", file=sys.stderr)
        return 1
    errs = [e for p in paths for e in check_file(p)]
    for e in errs:
        print(e)
    if errs:
        return 1
    print(f"check-shell-syntax: {len(paths)} scripts parse as bash 3.2 and POSIX sh read them")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
