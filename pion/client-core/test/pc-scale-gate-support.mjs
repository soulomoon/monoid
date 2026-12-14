// What `pc-scale-gate.test.mjs` reads and counts, and how: the real-size workspace grown along each of its ways, a
// database of it made by the TypeScript core, this core on it, each read counted whole. Each size of each way is
// measured in a worker thread of its own (`measureIn`), so its database's statements (`node:sqlite`, asked by its
// `parity_cli` over its pipe) are answered beside the others' and the tests', never one after another on the test's
// thread.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { brotliDecompressSync } from "node:zlib";

import { Pion, nodeSql } from "./parity-b6d2-budgets-support.mjs";
import { migrate } from "../../../client/core-ts/src/db/schema.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const fx = JSON.parse(brotliDecompressSync(fs.readFileSync(path.join(repoRoot, "pion/client-core/test/fixtures/pc-scale.json.br"))).toString("utf8"));

/// Reads counted apart, for what they allocate.
const ALLOC_READS = 2;
/// Each way the workspace grows, at one size and at ten.
export const DIMS = {
  stations: [5, 50],
  entities: [20, 200],
  members: [10, 100],
  width: [1024, 256 * 1024],
};
export const WS = "ws";
export const VIEWED = { station: `${WS}/maple`, id: "claude-maple-0" };

export const clone = (x) => JSON.parse(JSON.stringify(x));
const base = () => clone(fx.stations);
export const byId = (stations, id) => stations.find((s) => s.id === id);

/// A station of its own, `cedar`'s overview with its every id its own and no share of another's.
function unrelated(i) {
  const s = clone(byId(fx.stations, "cedar"));
  const id = `cedar-u${i}`;
  s.id = id;
  s.name = `Cedar ${i}`;
  s.online = true;
  const o = s.overview;
  for (const p of o.profiles) {
    p.id = `${p.id}-u${i}`;
    if (p.email) p.email = `u${i}.${p.email}`;
    if (p.share) p.share = { id: `${p.share.id}-u${i}`, role: "host", host: id, users: [] };
    p.usedBy = (p.usedBy ?? []).map((c) => `${c}-u${i}`);
  }
  for (const c of o.connects) c.id = `${c.id}-u${i}`;
  return s;
}

/// The workspace grown `n` along `dim`.
export function workspaceOf(dim, n) {
  const stations = base();
  const maple = byId(stations, "maple");
  if (dim === "stations") {
    for (let i = 0; i < n; i++) stations.push(unrelated(i));
  } else if (dim === "entities") {
    const lone = maple.overview.profiles.find((p) => !p.share && p.id !== VIEWED.id);
    for (let i = 0; i < n; i++) {
      const p = clone(lone);
      p.id = `${lone.id}-e${i}`;
      p.email = `e${i}@acme.dev`;
      p.name = `${lone.name} ${i}`;
      maple.overview.profiles.push(p);
      const c = clone(maple.overview.connects[0]);
      c.id = `${c.id}-e${i}`;
      c.name = `${c.name} ${i}`;
      maple.overview.connects.push(c);
    }
  } else if (dim === "members") {
    const host = maple.overview.profiles.find((p) => p.id === VIEWED.id);
    for (let i = 0; i < n; i++) {
      const s = unrelated(1000 + i);
      const copy = clone(host);
      copy.id = `copy-${i}`;
      copy.share = { id: host.share.id, role: "user", host: "maple", reachable: true };
      copy.serves = true;
      copy.usedBy = [];
      s.overview.profiles = [copy];
      stations.push(s);
      host.share.users.push(s.id);
      if (Array.isArray(host.share.allow)) host.share.allow.push(s.id);
    }
  } else if (dim === "width") {
    maple.overview.agentEnv = [{ name: "WIDE", value: "x".repeat(n) }];
    const other = maple.overview.profiles.find((p) => !p.share && p.id !== VIEWED.id);
    other.notes = "y".repeat(n);
  }
  return stations;
}

