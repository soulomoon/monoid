// The comparer of rows-parity.test.ts: two stations' `stillfail.db`, Node's the judge, table by table and column by
// column, after what is random or the machine's is put in its place: an id by the column it first came in and its order
// there, a time by the event it came during, a path or an address by what it is. Nullness and which event a time falls
// in are kept, so a real difference is never hidden. Kept apart from the stations (no process here), so its own tests
// hold it to finding what differs and nothing else.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Table = { cols: string[]; pk: string[]; rows: Record<string, unknown>[] };
export type Dump = Record<string, Table>;

/// Every table of a database (SQLite's own and full-text search's shadow tables aside), its rows in rowid order.
export function dump(path: string): Dump {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  try {
    const out: Dump = {};
    const all = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string; sql: string | null }[];
    const shadows = new Set<string>();
    for (const t of all.filter((t) => /^CREATE VIRTUAL TABLE/i.test(t.sql ?? ""))) {
      for (const s of ["_data", "_idx", "_content", "_docsize", "_config"]) shadows.add(t.name + s);
    }
    for (const { name, sql } of all) {
      if (shadows.has(name) || /^CREATE VIRTUAL TABLE/i.test(sql ?? "")) continue;
      const q = `"${name.replaceAll('"', '""')}"`;
      const info = db.prepare(`PRAGMA table_info(${q})`).all() as { name: string; pk: number }[];
      const cols = info.map((c) => c.name);
      const pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
      let rows: Record<string, unknown>[];
      try {
        rows = db.prepare(`SELECT * FROM ${q} ORDER BY rowid`).all() as Record<string, unknown>[];
      } catch {
        rows = db.prepare(`SELECT * FROM ${q}`).all() as Record<string, unknown>[];
      }
      out[name] = { cols, pk, rows };
    }
    return out;
  } finally {
    db.close();
  }
}

/// What a run's values are made of that is its own: the directories its station ran in (each said as its name), the
/// addresses the test gave it (`host:port`, each said as its name: its control plane, its Slack, its mesh), and when each
/// event began on it (ms since the epoch, in order): a time is said as the event it came during. An address the run did
/// not give is said as it is.
export type Run = { dirs: [string, string][]; addrs?: [string, string][]; ids?: [string, string][]; marks: [string, number][] };

/// Columns no two runs can agree on (a machine's sample, how long something took, bytes of a transcript), each with why:
/// compared by whether they are null alone. Never a whole table.
export const UNCOMPARABLE: Record<string, string> = {
  "jobs.pgid": "a process group's id is the machine's",
  "jobs.pid": "a process's id is the machine's",
  "host_15m.cpu_up_ms": "the machine's CPU, sampled",
  "host_15m.cpu_core_ms": "the machine's CPU, sampled",
  "host_15m.cpu_peak_milli": "the machine's CPU, sampled",
  "host_15m.mem_up_ms": "the machine's memory, sampled",
  "host_15m.mem_kib_ms": "the machine's memory, sampled",
  "host_15m.mem_peak_kib": "the machine's memory, sampled",
  "session_work.ms": "how long the work took",
  "usage_files.counter_anchor": "the hex of the transcript's bytes the counter read up to: its random ids and times",
  "mesh_announcements.signature": "a signature over the machine's addresses",
  "mesh_announcements.body": "the station's own keys and its signature, as bytes",
  "host_15m.cpu_last_at": "when the machine was last sampled",
  "host_15m.mem_last_at": "when the machine was last sampled",
  "host_15m.mem_total_kib": "the machine's memory, sampled",
  "usage_span.first_at": "when the usage counter, a background step, first read a call",
};

/// The table a difference is of.
export const tableOf = (key: string) => key.split(/[.: ]/)[0]!;

/// Columns whose every value is random however it is spelled (a bearer token of either engine's alphabet).
export const RANDOM: Set<string> = new Set(["sessions.token", "jobs.token"]);

