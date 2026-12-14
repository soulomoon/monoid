#!/usr/bin/env node
// A flow's trace made and looked at (scripts/rerecord.sh runs it):
//
//   trace.mjs make LOG NAME     a scripted run's log (the app's CORETRACE and TEXTREC lines: MBUI_CORE_TRACE=1,
//                               MBUI_TEXT_RECORD=1) made e2e/traces/NAME.trace, which a Tester gives again
//                               (packages/core/src/replay.pion, packages/sfreplay). Never written unless the result
//                               passes the privacy check below; the destination is replaced whole or not at all.
//   trace.mjs diff OLD NEW      what a re-recording changed, at a glance: the app's asks (calls, subscriptions, their
//                               params without ids and times) more or fewer than before, and the messages in.
//   trace.mjs same A B          whether two recordings of one flow are the same run: their asks and messages in
//                               order, each `calm`ed (below). Exit 0 if so; else the first line apart.
//   trace.mjs mark TEST TRACE   the run's mark: the six digits the test's words and its trace share most
//   trace.mjs maxbytes TRACE…   the most bytes beside a message the traces kept (at least 16384)
//   trace.mjs private TRACE     exit 1 if the trace holds anything of this machine (the privacy check alone)
//   trace.mjs stalls LOG MS     the frames of a run's log whose present held the app over MS milliseconds (its host's
//                               `HANG trigger=stall … by: present`, a software renderer drawing a frame on the CPU):
//                               each said, exit 1 if any; rerecord.sh drops such a take (presentStalls)
//   trace.mjs files DIR         the files the runs attach (e2e-photo.jpg, e2e-data.bin) written to DIR byte for byte as
//                               a replay has them (packages/sfreplay/src/e2e_files.pion)
//
// What `make` keeps (each rule tested in trace_test.mjs):
//   1. only the app's CORETRACE and TEXTREC lines, the TEXTREC ones after the rest; first, where it was recorded
//      ({"recorded":{host, load, cores, window}}: RERECORD_RECORDED, the window the app's last settings), which no
//      replay reads;
//   2. a sign-in's tokens (SECRET_KEYS, any depth) and the start's MBUI_CORE_ACCOUNT tokens and MBUI_AUTH_COMPLETE as "-";
//   3. bytes beside a message over MAX_BYTES (16384) kept as their length alone ("bn": a replay gives that many zeros);
//   4. a step naming the run's own log as {LOG};
//   5. this machine's paths (the checkout, E2E_WORK, E2E_STATION, HOME and every spelling of them through a symlink)
//      as /test-worktree, /test-e2e, /test-station, /test-workspace, /test-home; a text answer whose words held one
//      left out (its offsets describe the words as they were);
//   6. a site's request the run forwarded (station.preview): credential headers, query fields and body fields as "-".
// Then the privacy check refuses the whole trace if any of those paths, the machine's name, or a local station is
// still in it.
//
// Two recordings of one flow are never the same bytes: what differs by nature is the wall clock (`w`, a frame's
// moment), the ids a fresh local still.fail makes (its workspace's ULID, its station's key, sessions, messages),
// times inside values and the run's mark. A replay reads none of them as such: it gives each message at its moment
// after the one before (relative), takes its ids from the trace itself, and the test looks for the words, so `same`
// compares the recordings with those put as "…".
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// ---------------------------------------------------------------- JSON that keeps its numbers as written

// A number as the app wrote it (390.0 stays 390.0: the old traces' bytes and the app's own).
export class Num {
  constructor(raw) { this.raw = raw; }
}

export function parse(text) {
  let i = 0;
  const ws = () => { while (i < text.length && " \t\r\n".includes(text[i])) i++; };
  const fail = () => { throw new SyntaxError(`not JSON at ${i}`); };
  const value = () => {
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const o = {};
      ws();
      if (text[i] === "}") { i++; return o; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail();
        const k = string();
        ws();
        if (text[i++] !== ":") fail();
        // (a key as JSON.parse would: a later one replaces it in place)
        Object.defineProperty(o, k, { value: value(), enumerable: true, writable: true, configurable: true });
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i++] === "}") return o;
        fail();
      }
    }
    if (c === "[") {
      i++;
      const a = [];
      ws();
      if (text[i] === "]") { i++; return a; }
      for (;;) {
        a.push(value());
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i++] === "]") return a;
        fail();
      }
    }
    if (c === '"') return string();
    if (text.startsWith("true", i)) { i += 4; return true; }
    if (text.startsWith("false", i)) { i += 5; return false; }
    if (text.startsWith("null", i)) { i += 4; return null; }
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i, i + 64));
    if (!m) fail();
    i += m[0].length;
    return new Num(m[0]);
  };
  const string = () => {
    const start = i;
    i++;
    for (;;) {
      const c = text[i];
      if (c === undefined) fail();
      if (c === "\\") { i += 2; continue; }
      if (c === '"') { i++; return JSON.parse(text.slice(start, i)); }
      i++;
    }
  };
  const v = value();
  ws();
  if (i !== text.length) fail();
  return v;
}

