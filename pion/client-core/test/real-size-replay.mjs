// The real-size corpus (`real-size/`, written by `scripts/real-size-corpus.mjs` from the TypeScript core's real-size
// rig) replayed on the Pion core: each run's account database as the TypeScript core left it, then what its stations
// and the cloud said, raw (HTTP answers, event-stream events, host readings, the app's calls), each as `parity_cli`
// takes it; then what the app asks. Nothing here reads `client/core-ts`: the corpus carries all of it, so the core's
// CI checkout (sparse, no `client/core-ts/test`, no packages installed) replays it with a built `parity_cli` alone.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { nodeSql } from "./parity-b6d2-budgets-support.mjs";

export const REAL_SIZE_DIR = new URL("./real-size/", import.meta.url);
export const CORPUS_VERSION = 1;
/// The pages the main corpus holds to the secure corpus (`real-size-secure-replay.mjs`), and the causes that change
/// them: the main rig gives them a lock nobody signed and a vault keyed to nobody's device, which no core takes.
export const SECURE_NAMES = ["lock", "vaults", "vaultItems", "vaultUses"];
export const SECURE_CAUSES = ["approved", "used", "item"];
/// The fields the main corpus holds to the secure corpus, each a path (`[]` for every item): what a vault's ask was
/// answered and how long that lasts (views.ts `#vaultCard`, vault.ts `askAnswers`) is read of the device's vault, which
/// the main rig keys to nobody's device. The secure corpus says them of a vault keyed to its own (its `covers`).
export const SECURE_FIELDS = ["messages[].card.vaultAsk.answer", "messages[].card.vaultAsk.lasts"];
/// The pages of the main corpus those fields are held apart of (its `secureFields`).
export const SECURE_FIELDS_OF = { "chat": SECURE_FIELDS, "chat compact": SECURE_FIELDS, "chat six pages": SECURE_FIELDS, "chat compact six pages": SECURE_FIELDS };

/// How the corpus's files are kept: Brotli at its most (Node's own zlib, nothing to install), a third of gzip's size.
export const packed = (bytes) =>
  brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } });
export const unpacked = (bytes) => brotliDecompressSync(bytes);

export function loadRealSize(dir = REAL_SIZE_DIR) {
  const corpus = JSON.parse(unpacked(fs.readFileSync(new URL("corpus.json.br", dir))));
  if (corpus.version !== CORPUS_VERSION) throw new Error(`real-size corpus version ${corpus.version}, this replay reads ${CORPUS_VERSION}`);
  return corpus;
}

// A station tells only the thread number. The client must ask for the summary, then the bounded page.
export function attachmentChange(station, summary, page, reply, event) {
  const thread = summary.id;
  const path = "/threads/" + thread;
  return [
    reply(path, { ...summary, entryRevision: page.revisedThrough }, station),
    reply(path + "/entries?revisedAfter=0&limit=8", page, station),
    event(station, "chat-changed", { thread }),
  ];
}

// The long chat has two corrections far apart. Read the seed independently of the measured core.
export function checkRevisionInput(file, steps) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const station = "ws/maple", thread = 2002;
    const { json, last, read, unread } = db.prepare("SELECT json, last, read, unread FROM thread WHERE station=? AND id=?").get(station, thread);
    const summary = { ...JSON.parse(json), last, read, unread, entryRevision: 2 };
    const original = db.prepare("SELECT json FROM entry WHERE station=? AND thread=? AND n=?");
    const entries = [1, 1598].map((n) => ({
      ...JSON.parse(original.get(station, thread, n).json),
      attachments: [{ name: "report.html", path: ".stillfail/uploads/report.html", size: 3, inlinePreview: "new" }],
    }));
    assert.deepEqual(steps, [
      { op: "budget.stationReply", args: { station, path: "/threads/2002", body: summary } },
      { op: "budget.stationReply", args: { station, path: "/threads/2002/entries?revisedAfter=0&limit=8", body: { last: 1600, entries, revisedThrough: 2 } } },
      { op: "budget.stationEvent", args: { station, event: "chat-changed", body: { thread } } },
    ]);
  } finally {
    db.close();
  }
}