const ID_RES: (RegExp | [RegExp, string])[] = [
  /\bc-[0-9a-f]{5,10}\b/g, // a chat's id (lifecycle.ts newChatKey, chats.pion new_chat)
  /\b[A-Za-z0-9_-]{2,}:s-[0-9a-f]{4,}\b/g, // a single-session connect's session
  // (a message's ts as a platform's stand-in gives it, slack-fake.ts: one count for every post, named as one kind
  // wherever it comes first, a row's or a call's)
  [/\b8\d{6}\.000100\b/g, "slack.ts"],
];
// UUIDs and long hex strings are only replaced when already registered in `Namer.ids` (from DB PK/known ID columns or
// `Run.ids`), so user-supplied UUIDs and hex digests in message bodies are never erased.
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const UUID_WHOLE_RE = /^(?:(?:node|pion)-)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const KNOWN_UUID_COLS: Set<string> = new Set(["sessions.runtime_session_id", "sessions.conv"]);
const HEX_RE = /\b[0-9a-f]{24,128}\b/g;
const HEX_WHOLE_RE = /^[0-9a-f]{24,128}$/;
const TS_RE = /\b1[5-9]\d{8}\.\d{3,6}\b/g; // a message's ts (seconds since the epoch, a sequence)
// ISO timestamps are only normalized in explicit timestamp metadata fields (whole values) or station-generated
// envelope/JSON metadata positions within the run window, never in user-authored text columns/fields.
const ISO_SRC = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z";
const ISO_WHOLE_RE = new RegExp(`^${ISO_SRC}$`);
const ISO_TIME_WHERE_RE = /(?:^|[._])(?:at|ts|time|date|created_at|updated_at|started_at|ended_at|checked_at|sent_at|recorded_at|last_active_at|shown_at|hidden_at|read_at|closed_at|createdAt|updatedAt|startedAt|endedAt|sentAt|recordedAt|lastActiveAt|lastCallAt|shownAt|hiddenAt|readAt|closedAt)$/i;
const TEXT_BODY_WHERE_RE = /(?:^|\.)(?:text|firstText|body|content)$/;
const ISO_DELIVERED_RE = new RegExp(`(\\[Delivered at )(${ISO_SRC})( \\(UTC\\)\\])`, "g");
const ISO_ATTR_RE = new RegExp(`(\\b(?:sent_at|recorded_at)=")(${ISO_SRC})(")`, "g");
const ISO_JSON_RE = new RegExp(`("(?:sent_at|recorded_at|at|created_at|updated_at|started_at|ended_at|checked_at)"\\s*:\\s*")(${ISO_SRC})(")`, "g");
const isPersonAuthor = (v: unknown) => v === "person" || v === "user";
// (the fake Claude Code's message ids carry which station ran it: cross-engine-harness.ts `FAKE_STATION`)
const FAKE_RE = /\b(?:node|pion)-(?=[0-9a-f]{8}-)/g;

/// The event a time came during (`<t:@app-chat>`), or `<t:before>` before the first.
export function during(ms: number, marks: [string, number][]): string {
  let at = "before";
  for (const [label, from] of marks) if (ms >= from) at = `@${label}`;
  return `<t:${at}>`;
}

const isEpochMs = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v > 1.5e12 && v < 2.5e12;
const isEpochS = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v > 1.5e9 && v < 2.5e9;

/// What a run's values are said as, once its own are put in their place: an id by the column (or the call, the prompt)
/// it first comes in and its order there (`<sessions.token#1>`), the same id the same name wherever it comes after; a
/// time by the event it came during; a directory, an address by what it is. One for a station's database and then its
/// other outputs, so an id a prompt or a call to Slack carries is named as its row is.
export class Namer {
  private ids = new Map<string, string>();
  private counts = new Map<string, number>();
  private run: Run;
  constructor(run: Run) {
    this.run = run;
    for (const [raw, name] of run.ids ?? []) if (raw !== "") this.ids.set(raw, name);
  }

  private inWindow(ms: number): boolean {
    if (!Number.isFinite(ms) || this.run.marks.length === 0) return false;
    let lo = Infinity;
    let hi = -Infinity;
    for (const [, t] of this.run.marks) {
      if (t < lo) lo = t;
      if (t > hi) hi = t;
    }
    return ms >= lo - 60_000 && ms <= hi + 60_000;
  }

  id(raw: string, where: string): string {
    let n = this.ids.get(raw);
    if (n === undefined) {
      const c = (this.counts.get(where) ?? 0) + 1;
      this.counts.set(where, c);
      n = `<${where}#${c}>`;
      this.ids.set(raw, n);
    }
    return n;
  }

  time(ms: number): string {
    return during(ms, this.run.marks);
  }

  text(s: string, where: string): string {
    let t = s;
    for (const [dir, name] of this.run.dirs) {
      if (dir === "") continue;
      t = t.split(dir).join(name);
      // (a directory as Claude Code names its project: every other character a dash)
      t = t.split(dir.replace(/[^A-Za-z0-9]/g, "-")).join(`${name.slice(0, -1)}->`);
    }
    const normIso = (iso: string) => {
      const ms = Date.parse(iso);
      return this.inWindow(ms) ? this.time(ms) : iso;
    };
    if (ISO_TIME_WHERE_RE.test(where) && ISO_WHOLE_RE.test(t)) {
      t = normIso(t);
    } else {
      if (where.startsWith("prompt.")) {
        t = t.replace(ISO_DELIVERED_RE, (_, pre, iso, post) => `${pre}${normIso(iso)}${post}`);
        t = t.replace(ISO_ATTR_RE, (_, pre, iso, post) => `${pre}${normIso(iso)}${post}`);
      }
      if ((t.startsWith("{") || t.startsWith("[")) && !TEXT_BODY_WHERE_RE.test(where)) {
        t = t.replace(ISO_JSON_RE, (_, pre, iso, post) => `${pre}${normIso(iso)}${post}`);
      }
    }
    t = t.replace(TS_RE, (m) => {
      const ms = Math.floor(Number(m) * 1000);
      return this.inWindow(ms) ? `<ts${this.time(ms).slice(2, -1)}>` : m;
    });
    for (const [addr, name] of this.run.addrs ?? []) if (addr !== "") t = t.split(addr).join(name);
    t = t.replace(FAKE_RE, "<fake>-");
    for (const e of ID_RES) {
      const [re, kind] = Array.isArray(e) ? e : [e, where];
      t = t.replace(re, (m) => this.id(m, kind));
    }
    t = t.replace(UUID_RE, (m) => this.ids.get(m) ?? this.ids.get(m.toLowerCase()) ?? m);
    t = t.replace(HEX_RE, (m) => this.ids.get(m) ?? m);
    return t;
  }
}

