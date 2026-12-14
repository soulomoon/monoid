// Three-way shell contract gate: what the Pion side (`pion/base/packages/shell/src/net_ops.pion` and every production
// Pion caller of the shell's network ops in `pion/base` and `pion/client-core`) and the TypeScript core
// (`client/core-ts/src/hosts/bridge.ts`) send as a network op's JSON arguments, against what the Rust shell
// (`client/shell/src/*.rs`) reads for that op. Read mechanically from the three sources, never written out here a
// second time:
//
//   - every op either core sends (`ws.*`, `fetch`, `fetch.cancel`, `stream.*`, `iroh.*`, `conn.*`, `istream.*`) is one
//     the shell dispatches;
//   - every argument a core sends is one the shell reads for that op (a misspelt or stale field is read as absent,
//     silently taking the shell's default), and of the JSON type the shell reads it as;
//   - every argument the shell requires (`str_of`, `id_of`, `port_of`, …: refused when absent) is sent by each core
//     that sends the op;
//   - a Pion field is never given the variable named after another field of the same call (`("duplex",
//     json_bool(binary))`: the copy-paste that once made every binary socket a duplex one).
//
// `node --test pion/client-core/test/shell-contract-parity.test.mjs` (no build, no install): `pion-ui.yml`'s
// `pion-ui-check` runs it whenever `net_ops.pion`, `bridge.ts` or `client/shell/src/` change.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (p) => fs.readFileSync(path.join(repoRoot, p), "utf8");

/// The ops this gate holds: the shell's network, WebSocket and peer-mesh surface.
const IN_SCOPE = /^(ws\.[A-Za-z]+|fetch|fetch\.cancel|stream\.[A-Za-z]+|iroh\.[A-Za-z]+|conn\.[A-Za-z]+|istream\.[A-Za-z]+)$/;

// ── Small source scanners ──

/// The index just past the bracket closing the one opening at `open` (`(`, `[` or `{`), skipping strings and comments.
export function closeOf(src, open) {
  const pairs = { "(": ")", "[": "]", "{": "}" };
  const stack = [];
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") { i = src.indexOf("\n", i); if (i < 0) return src.length; continue; }
    if (c === "/" && src[i + 1] === "*") { i = src.indexOf("*/", i + 2) + 1; continue; }
    if (c === '"' || c === "'" || c === "`") {
      // (a Rust lifetime `'a` is not a string: a quote followed by a word and no closing quote right after)
      if (c === "'" && /[A-Za-z_]/.test(src[i + 1] ?? "") && src[i + 2] !== "'") continue;
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === "\\") i++;
      continue;
    }
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === ")" || c === "]" || c === "}") {
      if (stack.pop() !== c) throw new Error(`unbalanced ${c} at ${i}`);
      if (stack.length === 0) return i + 1;
    }
  }
  throw new Error(`unclosed bracket at ${open}`);
}

/// The text of a call's arguments split at its top-level commas (`text` is what is between its parentheses).
export function topLevelParts(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "`" || (c === "'" && !/[A-Za-z_]/.test(text[i + 1] ?? ""))) {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "," && depth === 0) { parts.push(text.slice(start, i).trim()); start = i + 1; }
  }
  if (text.slice(start).trim()) parts.push(text.slice(start).trim());
  return parts;
}

const snake = (k) => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

// ── The Rust shell: what each op reads ──

