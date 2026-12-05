"""Expands a route's JavaScript regular expression into the concrete paths it accepts.

`^\\/*sessions\\/+([^/]+)\\/+(stop|retry)(?:\\/.*)?$` gives `/sessions/:p/stop` and `/sessions/:p/retry`: a literal
alternation is a route each, a segment class or capture is a parameter `:p`, a trailing `(?:\\/.*)?` is dropped, and an
optional group gives the path with and without it. A lookahead constrains nothing here (it only narrows what the
parameter after it may be)."""

from __future__ import annotations

PARAM = ":p"
MAX_VARIANTS = 256


class _Parser:
    def __init__(self, src: str) -> None:
        self.s = src
        self.i = 0

    def peek(self) -> str:
        return self.s[self.i] if self.i < len(self.s) else ""

    def alternation(self) -> list[str]:
        branches = [self.sequence()]
        while self.peek() == "|":
            self.i += 1
            branches.append(self.sequence())
        out: list[str] = []
        for b in branches:
            for v in b:
                if v not in out:
                    out.append(v)
        return out[:MAX_VARIANTS]

    def sequence(self) -> list[str]:
        acc = [""]
        while self.i < len(self.s) and self.peek() not in "|)":
            atom = self.atom()
            atom = self.quantified(atom)
            acc = [a + b for a in acc for b in atom][:MAX_VARIANTS]
        return acc

    def atom(self) -> list[str]:
        c = self.peek()
        if c == "(":
            self.i += 1
            if self.s.startswith("?:", self.i):
                self.i += 2
                inner = self.alternation()
            elif self.s.startswith("?!", self.i) or self.s.startswith("?=", self.i) or self.s.startswith("?<!", self.i) or self.s.startswith("?<=", self.i):
                self.i += 2 if self.s[self.i + 1] in "!=" else 3
                self.alternation()
                inner = [""]
            else:
                inner = self.alternation()
                # A capture of free text is a parameter; one of literals is a route each.
                inner = [PARAM if (PARAM in v or v == "") and len(inner) == 1 else v for v in inner]
            if self.peek() == ")":
                self.i += 1
            return inner
        if c == "[":
            j = self.i + 1
            if j < len(self.s) and self.s[j] == "^":
                j += 1
            if j < len(self.s) and self.s[j] == "]":
                j += 1
            while j < len(self.s) and self.s[j] != "]":
                if self.s[j] == "\\":
                    j += 1
                j += 1
            self.i = j + 1
            return [PARAM]
        if c == "\\":
            nxt = self.s[self.i + 1] if self.i + 1 < len(self.s) else ""
            self.i += 2
            if nxt in "dwsDWS":
                return [PARAM]
            return [nxt]
        if c == ".":
            self.i += 1
            return ["\0ANY"]
        if c in "^$":
            self.i += 1
            return [""]
        self.i += 1
        return [c]

    def quantified(self, atom: list[str]) -> list[str]:
        q = self.peek()
        if q == "{":
            j = self.s.find("}", self.i)
            self.i = j + 1 if j > 0 else len(self.s)
            return [PARAM if a != "/" else "/" for a in atom]
        if q not in "?*+":
            return atom
        self.i += 1
        if self.peek() == "?":  # lazy
            self.i += 1
        if atom == ["\0ANY"]:
            return [""]
        if q == "?":
            return [*atom, ""] if "" not in atom else atom
        if q == "*":
            if atom == ["/"]:
                return ["/"]
            return ["", *atom]
        return atom  # "+"


def _clean(v: str) -> str | None:
    if "\0ANY" in v:
        v = v.split("\0ANY", 1)[0]
    while "//" in v:
        v = v.replace("//", "/")
    while PARAM + PARAM in v:
        v = v.replace(PARAM + PARAM, PARAM)
    if not v.startswith("/"):
        v = "/" + v
    if len(v) > 1 and v.endswith("/"):
        v = v[:-1]
    for seg in v.split("/")[1:]:
        if PARAM in seg and seg != PARAM:
            return None
    return v


def regex_literal_at(text: str, at: int) -> tuple[str, int] | None:
    """The JavaScript regex literal starting at `text[at] == "/"`: its source and the index past its flags."""
    if at >= len(text) or text[at] != "/":
        return None
    i = at + 1
    in_class = False
    while i < len(text):
        c = text[i]
        if c == "\\":
            i += 2
            continue
        if c == "\n":
            return None
        if in_class:
            if c == "]":
                in_class = False
        elif c == "[":
            in_class = True
        elif c == "/":
            j = i + 1
            while j < len(text) and text[j].isalpha():
                j += 1
            return text[at + 1:i], j
        i += 1
    return None


def expand(source: str) -> list[str]:
    """The paths the regex source `source` (no slashes, no flags) accepts, `:p` for a parameter, in a stable order."""
    p = _Parser(source)
    out: list[str] = []
    for v in p.alternation():
        c = _clean(v)
        if c is not None and c not in out:
            out.append(c)
    return out


def canonical(method: str, path: str) -> str:
    segs = [(":p" if s.startswith(":") or s in ("*", "**") else s) for s in path.strip("/").split("/") if s]
    return f"{method.upper()} /{'/'.join(segs)}"