/// A raw `PIONPROF 1` profile's managed objects made and their bytes (`core-alloc-gate.test.mjs`' reading of it).
export function totalsOf(raw) {
  let count = 0;
  let bytes = 0;
  if (!raw.startsWith("PIONPROF 1\n")) throw new Error(`not a whole PIONPROF 1 profile: ${raw.slice(0, 80)}`);
  for (const line of raw.split("\n")) {
    const f = line.split(" ");
    if (f[0] !== "TAG") continue;
    if (f.length < 14 || !/^\d+$/.test(f[2]) || !/^\d+$/.test(f[3])) throw new Error(`a TAG line cut or spoilt: ${line}`);
    count += Number(f[2]);
    bytes += Number(f[3]);
  }
  return { count, bytes };
}

/// A database the TypeScript core made, its overviews written as it writes them.
export function dbOf(dir, stations, name) {
  const file = path.join(dir, `${name}.sqlite`);
  fs.rmSync(file, { force: true });
  const db = nodeSql(file);
  migrate(db);
  for (const s of stations) db.run("INSERT INTO station (address, kind, json, confirmed) VALUES (?, 'overview', ?, 1)", [`${WS}/${s.id}`, JSON.stringify(s.overview)]);
  return { db, file };
}

/// The workspace's record, as the cloud says it.
const wsView = (stations) => ({ id: WS, name: "Acme", rev: 1, members: [{ sub: "s1", email: "me@x.com", role: "owner" }], stations: stations.map((s) => ({ id: s.id, name: s.name, online: s.online, joined: true })) });

/// This core on `db`: signed in, its workspace's stations linked (no sync begun: what is read is what is kept).
export async function opened(pion, db, stations) {
  const call = (op, args) => pion.call(db, op, args, false);
  const me = { user: { sub: "s1", email: "me@x.com", name: "Me" }, workspaces: [{ id: WS, name: "Acme", role: "owner" }], relay_urls: [] };
  await call("viewwork.open", { workspace: WS, station: VIEWED.station, email: "me@x.com", sub: "s1", openAccount: true, startMs: fx.now, me });
  for (const s of stations) await call("viewwork.attachStation", { station: `${WS}/${s.id}`, workspace: WS, online: s.online });
  await call("viewwork.cloudWorkspace", { value: wsView(stations) });
}

/// What subscribing `topic` said: its values, by subscription, in order.
const valuesOf = (frames, id) => frames.filter((f) => f.id === id && "value" in f).map((f) => f.value);

let subId = 100;
/// `topic` subscribed and counted: its first value, every frame said meanwhile, what it asked of the database.
export async function read(pion, db, topic) {
  const id = ++subId;
  pion.log = [];
  const r = await pion.call(db, "viewwork.wire", { msg: { id, subscribe: topic } });
  const log = pion.log;
  pion.log = null;
  return { id, frames: r.ok, values: valuesOf(r.ok, id), count: r.count, log };
}

let snapId = 0;
/// The instructions SQLite runs for each of `logs`' statements, run again on one copy of `db` as it stands (it stands
/// the same for each: reads write nothing, as each is held to), each log's apart.
export async function vmStepsOf(dir, db, logs) {
  const snap = path.join(dir, `snap-${process.pid}-${workerTag()}-${++snapId}.sqlite`);
  fs.writeFileSync(snap, db.raw.serialize());
  const run = promisify(execFile)("python3", ["-I", "-c", VM_STEPS, snap]);
  run.child.stdin.end(JSON.stringify(logs.map((log) => log.filter((l) => l.op === "sql.all").map((l) => [l.sql, l.params]))));
  const { stdout } = await run;
  fs.rmSync(snap, { force: true });
  return JSON.parse(stdout);
}
const workerTag = () => (isMainThread ? "main" : `${workerData.dim}-${workerData.n}`);

const VM_STEPS = String.raw`
import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
n = [0]
def tick():
    n[0] += 1
    return 0
db.set_progress_handler(tick, 1)
out = []
for log in json.load(sys.stdin):
    steps = 0
    for sql, params in log:
        before = n[0]
        db.execute(sql, params).fetchall()
        steps += n[0] - before
    out.append(steps)
print(json.dumps(out))
`;

