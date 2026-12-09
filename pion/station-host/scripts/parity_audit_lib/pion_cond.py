"""Path constraints from Pion dispatch conditions.

A condition (`ask.method == "POST" && parts.length() == 4 && parts[3] == "archive"`) is parsed into a boolean tree,
pushed into disjunctive normal form, and each conjunction folded into a `Cons`: the methods it allows, the path's exact
value, its literal prefix, its segment count and each segment's possible literals. What the parser does not know
(`viewer.read_only()`) constrains nothing, so a route is never made up from it; a branch whose atoms contradict is
dropped."""

from __future__ import annotations

import re
from dataclasses import dataclass, field, replace

from .regex_paths import PARAM

METHODS = frozenset({"GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"})
MAX_BRANCHES = 64


@dataclass(frozen=True)
class Cons:
    methods: frozenset[str] | None = None
    path: str | None = None
    prefix: tuple[str, ...] = ()
    length: int | None = None
    min_length: int = 0
    segs: tuple[tuple[int, frozenset[str]], ...] = ()
    not_paths: frozenset[str] = frozenset()

    def seg_map(self) -> dict[int, frozenset[str]]:
        return dict(self.segs)

    def with_seg(self, i: int, vals: frozenset[str]) -> "Cons | None":
        m = self.seg_map()
        cur = m.get(i)
        new = vals if cur is None else cur & vals
        if not new:
            return None
        m[i] = new
        return _check(replace(self, segs=tuple(sorted(m.items()))))

    def and_(self, o: "Cons") -> "Cons | None":
        c: Cons | None = self
        if o.methods is not None:
            ms = o.methods if c.methods is None else c.methods & o.methods
            if not ms:
                return None
            c = replace(c, methods=ms)
        if o.path is not None:
            if c.path is not None and c.path != o.path:
                return None
            c = replace(c, path=o.path)
        if o.prefix:
            if len(o.prefix) >= len(c.prefix):
                if o.prefix[: len(c.prefix)] != c.prefix:
                    return None
                c = replace(c, prefix=o.prefix)
            elif c.prefix[: len(o.prefix)] != o.prefix:
                return None
        if o.not_paths:
            c = replace(c, not_paths=c.not_paths | o.not_paths)
        if o.length is not None:
            if c.length is not None and c.length != o.length:
                return None
            c = replace(c, length=o.length)
        c = replace(c, min_length=max(c.min_length, o.min_length))
        for i, v in o.segs:
            c = c.with_seg(i, v) if c is not None else None
            if c is None:
                return None
        return _check(c)


def _check(c: Cons) -> Cons | None:
    """None when the constraints cannot all hold."""
    if c.length is not None and c.length < c.min_length:
        return None
    if c.path is not None and c.path in c.not_paths:
        return None
    if c.path is not None:
        segs = [s for s in c.path.split("/") if s]
        if c.length is not None and c.length != len(segs):
            return None
        if len(segs) < c.min_length:
            return None
        if tuple(segs[: len(c.prefix)]) != c.prefix:
            return None
        for i, v in c.segs:
            if i >= len(segs) or (segs[i] not in v and PARAM not in v):
                return None
    for i, lit in enumerate(c.prefix):
        for j, v in c.segs:
            if j == i and lit not in v:
                return None
    if c.length is not None:
        for i, _ in c.segs:
            if i >= c.length:
                return None
    return c


def resolve_path(c: Cons) -> str | None:
    """The route's path when the constraints name it whole: every segment a literal or a parameter, the first a
    literal; None while any part is unknown."""
    if c.path is not None:
        return c.path
    m = c.seg_map()
    n = c.length
    if n is None:
        # Trailing-slash-tolerant dispatch (`parts.length() >= 4 && parts[3] == "code"`): when the tail segment at
        # `min_length - 1` is pinned to a literal, the route unambiguously matches that `min_length`-segment path.
        if c.min_length >= 2 and (c.min_length - 1) in m:
            n = c.min_length
        else:
            return None
    segs: list[str] = []
    for i in range(n):
        if i < len(c.prefix):
            segs.append(c.prefix[i])
        elif i in m and len(m[i]) == 1:
            segs.append(next(iter(m[i])))
        elif i in m:
            return None  # several literals: the branch is split before it is resolved
        else:
            segs.append(PARAM)
    if not segs or segs[0] == PARAM:
        return None if segs else "/"
    return "/" + "/".join(segs)


def split_segs(c: Cons) -> list[Cons]:
    """A constraint with a segment of several literals as one constraint a literal."""
    out = [c]
    for i, vals in c.segs:
        if len(vals) > 1:
            nxt = []
            for x in out:
                for v in sorted(vals):
                    y = x.with_seg(i, frozenset({v}))
                    if y is not None:
                        nxt.append(y)
            out = nxt
    return out


# ---------------------------------------------------------------------------------------------------------------------
# Boolean expressions
# ---------------------------------------------------------------------------------------------------------------------