// The outline may stay the same. A matching frame alone cannot prove the correction reached either row.
export function checkRevisionApplied(file, steps) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const { station, body: { entries, revisedThrough } } = steps[1].args;
    const { thread } = steps[2].args.body;
    const row = db.prepare("SELECT e.json, p.json AS source FROM entry e LEFT JOIN entry_preview p USING (station, thread, n) WHERE e.station=? AND e.thread=? AND e.n=?");
    for (const entry of entries) {
      const { json, source } = row.get(station, entry.thread, entry.n);
      const [{ inlinePreview, ...meta }] = entry.attachments;
      if (inlinePreview === undefined) {
        assert.deepEqual(JSON.parse(json), entry);
        continue;
      }
      const marker = [entry.n, createHash("sha256").update(inlinePreview).digest("hex")];
      assert.deepEqual(JSON.parse(json), { ...entry, attachments: [{ ...meta, inlinePreview: marker }] });
      assert.deepEqual(JSON.parse(source), { 0: inlinePreview });
    }
    const doc = db.prepare("SELECT json FROM station WHERE address=? AND kind=?");
    assert.deepEqual(JSON.parse(doc.get(station, "memory\nattachmentRevision/" + thread).json), [revisedThrough, 0]);
    assert.equal(doc.get(station, "memory\nattachmentPending/" + thread), undefined);
  } finally {
    db.close();
  }
}

const seedCache = new Map();

/// The account database a run starts from, written out to `into`.
export function seedOf(name, into, dir = REAL_SIZE_DIR) {
  const key = `${dir instanceof URL ? dir.href : String(dir)}|${name}`;
  let bytes = seedCache.get(key);
  if (!bytes) {
    bytes = unpacked(fs.readFileSync(new URL(`${name}.sqlite.br`, dir)));
    seedCache.set(key, bytes);
  }
  const file = path.join(into, `${name}-${process.hrtime.bigint()}.sqlite`);
  fs.writeFileSync(file, bytes);
  return file;
}

/// A random id the core made (src/ids.ts `localId`) named as the n-th of its kind met, as real-size-app.test.ts
/// `steady` names them: the same run says the same each time.
export function steady(value, made = new Map()) {
  const named = (s) => s.replace(/\b([a-z]+)-[0-9a-f]{18}\b/g, (id, kind) => {
    if (!made.has(id)) made.set(id, `${kind}-made-${made.size + 1}`);
    return made.get(id);
  });
  const walk = (v) => typeof v === "string" ? named(v)
    : Array.isArray(v) ? v.map(walk)
    : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [named(k), walk(x)]))
    : v;
  return walk(value);
}

/// Where two values differ: each path (`[]` for any item) with the first two values found there.
export function differences(expected, actual, prefix = "", found = new Map()) {
  if (expected === actual) return found;
  if (expected !== null && actual !== null && typeof expected === "object" && typeof actual === "object" &&
      Array.isArray(expected) === Array.isArray(actual)) {
    if (Array.isArray(expected)) {
      if (expected.length !== actual.length) found.set(prefix + ".length", [expected.length, actual.length]);
      for (let i = 0; i < Math.min(expected.length, actual.length); i++) differences(expected[i], actual[i], prefix + "[]", found);
    } else {
      for (const name of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
        differences(expected[name], actual[name], prefix ? `${prefix}.${name}` : name, found);
      }
    }
  } else if (!found.has(prefix)) {
    const short = (v) => v === undefined ? "<missing>" : v !== null && typeof v === "object"
      ? (Array.isArray(v) ? `array(${v.length})` : `object(${Object.keys(v).length})`)
      : typeof v === "string" ? v.slice(0, 120) : v;
    found.set(prefix, [short(expected), short(actual)]);
  }
  return found;
}

