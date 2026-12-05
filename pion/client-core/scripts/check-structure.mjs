#!/usr/bin/env node
// Structure gate for `pion/client-core` (run by `pion-ui.yml`'s `pion-ui-check`):
//
// 1. Every production source under `packages/*/src/` (any `.pion` file, at any depth, not `*_test.pion`) is at most `MAX_LINES` lines, so no file
//    grows back into a monolith: a new topic or call goes into its domain's file. A file over it is allowed only
//    while listed in `OVER` with the most lines it may have; it may shrink, never grow, and its entry must go as soon
//    as it fits (a stale entry fails too).
// 2. The vault is always encrypted: no production source reads or writes a plain `vault_secrets` account document
//    (`get_account_doc(…, "vault_secrets")` / `put_account_doc(…, "vault_secrets")`).
// 3. No `.pion` file under `packages/`, nor under `pion/rules/packages/` (sources and `*_test.pion` alike), calls
//    `debug_assert`: `pionc test --release`
//    and `pionc build` leave it out whole, its condition and any call inside it too, so a check written with it passes
//    unseen in a release build. Check with a `panic` of the file's own (`<file>_must(cond, msg)`), kept in every build.
// 4. No `.pion` file under `packages/` (sources and `*_test.pion` alike: a test's loop keeps what it captured for the
//    rest of the test process just the same) keeps a closure in a cell it reads itself back from. Pion counts
//    references and collects no cycles, so such a closure keeps itself and all it captured until the process ends:
//    - a local function held in a `let mut` (`let mut f = fn(…) { … }`, `let mut f : (…) -> … = …`), which is there to
//      be given again, as a closure calling `f`;
//    - a closure written into a local (`cell[i] = …`, `cell.push(…)`), or into a slot of a local's field
//      (`run.next[0] = …`), that names that local itself, or names a local function let before it that does, by
//      itself or through another (`let step = fn(…) { … cell … }`, then `cell.push(step)`): each name read as the
//      one its `{ … }` blocks let it be where it is said (a `let` seen from the end of its value to the end of its
//      block, a parameter in its function's or closure's body). What a call answers is
//      not the closure it is handed (`timer[0] = after(ms, end)`), and a field's list of waiters
//      (`entry.waiters.push(…)`, `self`'s alike) is let go of as they are told.
//    A loop of steps is a call of its own each, over a small private struct of what it carries, or handed its next step.
//    Rule 4 is a light gate on the shapes such loops were written in (`let mut f = fn(…)`, a local cell's closure naming
//    it), read of the text: it reads no full semantics (a `match` arm's or a `for`'s bindings among what it leaves
//    out), which a `pionc lint` rule on the compiler's tree is to take over.
//
//   node pion/client-core/scripts/check-structure.mjs [--self-test]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_LINES = 1500;

// Files still over `MAX_LINES`, each with the most lines it may have until it is split.
const OVER = {};