/// A dump with what is the run's own put in its place (`namer`'s). An id is named by the column it first comes in and
/// its order there, table by table in name order and row by row: the same id is the same name in every table, so a
/// row's links are compared too, and one more row in a table moves no other table's names.
export function normalize(d: Dump, run: Run, namer: Namer = new Namer(run)): Dump {
  const out: Dump = {};
  // (the tables a session's ids are first made in, first: each id named where it is made, whatever else is missing)
  const first = ["sessions", "threads", "turns", "runtime_sessions", "entries"].filter((n) => n in d);
  const ordered = [...first, ...Object.keys(d).sort().filter((n) => !first.includes(n))];
  // Register random columns, hex primary keys, and station/runtime UUID columns first so text/call/prompt normalization
  // replaces only run-generated ids and never erases unknown UUIDs or hex digests in user text.
  for (const name of ordered) {
    const t = d[name]!;
    for (const r of t.rows) {
      for (const c of t.cols) {
        const v = r[c];
        if (typeof v !== "string") continue;
        const where = `${name}.${c}`;
        if (RANDOM.has(where) || (t.pk.includes(c) && HEX_WHOLE_RE.test(v))) {
          namer.id(v, where);
        } else if (t.pk.includes(c) || KNOWN_UUID_COLS.has(where)) {
          const m = UUID_WHOLE_RE.exec(v);
          if (m) namer.id(m[1]!, where);
        }
      }
    }
  }
  for (const name of ordered) {
    const t = d[name]!;
    out[name] = {
      cols: t.cols,
      pk: t.pk,
      rows: t.rows.map((r) => {
        const o: Record<string, unknown> = {};
        for (const c of t.cols) {
          const v = r[c];
          const where = `${name}.${c}`;
          if (UNCOMPARABLE[where] !== undefined) o[c] = v === null || v === undefined ? null : "<set>";
          else if (RANDOM.has(where) && typeof v === "string") o[c] = namer.id(v, where);
          // Compare person-authored message bodies verbatim instead of passing them through station normalizers.
          else if (name === "entries" && c === "text" && typeof v === "string" && isPersonAuthor(r.author_kind)) o[c] = v;
          else if (typeof v === "string") o[c] = namer.text(v, where);
          else if (isEpochMs(v)) o[c] = namer.time(v as number);
          else if (isEpochS(v) && /(_at|at|time|ts)$/i.test(c)) o[c] = namer.time((v as number) * 1000);
          else if (typeof v === "bigint") o[c] = String(v);
          else if (v instanceof Uint8Array) o[c] = `<blob ${v.length}>`;
          else o[c] = v ?? null;
        }
        return o;
      }),
    };
  }
  return out;
}

/// One difference: where, and what each engine wrote (`key`: what the kept list names it by).
export type Diff = { key: string; node: string; pion: string };

/// Columns naming whose row it is (a session's, a thread's): rows differing in one are never paired.
const LINKS = /^(session|session_key|thread|key|home|path)$/;

/// Which of the test's chats a row is of (`chats`: each chat's session key as normalized, its name), by the session or
/// thread it names (a thread by the session that first joined it, `thread_sessions`): none for a row of no chat of the
/// test's.
function chatOf(d: Dump, chats: Map<string, string>): (table: string, row: Record<string, unknown>) => string | undefined {
  const threads = new Map<string, string>();
  for (const r of d.thread_sessions?.rows ?? []) {
    const t = JSON.stringify(r.thread);
    if (!threads.has(t) && typeof r.session === "string") threads.set(t, r.session);
  }
  return (table, row) => {
    for (const c of ["session_key", "session", ...(table === "sessions" ? ["key"] : [])]) {
      const v = row[c];
      if (typeof v === "string" && chats.has(v)) return chats.get(v);
    }
    for (const c of ["thread", ...(table === "threads" ? ["id"] : [])]) {
      const s = row[c] === undefined || row[c] === null ? undefined : threads.get(JSON.stringify(row[c]));
      if (s !== undefined && chats.has(s)) return chats.get(s);
    }
    return undefined;
  };
}

/// What compare is told beside the two dumps: the ids' map (one for a station's database and its other outputs), and
/// each station's chats of the test by their session keys as normalized.
export type Over = { ids?: Ids; chats?: { node: Map<string, string>; pion: Map<string, string> } };

/// The tables ids are made in, first: each id decided where it is made (as `normalize` names them).
const FIRST = ["sessions", "threads", "turns", "runtime_sessions", "entries"];

const show = (v: unknown) => (v === undefined ? "(none)" : JSON.stringify(v));

