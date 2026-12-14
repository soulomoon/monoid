// An account's page and the accounts' list held to what they read whole, at the host's door, as the workspace grows
// along each way it can (`cc_pc_accounts.pion`, `cc_topics_profile_detail.pion`, `cc_topics_profiles_window.pion`): no
// number here is of a clock or a machine.
//
// The workspace is the real-size one (`fixtures/pc-scale.json.br`, `client/core-ts/test/real-size.ts`'s overviews,
// written by `scripts/gen-pc-scale-fixture.mjs`), each database made by the TypeScript core's own `migrate` and its
// overviews written as that core writes them, then opened by this core (`parity_cli`'s `viewwork.*`, its `sql.*` asked
// of the test's `node:sqlite`): a database this core never kept accounts of. It grows, one way at a time, from a
// size to ten times it, the account's page holding what it shows the same:
//
//   stations   stations of the workspace none of the account's profiles is on (5 → 50 more)
//   entities   profiles and connects of the account's own station that are not the account (20 → 200 more)
//   members    copies of the account's share on stations of their own (10 → 100; its page shows 8)
//   width      one value of the account's own station grown wide (1 KB → 256 KB)
//
// For each, an account's page (`profileDetail`, by its station and id and by its key), a page of where it may be used
// (`profilePlaces`), a window of the accounts' list (`profiles` with `rows`) and the list whole (`profiles`, what every
// other reader of it reads, by a later run on what was kept whole) are read where the kept accounts are whole, each read counted
// whole: the statements asked, the rows and bytes they gave, the virtual machine's instructions SQLite ran for them
// (each statement run again, with what it was given, on a copy of the database as it stood, by Python's `sqlite3`
// with a progress handler called at every instruction), what this core allocated for it (`parity_cli` built
// `--profile=alloc`, the reads' count apart from the rest's), the bytes said, and what else was said meanwhile. At ten
// times, every one of them is as at one (statements and rows exactly; instructions, bytes and allocations within
// `SLACK`), what an account's page says at most 8 KB, and nothing else said. A list's rows each say the stations their
// account is usable on (`where`, as the TypeScript core says it): what they say but that is held as the rest. The list
// whole says one row an account, so where the accounts grow with the workspace (more stations of their own, more
// profiles) it is held to what it reads and allocates for each row it says. The judging is tested too: a scan slipped
// into what was read, a page said that was not asked, an allocation that grows, a row that says more, each must fail it.
//
// What the kept accounts are is held to the core's own (`profile`, and the list made whole as before, held to the
// TypeScript core's by `parity-real-size`): every account, by its key and by each of its members, its members, owners,
// lender and the stations it may be used on, and the list whole as kept, as the workspace changes (a station's
// whitelist turned on where the account has no copy, an overview written by the other core, a making cut short).
//
// Each size of each way is measured in a worker thread of its own (`pc-scale-gate-support.mjs`), beside the tests.
//
// One station's event, as the sidebar's stations (`stations`) and a new chat's page (`newChat`) held open take it, is
// held the same way (`stations-scale-gate-support.mjs`): each kind of event costs as much at 120 stations as at 12 (its
// statements, writes, overview bytes read and stations' rows made within 5 %), and one that changes neither page (a
// machine's reading whose row says the same, a tick no page reads) makes neither again.
//
//   PIONC=<pionc> node --test pion/client-core/test/pc-scale-gate.test.mjs
//   PC_GATE_PRINT=1 ... (prints what was counted)

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Pion, nodeSql } from "./parity-b6d2-budgets-support.mjs";
import { DIMS, READS, VIEWED, WS, byId, clone, costOf, dbOf, measureIn, opened, read, workspaceOf } from "./pc-scale-gate-support.mjs";
import { SIZES, eventsAt, stationsFaults } from "./stations-scale-gate-support.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/// How far over its count at one size a count at ten may come (instructions, bytes, allocations).
const SLACK = 0.1;
/// The most an account's page says.
const DETAIL_BYTES = 8192;
/// What any topic says at most (`client/core-ts/test/topic-bytes.test.ts`).
const TOPIC_BYTES = 32 * 1024;