export function stringify(v) {
  if (v instanceof Num) return v.raw;
  if (Array.isArray(v)) return "[" + v.map(stringify).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.entries(v).map(([k, x]) => JSON.stringify(k) + ":" + stringify(x)).join(",") + "}";
  if (typeof v === "number") return String(v);
  return JSON.stringify(v);
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Num);
const mapJson = (v, f) => {
  if (Array.isArray(v)) return v.map(f);
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, f(x, k)]));
  return v;
};

// ---------------------------------------------------------------- rule 2: tokens

export const SECRET_KEYS = ["access", "refresh", "accesstoken", "refreshtoken", "idtoken", "id_token", "token", "secret", "password", "code_verifier"];

export function scrub(v) {
  if (Array.isArray(v)) return v.map(scrub);
  if (isObj(v)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === "string" && SECRET_KEYS.includes(k.toLowerCase()) ? "-" : scrub(x)]));
  }
  return v;
}

function startKept(ev) {
  if (!isObj(ev) || !isObj(ev.env)) return ev;
  const env = { ...ev.env };
  if (Object.hasOwn(env, "MBUI_CORE_ACCOUNT")) {
    const a = env.MBUI_CORE_ACCOUNT;
    let kept = "-";
    if (typeof a === "string") {
      try { kept = stringify(scrub(parse(a))); } catch { kept = "-"; }
    }
    env.MBUI_CORE_ACCOUNT = kept;
  }
  if (Object.hasOwn(env, "MBUI_AUTH_COMPLETE")) env.MBUI_AUTH_COMPLETE = "-";
  return { ...ev, env };
}

// ---------------------------------------------------------------- rule 6: a site's request

// A credential's name: a header's (Authorization, Cookie, Set-Cookie, a name saying token, key, secret, auth, session,
// password, sig), a query's or a body's field
export function secretName(name) {
  const n = String(name).toLowerCase();
  return n === "cookie" || n === "set-cookie" || ["auth", "token", "key", "secret", "session", "password", "sig"].some((w) => n.includes(w));
}

export function queryKept(path) {
  const q = path.indexOf("?");
  if (q < 0) return path;
  const fields = path.slice(q + 1).split("&").map((f) => {
    const e = f.indexOf("=");
    return e >= 0 && secretName(f.slice(0, e)) ? f.slice(0, e) + "=-" : f;
  });
  return path.slice(0, q) + "?" + fields.join("&");
}

function jsonKept(j) {
  if (Array.isArray(j)) return j.map(jsonKept);
  if (isObj(j)) return Object.fromEntries(Object.entries(j).map(([k, x]) => [k, secretName(k) ? "-" : jsonKept(x)]));
  return j;
}

// A site's request body as invar keeps the site's own: bytes as latin-1 characters.
export function bodyKept(bytes) {
  const s = Buffer.from(bytes).toString("latin1");
  let j;
  try { j = parse(s); } catch { j = undefined; }
  if (isObj(j)) {
    const out = stringify(jsonKept(j));
    if (out === stringify(j)) return bytes;
    // (a body with characters past latin-1: not written back, all of it "-")
    if ([...out].some((c) => c.codePointAt(0) > 0xff)) return Buffer.from("-");
    return Buffer.from(out, "latin1");
  }
  if (s.includes("=") && !s.includes(" ") && !s.includes("\n")) {
    const k = queryKept("?" + s).slice(1);
    return k === s ? bytes : Buffer.from(k, "latin1");
  }
  return secretName(s) ? Buffer.from("-") : bytes;
}