const NAME_RE = /<([^<>#]+)#(\d+)>/g;
/// A value as compared: its form with each id's name put as its kind alone (`<turns.id#>`), and the names in order.
function shapeOf(v: unknown): { shape: string; names: string[] } {
  if (typeof v !== "string") return { shape: JSON.stringify(v ?? null), names: [] };
  const names: string[] = [];
  const shape = v.replace(NAME_RE, (m, kind: string) => {
    names.push(m);
    return `<${kind}#>`;
  });
  return { shape: JSON.stringify(shape), names };
}

/// Which id of Pion's run each id of Node's is, one to one, decided only where a table's rows are paired by its own
/// primary key (a random id there may be another order's: one more row on one side moves every name after it). Every
/// other value naming an id (a column referring to a row, a call's field, a line of a prompt, a value the app reads) is
/// held to it: two names decided are one id only as decided; two not decided are one only as the same whole name.
export class Ids {
  private n2p = new Map<string, string>();
  private p2n = new Map<string, string>();
  /// Whether the names `a` (Node's) and `b` (Pion's), pair by pair, are one id each: `key` (a primary key's, as its rows
  /// are paired) may decide those decided of neither side, `bind` deciding them so; else (`ref`) as said above.
  match(a: string[], b: string[], how: "key" | "bind" | "ref"): boolean {
    if (a.length !== b.length) return false;
    const n2p = new Map<string, string>();
    const p2n = new Map<string, string>();
    for (const [i, x] of a.entries()) {
      const y = b[i]!;
      const px = this.n2p.get(x) ?? n2p.get(x);
      const ny = this.p2n.get(y) ?? p2n.get(y);
      if (px !== undefined || ny !== undefined) {
        if (px !== y || ny !== x) return false;
        continue;
      }
      if (how === "ref") {
        if (x !== y) return false;
        continue;
      }
      n2p.set(x, y);
      p2n.set(y, x);
    }
    if (how === "bind") {
      for (const [x, y] of n2p) this.n2p.set(x, y);
      for (const [y, x] of p2n) this.p2n.set(y, x);
    }
    return true;
  }
}

/// Whether two values are alike: one form, each id in it the other's as `ids` says (`how`: Ids.match's).
function alike(a: unknown, b: unknown, ids: Ids, how: "key" | "bind" | "ref" = "ref"): boolean {
  const x = shapeOf(a);
  const y = shapeOf(b);
  return x.shape === y.shape && ids.match(x.names, y.names, how);
}
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v !== null && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
/// Whether two texts are one JSON value whose objects' keys come in another order.
function jsonAlike(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  try {
    return JSON.stringify(sorted(JSON.parse(a))) === JSON.stringify(sorted(JSON.parse(b)));
  } catch {
    return false;
  }
}

/// Every difference of `pion` from `node` (both normalized): a table one has and the other not, a column one has, a row
/// only one has, and of the rows both have each column that differs. Rows are paired by their primary key where it is
/// the same on both, else each of Node's with Pion's that differs from it in fewest columns (at most half of them): a
/// row written otherwise is said by its columns, one only an engine writes as that row. Node's tables and columns are
/// the judge: one only Pion has is a difference too. A row's ids are held to `over.ids` (the tables ids are made in
/// first), and a row of a chat of the test's (`over.chats`) is said with that chat's name (`entries.text [app]:
/// differs`): Node's row's, or Pion's where Node has none.
export function compare(node: Dump, pion: Dump, over: Over = {}): Diff[] {
  const out: Diff[] = [];
  const ids = over.ids ?? new Ids();
  const ofN = chatOf(node, over.chats?.node ?? new Map());
  const ofP = chatOf(pion, over.chats?.pion ?? new Map());
  const tag = (chat: string | undefined) => (chat === undefined ? "" : ` [${chat}]`);
  const all = [...new Set([...Object.keys(node), ...Object.keys(pion)])].sort();
  const names = [...FIRST.filter((n) => all.includes(n)), ...all.filter((n) => !FIRST.includes(n))];
  for (const name of names) {
    const n = node[name];
    const p = pion[name];
    if (n === undefined || p === undefined) {
      out.push({ key: `${name}: table only in ${n === undefined ? "pion" : "node"}`, node: n === undefined ? "(none)" : `${n.rows.length} rows`, pion: p === undefined ? "(none)" : `${p.rows.length} rows` });
      continue;
    }
    for (const c of n.cols) if (!p.cols.includes(c)) out.push({ key: `${name}.${c}: column only in node`, node: "", pion: "" });
    for (const c of p.cols) if (!n.cols.includes(c)) out.push({ key: `${name}.${c}: column only in pion`, node: "", pion: "" });
    const cols = n.cols.filter((c) => p.cols.includes(c));
    const pk = n.pk.filter((c) => cols.includes(c));
    const keyOf = (r: Record<string, unknown>) => JSON.stringify(pk.map((c) => r[c]));
    const left = [...p.rows];
    const lonely: Record<string, unknown>[] = [];
    // (a primary key's ids decided as its rows are paired, then every column held to the map)
    const pair = (r: Record<string, unknown>, q: Record<string, unknown>) => {
      for (const c of pk) alike(r[c], q[c], ids, "bind");
      for (const c of cols) {
        if (alike(r[c], q[c], ids)) continue;
        // (the same JSON but for the order of its keys: said apart, readers parse it)
        const kind = jsonAlike(r[c], q[c]) ? "JSON key order" : "differs";
        out.push({ key: `${name}.${c}${tag(ofN(name, r))}: ${kind}`, node: show(r[c]), pion: show(q[c]) });
      }
    };
    const fits = (a: unknown, b: unknown, c: string) => alike(a, b, ids, pk.includes(c) ? "key" : "ref");
    // (a key that is a random id named by its order pairs nothing: one more row on one side moves every name after it)
    const named = (r: Record<string, unknown>) => pk.some((c) => typeof r[c] === "string" && /<[^<>]+#\d+>/.test(r[c] as string));
    for (const r of n.rows) {
      const byKey = pk.length > 0 && !named(r);
      const i = byKey ? left.findIndex((q) => keyOf(q) === keyOf(r)) : left.findIndex((q) => cols.every((c) => fits(r[c], q[c], c)));
      if (i < 0) {
        lonely.push(r);
        continue;
      }
      pair(r, left.splice(i, 1)[0]!);
    }
    // (the rest paired fewest differences first, each at most half the columns: one only an engine wrote stays alone)
    const most = Math.floor(cols.length / 2);
    const pairs: [number, number, number][] = [];
    for (const [i, r] of lonely.entries()) {
      for (const [j, q] of left.entries()) {
        const off = cols.filter((c) => !fits(r[c], q[c], c));
        // (a row of another session or thread is another row, however alike the rest)
        if (off.length <= most && !off.some((c) => LINKS.test(c))) pairs.push([off.length, i, j]);
      }
    }
    pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    const usedN = new Set<number>();
    const usedP = new Set<number>();
    for (const [, i, j] of pairs) {
      if (usedN.has(i) || usedP.has(j)) continue;
      usedN.add(i);
      usedP.add(j);
      pair(lonely[i]!, left[j]!);
    }
    for (const [i, r] of lonely.entries()) if (!usedN.has(i)) out.push({ key: `${name}${tag(ofN(name, r))}: row only in node`, node: JSON.stringify(r), pion: "(none)" });
    for (const [j, q] of left.entries()) if (!usedP.has(j)) out.push({ key: `${name}${tag(ofP(name, q))}: row only in pion`, node: "(none)", pion: JSON.stringify(q) });
  }
  return out;
}

/// The prompts the fake Claude Code (cross-engine-harness.ts `fakeClaude`) was given in directory `out` for the runtime
/// sessions `ids`, in the order given: its `<runtime session>-<n>-prompt.json`, one a prompt, never written over by a
/// process after (`n` goes on from the files there), a runtime session's by their number, runtime sessions by when they
/// were first given one.
export function promptsIn(out: string, ids: string[]): string[] {
  const files = readdirSync(out).flatMap((f) => {
    const m = /^(.+)-(\d+)-prompt\.json$/.exec(f);
    return m !== null && ids.includes(m[1]!) ? [{ f, id: m[1]!, n: Number(m[2]), at: statSync(join(out, f)).mtimeMs }] : [];
  });
  const first = new Map<string, number>();
  for (const x of files) first.set(x.id, Math.min(first.get(x.id) ?? Infinity, x.at));
  files.sort((a, b) => first.get(a.id)! - first.get(b.id)! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || a.n - b.n);
  return files.map(({ f }) => textOf(JSON.parse(readFileSync(join(out, f), "utf8"))));
}

/// The text of a stream-json user message (its content a string, or its parts' texts one after another).
function textOf(line: { message?: { content?: unknown } }): string {
  const c = line.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p?.text === "string" ? p.text : JSON.stringify(p))).join("\n");
  return JSON.stringify(line);
}

/// How many times a person's message `text` was given, as a line of its own, in `prompts`: each time it comes, two in
/// one prompt two.
export function timesGiven(prompts: string[], text: string): number {
  const line = `\n${text}\n`;
  let n = 0;
  for (const p of prompts) {
    const t = `\n${p}\n`;
    for (let at = t.indexOf(line); at >= 0; at = t.indexOf(line, at + line.length - 1)) n++;
  }
  return n;
}

/// A call a station made of a platform's stand-in (station/test/slack-fake.ts `Seen`): its method and fields.
export type Call = { method: string; params: Record<string, string> };

/// The longest run of `a` and `b` alike in order (by `key`): pairs of their indexes.
function lcs<T>(a: T[], b: T[], key: (x: T) => string): [number, number][] {
  const m = a.length;
  const n = b.length;
  const len: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--) len[i]![j] = key(a[i]!) === key(b[j]!) ? len[i + 1]![j + 1]! + 1 : Math.max(len[i + 1]![j]!, len[i]![j + 1]!);
  const out: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (key(a[i]!) === key(b[j]!)) out.push([i++, j++]);
    else if (len[i + 1]![j]! >= len[i]![j + 1]!) i++;
    else j++;
  }
  return out;
}