/// A run's steps on the Pion core over the database at `file`: the answer of each, and every frame the core sent its
/// subscriptions meanwhile, in order.
export class Replay {
  /// (`open`: the database's host; when omitted, `budget.open` opens `file` directly in `parity_cli`'s
  /// in-process SQLite instead of shuttling every statement over stdio, while a custom host such as
  /// the scale gate's measured one keeps using the stdio bridge)
  constructor(pion, file, open = null) {
    this.pion = pion;
    this.file = file;
    this.customHost = open !== null;
    this.db = this.customHost ? open(file) : null;
    this.directOpen = false;
    this.frames = [];
    /// The core's clock, as the steps set and moved it.
    this.now = 0;
  }
  async step({ op, args }) {
    // (what the device kept that no call of the core's writes here: written to its database as it is)
    if (op === "sql.run") {
      if (this.directOpen) {
        const result = await this.pion.call(null, "budget.sqlRun", args, false);
        if (!("ok" in result)) throw new Error(`${op}: ${JSON.stringify(result)}`);
        return result.ok;
      }
      if (!this.db) this.db = nodeSql(this.file);
      return this.db.run(args.sql, args.params ?? []);
    }
    if (op === "budget.open") this.now = args.startMs;
    if (op === "budget.advance") this.now += args.ms;
    let callArgs = args;
    if (op === "budget.open" && !this.customHost) {
      if (this.db) {
        this.db.close();
        this.db = null;
      }
      callArgs = { ...args, dbPath: this.file, pragma: "PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY;" };
    }
    const result = await this.pion.call(this.customHost ? this.db : null, op, callArgs, false);
    if (!("ok" in result)) throw new Error(`${op}: ${JSON.stringify(result)}`);
    if (op === "budget.open" && !this.customHost) this.directOpen = true;
    // (what a step drains is what went out to the subscriptions as it was told: `budget.advance` as the clock passed,
    // a station's event, a link or the cloud's workspace as it was taken, parity_cli `budget_pending_wire`)
    if (op.startsWith("budget.") && Array.isArray(result.ok) && result.ok.every((f) => f !== null && typeof f === "object" && "id" in f)) this.frames.push(...result.ok);
    return result.ok;
  }
  async steps(list) {
    for (const s of list) await this.step(s);
  }
  /// The clock moved on to `at` (as the TypeScript core's was where the corpus says it).
  async advanceTo(at) {
    if (at < this.now) throw new Error(`the replay's clock is past ${at} already (${this.now})`);
    await this.step({ op: "budget.advance", args: { ms: at - this.now } });
  }
  /// What the core sends `msg` (a subscription, a call) at once.
  wire(msg) {
    return this.step({ op: "core.wire", args: { msg } });
  }
  /// The frames sent since the last time this was asked, and those drained by a clock that did not move.
  async drained() {
    await this.step({ op: "budget.advance", args: { ms: 0 } });
    return this.frames.splice(0);
  }
  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}

/// What the keyed ops of a delta make of `value` (protocol.ts `applyKeyed`), as the Pion core applies them.
export async function applied(pion, value, ops) {
  return (await pion.call(null, "collections.applyKeyed", { value, ops }, false)).ok;
}

/// What a device holds after `messages` (each `{value}` or a delta's ops), from `value`.
export async function heldAfter(pion, value, messages) {
  let held = value;
  for (const m of messages) {
    if ("value" in m) held = m.value;
    else if ("delta" in m) held = await applied(pion, held, m.delta);
    else if ("same" in m) continue;
    else if ("kept" in m) held = await applied(pion, held, m.delta ?? m.kept);
  }
  return held;
}

/// What a value says at a dotted path (`messages[].card.vaultAsk.answer`: `[]` each item), every place in order, `null`
/// where it says nothing.
export function valuesAt(value, path) {
  const at = (v, parts) => {
    if (parts.length === 0) return [v === undefined ? null : v];
    if (v === null || typeof v !== "object") return [null];
    const [head, ...rest] = parts;
    if (!head.endsWith("[]")) return at(v[head], rest);
    const list = v[head.slice(0, -2)];
    return Array.isArray(list) ? list.flatMap((x) => at(x, rest)) : [null];
  };
  return at(value, path.split("."));
}

