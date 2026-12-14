// Pion has no strict mode like Node's (STILLFAIL_STRICT_CODES, api/request.ts `error`): a Pion site that names a key
// the catalog lacks, or an argument its words do not take, sends no `errorCode` and no test fails. This reads every
// production Pion call that makes a refusal's code from a literal key (station-host's `coded`, `coded_body` and
// `said_coded` of `refusal_reply.pion`, and the reader's `refused_coded`: the key stands where `KEY_AT` says) and holds
// it to the catalog: the
// key is in it, and a literal `args` list names exactly the key's en placeholders, in the order its words name them
// (Pion keeps the order given, and the route tests compare bytes).
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { placeholdersOf } from "../src/ops/notice-code.ts";

const ROOT = new URL("../../pion/", import.meta.url).pathname;
const WORKSPACES = ["station-main/packages", "station/packages", "station-host"];
const CALL = /\b(?:coded|coded_body|said_coded|refusal_coded|refused_coded)\(/g;
/// A key given whole (`"station." + name` is no literal key).
const LITERAL_KEY = /^"(station\.[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)"$/;
/// An args list as an object made in place: its list.
const OBJ = /^(?:base_codec::)?json_obj\((\[[\s\S]*\])\)$/;
/// Where the key stands in each of these calls: `coded(status, text, key, args=)`, `coded_body(text, key, args=)`,
/// `said_coded(words, status, key, args=)`, `refusal_coded(status, words, key)` and `refused_coded(status, text, key)`.
const KEY_AT: Record<string, number> = { coded: 2, coded_body: 1, said_coded: 2, refusal_coded: 2, refused_coded: 2 };

function* sources(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    // (station-host keeps test programs and scripts beside its packages that are no production source)
    if (e.isDirectory()) {
      if (!["tests", "integration", "scripts", "node_modules", "_build"].includes(e.name)) yield* sources(p);
    } else if (e.name.endsWith(".pion") && !e.name.endsWith("_test.pion") && !e.name.endsWith("_codec_gen.pion")) yield p;
  }
}

/// `text` with every `//` comment blanked (strings kept), so a comment's quotes and brackets never count.
function uncommented(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      const end = stringEnd(text, i);
      out += text.slice(i, end);
      i = end - 1;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else out += ch;
  }
  return out;
}

/// Where the string literal starting at `at` ends (just past its closing quote).
function stringEnd(text: string, at: number): number {
  let i = at + 1;
  while (i < text.length && text[i] !== '"' && text[i] !== "\n") i += text[i] === "\\" ? 2 : 1;
  return i + 1;
}

/// The top-level items of the bracketed list or parenthesized call at `open` (its first character), and where it ends.
function items(text: string, open: number): { items: string[]; end: number } {
  const close = text[open] === "[" ? "]" : ")";
  const found: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"') {
      i = stringEnd(text, i) - 1;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) {
        if (text.slice(start, i).trim() !== "") found.push(text.slice(start, i).trim());
        if (ch !== close) throw new Error(`unbalanced at ${i}`);
        return { items: found, end: i + 1 };
      }
    } else if (ch === "," && depth === 1) {
      found.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  throw new Error(`unclosed at ${open}`);
}

type Site = { at: string; call: string; key: string; given: string[] | null };