const ACCOUNT_DOC_CALL = /\b(get|put)_account_doc\s*\(/g;
const DEBUG_ASSERT_CALL = /(?<![A-Za-z0-9_])debug_assert\s*\(/g;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// `pion/rules`, whose tests CI runs with `--release` alone (`pion-ui.yml`), so held to the same `debug_assert` rule.
const rulesRoot = path.resolve(root, "..", "rules");

function lineCount(text) {
  if (text.length === 0) return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

function productionSources(base = root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
      else if (e.name.endsWith(".pion") && !e.name.endsWith("_test.pion")) out.push(`${rel}/${e.name}`);
    }
  };
  const pkgs = path.join(base, "packages");
  for (const pkg of fs.readdirSync(pkgs).sort()) {
    const src = path.join(pkgs, pkg, "src");
    if (fs.existsSync(src)) walk(src, `packages/${pkg}/src`);
  }
  return out;
}

// Every `.pion` file under `packages/`, tests too, each named as `prefix` + its path under `base`.
function allSources(base = root, prefix = "") {
  const out = [];
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}/${e.name}`);
      else if (e.name.endsWith(".pion")) out.push(`${rel}/${e.name}`);
    }
  };
  walk(path.join(base, "packages"), `${prefix}packages`);
  return out;
}

// The `.pion` files checked for `debug_assert`: this workspace's, then `pion/rules`' (named from this workspace).
function assertSources(base = root, rules = rulesRoot) {
  return [...allSources(base), ...allSources(rules, "../rules/")];
}

// The text with every literal's and comment's characters blanked out (newlines kept), so a pattern matched in it is
// code. It reads a `.pion` file as pionc's lexer does (`compiler/src/core/lexer.pion` `lex_impl`):
// - `//` to the line's end (`///|` among them); a `#!` line 1 that is not `#![`; no block comments;
// - `#|` to the line's end: a raw string line, words with no escape or interpolation;
// - `'...'` and `b'...'`, `"..."`: ended by their quote or the line's end (a `\` before the line's end too), a `\` taking
//   the character after it;
// - `"...\{` opens an interpolation: what follows is code (a string, a `{ }` and another interpolation among it, over
//   lines too) until the `}` that closes it at its own depth, and the string goes on after that `}`.
function codeOnly(text) {
  const n = text.length;
  const out = text.split("");
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  // A string's words from `p` (after its `"`, or after the `}` that closed an interpolation): where they end, and how.
  const words = (p) => {
    while (p < n) {
      const c = text[p];
      if (c === "\n") return [p, "open"];
      if (c === '"') return [p + 1, "closed"];
      if (c === "\\" && p + 1 < n) {
        if (text[p + 1] === "\n") return [p + 1, "open"];
        if (text[p + 1] === "{") return [p + 2, "interp"];
        p += 2;
        continue;
      }
      p++;
    }
    return [p, "open"];
  };
  const depths = [];
  let i = 0;
  if (text.startsWith("#!") && text[2] !== "[") {
    while (i < n && text[i] !== "\n") i++;
    blank(0, i);
  }
  while (i < n) {
    const ch = text[i];
    if ((ch === "/" && text[i + 1] === "/") || (ch === "#" && text[i + 1] === "|")) {
      const from = i;
      while (i < n && text[i] !== "\n") i++;
      blank(from, i);
      continue;
    }
    if (ch === "'" || (ch === "b" && text[i + 1] === "'" && !/[A-Za-z0-9_]/.test(text[i - 1] ?? ""))) {
      const from = i;
      i += ch === "b" ? 2 : 1;
      while (i < n) {
        const c = text[i];
        if (c === "\n") break;
        if (c === "'") {
          i++;
          break;
        }
        if (c === "\\" && i + 1 < n) {
          if (text[i + 1] === "\n") {
            i++;
            break;
          }
          i += 2;
          continue;
        }
        i++;
      }
      blank(from, i);
      continue;
    }
    const resumes = ch === "}" && depths.length > 0 && depths[depths.length - 1] === 0;
    if (ch === '"' || resumes) {
      const [end, how] = words(i + 1);
      blank(i, end);
      if (!resumes && how === "interp") depths.push(0);
      if (resumes && how !== "interp") depths.pop();
      i = end;
      continue;
    }
    if (depths.length > 0) {
      if (ch === "{") depths[depths.length - 1]++;
      else if (ch === "}") depths[depths.length - 1]--;
    }
    i++;
  }
  return out.join("");
}

function debugAsserts(text) {
  const code = codeOnly(text);
  return [...code.matchAll(DEBUG_ASSERT_CALL)].map((m) => code.slice(0, m.index).split("\n").length);
}

// The top-level arguments of the call whose `(` is at `open`: brackets and commas counted in code alone (`code`, what
// `codeOnly` makes of `text`), each argument as `text` has it.
function callArgs(text, code, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        args.push(text.slice(start, i).trim());
        return args;
      }
    } else if (ch === "," && depth === 1) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  return args;
}

function plainVaultReads(text) {
  const found = [];
  // (calls found in code alone; their arguments read of the text itself, whose string literals they are)
  const code = codeOnly(text);
  for (const m of code.matchAll(ACCOUNT_DOC_CALL)) {
    const args = callArgs(text, code, m.index + m[0].length - 1);
    if (args.some((a) => a === '"vault_secrets"')) found.push(text.slice(0, m.index).split("\n").length);
  }
  return found;
}

// The index of the bracket that closes the one at `open` in `code` (lines and commas between them alike).
function closeOf(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if ((ch === ")" || ch === "]" || ch === "}") && --depth === 0) return i;
  }
  return code.length;
}

// From `from` in `code`: where the expression that starts there ends (at a newline, a `;` or a `,` outside any
// bracket it opened, or at a bracket it did not open).
function exprEnd(code, from) {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return i;
      depth--;
    } else if (depth === 0 && (ch === "\n" || ch === ";" || ch === ",")) return i;
  }
  return code.length;
}

// The parts of a list written between brackets in `code`, from `from` to `to` (its brackets left out), split at its
// own commas, over lines, a trailing comma making no part: each as `[start, end]`, its spaces left out.
function listParts(code, from, to) {
  const parts = [];
  let depth = 0;
  let at = from;
  for (let i = from; i <= to; i++) {
    const ch = code[i];
    if (i < to && (ch === "(" || ch === "[" || ch === "{")) depth++;
    else if (i < to && (ch === ")" || ch === "]" || ch === "}")) depth--;
    else if (i === to || (depth === 0 && ch === ",")) {
      const part = trimmed(code, at, i);
      if (part[0] < part[1]) parts.push(part);
      at = i + 1;
    }
  }
  return parts;
}

// `[from, to]` of `code` with the white space at either end left out.
function trimmed(code, from, to) {
  while (from < to && /\s/.test(code[from])) from++;
  while (to > from && /\s/.test(code[to - 1])) to--;
  return [from, to];
}