export function previewKept(ev) {
  const out = ev.out;
  if (!isObj(out) || out.call !== "station.preview" || !isObj(out.params)) return ev;
  const p = { ...out.params };
  if (Array.isArray(p.headers)) {
    p.headers = p.headers.map((h) => (Array.isArray(h) && h.length === 2 && secretName(typeof h[0] === "string" ? h[0] : stringify(h[0])) ? [h[0], "-"] : h));
  }
  if (typeof p.path === "string") p.path = queryKept(p.path);
  const kept = { ...ev, out: { ...out, params: p } };
  if (typeof ev.b === "string") kept.b = Buffer.from(bodyKept(Buffer.from(ev.b, "hex"))).toString("hex");
  return kept;
}

// ---------------------------------------------------------------- rule 5: this machine's paths

export function realPath(path = "") {
  if (!path) return "";
  // (dot segments kept until after realpath: a symlink followed by .. is resolved by the filesystem, not lexically)
  let current = isAbsolute(path) ? path : `${process.cwd()}/${path}`;
  const missing = [];
  for (;;) {
    try { return join(realpathSync(current), ...missing.reverse()); } catch { /* not there yet */ }
    const parent = dirname(current);
    if (parent === current) return "";
    missing.push(basename(current));
    current = parent;
  }
}

// Every spelling of a path reached by following the symlinks along it (/var and /private/var on macOS), its real one
// too. Refuses a path whose dot segments cross a symlink (lexical and real resolution then name different files).
export function pathAliases(path = "") {
  if (!path) return [];
  const original = isAbsolute(path) ? path : `${process.cwd()}/${path}`;
  const normalized = resolve(original);
  if (original !== normalized && realPath(original) !== realPath(normalized)) throw new Error("ambiguous path containing dot segments");
  const pending = [original, normalized];
  const seen = new Set();
  while (pending.length) {
    const candidate = pending.shift();
    if (seen.has(candidate)) continue;
    if (seen.size >= 128) throw new Error("too many symlink path aliases");
    seen.add(candidate);
    const parts = candidate.split("/").filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const prefix = "/" + parts.slice(0, i + 1).join("/");
      let target;
      try {
        if (!lstatSync(prefix).isSymbolicLink()) continue;
        target = readlinkSync(prefix);
      } catch { continue; }
      pending.push(resolve(dirname(prefix), target, ...parts.slice(i + 1)));
    }
  }
  const real = realPath(original);
  if (real) seen.add(real);
  return [...seen].filter((p) => p.length > 1);
}

// What each of this machine's paths is put as, longest first. `checkout`: the repository's root; `work`: E2E_WORK;
// `station`: E2E_STATION; `home`: HOME.
export function pathMappings({ checkout = "", work = "", station = "", home = "" }) {
  const out = [];
  const add = (paths, to) => { for (const p of paths) out.push([p, to]); };
  const stations = pathAliases(station);
  const works = pathAliases(work);
  const checkouts = pathAliases(checkout);
  const homes = pathAliases(home);
  add(stations, "/test-station");
  add(checkouts, "/test-worktree");
  add(works, "/test-e2e");
  // (the checkout's parent, a session's private directory, when it is under home and not work itself: a tool beside
  // the checkout; never home itself or a shared /tmp)
  for (const c of checkouts) {
    const parent = dirname(c);
    if (homes.some((h) => parent.startsWith(h + "/")) && !works.includes(parent)) out.push([parent, "/test-workspace"]);
  }
  add(homes, "/test-home");
  // (a station's directory under any spelling first, then the broader ones)
  const isStation = ([, to]) => to === "/test-station";
  const byLength = (a, b) => b[0].length - a[0].length;
  return [...out.filter(isStation).sort(byLength), ...out.filter((m) => !isStation(m)).sort(byLength)];
}

export function pathsKept(v, mappings) {
  if (typeof v === "string") {
    let s = v;
    for (const [from, to] of mappings) s = s.split(from).join(to);
    return s;
  }
  return mapJson(v, (x) => pathsKept(x, mappings));
}

// A host text answer with its paths put as the rest; one whose words held a path left out (None): a shape's offsets
// and glyph keys describe the words as they were, so the fake host shapes the shortened ones anew.
export function textKept(rec, mappings) {
  const clean = pathsKept(rec, mappings);
  if ((Object.hasOwn(rec, "s") || Object.hasOwn(rec, "k")) && stringify(clean) !== stringify(rec)) return null;
  return clean;
}