/// `value` without what is at `path` (`a[].b.c`: `[]` for every item of an array), of copies along the way.
export function without(value, path) {
  const [head, ...rest] = path.split(".");
  const each = head.endsWith("[]");
  const key = each ? head.slice(0, -2) : head;
  if (value === null || typeof value !== "object" || Array.isArray(value) || !(key in value)) return value;
  if (rest.length === 0 && !each) return Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
  const inner = (v) => rest.length === 0 ? v : without(v, rest.join("."));
  const at = value[key];
  return { ...value, [key]: each ? (Array.isArray(at) ? at.map(inner) : at) : inner(at) };
}

/// A value as the replay compares it: random ids named in order, the fields the corpus holds apart and those it holds
/// to the secure corpus (`secureFields`) taken out. A name a corpus covers for another (`covers`: path → name, the
/// secure corpus's fields of the main corpus's pages) is compared at those paths alone.
export function compared(corpus, name, value) {
  let v = steady(value);
  const only = Object.entries(corpus.covers ?? {}).filter(([, n]) => n === name).map(([p]) => p);
  if (only.length > 0) return Object.fromEntries(only.map((p) => [p, valuesAt(v, p)]));
  for (const field of corpus.secureFields?.[name] ?? []) v = without(v, field);
  const apart = corpus.apart[name];
  if (!apart || v === null || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).filter(([k]) => !(k in apart)));
}