/// A list's value as said but each row's `where` (the stations its account is usable on, by name: what the row says
/// grows with them, held apart below), in bytes.
function wireBut(value) {
  if (!value || !Array.isArray(value.items)) return Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
  const items = value.items.map(({ where, ...rest }) => rest);
  return Buffer.byteLength(JSON.stringify({ ...value, items }), "utf8");
}

/// What one read cost, as judged: statements, rows and bytes read, instructions, bytes said (and of a list, but its
/// rows' `where`, and how many rows), other frames, writes.
export async function costOf(dir, db, r) {
  return costsOf(dir, db, [r]).then((c) => c[0]);
}

/// `costOf` of each of `rs`, read of one database as it stands.
export async function costsOf(dir, db, rs) {
  const vms = await vmStepsOf(dir, db, rs.map((r) => r.log));
  return rs.map((r, i) => costWith(r, vms[i]));
}

function costWith(r, vm) {
  const v = r.values[0] ?? null;
  return {
    statements: r.count.statements,
    rows: r.count.rows,
    bytes: r.count.bytes,
    writes: r.count.writes,
    vm,
    wire: Buffer.byteLength(JSON.stringify(v), "utf8"),
    ...(v && Array.isArray(v.items) ? { wireBut: wireBut(v), items: v.items.length, said: v.items.length + (v.machineLogins ?? []).length } : {}),
    others: r.frames.filter((f) => f.id !== r.id).length,
    values: r.values.length,
  };
}

/// The reads an account's page makes once its accounts are kept whole.
export const READS = [
  ["detail", { topic: "profileDetail", scope: WS, station: VIEWED.station, id: VIEWED.id }],
  ["detailByKey", null],
  ["places", { topic: "profilePlaces", scope: WS, station: VIEWED.station, id: VIEWED.id, rows: 8 }],
  ["list", { topic: "profiles", scope: WS, rows: 8 }],
];
/// The accounts' list whole (every reader of it but a window: the sidebar, settings, the overview, sharing), read
/// apart in a process of its own: what it reads and allocates grows with the accounts it lists alone.
const WHOLE = { topic: "profiles", scope: WS };

/// The window of 8 the viewed account's row is first in (its `cursor`), found by windows of 200 and the one window
/// up to it: none where it is in the first.
async function cursorTo(pion, db, key, what) {
  let cursor;
  for (let pages = 0; ; pages++) {
    const w = (await read(pion, db, { topic: "profiles", scope: WS, rows: 200, ...(cursor ? { cursor } : {}) })).values[0];
    const at = w.items.findIndex((x) => x.key === key);
    if (at === 0) return cursor;
    if (at > 0) {
      const upto = (await read(pion, db, { topic: "profiles", scope: WS, rows: at, ...(cursor ? { cursor } : {}) })).values[0];
      assert.ok(upto.cursor, `${what}: a window up to the viewed account's row says where it ends`);
      return upto.cursor;
    }
    assert.ok(w.cursor && pages < 100, `${what}: the viewed account's row is in a window of the list`);
    cursor = w.cursor;
  }
}

/// A profiled `parity_cli` (`o.profBin`) on `db`, its reads counted from once it is reset (`viewwork.profReset`) to its
/// exit: `before` run first (what any page reads first in a run, the accounts made whole), then `rounds` rounds of
/// `reads`, the first's costs kept.
async function profiled(o, db, stations, out, before, reads) {
  const env = { ...process.env, PION_PROF_OUT: out, PION_PROF_MODES: "6", PION_PROF_SAMPLE_RATE: "1000000" };
  delete env.PION_PROF_INHERIT;
  const pion = new Pion(o.profBin, env);
  const first = [];
  try {
    await opened(pion, db, stations);
    await before(pion);
    await pion.call(db, "viewwork.profReset", {}, false);
    for (let i = 0; i < ALLOC_READS; i++) {
      for (const [name, topic, check] of reads()) {
        const r = await read(pion, db, topic);
        if (i > 0) continue;
        check(r);
        first.push([name, r]);
      }
    }
  } finally {
    await pion.finished();
  }
  const counted = await costsOf(o.dir, db, first.map((x) => x[1]));
  const costs = Object.fromEntries(first.map((x, i) => [x[0], counted[i]]));
  const alloc = totalsOf(fs.readFileSync(out, "utf8"));
  return { costs, alloc: { count: alloc.count / ALLOC_READS, bytes: alloc.bytes / ALLOC_READS } };
}