// ---------------------------------------------------------------- make

export const MAX_BYTES = 16384;

// A run's log made a trace's lines. `log`: the log's text; `logPath`: its path (rule 4).
export function makeLines(log, { mappings = [], logPath = "", maxBytes = MAX_BYTES, recorded = null } = {}) {
  const lines = [];
  const texts = [];
  for (const line of log.split("\n")) {
    const t = line.indexOf("TEXTREC ");
    if (t >= 0) {
      let rec;
      try { rec = parse(line.slice(t + 8)); } catch { continue; }
      const kept = textKept(rec, mappings);
      if (kept !== null) texts.push(stringify({ textrec: kept }));
      continue;
    }
    const c = line.indexOf("CORETRACE ");
    if (c < 0) continue;
    let ev;
    try { ev = parse(line.slice(c + 10)); } catch { throw new Error(`a CORETRACE line that is not JSON: ${line.slice(0, 200)}`); }
    ev = startKept(previewKept(scrub(ev)));
    if (logPath && typeof ev.step === "string" && ev.step.includes(logPath)) ev = { ...ev, step: ev.step.split(logPath).join("{LOG}") };
    // (a frame the host kept, whole: what the app uploads of it is compared with it)
    if (!Object.hasOwn(ev, "still") && typeof ev.b === "string" && ev.b.length > maxBytes * 2) {
      const { b, ...rest } = ev;
      ev = { ...rest, bn: new Num(String(b.length / 2)) };
    }
    lines.push(stringify(pathsKept(ev, mappings)));
  }
  // (where it was recorded, first: the host, how loaded the machine was, the window as the app last had it; a replay
  // reads none of it, a person looking at one that is not steady reads it first)
  if (recorded) {
    const last = [...lines].reverse().map((l) => parse(l)).find((ev) => isObj(ev.settings));
    const s = last ? last.settings : {};
    lines.unshift(stringify({ recorded: { ...recorded, window: isObj(s) ? { w: s.w ?? null, h: s.h ?? null, scale: s.scale ?? null, inset: s.inset ?? null } : null } }));
  }
  return [...lines, ...texts];
}

// ---------------------------------------------------------------- the privacy check

// Whether a trace's text still holds anything of this machine: one of its paths (raw, or under /test-home after home
// was put so), its name, a private term, or a local station.
export function holdsLocal(text, { mappings = [], hostname = "", privateTerms = [] } = {}) {
  const needles = new Set();
  const homes = mappings.filter(([, to]) => to === "/test-home").map(([p]) => p);
  for (const [p, to] of mappings) {
    needles.add(p);
    if (to !== "/test-home") for (const h of homes) if (p.startsWith(h + "/")) needles.add("/test-home" + p.slice(h.length));
  }
  if (hostname) needles.add(hostname);
  const list = [...needles].filter((n) => n.length > 1);
  const terms = privateTerms.map((x) => x.trim().toLowerCase()).filter(Boolean);
  const has = (s) => list.some((n) => s.includes(n)) || terms.some((x) => s.toLowerCase().includes(x));
  const visit = (v, key = "") => {
    if (typeof v === "string") {
      if (has(v)) return true;
      if (key === "b" && v.length % 2 === 0 && /^[0-9a-f]+$/i.test(v)) {
        const bytes = Buffer.from(v, "hex");
        return list.some((n) => bytes.includes(Buffer.from(n))) || has(bytes.toString("utf8"));
      }
      return false;
    }
    if (Array.isArray(v)) return v.some((x) => visit(x));
    if (isObj(v)) {
      if (key === "host" && Object.hasOwn(v, "localStation") && v.localStation !== null) return true;
      return Object.entries(v).some(([k, x]) => has(k) || visit(x, k));
    }
    return false;
  };
  let sawHost = false;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const v = parse(line);
    if (isObj(v) && isObj(v.host)) sawHost = true;
    if (visit(v)) return true;
  }
  // (the app says which station this machine is as it starts: a trace without it was not made by a run that said none)
  return !sawHost;
}

// ---------------------------------------------------------------- diff, same