/// Each call with a literal key: the names its literal `args` list gives (none given: []), or null where they are
/// not literal (a variable, a list made elsewhere).
function sites(file: string): Site[] {
  const text = uncommented(readFileSync(file, "utf8"));
  const out: Site[] = [];
  for (const m of text.matchAll(CALL)) {
    const open = m.index! + m[0].length - 1;
    const call = items(text, open).items;
    const keyAt = KEY_AT[m[0].slice(0, -1)]!;
    const found = call[keyAt] === undefined ? null : LITERAL_KEY.exec(call[keyAt]!);
    if (found === null) continue;
    const key = found[1]!;
    const at = `${file.slice(ROOT.length)}:${text.slice(0, m.index).split("\n").length}`;
    const named = call.slice(keyAt + 1).find((a) => /^args\s*=/.test(a));
    if (named === undefined) {
      out.push({ at, call: m[0].slice(0, -1), key, given: [] });
      continue;
    }
    const list = named.replace(/^args\s*=\s*/, "").trim().replace(OBJ, "$1");
    if (!list.startsWith("[")) {
      out.push({ at, call: m[0].slice(0, -1), key, given: null });
      continue;
    }
    const pairs = items(list, 0).items;
    const names = pairs.map((p) => /^\(\s*"([A-Za-z0-9_]+)"\s*,/.exec(p)?.[1]);
    out.push({ at, call: m[0].slice(0, -1), key, given: names.every((n) => n !== undefined) ? (names as string[]) : null });
  }
  return out;
}

const EN = {
  ...JSON.parse(readFileSync(new URL("../../client/i18n/catalog/en/station.json", import.meta.url), "utf8")),
  ...JSON.parse(readFileSync(new URL("../../client/i18n/catalog/en/station.refused.json", import.meta.url), "utf8")),
} as Record<string, unknown>;
const hasKey = (key: string) => EN[key] !== undefined;

test("every Pion refusal code made of a literal key names its catalog key and exactly the args its words take, in order", () => {
  const all = WORKSPACES.flatMap((w) => [...sources(join(ROOT, w))].flatMap(sites));
  // (the scan finds the calls: a floor, so a regex that stops matching fails here and not silently)
  assert.ok(all.length >= 40, `only ${all.length} sites found`);
  for (const name of Object.keys(KEY_AT)) assert.ok(all.some((s) => s.call === name) || name === "refusal_coded" || name === "refused_coded", `${name} matched no site`);
  const wrong: string[] = [];
  for (const s of all) {
    if (!hasKey(s.key)) {
      wrong.push(`${s.at}: ${s.key} is in no catalog`);
      continue;
    }
    if (s.given === null) continue;
    const want = placeholdersOf(s.key);
    if (s.given.join() !== want.join()) wrong.push(`${s.at}: ${s.key} takes {${want}}, given {${s.given}}`);
  }
  assert.deepEqual(wrong, []);
});

/// The other shapes a Pion reader makes a code with, each from a literal key: `worded_json(word("x"), "<key>")` (key
/// second), `error_coded_json(m, refusal_code("<key>"))` (key inside the second argument) and `notice_code("<key>", …)`
/// (the first argument; it is what `.with_code(notice_code(…))` carries). The reader has no validator: a misspelled key
/// would go to devices and be dropped there, silently.
const OTHER_CALLS: { call: RegExp; at: number; inner: RegExp | null; floor: number }[] = [
  { call: /\bworded_json\(/g, at: 1, inner: null, floor: 5 },
  { call: /\berror_coded_json\(/g, at: 1, inner: /^(?:[a-z_]+::)?refusal_code\(\s*("[^"]*")/, floor: 2 },
  { call: /\b(?:[a-z_]+::)?notice_code\(/g, at: 0, inner: null, floor: 5 },
];

test("every Pion reader code made by worded_json, error_coded_json (refusal_code) or notice_code names a key the catalog has", () => {
  const known = hasKey;
  const wrong: string[] = [];
  for (const { call, at, inner, floor } of OTHER_CALLS) {
    let found = 0;
    for (const file of WORKSPACES.flatMap((w) => [...sources(join(ROOT, w))])) {
      const text = uncommented(readFileSync(file, "utf8"));
      for (const m of text.matchAll(call)) {
        const args = items(text, m.index! + m[0].length - 1).items;
        let arg: string | undefined = args[at];
        if (arg !== undefined && inner !== null) arg = inner.exec(arg)?.[1] ?? undefined;
        const lit = arg === undefined ? null : /^"(station\.[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)"$/.exec(arg);
        if (lit === null) continue; // (a key made elsewhere: a variable, the helper's own definition)
        found++;
        if (!known(lit[1]!)) wrong.push(`${file.slice(ROOT.length)}:${text.slice(0, m.index).split("\n").length}: ${lit[1]} is in no catalog`);
      }
    }
    assert.ok(found >= floor, `${call}: only ${found} sites found`);
  }
  assert.deepEqual(wrong, []);
});

/// A cause Pion codes as generic (`generic`/`generic_body` with a literal) must not be plain on Node
/// (`error(`/`new Refused(`/`new Refusal(` with the same literal): Node's genericError is its code (the r2 `invalid JSON`
/// misses). Only this direction is held: Pion's plain `api_bad`/`json_error` literals share words (`invalid JSON`,
/// `request too large`) with Node generic sites that its own handlers (lock, projects socket) make by other paths,
/// so the reverse reports sites that are not twins.
const LIT = '("(?:[^"\\\\\\n]|\\\\.)*")';
const PION_GENERIC = new RegExp(`\\b(?:generic|generic_body|board_generic)\\(\\s*[^,"]+,\\s*${LIT}`, "g");
const NODE_PLAIN = new RegExp(`\\b(?:error\\(|new (?:Refused|Refusal)\\()\\s*[^,"]+,\\s*${LIT}`, "g");
/// Node sites whose Pion twin is not checked to answer through the generic call (a route Pion lacks, a body Node
/// reads differently): this list only falls.
const UNTWINNED = new Set([
  "api/routes/copies.ts", // (a non-object body is refused here; Pion's json_input reads it as {})
  "api/routes/usage.ts", // (a plain `invalid JSON` Pion codes as generic elsewhere; Tier C is not applied here, in Node's usage.ts or station-host's member_ops.pion)
  "screens/service-module.ts",
  "elevation/module.ts", // (a plain `invalid JSON` Pion codes as generic elsewhere; Tier C is not applied here)
]);

function* nodeSources(dir: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* nodeSources(p);
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) yield p;
  }
}

test("a literal Pion codes as generic is not plain on Node", () => {
  const nodeRoot = new URL("../src/", import.meta.url).pathname;
  const generic = new Set<string>();
  for (const file of WORKSPACES.flatMap((w) => [...sources(join(ROOT, w))])) {
    for (const m of uncommented(readFileSync(file, "utf8")).matchAll(PION_GENERIC)) generic.add(m[1]!);
  }
  assert.ok(generic.size >= 10, `only ${generic.size} Pion generic literals found`);
  const wrong: string[] = [];
  let plain = 0;
  for (const file of nodeSources(nodeRoot)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(NODE_PLAIN)) {
      plain++;
      const at = `${file.slice(nodeRoot.length)}:${text.slice(0, m.index).split("\n").length}`;
      if (generic.has(m[1]!) && !UNTWINNED.has(file.slice(nodeRoot.length))) wrong.push(`${at}: ${m[1]} is plain here, generic on Pion`);
    }
  }
  assert.ok(plain >= 100, `only ${plain} Node plain refusals found`);
  assert.deepEqual(wrong, []);
});

/// A body written out in a literal with an `errorCode` (a gate of host_mesh, which has `station_ops` now but still writes some bodies out as constants) is JSON with
/// `error` first and the code right after it, a key the catalog has and exactly the args its words take.
test("a Pion string literal that carries an errorCode is whole: error first, the code a client takes", () => {
  let found = 0;
  const wrong: string[] = [];
  for (const file of WORKSPACES.flatMap((w) => [...sources(join(ROOT, w))])) {
    const text = uncommented(readFileSync(file, "utf8"));
    for (const m of text.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)) {
      // (a whole body written out: it opens `{"error"`; a literal naming the member in a field list or a word is no body)
      if (!m[1]!.includes("errorCode") || !m[1]!.startsWith('{\\"error\\"')) continue;
      const at = `${file.slice(ROOT.length)}:${text.slice(0, m.index).split("\n").length}`;
      found++;
      try {
        const body = JSON.parse(JSON.parse(`"${m[1]}"`)) as { error?: unknown; errorCode?: { key?: string; args?: Record<string, unknown> } };
        const keys = Object.keys(body);
        if (keys[0] !== "error" || keys[1] !== "errorCode" || typeof body.errorCode?.key !== "string") wrong.push(`${at}: error first, errorCode after it`);
        else if (!hasKey(body.errorCode.key)) wrong.push(`${at}: ${body.errorCode.key} is in no catalog`);
        else if (Object.keys(body.errorCode.args ?? {}).join() !== placeholdersOf(body.errorCode.key).join()) wrong.push(`${at}: the args of ${body.errorCode.key}`);
      } catch {
        wrong.push(`${at}: a literal naming errorCode is no whole JSON body`);
      }
    }
  }
  assert.ok(found >= 2, "fewer literals found than the two gates of host_mesh (member.pion, member_lock.pion): the scan stopped matching");
  assert.deepEqual(wrong, []);
});

/// The other way round: a literal Node refuses with `genericError` is not said plain by a station-host route of the same
/// requests (the files below hold them; the other plain `said` literals of station-host belong to later parts).
const SAID_PLAIN = new RegExp(`\\b(?:said|mcp_said)\\(\\s*[^,"]+,\\s*${LIT}`, "g");
const NODE_GENERIC = new RegExp(`\\bgenericError\\(\\s*[^,"]+,\\s*${LIT}`, "g");
const GENERIC_ROUTE_FILES = ["member_settings", "member_records", "member_batch", "member_marks", "member_chat_marks", "member_report", "board_files", "member_reads", "member_threads", "machine_sessions", "managed_mcp_door"];

test("a literal Node refuses as generic is not said plain by the station-host routes of the same requests", () => {
  const nodeRoot = new URL("../src/", import.meta.url).pathname;
  const generic = new Set<string>();
  for (const file of nodeSources(nodeRoot)) for (const m of readFileSync(file, "utf8").matchAll(NODE_GENERIC)) generic.add(m[1]!);
  assert.ok(generic.size >= 5, `only ${generic.size} Node generic literals found`);
  const wrong: string[] = [];
  for (const name of GENERIC_ROUTE_FILES) {
    const file = join(ROOT, "station-host/host_sessions/src", `${name}.pion`);
    const text = uncommented(readFileSync(file, "utf8"));
    for (const m of text.matchAll(SAID_PLAIN)) if (generic.has(m[1]!)) wrong.push(`${name}.pion:${text.slice(0, m.index).split("\n").length}: ${m[1]} is generic on Node, plain here`);
  }
  // (preset-projects' route only: the rest of the file, `/projects/*`, carries its own project codes now, and its plain Tier C `said(413, ...)` stays out of this scan)
  const projects = readFileSync(join(ROOT, "station-host/host_sessions/src/projects_routes.pion"), "utf8");
  const from = uncommented(projects.slice(projects.indexOf("fn preset_projects_route")));
  for (const m of from.matchAll(SAID_PLAIN)) if (generic.has(m[1]!)) wrong.push(`projects_routes.pion preset_projects_route: ${m[1]} is generic on Node, plain here`);
  // (host_mesh has `station_ops` now; a body it writes out as a constant is the one to check, so a plain `json_error` of a generic literal is the miss)
  const lock = readFileSync(join(ROOT, "station-host/host_mesh/src/member_lock.pion"), "utf8");
  const route = uncommented(lock.slice(lock.indexOf("fn Plane::workspaces_route")));
  for (const m of route.matchAll(new RegExp(`\\bjson_error\\(\\s*[^,"]+,\\s*${LIT}`, "g"))) if (generic.has(m[1]!)) wrong.push(`member_lock.pion workspaces_route: ${m[1]} is generic on Node, plain here`);
  assert.deepEqual(wrong, []);
});