let dir;
let bin;
let profBin;
/// Every dimension's measuring, begun once.
const measured = {};

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-scale-gate-"));
  bin = process.env.PION_PARITY_BIN ?? path.join(dir, "parity_cli");
  if (!process.env.PION_PARITY_BIN) execFileSync(pionc(), ["build", "--release", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
  // (the same objects linked with the profiling runtime, counting what each allocation is: no other build)
  profBin = path.join(dir, "parity_cli_alloc");
  const env = { ...process.env };
  delete env.PION_RT_LIB;
  execFileSync(pionc(), ["build", "--release", "--profile=alloc", "-o", profBin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit", env });
  // (every dimension measured beside the tests that come first, each size a worker of its own)
  allMeasured().catch(() => {});
});

after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function pionc() {
  const real = process.env.PION_CI_COMPILER ?? process.env.PIONC;
  if (real) return real;
  const pin = fs.readFileSync(path.join(repoRoot, "pion/app/TOOLCHAIN"), "utf8").trim();
  const pinned = path.join(os.homedir(), ".cache/pion-ui-toolchain", pin, "bin/pionc");
  return fs.existsSync(pinned) ? pinned : path.join(os.homedir(), ".pion/bin/pionc");
}

/// What a list read may say more of at ten times: its rows' `where` (held apart as `wireBut`, the rest of it).
const LIST_WIRE = new Set(["list", "whole"]);
/// What the list whole is held to for each thing it says (an account's row, a station's logins offered), where it says
/// more of them at ten times: what it asks and is given, and the instructions run for it.
const PER_SAID = new Set(["statements", "rows", "vm"]);
/// What it is held to for each byte it says, then: the bytes it reads, what it allocates.
const PER_BYTE = new Set(["bytes", "count"]);

/// Where the reads at ten times cost more than at one: what fails the gate.
export function faultsOf(dim, small, big) {
  const faults = [];
  // (the list whole saying more at ten times, more accounts or more stations offering their logins: held to each
  // thing it says and each byte, never to more; what it says is what the workspace is)
  const grown = small.whole && big.whole && big.whole.said > small.whole.said;
  for (const name of Object.keys(small)) {
    const a = small[name];
    const b = big[name];
    const whole = name === "whole" || name === "wholeAlloc";
    for (const k of Object.keys(a)) {
      // (a list's row says every station its account is usable on, `where`, as the TypeScript core says it: what it
      // says but that is `wireBut`, held as the rest; the whole of it held to the topic's cap below)
      if (LIST_WIRE.has(name) && k === "wire") continue;
      if (k === "items" || k === "said") {
        if (name === "list" && b[k] > a[k]) faults.push(`${dim} ${name} ${k}: ${a[k]} → ${b[k]}`);
        continue;
      }
      if (whole && grown) {
        const per = PER_SAID.has(k) ? ["thing said", small.whole.said, big.whole.said] : PER_BYTE.has(k) || name === "wholeAlloc" ? ["byte said", small.whole.wire, big.whole.wire] : null;
        if (k === "wireBut") continue;
        if (per) {
          const was = a[k] / per[1];
          const now = b[k] / per[2];
          if (now > was * (1 + SLACK)) faults.push(`${dim} ${name} ${k} a ${per[0]}: ${was.toFixed(2)} → ${now.toFixed(2)} (${a[k]} → ${b[k]})`);
          continue;
        }
      }
      const most = k === "statements" || k === "rows" || k === "writes" || k === "others" || k === "values" ? a[k] : Math.ceil(a[k] * (1 + SLACK));
      if (b[k] > most) faults.push(`${dim} ${name} ${k}: ${a[k]} → ${b[k]}`);
    }
    if (name !== "alloc" && name !== "wholeAlloc") {
      if (b.writes !== 0) faults.push(`${dim} ${name}: read wrote ${b.writes}`);
      if (b.others !== 0) faults.push(`${dim} ${name}: said ${b.others} frames not asked`);
      if (b.values !== 1) faults.push(`${dim} ${name}: said ${b.values} values`);
      if (!LIST_WIRE.has(name) && name !== "places" && b.wire > DETAIL_BYTES) faults.push(`${dim} ${name}: says ${b.wire} bytes, more than ${DETAIL_BYTES}`);
      if (name === "list" && b.wire > TOPIC_BYTES) faults.push(`${dim} ${name}: says ${b.wire} bytes, more than a topic's ${TOPIC_BYTES}`);
    }
  }
  return faults;
}

/// Every dimension's two sizes measured at once (their runs of their own, side by side).
function allMeasured() {
  const o = { bin, profBin, dir };
  measured.all ??= Promise.all(Object.entries(DIMS).map(async ([dim, [small, big]]) => {
    const [a, b] = await Promise.all([measureIn(dim, small, o), measureIn(dim, big, o)]);
    if (process.env.PC_GATE_PRINT) console.log(JSON.stringify({ dim, small: a, big: b }, null, 1));
    return [dim, a, b];
  }));
  return measured.all;
}

// (the tests beside each other, as the dimensions are measured beside them: none waits on another's reads)
describe("pc-scale-gate", { concurrency: true }, () => {
  test("the judging fails a scan slipped in, a page said that was not asked, and an allocation that grows", async () => {
    const stations = workspaceOf("width", DIMS.width[0]);
    const { db } = dbOf(dir, stations, "self");
    const pion = new Pion(bin);
    try {
      await opened(pion, db, stations);
      await read(pion, db, READS[0][1]);
      const r = await read(pion, db, READS[0][1]);
      const fine = { detail: await costOf(dir, db, r) };
      // (a statement that reads a table whole, run as the read's own: its instructions counted as they ran)
      const scan = { ...r, log: [...r.log, { op: "sql.all", sql: "SELECT count(*) FROM pc_profile WHERE raw LIKE '%x%'", params: [] }] };
      const scanned = { detail: { ...(await costOf(dir, db, scan)), statements: fine.detail.statements } };
      assert.ok(faultsOf("self", fine, scanned).some((f) => / vm: /.test(f)), "a scan's instructions fail it");
      // (another page said while this one was read)
      const noisy = { detail: { ...fine.detail, others: 1 } };
      assert.ok(faultsOf("self", fine, noisy).some((f) => /frames not asked/.test(f)), "a page said that was not asked fails it");
      // (what is allocated growing with the workspace)
      const alloc = { count: 1000, bytes: 64000 };
      assert.ok(faultsOf("self", { alloc }, { alloc: { count: 10000, bytes: 640000 } }).some((f) => /alloc count/.test(f)), "a growing allocation fails it");
      assert.deepEqual(faultsOf("self", fine, fine), [], "the same passes");
      // (a list's rows saying more but their `where`; and saying more `where` alone)
      const list = { statements: 28, rows: 35, bytes: 19000, writes: 0, vm: 1600, wire: 8000, wireBut: 6000, items: 8, others: 0, values: 1 };
      assert.ok(faultsOf("self", { list }, { list: { ...list, wire: 9000, wireBut: 7000 } }).some((f) => /list wireBut/.test(f)), "a window's rows saying more than where they may be used fails it");
      assert.deepEqual(faultsOf("self", { list }, { list: { ...list, wire: 20000 } }), [], "a window's rows saying more stations where they may be used passes");
      // (the list whole saying ten times the rows: held to each thing and byte it says; reading or allocating more for
      // each fails it, and so does reading more where it says no more)
      const whole = { ...list, items: 40, said: 42, statements: 4, rows: 120, vm: 900, bytes: 19000, wire: 40000 };
      const wholeAlloc = { count: 40000, bytes: 2000000 };
      const ten = { whole: { ...whole, items: 400, said: 420, rows: 1200, vm: 9000, bytes: 190000, wireBut: 60000, wire: 400000 }, wholeAlloc: { count: 400000, bytes: 20000000 } };
      assert.deepEqual(faultsOf("self", { whole, wholeAlloc }, ten), [], "the list whole of ten times the rows, as much for each: passes");
      assert.ok(faultsOf("self", { whole, wholeAlloc }, { ...ten, whole: { ...ten.whole, vm: 20000 } }).some((f) => /whole vm a thing said/.test(f)), "the list whole running more for each row fails it");
      assert.ok(faultsOf("self", { whole, wholeAlloc }, { ...ten, whole: { ...ten.whole, bytes: 900000 } }).some((f) => /whole bytes a byte said/.test(f)), "the list whole reading more for each byte it says fails it");
      assert.ok(faultsOf("self", { whole, wholeAlloc }, { ...ten, wholeAlloc: { count: 900000, bytes: 20000000 } }).some((f) => /wholeAlloc count a byte said/.test(f)), "the list whole allocating more for each byte it says fails it");
      assert.ok(faultsOf("self", { whole, wholeAlloc }, { whole: { ...whole, vm: 1000 }, wholeAlloc }).some((f) => /whole vm: /.test(f)), "the list whole saying as much, running more: fails it");
      assert.ok(faultsOf("self", { whole, wholeAlloc }, { whole: { ...whole, wireBut: 7000 }, wholeAlloc }).some((f) => /whole wireBut: /.test(f)), "the list whole's rows saying more but where they may be used, as many of them: fails it");
    } finally {
      pion.close();
    }
  });

  // ── what is kept is what the workspace's accounts are ──

  /// The list's windows of 5 from `cursor` on, one after another, each as first said.
  async function windowsFrom(pion, db, cursor) {
    const out = [];
    for (let n = 0; cursor && n < 100; n++) {
      const page = (await read(pion, db, { topic: "profiles", scope: WS, rows: 5, cursor })).values[0];
      out.push(...page.items);
      cursor = page.cursor;
    }
    return out;
  }

  /// The list whole as this core made it before it kept its accounts apart (`profile_rows_listed`): read where what it
  /// keeps is let go of (its view not whole, so not ready: the list made as before, the kept made whole after).
  async function wholeAsBefore(pion, db) {
    db.exec("DELETE FROM pc_view_gen");
    const r = await read(pion, db, { topic: "profiles", scope: WS });
    assert.equal(r.values.length >= 1, true, "the list whole said");
    await read(pion, db, READS[0][1]);
    return r.values[0];
  }

  /// Each account of the workspace (those of `only`'s keys, where given) as this core made it whole before (`profile`),
  /// and as it is kept: the same; and the list whole, its windows one after another. The accounts read by `pion` and,
  /// where `beside` names the workspace's stations, by two more runs beside it, each on a copy of the database as it
  /// stands (what is kept whole), as a later run opens it.
  async function sameAsWhole(pion, db, what, only, beside) {
    const rows = await wholeAsBefore(pion, db);
    assert.ok(rows.items.length > 0, `${what}: accounts listed`);
    // (the list whole as kept, where it is whole: the list made as before, every row and what it says beside)
    const kept = (await read(pion, db, { topic: "profiles", scope: WS })).values.at(-1);
    assert.deepEqual(kept, rows, `${what}: the list whole of what is kept is the list made whole as before`);
    assert.ok(rows.machineLogins.length > 0, `${what}: the machines' own logins offered, said of what is kept too`);
    // (the list a window at a time, of what is kept by its own index: the same rows in the same order)
    const windowed = [];
    let cursor;
    for (let n = 0; n < 100; n++) {
      const page = (await read(pion, db, { topic: "profiles", scope: WS, rows: 5, ...(cursor ? { cursor } : {}) })).values.at(-1);
      assert.equal(page.total, rows.items.length, `${what}: its total`);
      assert.equal(page.attention, rows.attention, `${what}: how many need a look`);
      windowed.push(...page.items);
      cursor = page.cursor;
      if (!cursor) break;
    }
    assert.deepEqual(windowed, rows.items, `${what}: the list's windows, one after another, are the list`);
    const asking = rows.items.filter((row) => !only || only.includes(row.key));
    const runs = [[pion, db]];
    try {
      if (beside) {
        for (let i = 0; i < 2; i++) {
          const file = path.join(dir, `same-beside-${i}.sqlite`);
          fs.writeFileSync(file, db.raw.serialize());
          runs.push([new Pion(bin), nodeSql(file)]);
        }
        await Promise.all(runs.slice(1).map(([run, copy]) => opened(run, copy, beside)));
      }
      await Promise.all(runs.map(([run, on], i) => accountsAsWhole(run, on, what, asking.filter((_, j) => j % runs.length === i))));
    } finally {
      for (const [run, copy] of runs.slice(1)) {
        run.close();
        copy.close();
      }
    }
  }

  /// Each of `rows`' accounts as `profile` makes it whole and as it is kept (`sameAsWhole`), read by `pion`.
  async function accountsAsWhole(pion, db, what, rows) {
    for (const row of rows) {
      const whole = (await read(pion, db, { topic: "profile", scope: WS, key: row.key })).values[0];
      const kept = (await read(pion, db, { topic: "profileDetail", scope: WS, key: row.key })).values.at(-1);
      assert.equal(kept.state, "fresh", `${what} ${row.key}: fresh`);
      const a = kept.account;
      const members = whole.members;
      // (a host's words name the first 8 stations it lends to, a page's worth: the rest are its own page's to list)
      const lent = (m, k) => (m.about === k.about || (m.about.startsWith(k.about) && k.about.split("、").length >= 8) ? { ...m, about: k.about } : m);
      const shown = members.slice(0, 8).map((m, i) => (a.items[i] ? lent(m, a.items[i]) : m));
      const owners = members.filter((m) => m.role !== "user").length;
      assert.deepEqual(
        { key: a.key, group: a.group, title: a.title, members: a.members, owners: a.owners, several: a.several, items: a.items, station: kept.station.station, profile: kept.profile.id },
        { key: whole.key, group: whole.group, title: whole.title, members: members.length, owners, several: owners > 1, items: shown, station: whole.station, profile: whole.profile.id },
        `${what} ${row.key}: the account as made whole`,
      );
      const lender = members.find((m) => m.role === "host");
      assert.deepEqual(a.lender ?? null, lender && a.lender ? lent(lender, a.lender) : lender ?? null, `${what} ${row.key}: its host's member`);
      const places = (await read(pion, db, { topic: "profilePlaces", scope: WS, key: row.key, rows: 200 })).values.at(-1);
      assert.deepEqual(places.items.map(({ allowed, ...x }) => x), whole.stations, `${what} ${row.key}: the stations it may be used on`);
      // (each member's page of it, where it has few; else its first, one between and its last)
      const asked = members.length <= 3 ? members : [members[0], members[Math.floor(members.length / 2)], members.at(-1)];
      for (const m of asked) {
        const at = (await read(pion, db, { topic: "profileDetail", scope: WS, station: m.station, id: m.profileId })).values.at(-1);
        assert.equal(at.key, row.key, `${what} ${m.station}/${m.profileId}: of ${row.key}`);
      }
    }
  }

  test("what is kept of the workspace's accounts is what they are, as it changes", async () => {
    const stations = workspaceOf("members", 12);
    // (an account shared to follow the whitelist, with a station of no copy of it whose whitelist is turned on below)
    const maple = byId(stations, "maple");
    const auto = maple.overview.profiles.find((p) => p.id === "claude-maple-1");
    auto.share = { ...auto.share, allowAuto: true };
    delete auto.share.allow;
    const { db } = dbOf(dir, stations, "same");
    let pion = new Pion(bin);
    try {
      await opened(pion, db, stations);
      // (a window read before its accounts were ever kept whole, made of the list whole; the next of what is kept:
      // one cursor, no row left out or said twice)
      const cold = (await read(pion, db, { topic: "profiles", scope: WS, rows: 5 })).values[0];
      assert.ok(cold.cursor && cold.items.length === 5, "not ready: a window of the list made whole");
      const madeNow = await read(pion, db, READS[0][1]);
      assert.equal(madeNow.values.at(-1).state, "fresh", "then kept whole");
      const whole = (await wholeAsBefore(pion, db)).items;
      assert.deepEqual([...cold.items, ...(await windowsFrom(pion, db, cold.cursor))], whole, "a window not ready, then the kept list's after it: the list");
      // (and the other way: a window of what is kept, then one of the list made whole again, its view let go of)
      const warm = (await read(pion, db, { topic: "profiles", scope: WS, rows: 5 })).values[0];
      db.exec("DELETE FROM pc_view_gen");
      const next = (await read(pion, db, { topic: "profiles", scope: WS, rows: 5, cursor: warm.cursor })).values[0];
      assert.deepEqual([...warm.items, ...next.items, ...(next.cursor ? await windowsFrom(pion, db, next.cursor) : [])], whole, "a window of what is kept, then the list made whole's after it: the list");
      await read(pion, db, READS[0][1]);
      await sameAsWhole(pion, db, "made", undefined, stations);
      // (a station of no copy of it on the whitelist now: where the account may be used moves)
      const cedar = clone(byId(stations, "cedar").overview);
      cedar.autoChats = { ...cedar.autoChats, enabled: !cedar.autoChats?.enabled };
      await pion.call(db, "viewwork.stationEvent", { station: `${WS}/cedar`, event: "overview", body: cedar }, false);
      const after = (await read(pion, db, { topic: "profile", scope: WS, station: VIEWED.station, id: "claude-maple-1" })).values[0];
      const afterPlaces = (await read(pion, db, { topic: "profilePlaces", scope: WS, station: VIEWED.station, id: "claude-maple-1", rows: 200 })).values.at(-1);
      assert.deepEqual(afterPlaces.items.map(({ allowed, ...x }) => x), after.stations, "whitelisted: the stations it may be used on, as made whole");
      const follows = (await read(pion, db, { topic: "profilePlaces", scope: WS, station: VIEWED.station, id: "claude-maple-1", rows: 200 })).values.at(-1);
      assert.equal(follows.items.find((x) => x.id === "cedar").allowed, cedar.autoChats.enabled === true, "a station of no copy on the whitelist: allowed as it is on it");
      // (the other core wrote an overview while this one was not looking: stale till read again)
      const renamed = clone(maple.overview);
      renamed.profiles.find((p) => p.id === VIEWED.id).name = "Renamed";
      db.run("UPDATE station SET json = ? WHERE address = ? AND kind = 'overview'", [JSON.stringify(renamed), VIEWED.station]);
      const stale = await read(pion, db, READS[0][1]);
      assert.equal(stale.values[0].state, "stale", "written by the other core: stale first");
      assert.equal(stale.values.at(-1).state, "fresh", "then made whole");
      assert.equal(stale.values.at(-1).profile.name, "Renamed", "what it wrote");
      pion.close();
      // (a making cut short: its view not written whole, what it made left, every station marked)
      const cut = db.all("SELECT key FROM pc_account ORDER BY ws, key LIMIT 3").map((r) => r[0]);
      db.exec("DELETE FROM pc_view_gen; INSERT OR IGNORE INTO pc_dirty (address) SELECT address FROM station WHERE kind = 'overview'; DELETE FROM pc_account WHERE key IN (SELECT key FROM pc_account ORDER BY ws, key LIMIT 3)");
      pion = new Pion(bin);
      await opened(pion, db, stations);
      const again = await read(pion, db, READS[0][1]);
      assert.equal(again.values[0].state, "notReady", "a making cut short: not ready");
      assert.equal(again.values.at(-1).state, "fresh", "made whole again");
      // (the list whole, and the accounts the making left out made again: the rest are as the first making's above)
      await sameAsWhole(pion, db, "made again", cut);
      pion.close();
      // (a run after, what the run before kept whole: the viewed account's station goes down before anything is read)
      pion = new Pion(bin);
      await opened(pion, db, stations);
      await pion.call(db, "viewwork.link", { station: VIEWED.station, state: "offline" }, false);
      const down = await read(pion, db, READS[0][1]);
      assert.equal(down.values[0].state, "stale", "a station's link moved before the kept view was read: stale, never fresh");
      assert.equal(down.values.at(-1).state, "fresh", "then made whole of it");
      assert.equal(down.values.at(-1).station.online, false, "its station said down");
      await sameAsWhole(pion, db, "a station down as a run began", [down.values.at(-1).key]);
    } finally {
      pion.close();
    }
  });

  // (one station's event as the sidebar's stations and a new chat's page, both held, take it: each kind of event as much
  // at 120 stations as at 12, and one that changes neither page makes neither again: `stations-scale-gate-support.mjs`)
  test("one station's event costs the stations' list and a new chat's page as much at 120 stations as at 12", async () => {
    const [a, b] = await Promise.all(SIZES.map((n) => eventsAt(bin, dir, n)));
    if (process.env.PC_GATE_PRINT) console.log(JSON.stringify({ stations: { small: a, big: b } }, null, 1));
    assert.deepEqual(stationsFaults(a, b), []);
    // (the judging itself: a count that grows past 1.05x, a recompute on an irrelevant event, or a write on a zero-write event fails)
    const grown = structuredClone(b);
    grown[0].statements = Math.max(a[0].statements + 2, Math.ceil(a[0].statements * 1.1));
    assert.ok(stationsFaults(a, grown).length > 0, "grown statements must fail");
    const recomputed = structuredClone(b);
    recomputed[0].newChatRuns = 1;
    assert.ok(stationsFaults(a, recomputed).length > 0, "irrelevant event recomputing must fail");
    const wrote = structuredClone(b);
    wrote[1].writes = 1;
    assert.ok(stationsFaults(a, wrote).length > 0, "zero-write event writing must fail");
    const unacc = structuredClone(b);
    unacc[0].unaccounted = 1;
    assert.ok(stationsFaults(a, unacc).length > 0, "unaccounted station row reset must fail");
    const missingUnacc = structuredClone(b);
    missingUnacc[0].unaccounted = undefined;
    assert.ok(stationsFaults(a, missingUnacc).length > 0, "missing unaccounted counter must fail");
    const silentMove = structuredClone(b);
    const moveIdx = silentMove.findIndex((r) => r.moves);
    silentMove[moveIdx].saidNewChat = 0;
    silentMove[moveIdx].newChatRuns = 0;
    assert.ok(stationsFaults(a, silentMove).length > 0, "moving event missing newChat refresh must fail");
    const dupFrame = structuredClone(b);
    dupFrame[moveIdx].saidNewChat = 2;
    assert.ok(stationsFaults(a, dupFrame).length > 0, "duplicate frame on moving event must fail");
    const missingSaid = structuredClone(b);
    missingSaid[moveIdx].saidNewChat = undefined;
    assert.ok(stationsFaults(a, missingSaid).length > 0, "missing saidNewChat must fail");
    const badPayload = structuredClone(b);
    badPayload[moveIdx].payloadOk = false;
    assert.ok(stationsFaults(a, badPayload).length > 0, "moving event with payloadOk=false must fail");
  });

  test("the model panel pages through an OpenRouter catalog under the frame cap", async () => {
    const stations = workspaceOf("stations", 5);
    const { overview } = byId(stations, "maple");
    const id = "openrouter-maple-0";
    const profile = overview.profiles.find((p) => p.id === id);
    const models = Array.from({ length: 334 }, (_, i) => `example/openrouter-model-${i}`);
    const disabled = models[0];
    Object.assign(profile, { models: models.slice(1), named: [disabled], check: { ...profile.check, models }, disabledModels: [disabled] });
    overview.profileModelDelta = true;
    const { db } = dbOf(dir, stations, "model-pages");
    const pion = new Pion(bin);
    try {
      await opened(pion, db, stations);
      const target = { scope: WS, station: VIEWED.station, id };
      const detail = (await read(pion, db, { topic: "profileDetail", ...target })).values.at(-1);
      assert.equal(detail.profile.id, id);
      assert.equal(detail.profile.availableCount, models.length);
      assert.equal(detail.profile.check?.models, undefined);
      assert.ok(Buffer.byteLength(JSON.stringify(detail)) <= DETAIL_BYTES);
      const rows = [];
      let cursor;
      do {
        const value = (await read(pion, db, { topic: "profileModels", ...target, ...(cursor ? { cursor } : {}) })).values.at(-1);
        assert.equal(value.state, "fresh");
        assert.equal(value.profileModelDelta, true);
        assert.equal(value.totalCount, cursor ? undefined : models.length);
        assert.equal(value.enabledCount, cursor ? undefined : models.length - 1);
        assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 24 * 1024);
        rows.push(...value.items);
        assert.equal(value.hasMore, !!value.nextCursor);
        if (value.nextCursor) assert.ok(Number(value.nextCursor) > Number(cursor ?? 0));
        cursor = value.nextCursor;
      } while (cursor);
      assert.deepEqual(rows.map((r) => r.id).sort(), models.sort());
      assert.deepEqual(rows.filter((r) => r.disabled).map((r) => r.id), [disabled]);
    } finally {
      pion.close();
    }
  });

  // (the dimensions measured as the tests above ran: begun in `before`)
  for (const dim of Object.keys(DIMS)) {
    test(`an account's page reads as much at ten times the workspace's ${dim} as at one`, async () => {
      const [, a, b] = (await allMeasured()).find(([d]) => d === dim);
      assert.deepEqual(faultsOf(dim, a, b), []);
    });
  }
});