// What a write keeps of the expression written at `[from, to]` of `code`: where each closure (`fn(…) …`) and each
// local name it is made of starts, through `Some(…)` and a tuple's parts, never what a call it makes is given (the
// cell keeps the call's answer).
function keptParts(code, from, to) {
  [from, to] = trimmed(code, from, to);
  const head = code.slice(from, to);
  const some = /^Some\s*\(/.exec(head);
  if (some && closeOf(code, from + some[0].length - 1) === to - 1) {
    return listParts(code, from + some[0].length, to - 1).flatMap(([a, b]) => keptParts(code, a, b));
  }
  if (head.startsWith("(") && closeOf(code, from) === to - 1) {
    return listParts(code, from + 1, to - 1).flatMap(([a, b]) => keptParts(code, a, b));
  }
  if (/^fn\s*\(/.test(head)) return [{ fn: from }];
  if (/^[a-z_][A-Za-z0-9_]*$/.test(head)) return [{ name: head, at: from }];
  return [];
}

// Where the value given after an `=` that ends at `at` starts: on its own line, or on the next where nothing but
// white space or a comment follows the `=` in `text` (a literal, blanked in `code`, is the value and ends there).
function valueStart(code, text, eq) {
  let at = eq;
  while (code[at] === " " || code[at] === "\t") at++;
  if (code[at] !== "\n" || !/^\s*(\/\/.*)?$/.test(text.slice(eq, at))) return at;
  while (/\s/.test(code[at] ?? "")) at++;
  return at;
}

// Whether a type, as written after `:`, is a function's (`(…) -> …`) at its top.
function isFnType(type) {
  const t = type.trim();
  if (!t.startsWith("(")) return false;
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === "(" || t[i] === "[") depth++;
    else if (t[i] === ")" || t[i] === "]") {
      if (--depth === 0) return t.slice(i + 1).trimStart().startsWith("->");
    }
  }
  return false;
}

// The closure or function whose `fn` is at `at` in `code`: where its parameters (inside their brackets) and its body
// (`{` to `}`) are.
function fnAt(code, at) {
  const open = code.indexOf("(", at);
  const shut = closeOf(code, open);
  let body = shut + 1;
  while (body < code.length && code[body] !== "{") body++;
  return { params: [open + 1, shut], body: [body, closeOf(code, body)] };
}