/// The workspace grown `n` along `dim`, its account's page read where its kept accounts are whole: what each read cost,
/// and what its reads allocated, counted by the profiled `parity_cli` from once its accounts are kept whole, on a
/// database this core never kept accounts of. Then the list whole, read by another run on it as a later run opens it
/// (its stations' links coming as they were: nothing made again), counted apart.
export async function measure(dim, n, o) {
  const stations = workspaceOf(dim, n);
  const { db } = dbOf(o.dir, stations, `${dim}-${n}`);
  let key;
  let listed;
  const page = await profiled(o, db, stations, path.join(o.dir, `${dim}-${n}.pionprof.raw`), async (pion) => {
    const cold = await read(pion, db, READS[0][1]);
    assert.equal(cold.values[0]?.state, "notReady", `${dim} ${n}: a database this core never kept accounts of: not ready first`);
    assert.equal(cold.values.at(-1)?.state, "fresh", `${dim} ${n}: made whole in the turns after it was asked`);
    key = cold.values.at(-1).key;
    // (the window the viewed account's row is in, wherever the dimension puts it)
    const cursor = await cursorTo(pion, db, key, `${dim} ${n}`);
    listed = { topic: "profiles", scope: WS, rows: 8, ...(cursor ? { cursor } : {}) };
  }, () => READS.map(([name, topic]) => [name, name === "detailByKey" ? { topic: "profileDetail", scope: WS, key } : name === "list" ? listed : topic, (r) => {
    if (name === "list") {
      assert.ok(r.values[0]?.items?.length > 0, `${dim} ${n} list: a window of it`);
      assert.ok(r.values[0].items.some((x) => x.key === key), `${dim} ${n} list: the window read has the viewed account's row`);
    } else assert.equal(r.values[0]?.state, "fresh", `${dim} ${n} ${name}: fresh`);
  }]));
  const whole = await profiled(o, db, stations, path.join(o.dir, `${dim}-${n}-whole.pionprof.raw`), async (pion) => {
    const later = await read(pion, db, READS[0][1]);
    assert.equal(later.values[0]?.state, "fresh", `${dim} ${n}: a later run on what was kept whole: fresh at once, nothing made again`);
    assert.equal(later.count.writes, 0, `${dim} ${n}: a later run's first page writes nothing`);
  }, () => [["whole", WHOLE, (r) => {
    assert.ok(r.values[0]?.items?.length > 0, `${dim} ${n} whole: the accounts listed`);
    assert.ok(r.values[0].items.some((x) => x.key === key), `${dim} ${n} whole: the viewed account's row in it`);
    assert.equal(r.values[0].total, undefined, `${dim} ${n} whole: the list whole, no window of it`);
  }]]);
  db.close();
  return { ...page.costs, alloc: page.alloc, whole: whole.costs.whole, wholeAlloc: whole.alloc };
}

/// `measure` in a worker thread of its own: what it counted, or what failed it.
export function measureIn(dim, n, o) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { dim, n, o } });
    w.once("message", (m) => (m.ok ? resolve(m.ok) : reject(Object.assign(new Error(m.err), { stack: m.stack }))));
    w.once("error", reject);
    w.once("exit", (code) => code !== 0 && reject(new Error(`${dim} ${n}: its worker exited ${code}`)));
  });
}

if (!isMainThread && workerData?.dim) {
  measure(workerData.dim, workerData.n, workerData.o).then(
    (ok) => parentPort.postMessage({ ok }),
    (e) => parentPort.postMessage({ err: String(e?.message ?? e), stack: e?.stack }),
  );
}