/// The pairs of `a` and `b`, in order, that weigh most together (`weight`: how alike two are, null where they may not
/// be paired at all).
function aligned<T>(a: T[], b: T[], weight: (x: T, y: T) => number | null): [number, number][] {
  const m = a.length;
  const n = b.length;
  const best: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      const w = weight(a[i]!, b[j]!);
      best[i]![j] = Math.max(best[i + 1]![j]!, best[i]![j + 1]!, w === null ? -Infinity : w + best[i + 1]![j + 1]!);
    }
  }
  const out: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    const w = weight(a[i]!, b[j]!);
    if (w !== null && best[i]![j] === w + best[i + 1]![j + 1]!) out.push([i++, j++]);
    else if (best[i]![j] === best[i + 1]![j]) i++;
    else j++;
  }
  return out;
}

/// A field's value as compared: a JSON one (Slack's `blocks`) with its keys in order, then said as the run's own are.
const fieldOf = (v: string, where: string, namer: Namer) => {
  let t = v;
  try {
    const parsed = JSON.parse(v);
    if (parsed !== null && typeof parsed === "object") t = JSON.stringify(sorted(parsed));
  } catch {}
  return namer.text(t, where);
};

/// The calls each station made of its platform's stand-in, `surface` (`slack`), in the order made, compared as
/// sequences: one only an engine made is said as that call (`slack chat.postMessage: call only in node`), with where it
/// came in its station's run (which call of that method it was); of those both made, in order, each field that differs.
export function compareCalls(surface: string, node: Call[], pion: Call[], namers: { node: Namer; pion: Namer }, ids: Ids = new Ids()): Diff[] {
  const out: Diff[] = [];
  const said = (c: Call, namer: Namer) => ({ method: c.method, params: Object.fromEntries(Object.entries(c.params).sort().map(([k, v]) => [k, fieldOf(v, `${surface}.${c.method}.${k}`, namer)])) });
  const n = node.map((c) => said(c, namers.node));
  const p = pion.map((c) => said(c, namers.pion));
  // (the calls of each method apart, in their order, those most alike in their fields paired first: a call only an engine
  // made never takes another's place by coming first, and an order the engines make calls of two methods in, one before
  // the other, pairs no call with another's)
  const fields = (a: { params: Record<string, string> }, b: { params: Record<string, string> }) => [...new Set([...Object.keys(a.params), ...Object.keys(b.params)])];
  const pairs: [number, number][] = [];
  for (const method of new Set(n.map((c) => c.method))) {
    const ni = n.flatMap((c, i) => (c.method === method ? [i] : []));
    const pi = p.flatMap((c, j) => (c.method === method ? [j] : []));
    for (const [x, y] of aligned(ni, pi, (i, j) => {
      const all = fields(n[i]!, p[j]!);
      return 1 + all.filter((k) => alike(n[i]!.params[k], p[j]!.params[k], ids)).length / Math.max(all.length, 1);
    })) pairs.push([ni[x]!, pi[y]!]);
  }
  const pairedN = new Set(pairs.map(([i]) => i));
  const pairedP = new Set(pairs.map(([, j]) => j));
  const nth = (list: { method: string }[], i: number) => list.slice(0, i + 1).filter((c) => c.method === list[i]!.method).length;
  for (const [i, j] of pairs) {
    const a = n[i]!;
    const b = p[j]!;
    for (const k of [...new Set([...Object.keys(a.params), ...Object.keys(b.params)])].sort()) {
      if (alike(a.params[k], b.params[k], ids)) continue;
      out.push({ key: `${surface} ${a.method}.${k}: differs`, node: show(a.params[k]), pion: show(b.params[k]) });
    }
  }
  for (const [i, c] of n.entries()) if (!pairedN.has(i)) out.push({ key: `${surface} ${c.method}: call only in node`, node: `#${nth(n, i)} ${JSON.stringify(c.params)}`, pion: "(none)" });
  for (const [j, c] of p.entries()) if (!pairedP.has(j)) out.push({ key: `${surface} ${c.method}: call only in pion`, node: "(none)", pion: `#${nth(p, j)} ${JSON.stringify(c.params)}` });
  return out;
}