/// Each value of the corpus the Pion core says otherwise: `{at, diff}` (`at`: run/name, cause/run/name or
/// kept/cause/run/name).
export async function replayed(pion, corpus, seedDir = REAL_SIZE_DIR, out = null, { fresh = false, unanswered = false, makePion = null } = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "real-size-replay-"));
  const faults = [];
  const sayInto = (target, at, expected, actual, name) => {
    const diff = [...differences(compared(corpus, name, expected), compared(corpus, name, actual))];
    if (diff.length > 0) target.push({ at, diff });
    if (out) {
      const f = path.join(out, at.replace(/[^A-Za-z0-9]+/g, "_"));
      writeFileSync(f + ".exp.json", JSON.stringify(steady(expected) ?? null, null, 1));
      writeFileSync(f + ".act.json", JSON.stringify(steady(actual) ?? null, null, 1));
    }
  };
  const say = (at, expected, actual, name) => sayInto(faults, at, expected, actual, name);
  // (the pages and causes held to the secure corpus, in the main corpus: not replayed here)
  const apartNames = new Set(corpus.secure ?? []);
  const apartCauses = new Set(corpus.secure ? SECURE_CAUSES : []);
  /// (`unanswered`: every request the core made that the run the corpus was made of did not, a fault of its own)
  const unaskedInto = async (target, r, at) => {
    if (!unanswered) return;
    const said = await r.step({ op: "budget.unanswered", args: {} });
    const extra = Object.entries(said).flatMap(([to, xs]) => xs.map((x) => `${to}: ${x}`));
    if (extra.length > 0) target.push({ at: `unanswered/${at}`, diff: [["asked", [extra.join(" | "), "none"]]] });
  };
  const unasked = (r, at) => unaskedInto(faults, r, at);
  try {
    if (out) mkdirSync(out, { recursive: true });
    /// A run's replay up to its topics asked, and what each was sent first; `held`: each subscription kept, as the
    /// rig's `held` keeps its pages subscribed through a cause (none asked again: what a page asks as it is shown
    /// again, it never is meanwhile).
    const openedWith = async (client, run, held = false) => {
      // (`fresh`: a run that begins with no account database, made by its steps)
      const r = new Replay(client, fresh ? path.join(tmp, `${run}-${process.hrtime.bigint()}.sqlite`) : seedOf(run, tmp, seedDir));
      await r.steps(corpus.runs[run].steps.map(({ op, args, ref }) => ({ op, args: args ?? corpus.said[ref] })));
      await r.advanceTo(corpus.runs[run].at);
      const first = new Map();
      for (const { name, id, subscribe } of corpus.runs[run].asked) {
        const frame = await r.wire({ id: 3000 + id, subscribe, keyed: true });
        first.set(name, frame);
        if (!held) await r.wire({ id: 3000 + id, unsubscribe: true });
      }
      return { r, first };
    };
    const opened = (run, held = false) => openedWith(pion, run, held);
    const replayRunFirst = async (client, run, target) => {
      const { r, first } = await openedWith(client, run);
      try {
        for (const { name } of corpus.runs[run].asked) {
          if (apartNames.has(name)) continue;
          const expected = corpus.runs[run].first[name];
          const actual = first.get(name);
          const value = actual && "value" in actual ? actual.value : actual;
          sayInto(target, `${run}/${name}`, expected?.value ?? expected, value, name);
          // (each field held apart is the corpus's own word for it)
          for (const [field, want] of Object.entries(corpus.apart[name] ?? {})) {
            const diff = [...differences(want, value?.[field], `${field}`)];
            if (diff.length > 0) target.push({ at: `${run}/${name}/${field}`, diff });
          }
        }
        await unaskedInto(target, r, run);
      } finally { r.close(); }
    };
    const replayRunChained = async (client, run, target) => {
      const causes = corpus.causes.filter((c) => c.run === run && !apartCauses.has(c.cause));
      if (causes.length === 0) return;
      const { r, first } = await openedWith(client, run, true);
      try {
        const asked = corpus.runs[run].asked;
        const holds = new Map(asked.map(({ name }) => [name, first.get(name)?.value]));
        const expected = new Map(asked.map(({ name }) => [name, corpus.runs[run].first[name]?.value]));
        /// The frames sent the run's pages applied to what each holds: the names they reached.
        const take = async () => {
          const reached = new Set();
          const frames = r.frames.splice(0);
          for (const { name, id } of asked) {
            const mine = frames.filter((f) => f.id === 3000 + id);
            if (mine.length === 0) continue;
            holds.set(name, await heldAfter(client, holds.get(name), mine));
            reached.add(name);
          }
          return reached;
        };
        let id = 10_000;
        for (const { cause, before, asked: at, told, after, kept } of causes) {
          const keptBy = new Map();
          for (const { name } of kept) {
            const k = ++id;
            const subscribe = asked.find((a) => a.name === name).subscribe;
            const m = await r.wire({ id: k, subscribe, keyed: true });
            const v = await r.wire({ id: k, unsubscribe: true, keep: true });
            keptBy.set(name, { subscribe, value: m?.value, v: v?.v });
          }
          // (what went out while the clock came to the cause is held as it comes)
          await r.advanceTo(before);
          await take();
          const correction = cause === "attachmentRevision";
          const unansweredBefore = correction ? await r.step({ op: "budget.unanswered", args: {} }) : null;
          if (told === null) target.push({ at: `${cause}/${run}`, diff: [["told", ["its raw input", "none given"]]] });
          else await r.steps(told);
          await r.advanceTo(at);
          const reached = await take();
          if (correction) {
            assert.equal(at, before);
            checkRevisionApplied(r.file, told);
            // The first drain must finish the correction without an extra frame or an unanswered request.
            assert.deepEqual(await r.drained(), []);
            assert.deepEqual(await r.step({ op: "budget.unanswered", args: {} }), unansweredBefore);
          }
          for (const [name, { value }] of Object.entries(after)) {
            expected.set(name, value);
            reached.add(name);
          }
          for (const name of reached) {
            if (apartNames.has(name)) continue;
            sayInto(target, `${cause}/${run}/${name}`, expected.get(name), holds.get(name), name);
          }
          for (const { name, value, at: then } of kept) {
            if (apartNames.has(name)) continue;
            const k = keptBy.get(name);
            // (asked again when the TypeScript core asked it: what went out meanwhile held as it comes)
            if (then !== undefined && then > r.now) {
              await r.advanceTo(then);
              await take();
            }
            const again = ++id;
            const m = await r.wire({ id: again, subscribe: k.subscribe, keyed: true, have: k.v });
            await r.wire({ id: again, unsubscribe: true });
            const actual = m && "same" in m ? k.value : m && "kept" in m ? await heldAfter(client, k.value, [{ delta: m.delta }]) : m?.value;
            sayInto(target, `kept/${cause}/${run}/${name}`, value, actual, name);
          }
        }
        // (every page as it is once all happened, those no cause reached too)
        await take();
        for (const { name } of asked) {
          if (apartNames.has(name)) continue;
          const diff = [...differences(compared(corpus, name, corpus.runs[run].last[name]), compared(corpus, name, holds.get(name)))];
          if (diff.length > 0) target.push({ at: `${run}/last/${name}`, diff });
        }
        await unaskedInto(target, r, `${run}/causes`);
      } finally { r.close(); }
    };
    const runNames = Object.keys(corpus.runs);
    if (makePion && corpus.chained && runNames.length > 1) {
      const firstBuckets = runNames.map(() => []);
      const chainedBuckets = runNames.map(() => []);
      await Promise.all(runNames.map(async (run, idx) => {
        const client = idx === 0 ? pion : makePion();
        try {
          await replayRunFirst(client, run, firstBuckets[idx]);
          await replayRunChained(client, run, chainedBuckets[idx]);
        } finally {
          if (idx > 0) client.close();
        }
      }));
      for (const b of firstBuckets) faults.push(...b);
      for (const b of chainedBuckets) faults.push(...b);
    } else {
      for (const run of runNames) await replayRunFirst(pion, run, faults);
      for (const run of corpus.chained ? runNames : []) await replayRunChained(pion, run, faults);
    }
    // (a corpus made of a rig a cause, `chained` not said: each cause on a run of its own)
    for (const { cause, run, before, asked: at, told, after, kept } of corpus.chained ? [] : corpus.causes) {
      if (apartCauses.has(cause)) continue;
      if (told === null) { faults.push({ at: `${cause}/${run}`, diff: [["told", ["its raw input", "none given"]]] }); continue; }
      const { r, first } = await opened(run, true);
      try {
        const asked = corpus.runs[run].asked;
        // (the values the subscriptions hold before the cause, as the Pion core sent them first)
        const holds = new Map();
        for (const { name, id } of asked) holds.set(id, first.get(name)?.value);
        const keptBy = new Map();
        let id = 10_000;
        for (const { name } of kept) {
          const at = ++id;
          const subscribe = asked.find((a) => a.name === name).subscribe;
          const m = await r.wire({ id: at, subscribe, keyed: true });
          const v = await r.wire({ id: at, unsubscribe: true, keep: true });
          keptBy.set(name, { subscribe, value: m?.value, v: v?.v });
        }
        await r.advanceTo(before);
        // (what went out to them while the clock came to the cause is what they hold as it comes, never let go of)
        const pre = r.frames.splice(0);
        for (const { id } of asked) {
          const mine = pre.filter((f) => f.id === 3000 + id);
          if (mine.length > 0) holds.set(id, await heldAfter(pion, holds.get(id), mine));
        }
        await r.steps(told);
        await r.advanceTo(at);
        const frames = r.frames.splice(0);
        for (const { name, id } of asked) {
          if (apartNames.has(name)) continue;
          const mine = frames.filter((f) => f.id === 3000 + id);
          const actual = await heldAfter(pion, holds.get(id), mine);
          const expected = after[name]?.value ?? corpus.runs[run].first[name]?.value;
          say(`${cause}/${run}/${name}`, expected, actual, name);
        }
        for (const { name, value } of kept) {
          if (apartNames.has(name)) continue;
          const k = keptBy.get(name);
          const again = ++id;
          const m = await r.wire({ id: again, subscribe: k.subscribe, keyed: true, have: k.v });
          const actual = m && "same" in m ? k.value : m && "kept" in m ? await heldAfter(pion, k.value, [{ delta: m.delta }]) : m?.value;
          say(`kept/${cause}/${run}/${name}`, value, actual, name);
        }
        await unasked(r, `${cause}/${run}`);
      } finally { r.close(); }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return faults;
}