// The names of a file and where each is seen, as `{ … }` blocks scope them: a `let` from the end of what it is given
// to the end of its block (`fn` its closure where it is given one), a function's or closure's parameter in its body;
// `decl`: where its name is written.
function bindings(code, text) {
  const blocks = [];
  for (let i = 0; i < code.length; i++) if (code[i] === "{") blocks.push([i, closeOf(code, i)]);
  const blockEnd = (at) => {
    let end = code.length;
    for (const [from, to] of blocks) if (from < at && at < to && to < end) end = to;
    return end;
  };
  const out = [];
  for (const m of code.matchAll(/(?<![A-Za-z0-9_])let\s+(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=\n]*)?=(?!=)/dg)) {
    const given = valueStart(code, text, m.index + m[0].length);
    out.push({ name: m[1], decl: m.indices[1][0], from: exprEnd(code, given), to: blockEnd(m.index), fn: /^fn\s*\(/.test(code.slice(given, given + 8)) ? given : undefined });
  }
  for (const m of code.matchAll(/(?<![A-Za-z0-9_])fn(?:\s+[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)?)?\s*(?:\[[^\]\n]*\])?\s*\(/g)) {
    const f = fnAt(code, m.index);
    for (const [a, b] of listParts(code, f.params[0], f.params[1])) {
      const p = /^(?:mut\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*:/d.exec(code.slice(a, b));
      if (p) out.push({ name: p[1], decl: a + p.indices[1][0], from: f.body[0], to: f.body[1] });
    }
  }
  return out;
}

// The lines of `text` (`.pion`) where a closure is kept in a cell it reads itself back from (rule 4), each with what.
function selfCells(text) {
  const code = codeOnly(text);
  const lineAt = (i) => code.slice(0, i).split("\n").length;
  const found = [];
  // A local function held in a `let mut`.
  for (const m of code.matchAll(/(?<![A-Za-z0-9_])let\s+mut\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::([^=\n]*))?=(?!=)/g)) {
    const init = code.slice(valueStart(code, text, m.index + m[0].length));
    if (/^fn\s*\(/.test(init) || (m[2] !== undefined && isFnType(m[2]))) {
      found.push([lineAt(m.index), `\`let mut ${m[1]}\` holds a local function`]);
    }
  }
  const names = bindings(code, text);
  const decls = new Set(names.map((b) => b.decl));
  // What `name` said at `at` is: the binding seen there let last (none: a name of no local said here).
  const seenAt = (name, at) => {
    let best;
    for (const b of names) if (b.name === name && b.from <= at && at <= b.to && (best === undefined || b.from >= best.from)) best = b;
    return best;
  };
  // A closure written into a local that names it: `cell[…] = …` and `cell.push(…)`.
  const writes = [];
  // (a slot may be a local's field, `run.next[0] = …`: what holds it is that local, which the closure must not name;
  // never `self`'s. A list pushed to is a local alone: a field's, `entry.waiters.push(…)`, is let go of as it is told)
  const FIELDS = "(?:\\s*\\.\\s*[a-z_][A-Za-z0-9_]*)*";
  for (const m of code.matchAll(new RegExp(`(?<!:\\s*)(?<![A-Za-z0-9_.])([a-z_][A-Za-z0-9_]*)${FIELDS}\\s*\\[[^\\]\\n]*\\]\\s*=(?!=)`, "g"))) {
    const at = valueStart(code, text, m.index + m[0].length);
    if (m[1] !== "self") writes.push([m.index, m[1], [[at, exprEnd(code, at)]]]);
  }
  for (const m of code.matchAll(/(?<![A-Za-z0-9_.])([a-z_][A-Za-z0-9_]*)\s*\.\s*push\s*\(/g)) {
    const at = m.index + m[0].length;
    writes.push([m.index, m[1], listParts(code, at, closeOf(code, at - 1))]);
  }
  for (const [at, cell, exprs] of writes) {
    const held = seenAt(cell, at);
    // Whether the closure whose `fn` is at `f` names the cell, itself or through the local functions it names, each
    // name read as the one seen where it is said.
    const reaches = (f, seen) => {
      const [from, to] = fnAt(code, f).body;
      for (const m of code.slice(from, to).matchAll(/(?<![A-Za-z0-9_.])[a-z_][A-Za-z0-9_]*(?![A-Za-z0-9_])/g)) {
        if (decls.has(from + m.index)) continue;
        const b = seenAt(m[0], from + m.index);
        if (m[0] === cell && b === held) return true;
        if (b === undefined || b.fn === undefined || seen.has(b)) continue;
        seen.add(b);
        if (reaches(b.fn, seen)) return true;
      }
      return false;
    };
    for (const part of exprs.flatMap(([a, b]) => keptParts(code, a, b))) {
      if (part.fn !== undefined) {
        if (reaches(part.fn, new Set())) {
          found.push([lineAt(at), `a closure naming \`${cell}\` is written into it`]);
          break;
        }
      } else {
        const b = seenAt(part.name, part.at);
        if (b !== undefined && b.fn !== undefined && reaches(b.fn, new Set([b]))) {
          found.push([lineAt(at), `\`${part.name}\`, a local function naming \`${cell}\`, is written into it`]);
          break;
        }
      }
    }
  }
  return found.sort((a, b) => a[0] - b[0]);
}

function checkSelfCells(files, read) {
  const errors = [];
  for (const rel of files) {
    for (const [line, what] of selfCells(read(rel))) {
      errors.push(`${rel}:${line}: ${what}; a closure kept in a cell it reads itself back from is never let go of (no cycle collector): make each step a call of its own`);
    }
  }
  return errors;
}

function check(files, read, over = OVER) {
  const errors = [];
  const seen = new Set();
  for (const rel of files) {
    const text = read(rel);
    const n = lineCount(text);
    const most = over[rel];
    if (most !== undefined) {
      seen.add(rel);
      if (n > most) errors.push(`${rel}: ${n} lines, more than the ${most} it may have until it is split (${MAX_LINES} is the limit)`);
      else if (n <= MAX_LINES) errors.push(`${rel}: ${n} lines fits in ${MAX_LINES}; delete its entry in OVER (scripts/check-structure.mjs)`);
    } else if (n > MAX_LINES) {
      errors.push(`${rel}: ${n} lines, over the ${MAX_LINES}-line limit; split it by domain into files of the same package`);
    }
    for (const line of plainVaultReads(text)) {
      errors.push(`${rel}:${line}: reads or writes a plain "vault_secrets" account document; the vault is always encrypted`);
    }
  }
  for (const rel of Object.keys(over)) {
    if (!seen.has(rel)) errors.push(`${rel}: listed in OVER but not there; delete its entry`);
  }
  return errors;
}

function checkAsserts(files, read) {
  const errors = [];
  for (const rel of files) {
    for (const line of debugAsserts(read(rel))) {
      errors.push(`${rel}:${line}: debug_assert is left out of release builds; check with a panic of the file's own (<file>_must)`);
    }
  }
  return errors;
}

function selfTest() {
  const assert = (cond, what) => {
    if (!cond) {
      console.error(`check-structure self-test failed: ${what}`);
      process.exit(1);
    }
  };
  const lines = (n) => "x\n".repeat(n);
  // OVER as it stands, and a made-up one for the rules of a listed file (OVER may be empty).
  const run = (files, listed = OVER) => check(Object.keys(files), (rel) => files[rel], listed);
  const over = Object.fromEntries(Object.entries(OVER).map(([rel, most]) => [rel, lines(most)]));
  assert(run({ ...over, "packages/a/src/a.pion": lines(MAX_LINES) }).length === 0, "a file at the limit passes");
  assert(run({ ...over, "packages/a/src/a.pion": lines(MAX_LINES + 1) }).length === 1, "a file over the limit fails");
  const first = "packages/a/src/big.pion";
  const most = MAX_LINES + 100;
  const listed = { [first]: most };
  assert(run({ [first]: lines(most) }, listed).length === 0, "a listed file at its most passes");
  assert(run({ [first]: lines(most + 1) }, listed).length === 1, "a listed file that grew fails");
  assert(run({ [first]: lines(MAX_LINES) }, listed).length === 1, "a listed file that fits fails until unlisted");
  assert(run({}, listed).length === 1, "a listed file that is gone fails");
  assert(plainVaultReads('store::get_account_doc(self.db, "vault_secrets")').length === 1, "one-line read found");
  assert(plainVaultReads('let _ = store::put_account_doc(\n    db,\n    "vault_secrets",\n    "[]",\n  )').length === 1, "multi-line write found");
  assert(plainVaultReads('store::get_account_doc(self.db(), "vault_secrets")').length === 1, "a call as the first argument found");
  assert(plainVaultReads('get_account_doc(dbs[pick(a, b)], "vault_secrets")').length === 1, "nested brackets found");
  assert(plainVaultReads('put_account_doc(db, "vault_secrets", "[{\\"a\\":\\"(\\"}]")').length === 1, "a body with brackets in a string found");
  assert(plainVaultReads('store::get_account_doc(self.db, "vault_status")').length === 0, "other documents pass");
  assert(plainVaultReads('store::get_account_doc(db, name) // "vault_secrets"').length === 0, "a name outside the call passes");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "check-structure-"));
  try {
    for (const f of ["packages/a/src/a.pion", "packages/a/src/a_test.pion", "packages/a/src/deep/b.pion", "packages/a/native/c.pion", "packages/a/README.md", "rules/packages/r/src/r.pion", "rules/packages/r/r_test.pion"]) {
      fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
      fs.writeFileSync(path.join(tmp, f), "");
    }
    const found = productionSources(tmp).join(",");
    const ruled = assertSources(tmp, path.join(tmp, "rules")).join(",");
    assert(ruled === "packages/a/native/c.pion,packages/a/src/a_test.pion,packages/a/src/a.pion,packages/a/src/deep/b.pion,../rules/packages/r/r_test.pion,../rules/packages/r/src/r.pion", `pion/rules walked for debug_assert too, tests at a package's top too: ${ruled}`);
    assert(found === "packages/a/src/a.pion,packages/a/src/deep/b.pion", `sources walked at any depth under src/, tests left out: ${found}`);
    const raw = "packages/a/src/a_test.pion";
    fs.writeFileSync(path.join(tmp, raw), 'test "t" {\n  let s =\n    #|a "quote\n  debug_assert(s == "", "x")\n}\n');
    const onDisk = checkAsserts([raw], (rel) => fs.readFileSync(path.join(tmp, rel), "utf8"));
    assert(onDisk.length === 1 && onDisk[0].startsWith(`${raw}:4:`), `a debug_assert after a #| quote found on disk: ${onDisk.join("; ")}`);
    const every = allSources(tmp).join(",");
    assert(every === "packages/a/native/c.pion,packages/a/src/a_test.pion,packages/a/src/a.pion,packages/a/src/deep/b.pion", `every .pion walked for debug_assert, tests too: ${every}`);
    const interp = "packages/a/src/b_test.pion";
    fs.writeFileSync(path.join(tmp, interp), 'test "t" {\n  let s = "a \\{ if x {\n    debug_assert(false, "in")\n  } else { "" } } b \\{"c"} debug_assert("\n}\n');
    const inInterp = checkAsserts([interp], (rel) => fs.readFileSync(path.join(tmp, rel), "utf8"));
    assert(inInterp.length === 1 && inInterp[0].startsWith(`${interp}:3:`), `a debug_assert in an interpolation found on disk: ${inInterp.join("; ")}`);
    const loop = "packages/a/src/c_test.pion";
    fs.writeFileSync(path.join(tmp, loop), 'test "t" {\n  let s =\n    #|step[0] = fn() -> Unit { (step[0])() }\n  let step : Array[() -> Unit] = [fn() -> Unit { () }]\n  step[0] = fn() -> Unit {\n    (step[0])()\n  }\n}\n');
    const onDiskLoop = checkSelfCells(allSources(tmp), (rel) => fs.readFileSync(path.join(tmp, rel), "utf8"));
    assert(onDiskLoop.length === 1 && onDiskLoop[0].startsWith(`${loop}:5:`), `a self-kept closure in a test file found on disk past a #| line: ${onDiskLoop.join("; ")}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert(plainVaultReads('if name == "vault_secrets" {').length === 0, "a refusal by name passes");
  assert(debugAsserts('  debug_assert(x == 1, "one")').length === 1, "a debug_assert statement found");
  assert(debugAsserts('    Some(v) => debug_assert(v > 0, "v")\n').length === 1, "a debug_assert in a match arm found");
  assert(debugAsserts('let a = 1\ndebug_assert (a == 1, "a")').join() === "2", "a debug_assert with a space found on its line");
  assert(debugAsserts('a()\n  debug_assert(\n    b,\n    "c",\n  )').join() === "2", "a multi-line debug_assert found by its first line");
  assert(debugAsserts('let s = "\\"debug_assert(x)"\nlet t = 1').length === 0, "one in a string with an escaped quote passes");
  assert(debugAsserts('let c = \'"\'\ndebug_assert(x, "y")').join() === "2", "a quote char literal does not hide the code after it");
  assert(debugAsserts('// never debug_assert(x)\nlet a = 1 // debug_assert(y)').length === 0, "comments pass");
  assert(debugAsserts('my_debug_assert(x, "y")\nfoo.debug_assert_ok(z)').length === 0, "other names pass");
  assert(debugAsserts('fn_must(x, "debug_assert(")').length === 0, "a message naming it passes");
  assert(checkAsserts(["packages/a/src/a_test.pion"], () => 'test "t" {\n  debug_assert(true, "x")\n}').length === 1, "a test file is checked too");
  assert(debugAsserts('let s =\n  #|say "hi\n  #|and debug_assert(x) here\ndebug_assert(y, "z")').join() === "4", "a #| line's quote opens no string, its words are no code");
  assert(debugAsserts('let s = "open\ndebug_assert(y, "z")').join() === "2", "a string left open ends at its line");
  assert(debugAsserts("let c = 'open\ndebug_assert(y, \"z\")").join() === "2", "a char literal left open ends at its line");
  assert(debugAsserts('let s = "a\\\\"\ndebug_assert(y, "z")').join() === "2", "an escaped backslash ends no string early");
  assert(debugAsserts("let b = b'\"'\ndebug_assert(y, \"z\")").join() === "2", "a byte char literal of a quote passes");
  assert(plainVaultReads('let s =\n  #|"\nstore::get_account_doc(db, "vault_secrets")').join() === "3", "a vault read after a #| quote found");
  assert(plainVaultReads('// get_account_doc(db, "vault_secrets")\n  #|put_account_doc(db, "vault_secrets")').length === 0, "a call in a comment or #| line passes");
  assert(checkAsserts(["../rules/packages/r/r_test.pion"], () => 'test "t" {\n  debug_assert(true, "x")\n}').join() === "../rules/packages/r/r_test.pion:2: debug_assert is left out of release builds; check with a panic of the file's own (<file>_must)", "a pion/rules test file is checked too");
  const real = assertSources();
  assert(real.some((f) => f.startsWith("../rules/packages/") && f.endsWith("_test.pion")), "the real pion/rules tests are walked");
  // Interpolations (`"...\{expr}..."`): their code is code, the string goes on after them.
  const r = String.raw;
  assert(debugAsserts(r`let s = "a\{debug_assert(false, "x")}b"`).join() === "1", "a debug_assert in an interpolation found");
  assert(debugAsserts(r`let s = "a\{foo("debug_assert(")}b"`).length === 0, "a string in an interpolation naming it passes");
  assert(debugAsserts(r`let s = "a\{if true { debug_assert(false, "x") } else { "" }}b"`).join() === "1", "one in braces inside an interpolation found");
  assert(debugAsserts(r`let s = "\{x} debug_assert(y) \{z} debug_assert(w)"`).length === 0, "the string's words after its interpolations pass");
  assert(debugAsserts(r`let s = "a\{"b\{debug_assert(c, "d")}e"}f"`).join() === "1", "one in an interpolation of a string in an interpolation found");
  assert(debugAsserts(r`let s = "a\{"b\{c}debug_assert(" + d}f debug_assert("`).length === 0, "words of nested strings after their interpolations pass");
  assert(debugAsserts(r`let s = "a\{
  debug_assert(x, "y")
}b debug_assert(" + "c"
debug_assert(z, "w")`).join() === "2,4", "an interpolation over lines is code until its own }, then the string goes on");
  assert(debugAsserts(r`let s = "a\\{debug_assert(x)}"`).length === 0, "an escaped backslash before { opens no interpolation");
  assert(debugAsserts(r`let s = "a\{m["k"]}" + 'x' + "\{ { 1 } }debug_assert(""`).length === 0, "brackets and a block in an interpolation keep its depth");
  assert(debugAsserts("#!/usr/bin/env pionc debug_assert(x)\ndebug_assert(y, \"z\")").join() === "2", "a #! first line passes, the code after it is read");
  assert(debugAsserts("#![verify] debug_assert(x)").join() === "1", "#![ is code");
  assert(plainVaultReads(r`let s = "\{store::get_account_doc(db, "vault_secrets")}"`).join() === "1", "a vault read in an interpolation found");
  assert(plainVaultReads(r`store::put_account_doc(db, "vault\{x}", "{\"a\":\"(\"}")`).length === 0, "a document named through an interpolation is not the plain one");
  // Rule 4: no closure kept in a cell it reads itself back from.
  const cells = (t) => selfCells(t).map(([line]) => line).join();
  assert(cells("let mut f = fn() -> Unit {\n  f()\n}") === "1", "let mut f = fn(…) found");
  assert(cells("let mut run_attempt : (Int) -> Unit = fn(_i : Int) -> Unit { () }\nrun_attempt = fn(i : Int) -> Unit { run_attempt(i + 1) }") === "1", "let mut of a function type found");
  assert(cells("let mut give_back : () -> Unit = noop") === "1", "let mut of a function type given a name found");
  assert(cells("let mut n : Int = 0\nlet mut t : (Int, Int) = (1, 2)\nlet mut w : Option[() -> Unit] = None\nlet mut s = fn_name(1)") === "", "let mut of a value, a tuple, an option or a call's answer passes");
  assert(cells("let step : Array[() -> Unit] = [fn() -> Unit { () }]\nstep[0] = fn() -> Unit { (step[0])() }") === "2", "a single slot naming itself found");
  assert(cells("let step : Array[(Int) -> Unit] = []\nstep.push(fn(i : Int) -> Unit {\n  if i < 3 {\n    (step[0])(i + 1)\n  }\n})") === "2", "a closure pushed naming its list found by the push's line");
  assert(cells("let step_ref : Array[() -> Unit] = []\nlet step = fn() -> Unit { (step_ref[0])() }\nstep_ref.push(step)") === "3", "a local function let before naming the list found");
  assert(cells("let attempt_ref : Array[() -> Unit] = []\nlet again = fn() -> Unit { (attempt_ref[0])() }\nlet attempt = fn() -> Unit {\n  again()\n}\nattempt_ref.push(attempt)") === "6", "a local function naming one that names the list found");
  assert(cells("let whole_again : Array[() -> Unit] = [fn() -> Unit { () }]\nlet attempt = fn(again : Bool) -> Unit { if again { (whole_again[0])() } }\nwhole_again[0] = fn() -> Unit { attempt(true) }") === "3", "a closure calling a local function naming the slot found");
  assert(cells("let next : Array[Option[() -> Unit]] = [None]\nnext[0] = Some(fn() -> Unit {\n  match next[0] {\n    Some(f) => f()\n    None => ()\n  }\n})") === "2", "a closure in Some(…) found");
  assert(cells("let ks : Array[(Int, () -> Unit)] = []\nks.push((1, fn() -> Unit { ks.clear() }))") === "2", "a closure in a tuple found");
  assert(cells("run.reopen[0] = Some(again)") === "", "a field's slot given a name not let here passes");
  assert(cells("let again = fn() -> Unit { run.go() }\nrun.reopen[0] = Some(again)") === "2", "a local's field slot given a function naming that local found");
  assert(cells("self.reopen[0] = Some(fn() -> Unit { self.go() })\nentry.waiters.push(fn() -> Unit { entry.done() })") === "", "self's slots and a field's list of waiters pass");
  assert(cells("let step : Array[() -> Unit] = [fn() -> Unit { () }]\nstep[0] = fn() -> Unit { log(\"\\{step.length()}\") }") === "2", "a slot named in an interpolation of its closure found");
  assert(cells("let s = \"step[0] = fn() -> Unit { (step[0])() }\"\n// step[0] = fn() -> Unit { (step[0])() }\nlet t =\n  #|step.push(fn() -> Unit { (step[0])() })") === "", "a string, a comment or a #| line passes");
  // (`file_ranges.pion`'s `detach`: its closure lets the range's listener go, naming no slot of its own)
  assert(cells("let detach : Array[() -> Unit] = [fn() -> Unit { () }]\nhandle.leave = fn() -> Unit {\n  (detach[0])()\n}\ndetach[0] = fn() -> Unit { range.listeners.remove(lid) }") === "", "detach's closure naming no slot passes");
  assert(cells("let rest : Array[() -> Unit] = []\nfor i in 0..<waiting.length() {\n  rest.push(waiting[i])\n}\nwaiting.clear()\nfor i in 0..<rest.length() {\n  (rest[i])()\n}") === "", "a list of waiters drained passes");
  assert(cells("let timer : Array[Option[Timer]] = [None]\nlet end = fn() -> Unit { cancel(timer[0]) }\ntimer[0] = Some(self.rt.after(10, end))") === "", "a slot given a call's answer passes, whatever it is handed");
  assert(cells("let step : Array[() -> Unit] = []\nstep.push(fn() -> Unit { run.step.clear(); other_step() })") === "", "a field or a longer name of the same words is not the list");
  assert(cells("let x : Option[Int] = Some(1)\nif cell[0] == fn_of(cell) { () }") === "", "a type and a comparison are no write");
  assert(cells("let a = fn() -> Unit { cell.len() }\nlet cell : Array[() -> Unit] = []\nlet b = fn() -> Unit { () }\ncell.push(b)") === "", "a local function naming the list but not pushed passes");
  // As `pionc fmt` writes them over lines.
  assert(cells("let step : Array[() -> Unit] = []\nstep.push(\n  fn() -> Unit { (step[0])() },\n)") === "2", "a push over lines with a trailing comma found");
  assert(cells("let step_ref : Array[() -> Unit] = []\nlet step = fn() -> Unit { (step_ref[0])() }\nstep_ref.push(\n  step,\n)") === "3", "a local function pushed over lines found");
  assert(cells("let step : Array[() -> Unit] = [fn() -> Unit { () }]\nstep[0] =\n  fn() -> Unit { (step[0])() }") === "2", "a slot given a closure on the next line found");
  assert(cells("let next : Array[Option[() -> Unit]] = [None]\nnext[0] = Some(\n  fn() -> Unit {\n    match next[0] {\n      Some(f) => f()\n      None => ()\n    }\n  },\n)") === "2", "Some(…) over lines with a trailing comma found");
  assert(cells("let ks : Array[(Int, () -> Unit)] = []\nks.push((\n  1,\n  fn() -> Unit { ks.clear() },\n))") === "2", "a tuple over lines found");
  // Each local is the one of where it is said.
  assert(cells("fn f1() -> Unit {\n  let step = fn() -> Unit { items.length() }\n  step()\n}\n\nfn f2(step : Int) -> Unit {\n  let items : Array[Int] = []\n  items.push(step)\n}") === "", "a function's local function is not another function's local");
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  let cell = [1]\n  cell.length()\n})") === "", "a closure's own let of the name is not the cell");
  assert(cells("let cell : Array[(Int) -> Unit] = []\ncell.push(fn(cell : Int) -> Unit { log(cell) })") === "", "a closure's parameter of the name is not the cell");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go = fn() -> Unit { (cell[0])() }\nlet go = fn() -> Unit { () }\nlet step = fn() -> Unit { go() }\ncell.push(step)") === "", "a local function names the last let of a name before it");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go = fn() -> Unit { (cell[0])() }\nlet step = fn() -> Unit { go() }\nlet go = fn() -> Unit { () }\ncell.push(step)") === "5", "a let after the local function that names it changes nothing of it");
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  cell.clear()\n  let cell = 1\n})") === "2", "a name said before the closure's own let of it is the cell");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go = fn() -> Unit { (cell[0])() }\nlet step = fn() -> Unit { go() }\nlet go = fn() -> Unit { () }\nlet outer = fn() -> Unit { step() }\ncell.push(outer)") === "6", "each local function along the way names what was let before it");
  assert(cells("let cell : Array[(Int) -> Unit] = []\nlet go = fn() -> Unit { (cell[0])() }\ncell.push(fn(go : Int) -> Unit { log(go) })") === "", "a closure's parameter is not the local function of its name");
  // Each name is the one its `{ … }` blocks let it be where it is said.
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  if ok {\n    let cell = 1\n  }\n  cell.length()\n})") === "2", "a name said after a block that let it anew is the cell again");
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  let cell = cell.length()\n  log(cell)\n})") === "2", "a let's own value naming the name is the cell");
  assert(cells("let cell : Array[() -> Unit] = []\ncell.push(fn() -> Unit {\n  if ok {\n    let cell = 1\n    log(cell)\n  }\n})") === "", "a block's own let of the name, read only in it, is not the cell");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go = fn() -> Unit { () }\nif ok {\n  let go = fn() -> Unit { (cell[0])() }\n  go()\n}\ncell.push(go)") === "", "a local function let in a block is not seen after it");
  assert(cells("let cell : Array[() -> Unit] = []\nif ok {\n  let go = fn() -> Unit { (cell[0])() }\n  cell.push(go)\n}") === "4", "a local function let in a block is seen in it");
  assert(cells("let mut_cell : Array[() -> Unit] = []\nlet mut ut = 1\nmut_cell.push(fn() -> Unit { (mut_cell[0])() })") === "3", "a name next to mut is read whole");
  assert(cells("fn work() -> Unit {\n  let callbacks : Array[() -> Int] = []\n  let next = fn() -> Int { callbacks.length() }; callbacks.push(next)\n}") === "3", "a let ended by a `;` is seen after it");
  assert(cells("fn work() -> Unit {\n  let callbacks : Array[() -> Int] = []\n  callbacks.push(fn() -> Int {\n    let callbacks = \"local\"\n    callbacks.length()\n  })\n}") === "", "a let given a literal ends on its line");
  assert(cells("let step : Array[() -> Unit] = [fn() -> Unit { () }]\nstep[0] = // again\n  fn() -> Unit { (step[0])() }") === "2", "a value on the line after an `=` and a comment found");
  assert(cells("let cell : Array[() -> Unit] = []\nlet go =\n  fn() -> Unit { (cell[0])() }\ncell.push(go)") === "4", "a local function given on the line after its `=` found");
  assert(checkSelfCells(["packages/a/src/a.pion"], () => "let mut f = fn() -> Unit { f() }").join() === "packages/a/src/a.pion:1: `let mut f` holds a local function; a closure kept in a cell it reads itself back from is never let go of (no cycle collector): make each step a call of its own", "rule 4's message");
  console.log("check-structure self-test: ok");
}

if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  const files = productionSources();
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const every = assertSources();
  const cells = allSources();
  const errors = [...check(files, read), ...checkAsserts(every, read), ...checkSelfCells(cells, read)];
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  const listed = Object.keys(OVER).length;
  console.log(`check-structure: ${files.length} production .pion files within ${MAX_LINES} lines (${listed} listed in OVER), no plain vault_secrets reads, no debug_assert in ${every.length} .pion files (pion/rules' among them), no closure kept in a cell naming itself in ${cells.length} .pion files`);
}