const CHANGING_KEYS = ["id", "ts", "at", "createdAt", "updatedAt", "startedAt", "endedAt", "w", "time", "now", "nonce", "clientKey", "key", "session", "thread", "station"];
const CALM_SUBS = [
  // a run's own: its mark, the workspace's and stations' ids (a fresh local still.fail makes new ones), ports
  [/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, "<ws>"],
  [/\b[0-9a-f]{64}\b/g, "<st>"],
  [/(ember|chat)(%3A|:)c-[0-9a-f]{10}/g, "<session>"],
  [/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>"],
  [/message=\d+/g, "message=<n>"],
];

export function calmStr(s) {
  let v = s;
  for (const [re, to] of CALM_SUBS) v = v.replace(re, to);
  return /^\d{6}$/.test(v) ? "…" : v;
}

export function calm(v) {
  if (Array.isArray(v)) return v.map(calm);
  if (v instanceof Num) return v.raw;
  if (isObj(v)) {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [calmStr(k), CHANGING_KEYS.includes(k) ? "…" : calm(v[k])]));
  }
  if (typeof v === "string") return calmStr(v);
  return v;
}

const truthy = (v) => !(v === undefined || v === null || v === false || v === "" || (Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length) || (v instanceof Num && !/[1-9]/.test(v.raw)));

const sortedJson = (v) => {
  if (Array.isArray(v)) return "[" + v.map(sortedJson).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + sortedJson(v[k])).join(",") + "}";
  return JSON.stringify(v);
};

// A message out, by what the app asked: its kind and params, calm.
export function askOf(m) {
  if (!isObj(m)) m = {};
  let name, detail;
  if (Object.hasOwn(m, "call")) {
    name = "call " + (typeof m.call === "string" ? m.call : stringify(m.call));
    detail = calm(m.params ?? null);
  } else if (Object.hasOwn(m, "subscribe")) {
    const sub = m.subscribe;
    const topic = isObj(sub) && typeof sub.topic === "string" ? sub.topic : "?";
    const rest = isObj(sub) ? Object.fromEntries(Object.entries(sub).filter(([k]) => k !== "topic")) : sub;
    name = "subscribe " + topic;
    detail = calm(rest);
  } else if (truthy(m.unsubscribe)) name = "unsubscribe";
  else if (truthy(m.cancel)) name = "cancel";
  else { name = "other"; detail = calm(m); }
  return detail === undefined || detail === null || (isObj(detail) && !Object.keys(detail).length) ? name : name + " " + sortedJson(detail);
}

function traceEvents(text) {
  return text.split("\n").filter((l) => l.trim()).map((l) => parse(l));
}

export function asks(text) {
  const out = new Map();
  let nIn = 0;
  for (const ev of traceEvents(text)) {
    if (Object.hasOwn(ev, "in")) { nIn++; continue; }
    if (!Object.hasOwn(ev, "out")) continue;
    const k = askOf(ev.out);
    out.set(k, (out.get(k) ?? 0) + 1);
  }
  return { asks: out, nIn };
}

export function diffLines(oldText, newText) {
  const a = asks(oldText), b = asks(newText);
  const sum = (m) => [...m.values()].reduce((x, y) => x + y, 0);
  const said = [`asks ${sum(a.asks)} → ${sum(b.asks)}, messages in ${a.nIn} → ${b.nIn}`];
  const apart = (x, y) => [...x.asks].map(([k, v]) => [k, v - (y.asks.get(k) ?? 0)]).filter(([, d]) => d > 0).sort((p, q) => (p[0] < q[0] ? -1 : p[0] > q[0] ? 1 : p[1] - q[1]));
  const more = apart(b, a), fewer = apart(a, b);
  for (const [k, d] of more) said.push(`  + ${d}× ${[...k].slice(0, 200).join("")}`);
  for (const [k, d] of fewer) said.push(`  - ${d}× ${[...k].slice(0, 200).join("")}`);
  if (!more.length && !fewer.length) said.push("  the same asks");
  return said;
}

// The run a trace is, with what differs by nature put as "…": each ask out and each message in, in order (a message in
// by its kind: a value, a delta, an answer, by the id it answers, calm).
export function runOf(text) {
  const out = [];
  for (const ev of traceEvents(text)) {
    if (Object.hasOwn(ev, "out")) out.push("out " + askOf(ev.out));
    else if (Object.hasOwn(ev, "in")) out.push("in " + sortedJson(calm(ev.in)));
  }
  return out;
}