/// What a reader of `Value` makes of a field: the JSON type it takes it as.
function rustTypeOf(after) {
  if (/^\s*\.and_then\(\s*Value::as_bool/.test(after)) return "bool";
  if (/^\s*\.and_then\(\s*Value::as_str/.test(after)) return "string";
  if (/^\s*\.and_then\(\s*Value::as_(u64|i64|f64)/.test(after)) return "number";
  if (/^\s*\.and_then\(\s*Value::as_array/.test(after)) return "array";
  if (/^\s*\.and_then\(\s*Value::as_object/.test(after)) return "object";
  return null;
}

/// Every function of the shell's sources taking a `&Value`, by name (several of one name: each of them): its
/// parameter's name and its body.
export function rustFunctions(sources) {
  const fns = new Map();
  for (const src of sources) {
    const re = /\bfn\s+(\w+)\s*(?:<[^>]*>)?\s*\(/g;
    let m;
    while ((m = re.exec(src))) {
      const paren = m.index + m[0].length - 1;
      const close = closeOf(src, paren);
      const param = /(\w+)\s*:\s*&(?:'\w+\s+)?(?:serde_json::)?Value\b/.exec(src.slice(paren, close));
      const open = src.slice(close).search(/[{;]/) + close;
      if (!param || src[open] !== "{") continue;
      fns.set(m[1], [...(fns.get(m[1]) ?? []), { param: param[1], body: src.slice(open, closeOf(src, open)) }]);
    }
  }
  return fns;
}

/// The fields `body` reads of its `Value` named `v` (and of what it hands `v` to), with their types and whether each
/// is required (refused when absent; `bytes`: refused when absent only where the call carries no bytes).
export function rustReads(body, v, fns, seen = new Set()) {
  const out = new Map();
  const add = (k, type, required, unlessBytes = false) => {
    const was = out.get(k) ?? { types: new Set(), required: false, unlessBytes: false };
    if (type) was.types.add(type);
    if (unlessBytes && !was.required) was.unlessBytes = true;
    else if (required) { was.required = true; was.unlessBytes = false; }
    out.set(k, was);
  };
  const V = `&?${v}\\b`;
  // (a field read only where the call carries no bytes: `match bytes { … None => str_of(a, "text") … }`)
  const withoutBytes = new Set();
  for (const m of body.matchAll(/\bmatch\s+bytes\s*\{/g)) {
    const open = m.index + m[0].length - 1;
    const arms = body.slice(open, closeOf(body, open));
    const none = /\bNone\s*=>([\s\S]*)/.exec(arms);
    if (none) for (const r of none[1].matchAll(new RegExp(`\\bstr_of\\(${V},\\s*"(\\w+)"\\)`, "g"))) withoutBytes.add(r[1]);
  }
  for (const m of body.matchAll(new RegExp(`\\b${v}\\s*\\.get\\(\\s*"(\\w+)"\\s*\\)`, "g"))) add(m[1], rustTypeOf(body.slice(m.index + m[0].length)), false);
  for (const m of body.matchAll(new RegExp(`\\bstr_of\\(${V},\\s*"(\\w+)"\\)`, "g"))) add(m[1], "string", true, withoutBytes.has(m[1]));
  for (const m of body.matchAll(new RegExp(`\\bms_of\\(${V},\\s*"(\\w+)"\\)`, "g"))) add(m[1], "number", false);
  for (const m of body.matchAll(new RegExp(`\\btoken_of\\(${V},\\s*"(\\w+)"\\)`, "g"))) add(m[1], "string", false);
  for (const _ of body.matchAll(new RegExp(`\\bid_of\\(${V}\\)`, "g"))) add("id", "number", true);
  for (const _ of body.matchAll(new RegExp(`\\bport_of\\(${V}\\)`, "g"))) add("port", "number", true);
  // (what the op hands its arguments to, read in turn: a call whose arguments include `v` itself)
  for (const m of body.matchAll(/(?:\bself\.|\bSelf::|\b)(\w+)\s*\(/g)) {
    const name = m[1];
    if (["str_of", "ms_of", "token_of", "id_of", "port_of"].includes(name) || seen.has(name)) continue;
    const found = fns.get(name);
    if (!found) continue;
    const open = m.index + m[0].length - 1;
    const parts = topLevelParts(body.slice(open + 1, closeOf(body, open) - 1)).map((p) => p.replace(/^#\[[^\]]*\]\s*/, ""));
    if (!parts.some((p) => p === v || p === `&${v}`)) continue;
    seen.add(name);
    for (const f of found) {
      for (const [k, r] of rustReads(f.body, f.param, fns, seen)) {
        add(k, null, r.required, r.unlessBytes);
        for (const t of r.types) add(k, t, false);
      }
    }
  }
  return out;
}

/// The end of a match arm's body beginning at `at`: its block, or its expression up to the comma closing it.
function armEnd(src, at) {
  if (src[at] === "{") return closeOf(src, at);
  let depth = 0;
  let end;
  for (end = at; end < src.length; end++) {
    const c = src[end];
    if (c === '"') { for (end++; end < src.length && src[end] !== '"'; end++) if (src[end] === "\\") end++; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) { if (depth === 0) break; depth--; }
    else if (c === "," && depth === 0) break;
  }
  return end;
}

/// Every op the shell dispatches with the fields it reads: `"op" => …` arms (`"a" | "b" => …` too, each op's own
/// nested arms told apart), `("op", Handle::…) =>` arms of the synchronous calls (with what their match reads before
/// it), and `if op == "op" { … }`.
export function rustContract(sources) {
  const fns = rustFunctions(sources);
  const ops = new Map();
  const note = (n, reads) => {
    if (!IN_SCOPE.test(n)) return;
    const was = ops.get(n) ?? new Map();
    for (const [k, r] of reads) {
      const w = was.get(k) ?? { types: new Set(), required: false, unlessBytes: false };
      for (const t of r.types) w.types.add(t);
      if (r.required) { w.required = true; w.unlessBytes = false; } else if (r.unlessBytes && !w.required) w.unlessBytes = true;
      was.set(k, w);
    }
    ops.set(n, was);
  };
  const armRe = /^[ \t]*\|?[ \t]*((?:"[\w.]+"\s*\|\s*)*"[\w.]+")\s*=>\s*/gm;
  for (const src of sources) {
    let m;
    armRe.lastIndex = 0;
    while ((m = armRe.exec(src))) {
      const names = [...m[1].matchAll(/"([\w.]+)"/g)].map((x) => x[1]);
      if (!names.some((n) => IN_SCOPE.test(n))) continue;
      const at = m.index + m[0].length;
      // (a router handing many ops on with `op` to the match that tells them apart: read there, not here)
      if (/^(?:self\.|Self::)?\w+(?:\.\w+)*\(\s*op\b/.test(src.slice(at))) continue;
      const body = src.slice(at, armEnd(src, at));
      for (const n of names) {
        // (what the other ops' own nested arms read is theirs alone)
        let own = body;
        const inner = new RegExp(armRe.source, "gm");
        const cuts = [];
        let x;
        while ((x = inner.exec(body))) {
          const nested = [...x[1].matchAll(/"([\w.]+)"/g)].map((y) => y[1]);
          if (nested.includes(n)) continue;
          const from = x.index + x[0].length;
          cuts.push([x.index, armEnd(body, from)]);
        }
        for (const [from, to] of cuts.reverse()) own = own.slice(0, from) + own.slice(to);
        note(n, rustReads(own, "a", fns));
      }
    }
    for (const t of src.matchAll(/^[ \t]*\(\s*"([\w.]+)"\s*,/gm)) {
      if (!IN_SCOPE.test(t[1])) continue;
      const open = src.indexOf("(", t.index);
      const after = closeOf(src, open);
      const arrow = /^\s*(?:if\b[^=]*)?=>\s*/.exec(src.slice(after));
      if (!arrow) continue;
      const at = after + arrow[0].length;
      const matchAt = src.lastIndexOf("match (op", t.index);
      const fnAt = src.lastIndexOf("fn ", matchAt);
      const before = matchAt > fnAt && fnAt >= 0 ? src.slice(fnAt, matchAt) : "";
      const reads = rustReads(before + "\n" + src.slice(at, armEnd(src, at)), "a", fns);
      note(t[1], reads);
    }
    for (const i of src.matchAll(/\bif\s+op\s*==\s*"([\w.]+)"\s*\{/g)) {
      const open = i.index + i[0].length - 1;
      note(i[1], rustReads(src.slice(open, closeOf(src, open)), "a", fns));
    }
  }
  return ops;
}

// ── The Pion side: what each call sends ──

const PION_TYPES = { json_bool: "bool", json_str: "string", json_int: "number", json_int64: "number", json_num: "number", json_double: "number", json_arr: "array", json_obj: "object" };
const PION_HELPERS = { headers_to_json: "array", str_array_to_json: "array", relay_entries_to_json: "array" };

/// The `("key", value)` fields of an array literal's text (its top level alone: a nested object's are its own).
function pionFields(text) {
  const fields = [];
  for (const part of topLevelParts(text)) {
    const m = /^\(\s*"(\w+)"\s*,\s*([\s\S]*)\)$/.exec(part);
    if (!m) continue;
    const value = m[2].trim();
    const call = /^(?:base_codec::)?(\w+)\(([\s\S]*)\)$/.exec(value);
    const type = call ? (PION_TYPES[call[1]] ?? PION_HELPERS[call[1]] ?? null) : null;
    const arg = call && /^\w+$/.test(call[2].trim()) ? call[2].trim() : !call && /^\w+$/.test(value) ? value : null;
    fields.push({ key: m[1], type, arg, text: value });
  }
  return fields;
}

/// The fields the JSON expression `expr` of a function body sends: an inline `json_obj([ … ])`, or a variable (an
/// array, `json_obj` of one, a copy of one, or a `match` choosing between such) followed to what it was made of,
/// with what was pushed onto each. `null` where it leads to nothing read here.
function pionExprFields(body, expr, seen = new Set()) {
  expr = expr.trim();
  const inline = /^(?:base_codec::)?json_obj\(\s*\[/.exec(expr) ?? /^\[/.exec(expr);
  if (inline) {
    const at = expr.indexOf("[");
    return pionFields(expr.slice(at + 1, closeOf(expr, at) - 1));
  }
  const fields = [];
  let found = false;
  // (the variables the expression's value is: itself, `json_obj(x)`, `x.copy()`, an arm's `=> x` or a block's last `x`)
  const named = [
    ...expr.matchAll(/^\s*([a-z_]\w*)(?:\.copy\(\))?\s*$/g),
    ...expr.matchAll(/json_obj\(\s*([a-z_]\w*)\s*\)/g),
    ...expr.matchAll(/=>\s*([a-z_]\w*)\s*(?:$|\n|,)/gm),
    ...expr.matchAll(/\n\s*([a-z_]\w*)\s*\n\s*\}/g),
  ].map((x) => x[1]);
  for (const name of new Set(named)) {
    if (seen.has(name)) continue;
    const decl = new RegExp(`\\blet\\s+(?:mut\\s+)?${name}\\b[^=\\n]*=\\s*`).exec(body);
    if (!decl) continue;
    seen.add(name);
    const from = decl.index + decl[0].length;
    // (what the variable is made of: its initializer, a bracketed one whole)
    let to = body.indexOf("\n", from);
    const first = body[from];
    if (first === "[" || first === "{") to = closeOf(body, from);
    else {
      const open = body.slice(from, to).search(/[([{]\s*$/);
      if (open >= 0) to = closeOf(body, from + open);
    }
    const made = pionExprFields(body, body.slice(from, to), seen);
    if (made) { fields.push(...made); found = true; }
    for (const p of body.matchAll(new RegExp(`\\b${name}\\.push\\(`, "g"))) {
      const open = p.index + p[0].length - 1;
      fields.push(...pionFields(body.slice(open + 1, closeOf(body, open) - 1)));
      found = true;
    }
  }
  return found ? fields : null;
}

/// Every in-scope op a Pion source sends through the shell, each call with the fields it gives.
export function pionCalls(file, src) {
  const calls = [];
  const fnRe = /\bfn\s+[\w:\[\]]+\s*(?:\[[^\]]*\])?\s*\(/g;
  let m;
  const bodies = [];
  while ((m = fnRe.exec(src))) {
    const paren = m.index + m[0].length - 1;
    const afterArgs = closeOf(src, paren);
    const open = src.indexOf("{", afterArgs);
    if (open < 0) continue;
    const end = closeOf(src, open);
    bodies.push({ start: open, body: src.slice(open, end) });
    fnRe.lastIndex = end;
  }
  for (const { start, body } of bodies) {
    for (const c of body.matchAll(/\.(call_k|call_raw_k|tell|ask|call_sync|ask_k)\(\s*"([\w.]+)"\s*,/g)) {
      const op = c[2];
      if (!IN_SCOPE.test(op)) continue;
      const open = c.index + c[0].indexOf("(");
      const args = topLevelParts(body.slice(open + 1, closeOf(body, open) - 1));
      const json = (args[1] ?? "").trim();
      const fields = pionExprFields(body, json);
      // (bytes beside the JSON: `bytes=Some(…)`, or `call_raw_k`'s body)
      const bytes = args.some((a) => /^bytes\s*=\s*(?!None\b)/.test(a)) || (c[1] === "call_raw_k" && (args[3] ?? "None").trim() !== "None");
      const line = src.slice(0, start).split("\n").length + body.slice(0, c.index).split("\n").length - 1;
      calls.push({ file, line, op, fields, json, bytes });
    }
  }
  return calls;
}

// ── The TypeScript core: what each call sends ──

/// The keys of an object literal's text (`{ a, b: x, ...(c ? { d: 1 } : {}) }`), spread literals' too.
function tsKeys(objText) {
  const inner = objText.trim().replace(/^\{/, "").replace(/\}$/, "");
  const keys = [];
  for (const part of topLevelParts(inner)) {
    if (part.startsWith("...")) {
      for (const lit of part.matchAll(/\{([^{}]*)\}/g)) keys.push(...tsKeys(`{${lit[1]}}`));
      continue;
    }
    const m = /^(?:"([\w.]+)"|(\w+))\s*(?::|$)/.exec(part);
    if (m) keys.push(m[1] ?? m[2]);
  }
  return keys;
}

/// Every in-scope op `bridge.ts` sends (`bridge.call`, `bridge.sync`, `native.call`, `native.callSync`) with its keys.
export function tsCalls(file, src) {
  const calls = [];
  for (const c of src.matchAll(/\b(?:bridge|#bridge|native)\.(call|sync|callSync)\(\s*(?:[\w.#+]+\s*,\s*)?"([\w.]+)"\s*,/g)) {
    const op = c[2];
    if (!IN_SCOPE.test(op)) continue;
    const open = c.index + c[0].indexOf("(");
    const args = topLevelParts(src.slice(open + 1, closeOf(src, open) - 1));
    const at = args.findIndex((a) => a === `"${op}"`);
    let obj = (args[at + 1] ?? "").trim();
    const stringified = /^JSON\.stringify\(([\s\S]*)\)$/.exec(obj);
    if (stringified) obj = stringified[1].trim();
    const line = src.slice(0, c.index).split("\n").length;
    const third = (args[at + 2] ?? "null").trim();
    // (`cond ? { … } : { … }`: what either literal sends)
    const literals = [...obj.matchAll(/\{[^{}]*\}/g)].map((x) => x[0]);
    const keys = obj.startsWith("{") ? tsKeys(obj) : literals.length > 0 ? [...new Set(literals.flatMap(tsKeys))] : null;
    calls.push({ file, line, op, keys, json: obj, bytes: third !== "null" && third !== "undefined" });
  }
  return calls;
}

// ── The contract ──

/// What does not hold, in words: every call's op and fields against the shell's.
export function contractProblems({ rust, pion, ts }) {
  const problems = [];
  for (const c of pion) {
    const where = `${c.file}:${c.line} ${c.op}`;
    const reads = rust.get(c.op);
    if (!reads) { problems.push(`${where}: the shell dispatches no ${c.op}`); continue; }
    if (c.fields === null) { problems.push(`${where}: its arguments (${c.json.slice(0, 80)}) cannot be read mechanically: build them inline or in one named array`); continue; }
    const sent = new Map(c.fields.map((f) => [f.key, f]));
    for (const f of c.fields) {
      const r = reads.get(f.key);
      if (!r) { problems.push(`${where}: sends "${f.key}", which the shell never reads for ${c.op} (read: ${[...reads.keys()].join(", ") || "none"})`); continue; }
      if (f.type && r.types.size > 0 && !r.types.has(f.type)) problems.push(`${where}: sends "${f.key}" as ${f.type}, the shell reads it as ${[...r.types].join("|")}`);
      // (a field given the very variable another field of the same call is named after and given: the copy-paste
      // `("binary", json_bool(binary)), ("duplex", json_bool(binary))`)
      if (f.arg && f.arg !== snake(f.key)) {
        const other = c.fields.find((o) => o.key !== f.key && snake(o.key) === f.arg && o.arg === f.arg);
        if (other) problems.push(`${where}: "${f.key}" is given ${f.arg}, the value of "${other.key}"`);
      }
    }
    for (const [k, r] of reads) {
      if ((r.required || (r.unlessBytes && !c.bytes)) && !sent.has(k)) problems.push(`${where}: never sends "${k}", which the shell requires for ${c.op}`);
    }
  }
  for (const c of ts) {
    const where = `${c.file}:${c.line} ${c.op}`;
    const reads = rust.get(c.op);
    if (!reads) { problems.push(`${where}: the shell dispatches no ${c.op}`); continue; }
    if (c.keys === null) { problems.push(`${where}: its arguments (${c.json.slice(0, 80)}) cannot be read mechanically: pass an object literal`); continue; }
    for (const k of c.keys) if (!reads.has(k)) problems.push(`${where}: sends "${k}", which the shell never reads for ${c.op} (read: ${[...reads.keys()].join(", ") || "none"})`);
    for (const [k, r] of reads) {
      if ((r.required || (r.unlessBytes && !c.bytes)) && !c.keys.includes(k)) problems.push(`${where}: never sends "${k}", which the shell requires for ${c.op}`);
    }
  }
  return problems;
}

function listFiles(dir, pred) {
  const out = [];
  for (const e of fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, pred));
    else if (pred(p)) out.push(p);
  }
  return out;
}

function sources() {
  const rustFiles = listFiles("client/shell/src", (p) => p.endsWith(".rs") && !/(^|\/)tests?\.rs$|_tests\.rs$/.test(p));
  const rust = rustContract(rustFiles.map(read));
  const pionFiles = [
    ...listFiles("pion/base/packages", (p) => p.endsWith(".pion") && !p.endsWith("_test.pion")),
    ...listFiles("pion/client-core/packages", (p) => p.endsWith(".pion") && !p.endsWith("_test.pion")),
  ];
  const pion = pionFiles.flatMap((f) => pionCalls(f, read(f)));
  const tsFile = "client/core-ts/src/hosts/bridge.ts";
  const ts = tsCalls(tsFile, read(tsFile));
  return { rust, pion, ts };
}

test("the shell dispatches every network op either core sends, reading every field they send as they send it", () => {
  const s = sources();
  // (the scanners found what they are to hold: an empty scan is a broken scanner, not a clean contract)
  for (const op of ["ws.open", "ws.next", "ws.send", "ws.close", "fetch", "stream.open", "stream.read", "iroh.bind", "iroh.connect", "conn.openBi", "istream.read"]) {
    assert.ok(s.rust.has(op), `the shell's ${op} arm was found`);
  }
  assert.deepEqual([...s.rust.get("ws.open").keys()].sort(), ["binary", "caPem", "control", "dscp", "duplex", "entry", "headers", "hedgeMs", "protocols", "race", "timeoutMs", "url"].sort());
  assert.ok(s.rust.get("ws.open").get("duplex").types.has("bool"));
  assert.ok(s.rust.get("ws.open").get("url").required);
  const netOps = s.pion.filter((c) => c.file.endsWith("net_ops.pion"));
  assert.ok(netOps.length >= 20, `net_ops.pion's calls found (${netOps.length})`);
  const wsOpen = netOps.find((c) => c.op === "ws.open");
  assert.deepEqual(wsOpen.fields.map((f) => f.key), ["url", "headers", "protocols", "binary", "duplex", "control", "timeoutMs", "entry"]);
  assert.ok(s.ts.some((c) => c.op === "ws.open") && s.ts.some((c) => c.op === "fetch.cancel"), "bridge.ts's calls found");
  assert.deepEqual(contractProblems(s), []);
});

test("the gate refuses what drifted: a field the shell never reads, a wrong type, a missing required field, a field given another's value", () => {
  const rust = rustContract([read("client/shell/src/net.rs"), read("client/shell/src/lib.rs")]);
  const pion = (body) => pionCalls("x.pion", `fn f(self : Shell) -> Unit {\n${body}\n}\n`);
  const bad = [
    // (the copy-paste of #11228: every binary socket made a duplex one)
    pion(`let pairs = [("url", base_codec::json_str(url)), ("binary", base_codec::json_bool(binary)), ("duplex", base_codec::json_bool(binary))]\n  self.call_k("ws.open", base_codec::json_obj(pairs), k)`),
    pion(`self.call_k("ws.open", base_codec::json_obj([("url", base_codec::json_str(url)), ("timeout_ms", base_codec::json_int64(t))]), k)`),
    pion(`self.call_k("ws.open", base_codec::json_obj([("url", base_codec::json_str(url)), ("binary", base_codec::json_str(b))]), k)`),
    pion(`self.call_k("ws.send", base_codec::json_obj([("text", base_codec::json_str(t))]), k)`),
    pion(`self.call_k("ws.opened", base_codec::json_obj([("url", base_codec::json_str(url))]), k)`),
  ];
  const said = bad.map((calls) => contractProblems({ rust, pion: calls, ts: [] }));
  assert.match(said[0].join("\n"), /"duplex" is given binary, the value of "binary"/);
  assert.match(said[1].join("\n"), /sends "timeout_ms", which the shell never reads/);
  assert.match(said[2].join("\n"), /sends "binary" as string, the shell reads it as bool/);
  assert.match(said[3].join("\n"), /never sends "id", which the shell requires/);
  assert.match(said[4].join("\n"), /the shell dispatches no ws\.opened/);
  const good = pion(`let pairs = [("url", base_codec::json_str(url)), ("binary", base_codec::json_bool(binary)), ("duplex", base_codec::json_bool(duplex))]\n  self.call_k("ws.open", base_codec::json_obj(pairs), k)`);
  assert.deepEqual(contractProblems({ rust, pion: good, ts: [] }), []);
  const ts = tsCalls("b.ts", `bridge.call("ws.open", { url, protocols, binary: true, duplx: true })`);
  assert.match(contractProblems({ rust, pion: [], ts }).join("\n"), /sends "duplx", which the shell never reads/);
});