const MSG_OPEN_RE = /^(<message\b[^>]*>)(.*)$/;
const MSG_VIA_STATION_RE = /\bvia="station"/;
const ENVELOPE_NEXT_RE = /^(?:\[Delivered at |<message\b|<card-state\b|\(Thread )/;

/// Normalizes station-generated prompt envelopes/notices while preserving user message bodies inside `<message ...>`
/// (`via !== "station"`) verbatim, so user-supplied timestamps, IDs, addresses, or literal `</message>` text inside a
/// body are never masked or treated as an early envelope end.
function normalizePrompt(raw: string, namer: Namer, where: string): string[] {
  const lines = raw.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const open = MSG_OPEN_RE.exec(line);
    if (open && !MSG_VIA_STATION_RE.test(open[1]!)) {
      const tag = namer.text(open[1]!, where);
      const rest = open[2]!;
      if (rest.endsWith("</message>")) {
        out.push(tag + rest.slice(0, -"</message>".length) + "</message>");
        continue;
      }
      // Find the envelope's real closing `</message>` line: a standalone `</message>` followed by EOF or another
      // station envelope marker, skipping inline or body-quoted `</message>` occurrences.
      let closeAt = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j] !== "</message>") continue;
        let next = j + 1;
        while (next < lines.length && lines[next] === "") next++;
        if (next >= lines.length || ENVELOPE_NEXT_RE.test(lines[next]!)) {
          closeAt = j;
          break;
        }
      }
      if (closeAt >= 0) {
        out.push(tag + rest);
        for (let k = i + 1; k <= closeAt; k++) out.push(lines[k]!);
        i = closeAt;
        continue;
      }
      // Unclosed envelope: preserve remaining lines verbatim rather than masking user body.
      out.push(tag + rest);
      for (let k = i + 1; k < lines.length; k++) out.push(lines[k]!);
      break;
    }
    out.push(namer.text(line, where));
  }
  return out;
}

