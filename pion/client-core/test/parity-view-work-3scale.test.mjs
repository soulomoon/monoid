// Run the 3-scale view-work & ranked-search scaling suite independently so it runs in parallel with
// `parity-real-size.test.mjs` and `parity-b6d2-budgets.test.mjs` under `node --test`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { backup, DatabaseSync } from "node:sqlite";
import { brotliDecompressSync } from "node:zlib";
import { Pion, buildPion, nodeSql } from "./parity-b6d2-budgets-support.mjs";
import { setupRig, runViewWork3Scale } from "./view-work-3scale.mjs";

let dir;
let bin;

before(() => {
  bin = process.env.PION_PARITY_BIN;
  if (!bin) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-view-work-3scale-"));
    const p = buildPion(dir);
    p.close();
    bin = path.join(dir, "parity_cli");
  }
});

after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test("view-work [1] 3-scale 49/49 causes stay O(1)-in-held on ranked search and emit verified frames", { timeout: 180_000 }, async () => {
  await runViewWork3Scale(bin);
});

test("chat page reads follow one committed chat across a burst", async () => {
  const read = (name) => brotliDecompressSync(fs.readFileSync(new URL("./fixtures/view-work/" + name, import.meta.url)));
  const [scale] = JSON.parse(read("corpus.json.br")).scales;
  const station = scale.chatStation;
  const thread = scale.chatThread;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "page-reads-"));
  const dbPath = path.join(tmp, "held.db");
  const pion = new Pion(bin);
  try {
    fs.writeFileSync(dbPath, read(scale.dbFile));
    const db = new DatabaseSync(dbPath);
    const row = (th) => JSON.parse(db.prepare("SELECT json FROM chat WHERE station=? AND thread=? AND archived=0").get(station, th).json);
    const a = row(thread);
    const b = row(2009);
    db.close();
    assert.equal(b.agents[0].process, "running");
    b.agents[0].process = "cold";
    const assertStopped = () => {
      const held = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const saved = held.prepare("SELECT running, state, json FROM chat WHERE station=? AND thread=? AND archived=0").get(station, b.thread);
        assert.equal(saved.running, 0);
        assert.notEqual(saved.state, "run");
        assert.equal(JSON.parse(saved.json).agents[0].process, "cold");
      } finally {
        held.close();
      }
    };
    assert.notEqual(a.id, b.id);
    const run = structuredClone(scale.runs.find((r) => r.long));
    const file = { name: "shot.png", path: "/w/k1/shot.png", size: 10 };
    const entries = run.initialEntries.entries;
    const person = entries.findLast((e) => e.authorKind === "person");
    for (const e of entries) if (e.authorKind === "person") e.author = "U-PAGE-VIEWER";
    person.attachments = [file];
    const names = ["chatOutline", "chatLetters", "chatThings", "imageNear", "imageNear"];
    run.asked = names.map((topic) => ({
      name: topic, windowRows: null,
      subscribe: { topic, station, thread, ...(topic === "imageNear" && { path: file.path }) },
    }));
    for (let i = 1; i <= 32; i++) {
      run.asked.push({ name: "extra" + i, windowRows: null, subscribe: { topic: "chatRow", station: "ws/cedar", session: "k-cedar-" + i } });
    }
    const { call, first } = await setupRig(pion, dbPath, scale, run);
    assert.equal(new Set(first.filter((f) => f.value !== undefined).map((f) => f.id)).size, run.asked.length);
    const image = first.find((f) => f.id === 103).value;
    assert.ok(image.count >= 1);
    const work = async () => (await call("viewwork.pageWork", {})).ok;
    await call("viewwork.advance", { ms: 1000 });
    await work();
    const frames = [];
    const send = async (op, args) => frames.push(...(await call("viewwork." + op, args)).ok);
    await send("stationEvent", { station, event: "chat-shared", body: b });
    assertStopped();
    const overview = (set) => send("stationEvent", { station, event: "overview-patch", body: { set } });
    await overview({ counts: { running: 0 } });
    await overview({ disk: { free: 12345, total: 98765 } });
    for (let i = 0; i < 32; i++) {
      await send("sharedDelta", { station, rows: [{ ...b, title: "B" + i }], gone: [] });
    }
    await send("advance", { ms: 1000 });
    assertStopped();
    const unrelated = await work();
    assert.deepEqual(unrelated, {}, "no unrelated evaluation or history read");
    assert.deepEqual(frames.filter((f) => f.id >= 100 && f.id < 105), []);
    await overview({ slackUsers: ["U-PAGE-VIEWER"] });
    const people = await work();
    for (const [i, name] of names.entries()) assert.equal(people["sub/" + (100 + i)], 1, name + " reads slackUsers");
    const valueOf = (id, field) => {
      const changed = frames.filter((f) => f.id === id);
      assert.equal(changed.length, 1, JSON.stringify(changed).slice(0, 300));
      const f = changed[0];
      return f.value?.[field] ?? f.delta?.find((d) => d.path[0] === field)?.set;
    };
    assert.equal(first.find((f) => f.id === 100).value.others, true);
    assert.equal(valueOf(100, "others"), false);
    frames.length = 0;
    await send("sharedDelta", { station, rows: [{ ...a, title: "updated A" }], gone: [] });
    await send("advance", { ms: 1000 });
    const rowWork = await work();
    for (const [i, name] of names.entries()) assert.equal(rowWork["sub/" + (100 + i)], 1, name + " own row");
    frames.length = 0;
    const last = run.initialEntries.last + 1;
    const msg = { ...person, thread, n: last, ts: "1001.000301", text: "next", at: scale.base + 1,
      attachments: [{ ...file, path: "/w/k1/next.png", name: "next.png" }] };
    await send("entries", { station, thread, last, entries: [msg] });
    await send("advance", { ms: 1000 });
    const own = await work();
    for (const [i, name] of names.entries()) assert.equal(own["sub/" + (100 + i)], 1, name);
    for (const id of [103, 104]) {
      assert.equal(valueOf(id, "count"), image.count + 1);
      assert.equal(valueOf(id, "after")?.name, "next.png");
    }
    const payload = (id) => frames.filter((f) => f.id === id).map(({ value, delta }) => ({ value, delta }));
    assert.deepEqual(payload(103), payload(104));
    // One new person, one legacy-letter candidate read and one media read.
    // Both image subscriptions use the same order, with no additional rows.
    assert.equal(own["person/100"], 1);
    assert.equal(own["entry/101"], 1);
    assert.equal(own["entry/102"], 1);
    assert.equal(own.history, 3);
    assert.equal(own.candidates, 1);
    assert.equal(own.thingsMerged, 1);
    assert.equal(own.thingsVisited, 1);
    assert.equal(own.imageNear, 2);
    assert.equal(own.imageVisits, 1);
    for (const id of [103, 104]) assert.equal(own["entry/" + id], undefined);
    for (const offset of [2, 1]) {
      frames.length = 0;
      const n = last + offset;
      await send("entries", { station, thread, last: last + 2, entries: [
        { ...msg, n, ts: "1001.000" + n, at: msg.at + offset, attachments: [] },
      ] });
      await send("advance", { ms: 1000 });
      const filled = await work();
      for (const [i, name] of names.entries()) assert.equal(filled["sub/" + (100 + i)], 1, name + " gap " + offset);
      assert.equal(valueOf(100, "whole"), offset === 1);
    }
    frames.length = 0;
    await send("stationEvent", { station, event: "thread-removed", body: { id: thread } });
    await send("advance", { ms: 1000 });
    const removed = await work();
    for (const [i, name] of names.entries()) {
      const id = 100 + i;
      assert.equal(removed["sub/" + id], 1, name + " deletion");
      assert.deepEqual(frames.filter((f) => f.id === id).map((f) => f.error?.code), ["http_404"]);
    }
  } finally {
    await pion.finished();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a linked title changes the parent only, a kept preview changes the session image", async () => {
  const read = (name) => brotliDecompressSync(fs.readFileSync(new URL("./fixtures/view-work/" + name, import.meta.url)));
  const [scale] = JSON.parse(read("corpus.json.br")).scales;
  const { chatStation: station, chatThread: thread } = scale;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "page-linked-"));
  const dbPath = path.join(tmp, "held.db");
  const pion = new Pion(bin);
  try {
    fs.writeFileSync(dbPath, read(scale.dbFile));
    const db = new DatabaseSync(dbPath);
    const rows = db.prepare("SELECT json FROM chat WHERE station=? AND archived=0 AND thread != ? ORDER BY id LIMIT 32")
      .all(station, thread).map((r) => JSON.parse(r.json));
    const session = db.prepare("SELECT session FROM chat WHERE station=? AND archived=0 AND thread=?").get(station, thread).session;
    db.close();
    const ref = rows.findIndex((r) => r.id === "k-maple-12");
    assert.ok(ref >= 0 && ref < 8);
    assert.equal(rows.length, 32);
    const run = structuredClone(scale.runs.find((r) => r.long));
    const files = ["left.png", "right.png"].map((name) => ({ name, path: "/w/k1/" + name, size: 100 }));
    const last = run.initialEntries.entries.findLast((e) => e.authorKind === "person" && e.author === scale.email);
    last.text += "\n[Earlier chat](https://app.still.fail/o/ws/maple/k-maple-12)";
    last.attachments = files;
    const topics = ["chatOutline", "chatLetters", "chatThings", "imageNear", "imageNear", "chat"];
    run.asked = topics.map((topic, i) => ({
      name: topic + i, windowRows: null,
      subscribe: { topic, station, ...(i === 4 ? { session } : { thread }), ...(topic === "imageNear" && { path: files[0].path }) },
    }));
    const { call, first } = await setupRig(pion, dbPath, scale, run);
    const near = first.find((f) => f.id === 104).value;
    assert.equal(near.after.name, files[1].name);
    assert.ok(near.after.owner && !near.after.held);
    const parent = first.find((f) => f.id === 105).value;
    assert.ok(parent.messages.some((m) => m.chats?.some((c) => c.title === rows[ref].title)));
    await call("viewwork.advance", { ms: 1000 });
    const work = async () => (await call("viewwork.pageWork", {})).ok;
    await work();
    for (const size of [8, 32]) {
      for (const split of [false, true]) {
        const changed = rows.slice(0, size).map((r, i) => ({ ...r, title: "linked-" + size + "-" + split + "-" + i }));
        const frames = [];
        for (const batch of split ? changed.map((r) => [r]) : [changed]) {
          frames.push(...(await call("viewwork.sharedDelta", { station, rows: batch, gone: [] })).ok);
        }
        frames.push(...(await call("viewwork.advance", { ms: 1000 })).ok);
        assert.deepEqual(await work(), {}, "no page work for linked titles");
        assert.deepEqual(frames.filter((f) => f.id !== 105), []);
        assert.ok(JSON.stringify(frames).includes(changed[ref].title), "parent shows the updated link");
      }
    }
    const keep = async (name) => (await call("viewwork.keepFile", { station, session: near.after.owner, name })).ok;
    await keep("unused.png");
    assert.deepEqual(await work(), {});
    const held = (await keep(files[1].name)).filter((f) => f.id === 104);
    assert.equal(held.length, 1);
    assert.ok(held[0].value?.after?.held || held[0].delta?.some((op) =>
      op.path[0] === "after" && (op.set?.held || (op.path[1] === "held" && op.set === true))));
    assert.deepEqual(await work(), { imageNear: 1, "sub/104": 1 });
    const fresh = (await call("viewwork.wire", { msg: { id: 106, subscribe: run.asked[4].subscribe } })).ok.find((f) => f.id === 106).value;
    const shown = held[0].value ?? (await call("collections.applyKeyed", { value: near, ops: held[0].delta })).ok;
    assert.deepEqual(shown, fresh);
  } finally {
    await pion.finished();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Classify the main aggregates only. An overlay point read or latest lookup
// on the same tables is not a recount, nor is a write to a bucket.
function summaryRead(sql) {
  if (!sql.startsWith("SELECT ")) return;
  if (sql.startsWith("SELECT b.station, sum(b.n), sum(b.run) FROM chat_counts AS b")) return "counts";
  if (sql.startsWith("SELECT json_group_array(json_array(b.station,") && sql.includes("FROM chat_counts AS b")) return "groups";
  if (sql.startsWith("SELECT (CASE WHEN b.project_null") && sql.includes("FROM chat_counts WHERE")) return "projects";
  if (sql.includes("SELECT count(*),sum(c.state IS 'run')")) return "counts";
  if (sql.includes("SELECT count(*),sum(t.state IS 'run')")) return "tagCounts";
  if (sql.startsWith("SELECT json_group_array(json_array(st, proj, cn, run, ask, done, latest, alert, active))")) {
    return sql.includes("FROM chat_tag AS t") ? "tagGroups" : "groups";
  }
  if (sql.startsWith("SELECT c.project, count(*)") && sql.includes("GROUP BY c.project")) return "projects";
}

test("chat list counts follow committed runs inside and outside both windows", async () => {
  const fixture = (name) => brotliDecompressSync(fs.readFileSync(new URL(`fixtures/view-work/${name}`, import.meta.url)));
  const scale = JSON.parse(fixture("corpus.json.br")).scales[0];
  const station = scale.chatStation;
  const run = { ...scale.runs[0], long: true, initialEntries: { entries: [] },
    asked: scale.runs[0].asked.filter(a => ["chats", "chats grouped"].includes(a.name)) };
  const seed = fixture(scale.dbFile);
  const scans = [];
  for (const factor of [1, 3, 10]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "list-counts-"));
    const file = path.join(tmp, "held.db");
    fs.writeFileSync(file, seed);
    const db = nodeSql(file);
    const pion = new Pion(bin);
    try {
      const n = db.all("SELECT count(*) FROM chat WHERE station = ?", [station])[0][0];
      db.run(`WITH RECURSIVE ids(i) AS (SELECT 1 WHERE ?1 > 0 UNION ALL SELECT i+1 FROM ids WHERE i < ?1)
        INSERT INTO chat (station, id, archived, ord, json)
        SELECT ?2, 'extra-'||i, 0, i, json_object('id', 'extra-'||i, 'agents', json_array()) FROM ids`, [(factor - 1) * n, station]);
      const body = JSON.parse(db.all("SELECT json FROM chat WHERE station = ? AND archived = 0 AND thread = 2009", [station])[0][0]);
      assert.equal(body.agents[0].process, "running");
      let elapsed = 0;
      const advance = () => {
        elapsed += 1000;
        return pion.call(db, "viewwork.advance", { ms: 1000 });
      };
      const held = new Map();
      const apply = async (frames) => {
        for (const f of frames) {
          if (f.value) held.set(f.id, f.value);
          if (f.delta) held.set(f.id, (await pion.call(db, "collections.applyKeyed", { value: held.get(f.id), ops: f.delta }, false)).ok);
        }
      };
      pion.log = [];
      // Answer the same driver's SQL over its pipe to count the exact aggregate statements.
      const rig = await setupRig({ call: async (_, op, args) => {
        const resp = await pion.call(db, op, args, false);
        if (Array.isArray(resp.ok)) await apply(resp.ok);
        return resp;
      } }, undefined, scale, run);
      const ids = [...rig.ids.keys()];
      assert.equal(ids.length, 2);
      for (const kind of ["counts", "groups"]) assert.ok(pion.log.some(({ sql }) => summaryRead(sql) === kind), "cold " + kind);
      pion.log = null;
      const visible = () => ids.map(id => JSON.stringify(held.get(id)).includes('"' + body.id + '"'));
      assert.deepEqual(visible(), [false, true]);
      for (const [process, move] of [["cold", false], ["running", true], ["cold", false]]) {
        body.agents[0].process = process;
        if (move) body.lastActiveAt = scale.base + 20_000;
        pion.log = [];
        const step = await pion.call(db, "viewwork.stationEvent", { station, event: "chat-shared", body });
        const tail = await advance();
        const frames = [...step.ok, ...tail.ok];
        const counts = pion.log.filter(({ sql }) => summaryRead(sql) === "counts" || summaryRead(sql) === "tagCounts");
        const groups = pion.log.filter(({ sql }) => summaryRead(sql) === "groups" || summaryRead(sql) === "tagGroups");
        scans.push([counts.length, groups.length]);
        const work = Object.fromEntries(["statements", "rows", "bytes", "writes", "writtenBytes"].map(k => [k, step.count[k] + tail.count[k]]));
        console.log(JSON.stringify({ held: n * factor, process, move, ...work, scans: scans.at(-1), frames: frames.map(f => f.id) }));
        pion.log = null;
        await apply(frames);
        assert.equal(db.all("SELECT running FROM chat WHERE station=? AND archived=0 AND id=?", [station, body.id])[0][0], Number(process === "running"));
        const inside = body.lastActiveAt > scale.base;
        assert.deepEqual(visible(), [inside, process === "running"]);
        assert.ok(frames.some(f => f.id === ids[1]));
        if (inside) assert.ok(frames.some(f => f.id === ids[0]));
        await compareFresh();
      }
      if (factor === 1) {
        // Do not warm either cache from a new subscription between these commits.
        const peer = scale.up.find(st => st !== station);
        const insert = { id: "other-list-row", thread: 97001, tags: ["probe"], project: "p", agents: [], lastActiveAt: scale.base + 1 };
        pion.log = [];
        for (const [st, row, process] of [[station, body, "running"], [peer, insert, "running"],
          [station, body, "cold"], [peer, insert, "cold"]]) {
          row.agents = [{ key: row.id, process }];
          const step = await pion.call(db, "viewwork.stationEvent", { station: st, event: "chat-shared", body: row });
          const tail = await advance();
          await apply([...step.ok, ...tail.ok]);
          assert.equal(db.all("SELECT running FROM chat WHERE station=? AND archived=0 AND id=?", [st, row.id])[0][0], Number(process === "running"));
        }
        assert.ok(!pion.log.some(({ sql }) => summaryRead(sql) === "counts" || summaryRead(sql) === "groups"));
        pion.log = null;
        await compareFresh();

        // A pin writes the peer's rows without a RowTold. Other stations stay warm.
        pion.log = [];
        const pin = await pion.call(db, "viewwork.stationEvent", { station: peer, event: "pin", body: { session: insert.id, at: scale.base } });
        const drain = await advance();
        const pinned = pion.log.filter(({ sql }) => summaryRead(sql) === "counts").flatMap(log => JSON.parse(log.params[0]));
        assert.deepEqual([...new Set(pinned)], [peer]);
        pion.log = null;
        await apply([...pin.ok, ...drain.ok]);
        await compareFresh();

        // An unrelated write can precede a burst with no active row to tell.
        // The peer's dirty key cannot identify the station of the missing write.
        const archived = { id: "archive-only", archived: true, agents: [] };
        for (const gap of [false, true]) {
          if (gap) {
            assert.equal(db.run(`DELETE FROM chat WHERE station=? AND archived=0 AND id=(
              SELECT id FROM chat WHERE station=? AND archived=0 AND coalesce(hidden,0)=0 AND coalesce(led,0)=0
              ORDER BY last_active,id LIMIT 1)`, [station, station]), 1);
          }
          archived.title = gap ? "second" : "first";
          pion.log = [];
          const step = await pion.call(db, "viewwork.stationEvent", { station: peer, event: "chat-shared", body: archived });
          const tail = await advance();
          const counted = pion.log.filter(({ sql }) => summaryRead(sql) === "counts").map(log => JSON.parse(log.params[0]));
          console.log(JSON.stringify({ gap, counted, frames: [...step.ok, ...tail.ok].map(f => f.id) }));
          pion.log = null;
          await apply([...step.ok, ...tail.ok]);
          assert.equal(counted.flat().includes(station), gap, "check the station of the untracked deletion");
          await compareFresh();
        }

        // While the tag table is incomplete, the old JSON still names this tag.
        // Only the next write adds the row to the tag index.
        // Opening this legacy fixture schedules a rebuild. Refill through the
        // actual JSON update trigger before testing the complete table.
        db.run("UPDATE chat SET json=json WHERE json_type(json,'$.tags')='array'");
        db.run("DELETE FROM meta WHERE key='chat_tag_rebuild'");
        const subscribe = { ...run.asked[1].subscribe, tag: "probe", project: "p" };
        for (const partial of [false, true]) {
          if (partial) {
            db.run("INSERT OR REPLACE INTO meta(key,value) VALUES ('chat_tag_rebuild','1')");
            db.run("DELETE FROM chat_tag WHERE station=? AND id=?", [peer, insert.id]);
          }
          const id = rig.nextId();
          pion.log = [];
          const begin = await rig.wire({ id, subscribe, keyed: true });
          for (const kind of ["tagCounts", "tagGroups"]) assert.ok(pion.log.some(({ sql }) => summaryRead(sql) === kind), "cold " + kind);
          pion.log = null;
          assert.equal(JSON.stringify(begin.ok.find(f => f.id === id).value).includes(insert.id), !partial);
          await compareCold([{ subscribe, windowRows: null }], [held.get(id)]);
          insert.agents[0].process = partial ? "cold" : "running";
          pion.log = [];
          const update = await pion.call(db, "viewwork.stationEvent", { station: peer, event: "chat-shared", body: insert });
          const tail = await advance();
          const tags = pion.log.filter(({ sql }) => summaryRead(sql) === "tagCounts").flatMap(log => JSON.parse(log.params[0]));
          assert.deepEqual([...new Set(tags)], partial ? [peer] : []);
          const groups = pion.log.filter(({ sql }) => summaryRead(sql) === "tagGroups").flatMap(log => JSON.parse(log.params[0]));
          assert.deepEqual([...new Set(groups)], partial ? [peer] : []);
          pion.log = null;
          await apply([...update.ok, ...tail.ok]);
          await compareCold([{ subscribe, windowRows: null }], [held.get(id)]);
          const check = rig.nextId();
          const fresh = await rig.wire({ id: check, subscribe, keyed: true });
          assert.deepEqual(held.get(id), fresh.ok.find(f => f.id === check).value);
          assert.ok(JSON.stringify(held.get(id)).includes(insert.id));
          await rig.wire({ id, unsubscribe: true });
          await rig.wire({ id: check, unsubscribe: true });
        }
        // An offscreen removal changes the counts but leaves the keys alone.
        // A visible removal must fetch its replacement, once per window even
        // when both the commit and the frame drain ask for it.
        for (const inside of [false, true]) {
          const id = inside ? "delete-inside" : "delete-outside";
          const row = { id, thread: 97003, agents: inside ? [{ key: id, process: "running" }] : [], lastActiveAt: inside ? scale.base + 50000 : 1 };
          const change = async (event, body) => {
            const step = await pion.call(db, "viewwork.stationEvent", { station, event, body });
            const tail = await advance();
            await apply([...step.ok, ...tail.ok]);
          };
          await change("chat-shared", row);
          const shown = () => ids.map(key => JSON.stringify(held.get(key)).includes('"' + id + '"'));
          assert.deepEqual(shown(), [inside, inside]);
          pion.log = [];
          await change("chat-shared-removed", { id });
          // Include the recent prefix, station pages, ties and the single-slot refill.
          // The overlay lookup has the same columns but no LIMIT.
          const windows = pion.log.filter(({ sql }) =>
            /^SELECT station, *archived, *id, *pinned_at, *last_active, *ord\b/.test(sql.replace(/\b[ct]\./g, "")) &&
            sql.includes("ORDER BY") && sql.includes("LIMIT"));
          pion.log = null;
          console.log(JSON.stringify({ inside, windows: windows.length, reads: windows }));
          assert.equal(windows.length, inside ? 2 : 0);
          assert.deepEqual(shown(), [false, false]);
          await compareFresh();
        }
      }
      async function compareFresh() {
        // A new subscription on the same core can share the list's counts.
        await compareCold(run.asked, ids.map(id => held.get(id)));
        for (const [i, item] of run.asked.entries()) {
          const id = rig.nextId();
          const fresh = await pion.call(db, "viewwork.wire", { msg: { id, subscribe: item.subscribe, keyed: true } });
          assert.deepEqual(held.get(ids[i]), fresh.ok.find(f => f.id === id)?.value);
          await pion.call(db, "viewwork.wire", { msg: { id, unsubscribe: true } });
        }
      }
      async function compareCold(items, expected) {
        // Set up the same clock, stations and viewer on the seed alone. In particular,
        // setupRig writes marks and can start maintenance on an incomplete tag index.
        const bootFile = path.join(tmp, "boot.db");
        fs.writeFileSync(bootFile, seed);
        const boot = nodeSql(bootFile);
        const cold = new Pion(bin);
        try {
          await setupRig({ call: (_, op, args) => cold.call(boot, op, args, false) }, undefined, scale, { ...run, asked: [] });
          await cold.call(boot, "viewwork.advance", { ms: elapsed });
          // Only the subscriptions see the committed snapshot. Keep it read-only
          // and invalidate the driver's caches for the change of database.
          const file = path.join(tmp, "cold.db");
          await backup(db.raw, file);
          const copy = nodeSql(file);
          try {
            copy.raw.exec("PRAGMA query_only = ON");
            await cold.call(copy, "budget.clearRowCaches", {});
            const wire = msg => cold.call(copy, "viewwork.wire", { msg });
            for (const [i, { subscribe, windowRows }] of items.entries()) {
              const id = 101 + 2 * i;
              if (windowRows !== null) {
                const { topic, ...params } = subscribe;
                await wire({ id: id - 1, call: "chats.window", params: { ...params, rows: windowRows } });
              }
              cold.log = [];
              const fresh = await wire({ id, subscribe, keyed: true });
              const reads = cold.log.map(({ sql }) => summaryRead(sql)).filter(Boolean);
              console.log(JSON.stringify({ elapsed, windowRows, reads }));
              assert.ok(reads.includes(subscribe.tag ? "tagCounts" : "counts"), "control re-counted");
              if (subscribe.groupBy) assert.ok(reads.includes(subscribe.tag ? "tagGroups" : "groups"), "control re-grouped");
              const value = fresh.ok.find(f => f.id === id)?.value;
              assert.ok(value);
              assert.deepEqual(expected[i], value);
            }
            assert.deepEqual(copy.all("SELECT total_changes()"), [[0]]);
          } finally { copy.close(); }
        } finally {
          boot.close();
          await cold.finished();
        }
      }
    } finally {
      await pion.finished();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  assert.deepEqual(scans, Array(9).fill([0, 0]));
});

test("chat list renders reuse the confirmed stations' parts and list markers", async () => {
  const fixture = (name) => brotliDecompressSync(fs.readFileSync(new URL(`fixtures/view-work/${name}`, import.meta.url)));
  const one = JSON.parse(fixture("corpus.json.br")).scales[0];
  for (const n of [5, 15]) {
    const scale = structuredClone(one);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "list-stations-"));
    const file = path.join(tmp, "held.db");
    fs.writeFileSync(file, fixture(scale.dbFile));
    const db = nodeSql(file);
    const pion = new Pion(bin);
    try {
      const station = scale.chatStation;
      for (let i = scale.wsView.stations.length; i < n; i++) {
        const id = `extra-${i}`;
        scale.wsView.stations.push({ ...scale.wsView.stations[1], id, name: id });
        const address = "ws/" + id;
        scale.up.push(address);
        db.run("INSERT INTO station(address,kind,json,confirmed) SELECT ?,kind,json,confirmed FROM station WHERE address=? AND kind='overview'", [address, station]);
      }
      const run = { ...scale.runs[0], long: true, initialEntries: { entries: [] },
        asked: scale.runs[0].asked.filter(a => ["chats", "chats grouped"].includes(a.name)) };
      const body = JSON.parse(db.all("SELECT json FROM chat WHERE station=? AND archived=0 AND thread=2009", [station])[0][0]);
      // Attaching stations can read parts in another workspace. Measure from the first subscription.
      const { first, ids } = await setupRig({
        call: (_, op, args) => {
          if (op === "viewwork.wireBatch") pion.log = [];
          return pion.call(db, op, args, false);
        },
      }, undefined, scale, run);
      assert.deepEqual([...ids.values()], ["chats", "chats grouped"]);
      assert.deepEqual(first.filter(f => f.value !== undefined).map(f => f.id).sort(), [...ids.keys()].sort());
      const parts = () => pion.log.filter(x => x.sql.startsWith("SELECT part IS NOT NULL, part FROM station_part"));
      const listed = () => pion.log.filter(x => x.sql === "SELECT 1 FROM list WHERE station = ? AND list = 'chats'");
      const expected = new Set(scale.wsView.stations.map(s => "ws/" + s.id));
      assert.equal(expected.size, n);
      // (a part attaching already read is held beneath, `store::station_part_source`: the first render reads each
      // listed station's part at most once, and no other station's)
      const firstParts = parts().map(x => x.params[0]);
      assert.ok(firstParts.every(a => expected.has(a)), JSON.stringify(firstParts));
      assert.equal(new Set(firstParts).size, firstParts.length);
      assert.deepEqual(new Set(listed().map(x => x.params[0])), expected);
      for (const process of ["cold", "running"]) {
        body.agents[0].process = process;
        pion.log = [];
        const step = await pion.call(db, "viewwork.stationEvent", { station, event: "chat-shared", body });
        const tail = await pion.call(db, "viewwork.advance", { ms: 1000 });
        const work = Object.fromEntries(["statements", "rows", "bytes", "writes", "writtenBytes"].map(k => [k, step.count[k] + tail.count[k]]));
        const frames = [...step.ok, ...tail.ok];
        console.log(JSON.stringify({ stations: n, process, ...work, parts: parts().length, listed: listed().length, frames: frames.map(f => f.id) }));
        assert.ok(frames.some(f => f.id === 103));
        assert.equal(parts().length, 0);
        // The transaction checks this one station before it writes.
        assert.deepEqual(listed().map(x => x.params[0]), [station]);
      }
    } finally {
      await pion.finished();
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});