export function sameRun(aText, bText) {
  const a = runOf(aText), b = runOf(bText);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return { same: false, at: i, a: a[i] ?? "<end>", b: b[i] ?? "<end>" };
  }
  return { same: true, n: a.length };
}

// ---------------------------------------------------------------- mark, maxbytes

export function markOf(words, trace) {
  const counts = new Map();
  for (const m of trace.matchAll(/(?<!\d)(\d{6})(?!\d)/g)) if (words.includes(m[1])) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  let best = "", most = 0;
  for (const [k, v] of counts) if (v > most) { best = k; most = v; }
  return best;
}

export function maxBytesOf(texts) {
  let most = MAX_BYTES;
  for (const text of texts) for (const ev of traceEvents(text)) if (typeof ev.b === "string") most = Math.max(most, ev.b.length / 2);
  return most;
}

// ---------------------------------------------------------------- the files the runs attach

// The photo's bytes as e2e_files.pion holds them (its `#|` hex lines in e2e_photo), and e2e-data.bin by its rule.
export function e2eFiles(source) {
  const at = source.indexOf("pub fn e2e_photo()");
  if (at < 0) throw new Error("no e2e_photo in e2e_files.pion");
  const body = source.slice(at, source.indexOf("\n}", at));
  const hex = [...body.matchAll(/#\|([0-9a-f]+)/g)].map((m) => m[1]).join("");
  const data = Buffer.alloc(9437184);
  for (let i = 0; i < data.length; i++) data[i] = (i ^ (i >> 8) ^ (i >> 16)) & 255;
  return { "e2e-photo.jpg": Buffer.from(hex, "hex"), "e2e-data.bin": data };
}

// ---------------------------------------------------------------- the command

const here = dirname(fileURLToPath(import.meta.url));
const app = resolve(here, "..");
const checkout = resolve(app, "../..");

function machineMappings() {
  const work = process.env.E2E_WORK, station = process.env.E2E_STATION;
  for (const p of [work, station]) {
    if (!p || !isAbsolute(p) || resolve(p) === "/" || realPath(p) === "/") throw new Error("set E2E_WORK and E2E_STATION to the recorded run's absolute paths");
  }
  return pathMappings({ checkout, work, station, home: process.env.HOME ?? "" });
}

// The frames of a run's log (its host's lines) whose present held it over `ms` milliseconds: `HANG trigger=stall`,
// put to the present (`by: present`), as Xvfb's llvmpipe draws a frame on the CPU now and then for a second or two. A
// take with one keeps that stall in its timeline (a slide's end after the run's next step), which no device has and a
// replay's strict pass refuses. Each as {page, phase, ms}.
export function presentStalls(log, ms) {
  const out = [];
  for (const line of log.split("\n")) {
    const at = line.indexOf("HANG trigger=stall ");
    if (at < 0) continue;
    const rest = line.slice(at);
    const byAt = rest.indexOf(" by: ");
    if (byAt < 0) continue;
    const field = (k) => (rest.slice(0, byAt).match(new RegExp(`(?:^| )${k}=([^ ]+)`)) ?? [])[1] ?? "";
    let maxPresent = -1;
    for (const seg of rest.slice(byAt + 5).split(" | ")) {
      const m = seg.trim().match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s+([0-9]+(?:\.[0-9]+)?)ms(?:\s|$|\()/);
      if (m && m[1] === "present") {
        const dur = Number.parseFloat(m[2]);
        if (dur > maxPresent) maxPresent = dur;
      }
    }
    if (maxPresent > ms) out.push({ page: field("page"), phase: field("phase"), ms: maxPresent });
  }
  return out;
}

// This machine's name, for the privacy check: none when it is a word still.fail's own text says (a machine named
// `station` would be found in every trace), as a whole word in client/i18n/catalog.
export function machineName(name, catalogTexts) {
  if (!name) return "";
  const word = new RegExp(`(^|[^A-Za-z0-9_-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9_-])`, "i");
  return catalogTexts.some((t) => word.test(t)) ? "" : name;
}

function hostName() {
  const dir = join(checkout, "client/i18n/catalog");
  const texts = [];
  for (const lang of readdirSync(dir)) {
    const sub = join(dir, lang);
    try { for (const f of readdirSync(sub)) if (f.endsWith(".json")) texts.push(readFileSync(join(sub, f), "utf8")); } catch { /* a file, not a language */ }
  }
  const name = osHostname().split(".")[0];
  const kept = machineName(name, texts);
  if (!kept) process.stderr.write(`trace: this machine's name (${name}) is a word of still.fail's own: not looked for\n`);
  return kept;
}

function privateTerms() {
  const f = process.env.E2E_PRIVATE_TERMS_FILE;
  return f ? readFileSync(f, "utf8").split(/\r?\n/) : [];
}

function main(argv) {
  const [cmd, ...args] = argv;
  const die = (s) => { process.stderr.write(`trace: ${s}\n`); process.exit(1); };
  switch (cmd) {
    case "make": {
      const [log, name] = args;
      if (!log || !name || /[/\\\n\r]/.test(name)) die("trace.mjs make LOG NAME");
      const mappings = machineMappings();
      const maxBytes = process.env.MAX_BYTES ? Number.parseInt(process.env.MAX_BYTES, 10) : MAX_BYTES;
      // (RERECORD_RECORDED: what rerecord.sh says of where it records, JSON)
      const recorded = process.env.RERECORD_RECORDED ? JSON.parse(process.env.RERECORD_RECORDED) : null;
      const lines = makeLines(readFileSync(log, "utf8"), { mappings, logPath: resolve(log), maxBytes, recorded });
      if (!lines.length) die(`no CORETRACE lines in ${log} (was the run's app given MBUI_CORE_TRACE=1?)`);
      const text = lines.join("\n") + "\n";
      if (holdsLocal(text, { mappings, hostname: hostName(), privateTerms: privateTerms() })) die(`${name}: the recording holds this machine's paths, name or station: not written`);
      const dest = join(app, "e2e/traces", `${name}.trace`);
      const stage = mkdtempSync(join(dirname(dest), ".trace-"));
      try {
        writeFileSync(join(stage, "t"), text);
        renameSync(join(stage, "t"), dest);
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
      console.log(`${lines.length} lines: e2e/traces/${name}.trace`);
      break;
    }
    case "private": {
      if (args.length !== 1) die("trace.mjs private TRACE");
      if (holdsLocal(readFileSync(args[0], "utf8"), { mappings: machineMappings(), hostname: hostName(), privateTerms: privateTerms() })) process.exit(1);
      break;
    }
    case "files": {
      if (args.length !== 1) die("trace.mjs files DIR");
      const files = e2eFiles(readFileSync(join(app, "packages/sfreplay/src/e2e_files.pion"), "utf8"));
      for (const [name, bytes] of Object.entries(files)) writeFileSync(join(args[0], name), bytes);
      break;
    }
    case "diff":
      if (args.length !== 2) die("trace.mjs diff OLD NEW");
      for (const l of diffLines(readFileSync(args[0], "utf8"), readFileSync(args[1], "utf8"))) console.log(l);
      break;
    case "same": {
      if (args.length !== 2) die("trace.mjs same A B");
      const r = sameRun(readFileSync(args[0], "utf8"), readFileSync(args[1], "utf8"));
      if (r.same) console.log(`the same run: ${r.n} messages`);
      else { console.log(`apart at message ${r.at}:\n  ${r.a.slice(0, 300)}\n  ${r.b.slice(0, 300)}`); process.exit(1); }
      break;
    }
    case "mark":
      if (args.length !== 2) die("trace.mjs mark TEST TRACE");
      console.log(markOf(readFileSync(args[0], "utf8"), readFileSync(args[1], "utf8")));
      break;
    case "stalls": {
      if (args.length !== 2 || !(Number.parseFloat(args[1]) > 0)) die("trace.mjs stalls LOG MS");
      const found = presentStalls(readFileSync(args[0], "utf8"), Number.parseFloat(args[1]));
      for (const s of found) console.log(`a frame's present held the app ${s.ms} ms (page ${s.page}, ${s.phase})`);
      if (found.length) process.exit(1);
      break;
    }
    case "maxbytes":
      console.log(maxBytesOf(args.map((p) => readFileSync(p, "utf8"))));
      break;
    default:
      die("trace.mjs make LOG NAME | private TRACE | files DIR | diff OLD NEW | same A B | mark TEST TRACE | maxbytes TRACE… | stalls LOG MS");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`trace: ${e.message}\n`);
    process.exit(1);
  }
}