/// What a session's agent was given, prompt by prompt (`role`: which chat of the test it is): aligned in order by
/// normalized line overlap (so an extra turn such as a title prompt never shifts later prompts out of alignment),
/// paired only above a similarity threshold (`> 0.25`); unpaired prompts are reported as `only in node`/`only in pion`,
/// and paired prompts are compared line by line (`differs`).
export function comparePrompts(role: string, node: string[], pion: string[], namers: { node: Namer; pion: Namer }, ids: Ids = new Ids()): Diff[] {
  const out: Diff[] = [];
  const where = `prompt.${role}`;
  const na = node.map((a) => normalizePrompt(a, namers.node, where));
  const nb = pion.map((b) => normalizePrompt(b, namers.pion, where));
  // (lines alike in form paired in order, then each pair's ids held to the map: a line naming another id is a line
  // only each has)
  const linePairs = (la: string[], lb: string[]) => lcs(la, lb, (x) => shapeOf(x).shape).filter(([x, y]) => alike(la[x], lb[y], ids));
  const pairs = aligned(na, nb, (la, lb) => {
    const m = linePairs(la, lb).length;
    const sim = m / Math.max(la.length, lb.length, 1);
    return sim > 0.25 ? sim : null;
  });
  const pairedN = new Set(pairs.map(([i]) => i));
  const pairedP = new Set(pairs.map(([, j]) => j));
  for (const [i, j] of pairs) {
    const la = na[i]!;
    const lb = nb[j]!;
    const lp = linePairs(la, lb);
    const pa = new Set(lp.map(([x]) => x));
    const pb = new Set(lp.map(([, y]) => y));
    const onlyN = la.filter((_, x) => !pa.has(x));
    const onlyP = lb.filter((_, y) => !pb.has(y));
    if (onlyN.length > 0 || onlyP.length > 0) out.push({ key: `prompt ${role}: differs`, node: onlyN.join("\n"), pion: onlyP.join("\n") });
  }
  for (const [i, la] of na.entries()) if (!pairedN.has(i)) out.push({ key: `prompt ${role}: only in node`, node: la.join("\n"), pion: "(none)" });
  for (const [j, lb] of nb.entries()) if (!pairedP.has(j)) out.push({ key: `prompt ${role}: only in pion`, node: "(none)", pion: lb.join("\n") });
  return out;
}

/// What one reader gave the app of each station's database (`reads`: by what was asked), compared value by value: a
/// value's path (`read <asked> <path>: differs`, or `only in node` / `only in pion` where one has no such path), what is
/// the run's own put in its place as a row's is. A list and an object are values too (`<list 2>`, `<object>`), so one
/// empty, missing or of another length differs.
export function compareReads(node: Record<string, unknown>, pion: Record<string, unknown>, namers: { node: Namer; pion: Namer }, ids: Ids = new Ids()): Diff[] {
  const flat = (v: unknown, at: string, namer: Namer, into: Map<string, unknown>) => {
    if (Array.isArray(v)) {
      into.set(at, `<list ${v.length}>`);
      v.forEach((x, i) => flat(x, `${at}[${i}]`, namer, into));
    } else if (v !== null && typeof v === "object") {
      into.set(at, "<object>");
      const obj = v as Record<string, unknown>;
      const personMsg = isPersonAuthor(obj.authorKind);
      for (const [k, x] of Object.entries(obj)) {
        const next = at === "" ? k : `${at}.${k}`;
        // Compare person-authored message bodies (and thread firstText) verbatim without station normalization.
        if (typeof x === "string" && ((personMsg && k === "text") || k === "firstText")) into.set(next, x);
        else flat(x, next, namer, into);
      }
    }
    else if (typeof v === "string") into.set(at, namer.text(v, `read.${at.replace(/\[\d+\]/g, "")}`));
    else if (isEpochMs(v)) into.set(at, namer.time(v as number));
    // (how long a session worked: the machine's, compared by whether it is said alone)
    else if (/(^|\.)workMs$/.test(at)) into.set(at, v === null || v === undefined ? null : "<set>");
    else into.set(at, v ?? null);
  };
  const out: Diff[] = [];
  for (const asked of [...new Set([...Object.keys(node), ...Object.keys(pion)])].sort()) {
    const a = new Map<string, unknown>();
    const b = new Map<string, unknown>();
    flat(node[asked], "", namers.node, a);
    flat(pion[asked], "", namers.pion, b);
    for (const path of [...new Set([...a.keys(), ...b.keys()])].sort()) {
      if (a.has(path) === b.has(path) && alike(a.get(path), b.get(path), ids)) continue;
      const how = a.has(path) === b.has(path) ? "differs" : `only in ${a.has(path) ? "node" : "pion"}`;
      out.push({ key: `read ${asked} ${path.replace(/\[\d+\]/g, "[]") || "(whole)"}: ${how}`, node: show(a.get(path)), pion: show(b.get(path)) });
    }
  }
  return out;
}