def _split_top(s: str, op: str) -> list[str]:
    parts, depth, i, start = [], 0, 0, 0
    in_str = False
    while i < len(s):
        ch = s[i]
        if in_str:
            if ch == "\\":
                i += 2
                continue
            if ch == '"':
                in_str = False
        elif ch == '"':
            in_str = True
        elif ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif depth == 0 and s.startswith(op, i):
            parts.append(s[start:i])
            i += len(op)
            start = i
            continue
        i += 1
    parts.append(s[start:])
    return [p.strip() for p in parts]


def _strip_parens(s: str) -> str:
    s = s.strip()
    while s.startswith("(") and s.endswith(")"):
        depth = 0
        for i, ch in enumerate(s):
            depth += ch == "("
            depth -= ch == ")"
            if depth == 0 and i < len(s) - 1:
                return s
        s = s[1:-1].strip()
    return s


def parse(expr: str):
    expr = _strip_parens(expr)
    ors = _split_top(expr, "||")
    if len(ors) > 1:
        return ("or", [parse(x) for x in ors])
    ands = _split_top(expr, "&&")
    if len(ands) > 1:
        return ("and", [parse(x) for x in ands])
    if expr.startswith("!") and not expr.startswith("!="):
        return ("not", parse(expr[1:]))
    return ("atom", expr)


def dnf(tree, neg: bool = False) -> list[list[tuple[str, bool]]]:
    kind = tree[0]
    if kind == "atom":
        return [[(tree[1], neg)]]
    if kind == "not":
        return dnf(tree[1], not neg)
    is_and = (kind == "and") != neg
    subs = [dnf(t, neg) for t in tree[1]]
    if not is_and:
        out = [c for s in subs for c in s]
        return out[:MAX_BRANCHES]
    acc: list[list[tuple[str, bool]]] = [[]]
    for s in subs:
        acc = [a + b for a in acc for b in s][:MAX_BRANCHES]
    return acc


# ---------------------------------------------------------------------------------------------------------------------
# Atoms
# ---------------------------------------------------------------------------------------------------------------------

@dataclass
class Scope:
    """What a function's names mean: its parts arrays (raw `split("/")`, index 0 the empty one, or filtered), aliases of
    one segment (`let action = parts[3]`), segment counts (`let n = parts.length()`), variables standing for a
    condition (`let key = if … parts[1] == "sessions" … else { "" }`), and boolean helpers to inline."""

    parts: dict[str, int] = field(default_factory=dict)  # name -> offset (1 raw, 0 filtered)
    aliases: dict[str, tuple[str, int]] = field(default_factory=dict)
    lengths: dict[str, str] = field(default_factory=dict)
    cond_vars: dict[str, str] = field(default_factory=dict)
    bool_vars: dict[str, str] = field(default_factory=dict)
    predicates: dict[str, tuple[list[str], str]] = field(default_factory=dict)
    path_prefix: str = ""


_STR = r'"((?:\\.|[^"\\])*)"'
_METHOD_V = r"(?:[a-z_]+\.)*method"
_PATH_V = r"(?:(?:[a-z_]+\.)*(?:path|api|route|rest)|path_of\(\s*\w+\s*\))"
_ATOM_METHOD = re.compile(r"^" + _METHOD_V + r"\s*(==|!=)\s*" + _STR + r"$")
_ATOM_PATH = re.compile(r"^" + _PATH_V + r"\s*(==|!=)\s*" + _STR + r"$")
_ATOM_PREFIX = re.compile(r"^" + _PATH_V + r"\.starts_with\(\s*" + _STR + r"\s*\)$")
_ATOM_SEG = re.compile(r"^(\w+)\[(\d+)\]\s*(==|!=)\s*" + _STR + r"$")
_ATOM_LEN = re.compile(r"^(\w+)(\.length\(\))?\s*(==|!=|>=|>|<=|<)\s*(\d+)$")
_ATOM_CONTAINS = re.compile(r"^\[([^\]]*)\]\.contains\(\s*(\w+)(?:\[(\d+)\])?\s*\)$")
_ATOM_ALIAS = re.compile(r"^(\w+)\s*(==|!=)\s*" + _STR + r"$")
_ATOM_NONEMPTY = re.compile(r'^(\w+)\s*!=\s*""$')
_ATOM_CALL = re.compile(r"^(\w+)\(([^()]*)\)$")


def _path_cons(scope: Scope, value: str) -> Cons:
    full = (scope.path_prefix + value) if value.startswith("/") else value
    return Cons(path=full.rstrip("/") or "/")


def atom_cons(atom: str, neg: bool, scope: Scope, depth: int = 0) -> list[Cons] | None:
    """The constraints an atom (negated or not) puts: a list (a disjunction, for an inlined helper), [Cons()] when it
    says nothing known, [] when it cannot hold."""
    a = atom.strip()
    m = _ATOM_METHOD.match(a)
    if m:
        eq = (m.group(1) == "==") != neg
        ms = frozenset({m.group(2)}) if eq else METHODS - {m.group(2)}
        return [Cons(methods=ms)]
    m = _ATOM_PATH.match(a)
    if m:
        if (m.group(1) == "==") != neg:
            return [_path_cons(scope, m.group(2))]
        return [Cons(not_paths=frozenset({_path_cons(scope, m.group(2)).path or ""}))]
    m = _ATOM_PREFIX.match(a)
    if m:
        if neg:
            return [Cons()]
        if "?" in m.group(1):
            base = m.group(1).split("?", 1)[0]
            return [_path_cons(scope, base)] if base.startswith("/") else [Cons()]
        segs = tuple(s for s in (scope.path_prefix + m.group(1)).split("/") if s)
        return [Cons(prefix=segs, min_length=len(segs))]
    m = _ATOM_SEG.match(a)
    if m and m.group(1) in scope.parts:
        idx = int(m.group(2)) - scope.parts[m.group(1)]
        lit = m.group(4)
        if idx < 0:
            return [Cons()]
        if (m.group(3) == "==") != neg:
            if lit == "":
                return []
            return [Cons(segs=((idx, frozenset({lit})),), min_length=idx + 1)]
        if lit == "":
            return [Cons(min_length=idx + 1)]
        return [Cons()]
    m = _ATOM_CONTAINS.match(a)
    if m and not neg:
        arr, raw_idx = m.group(2), m.group(3)
        if raw_idx is None:
            arr, raw_idx = scope.aliases.get(arr, ("", -1))
        if arr not in scope.parts:
            return [Cons()]
        idx = int(raw_idx) - scope.parts[arr]
        if idx < 0:
            return [Cons()]
        vals = frozenset(re.findall(_STR, m.group(1)))
        return [Cons(segs=((idx, vals),), min_length=idx + 1)] if vals else [Cons()]
    m = _ATOM_LEN.match(a)
    if m:
        name, called, op, num = m.group(1), m.group(2), m.group(3), int(m.group(4))
        arr = name if called and name in scope.parts else scope.lengths.get(name) if not called else None
        if arr is not None and arr in scope.parts:
            n = num - scope.parts[arr]
            if neg:
                op = {"==": "!=", "!=": "==", ">=": "<", ">": "<=", "<=": ">", "<": ">="}[op]
            if op == "==":
                return [Cons(length=n)] if n >= 0 else []
            if op == ">=":
                return [Cons(min_length=n)]
            if op == ">":
                return [Cons(min_length=n + 1)]
            return [Cons()]
    m = _ATOM_ALIAS.match(a)
    if m and m.group(1) in scope.aliases:
        arr, i = scope.aliases[m.group(1)]
        return atom_cons(f'{arr}[{i}] {m.group(2)} "{m.group(3)}"', neg, scope, depth)
    m = _ATOM_NONEMPTY.match(a)
    if m and m.group(1) in scope.cond_vars and not neg and depth < 3:
        return cons_of(scope.cond_vars[m.group(1)], scope, depth=depth + 1)
    if re.fullmatch(r"\w+", a) and a in scope.bool_vars and depth < 4:
        return cons_of(scope.bool_vars[a], scope, neg=neg, depth=depth + 1)
    m = _ATOM_CALL.match(a)
    if m and m.group(1) in scope.predicates and depth < 3:
        params, body = scope.predicates[m.group(1)]
        args = [x.strip() for x in _split_top(m.group(2), ",")]
        if len(args) == len(params):
            text = body
            for p, v in zip(params, args):
                text = re.sub(r"\b" + re.escape(p) + r"\b", v, text)
            return cons_of(text, scope, neg=neg, depth=depth + 1)
    return [Cons()]


_TOP = Cons()


def _simplify(xs: list[Cons], absorb: bool = False) -> list[Cons]:
    """Deduplicate a disjunction before bounding by `MAX_BRANCHES`. When `absorb=True` (negating an early return),
    an unconstrained branch (`_TOP`) absorbs narrower constraints (`A || True == True`). Always keep unconstrained-method
    branches first so early-return chains never truncate surviving methods."""
    if not xs:
        return []
    out: list[Cons] = []
    seen: set[Cons] = set()
    for c in xs:
        if absorb and c == _TOP:
            return [_TOP]
        if c not in seen:
            seen.add(c)
            out.append(c)
    out.sort(key=lambda c: (c.methods is not None, len(c.not_paths)))
    return out[:MAX_BRANCHES]


def cons_of(expr: str, scope: Scope, neg: bool = False, depth: int = 0) -> list[Cons]:
    """The disjunction of constraints `expr` (or its negation) puts."""
    out: list[Cons] = []
    for conj in dnf(parse(expr), neg):
        acc: list[Cons] = [Cons()]
        for atom, n in conj:
            got = atom_cons(atom, n, scope, depth)
            if got is None:
                continue
            acc = _simplify([y for x in acc for g in got for y in [x.and_(g)] if y is not None])
            if not acc:
                break
        out.extend(acc)
    return _simplify(out, absorb=neg)


def and_all(ctx: list[Cons], more: list[Cons]) -> list[Cons]:
    return _simplify([y for x in ctx for m in more for y in [x.and_(m)] if y is not None])