/// The tables a background step fills on its own schedule (rows-parity-baseline.json `derived`): which step, why what
/// they hold at a stop is a matter of when it last ran, and the signal saying it is done ("none" where nothing does).
export type Derived = Record<string, { by: string; why: string; done: string }>;

/// What one form of the test holds (rows-parity-baseline.json `forms`): the differences held (`differences`, each with
/// why and which change mends it); and, said and never held, of what differs in the derived tables what follows from a
/// difference held (`derivedExplained`: its key, the held one's) and what has been seen to follow from none
/// (`derivedUnexplained`: a record, by key).
/// A difference held: why, and how many times it is found (rows, calls, values): it covers those alone.
export type Held = { why: string; rows: number };

export type Kept = {
  differences: Record<string, Held>;
  /// Differences a person sees, held as the others are but kept apart: left for a design after these changes, each
  /// with why (counted on their own in the report, never among those read by nothing).
  visibleDeferred?: Record<string, Held>;
  derivedExplained: Record<string, string>;
  derivedUnexplained: Record<string, string>;
};

/// What differs in the derived tables, said and never held: each as following from a held difference or from none
/// (`unexplained`), of those from none the ones the kept list does not name (`unlisted`) and those it names that did not
/// differ this run (`absent`). A background step's timing decides them (more under a loaded machine), so none fails a
/// test: a difference a background table alone shows is not caught here. What fails is the list itself, as it reads
/// whatever ran: a table no code makes any more (`made`), or one saying not which step fills it, why that is timing
/// and what says it is done.
export function checkDerived(found: Diff[], made: (table: string) => boolean, derived: Derived, kept: Kept, file: string): { explained: [string, string][]; unexplained: string[]; unlisted: string[]; absent: string[]; errors: string[] } {
  const errors: string[] = [];
  for (const [table, d] of Object.entries(derived)) {
    if (!made(table)) errors.push(`derived table ${JSON.stringify(table)} in ${file} is made by no code: take it out`);
    if (!d.by?.trim() || !d.why?.trim() || !d.done?.trim()) errors.push(`derived table ${JSON.stringify(table)} in ${file} says not which step fills it, why when it stops is a matter of timing, or what says it is done ("none")`);
  }
  const held = new Set(found.map((d) => d.key).filter((k) => derived[tableOf(k)] === undefined));
  const explained: [string, string][] = [];
  const unexplained: string[] = [];
  for (const key of [...new Set(found.map((d) => d.key))].filter((k) => derived[tableOf(k)] !== undefined).sort()) {
    const root = kept.derivedExplained[key];
    if (root !== undefined && held.has(root)) explained.push([key, root]);
    else unexplained.push(key);
  }
  const listed = kept.derivedUnexplained ?? {};
  const unlisted = unexplained.filter((k) => listed[k] === undefined);
  const absent = Object.keys(listed).filter((k) => !unexplained.includes(k));
  return { explained, unexplained, unlisted, absent, errors };
}

/// How many times each key is found.
export function counted(found: Diff[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of found) out.set(d.key, (out.get(d.key) ?? 0) + 1);
  return out;
}

/// Why the differences found are not the kept list's (pion/station-host/scripts/parity_audit_lib/gaps.py `check_gaps`,
/// both ways): one not listed, or found more times than listed, is new; one listed and gone, or found fewer times, is
/// closed and comes out of the list (or its count down). `found`: how many times each key is found.
export function checkKept(found: Map<string, number>, kept: Record<string, Held>, file: string): string[] {
  const errors: string[] = [];
  for (const [k, n] of found) {
    if (!(k in kept)) errors.push(`new difference ${JSON.stringify(k)} (${n}): mend it, or list it in ${file} saying why and which change mends it`);
    else if (n > kept[k]!.rows) errors.push(`${JSON.stringify(k)} found ${n} times, ${kept[k]!.rows} listed in ${file}: what is more is new`);
  }
  for (const [k, held] of Object.entries(kept)) {
    if (typeof held?.why !== "string" || held.why.trim() === "") errors.push(`${JSON.stringify(k)} in ${file} says not why`);
    if (!Number.isInteger(held?.rows) || held.rows < 1) errors.push(`${JSON.stringify(k)} in ${file} says not how many times it is found`);
    const n = found.get(k) ?? 0;
    if (n === 0) errors.push(`${JSON.stringify(k)} no longer differs: take it out of ${file}`);
    else if (n < held.rows) errors.push(`${JSON.stringify(k)} found ${n} times, ${held.rows} listed in ${file}: count it down`);
  }
  return errors;
}
