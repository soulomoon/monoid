import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { applyKeyed } from "../../../client/core-ts/src/collections.ts";
import { formerAccountCases } from "./former-account-cases.mjs";

export function registerRestartTests({ Loopback, Core, signedIn, onAbort, settle, viewOf, untilFile, WS, STATION_ID, BUILD }) {
  test("offline restart shows the kept workspace list and station roster", { timeout: 30_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-offline-workspaces-"));
    const cloud = await new Loopback().listen();
    const procs = [];
    t.after(async () => {
      await Promise.all(procs.map(core => core.stop()));
      await cloud.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    signedIn(dir, cloud);
    const start = async () => {
      const core = new Core(dir, cloud.origin);
      procs.push(core);
      const first = await core.waitFor(m => m.auth || m.fatal);
      assert.ok(first.auth, JSON.stringify(first));
      return core;
    };
    const first = await start();
    first.send({ id: 4, subscribe: { topic: "workspaces" } });
    await first.waitFor(m => m.id === 4 && Array.isArray(viewOf(first, 4)) && viewOf(first, 4).find(group => group.account?.sub === "u-live")?.loaded === true);
    await settle(first, cloud);
    const synced = await first.call(1, "cloud.sync", { workspace: WS });
    assert.equal(synced.ok?.stations, 1, JSON.stringify(synced));
    first.proc.stdin.end();
    await first.exited;
    cloud.cloudDown = true;
    const offline = await start();
    offline.send({ id: 2, subscribe: { topic: "workspaces" } });
    offline.send({ id: 3, subscribe: { topic: "workspace", workspace: WS } });
    const list = (await offline.waitFor(m => m.id === 2 && m.value)).value;
    const view = (await offline.waitFor(m => m.id === 3 && m.value)).value;
    assert.equal(list.find(group => group.account.sub === "u-live")?.workspaces[0]?.id, WS);
    assert.equal(list.find(group => group.account.sub === "u-live")?.loaded, false);
    assert.equal(view.stations[0]?.id, STATION_ID);
  });

  test("a sign-out queues each former credential and a signed-out restart retries the refused key", { timeout: 30_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-credential-delete-"));
    const cloud = await new Loopback().listen();
    const procs = [];
    t.after(async () => {
      await Promise.all(procs.map(p => p.stop()));
      await cloud.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    signedIn(dir, cloud);
    const key = "credential/u-live/old";
    const file = k => path.join(dir, encodeURIComponent(k));
    const choice = file("device/choice");
    fs.writeFileSync(choice, JSON.stringify({ "credWorkspaces/u-live": ["old"], keep: 9 }));
    fs.mkdirSync(file(key));
    fs.writeFileSync(file(key + "/others"), "old record");
    const start = async () => {
      const core = new Core(dir, cloud.origin);
      procs.push(core);
      assert.ok((await core.waitFor(m => m.auth || m.fatal)).auth);
      return core;
    };
    const first = await start();
    assert.ok(!(await first.call(1, "auth.signOut", { account: "u-live" })).error);
    first.proc.stdin.end();
    await first.exited;
    assert.equal(fs.existsSync(file(key + "/others")), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(choice)).pendingCredentialDeletes, [key]);
    fs.rmdirSync(file(key));
    fs.writeFileSync(file(key), "old record");
    const next = await start();
    next.proc.stdin.end();
    await next.exited;
    assert.equal(fs.existsSync(file(key)), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(choice)), { keep: 9 });
  });

  test("live contract: Vault startup saves the host public box and preserves unreadable device keys", { timeout: 30_000 }, async t => {
    const cloud = await new Loopback().listen();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-vault-public-keys-"));
    const procs = [];
    t.after(async () => {
      await Promise.all(procs.map(core => core.stop()));
      await cloud.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    signedIn(dir, cloud);
    const keysPath = path.join(dir, "device%2Fkeys");
    const box = "x25519:b755ced64d4a27ce32afcf199f18a3ed1f31897028b0ff6e55191ea449db2644";
    fs.writeFileSync(path.join(dir, "vault-box-pub"), box);
    fs.writeFileSync(keysPath, JSON.stringify({ extraField: true }));

    const start = async () => {
      const core = new Core(dir, cloud.origin);
      procs.push(core);
      assert.ok((await core.waitFor(m => m.auth || m.fatal)).auth);
      return core;
    };
    const first = await start();
    // At startup, the core writes the box and signer separately, in either order.
    await untilFile(keysPath, text => {
      const keys = JSON.parse(text);
      return keys.box === box && keys.signer === null;
    }, first);
    first.proc.stdin.end();
    await first.exited;
    assert.deepEqual(JSON.parse(fs.readFileSync(keysPath, "utf8")), { extraField: true, box, signer: null });
    assert.equal(fs.existsSync(path.join(dir, "secure", Buffer.from("vault-box").toString("hex") + ".user")), false);

    const unreadable = Buffer.from("{broken");
    fs.writeFileSync(keysPath, unreadable);
    const next = await start();
    next.proc.stdin.end();
    await next.exited;
    assert.deepEqual(fs.readFileSync(keysPath), unreadable);
  });

  test("confirmed 401 eviction deletes the former credentials in the running process", {timeout:30_000}, async t => {
    const cloud = await new Loopback().listen();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),"pion-401-cleanup-"));
    signedIn(dir,cloud);
    const core = new Core(dir,cloud.origin);
    t.after(async () => { await core.stop(); await cloud.close(); fs.rmSync(dir,{recursive:true,force:true}); });
    assert.ok((await core.waitFor(m => m.auth || m.fatal)).auth);
    core.send({ id: 4, subscribe: { topic: "workspaces" } });
    await core.waitFor(m => m.id === 4 && Array.isArray(viewOf(core, 4)) && viewOf(core, 4).find(group => group.account?.sub === "u-live")?.loaded === true);
    await settle(core, cloud);
    assert.equal((await core.call(1, "cloud.sync")).ok?.email, "lin@example.com");
    const name = encodeURIComponent("credential/u-live/" + WS);
    const file = path.join(dir,name);
    fs.writeFileSync(file,"old");
    cloud.revoke("s");
    assert.ok((await core.call(2,"auth.refresh")).error);
    await untilFile(path.join(dir, "accounts"), () => !fs.existsSync(file), core);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,"accounts"))),[]);
  });

  formerAccountCases(Core, Loopback, signedIn, untilFile, WS);

  test("live contract: a subscribed tail follows entries after a temporary gap closes", { timeout: 60_000 }, async t => {
    const station = await new Loopback().listen();
    station.cloudDown = true;
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-tail-"));
    signedIn(dataDir, station);
    const core = new Core(dataDir, station.origin);
    const state = { step: "connect" };
    onAbort(t, core, station, state);
    try {
      await core.waitFor(m => m.id === 0 && m.auth);
      await core.call(9, "client.device", { app: "desktop", build: BUILD });
      assert.equal((await core.call(1, "station.connect", { station: STATION_ID })).ok?.connecting, true);
      await station.heard(e => e.path === "/events");
      station.threadPage = { last: 0, entries: [] };
      const seqs = last => Array.from({ length: last }, (_, i) => i + 1);
      core.send({ id: 10, subscribe: { topic: "chat", station: STATION_ID, thread: 1 } });
      const initial = await core.waitFor(m => m.id === 10 && m.value, "open chat");
      let value = initial.value;
      let cursor = core.messages.indexOf(initial) + 1;
      for (const [ns, last, newer] of [[seqs(50), 50, false], [[52], 50, true], [[51, 53], 53, false]]) {
        const newest = ns.at(-1);
        state.step = "commit through " + newest;
        station.threadPage = { last: newest, entries: ns.map(n => ({ thread: 1, n, kind: "message", text: "Line " + n })) };
        station.pushSse("chat-changed", { thread: 1 }, "abc." + newest);
        while (value.lastEntry !== last || value.newer !== newer) {
          const frame = await core.waitFor(m => m.id === 10 && core.messages.indexOf(m) >= cursor, state.step);
          cursor = core.messages.indexOf(frame) + 1;
          value = frame.value ?? applyKeyed(value, frame.delta);
        }
        assert.deepEqual(value.messages.map(m => m.seq), seqs(last));
      }
    } finally {
      state.ended = true;
      await core.stop();
      await station.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("live contract: a bounded chat keeps its saved anchor and fills the window after a gap closes", { timeout: 60_000 }, async t => {
    const station = await new Loopback().listen();
    station.cloudDown = true;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-anchor-"));
    signedIn(dir, station);
    let core = new Core(dir, "");
    const state = { step: "seed the thread summary" };
    try {
      await core.waitFor(m => m.id === 0 && m.auth);
      core.proc.stdin.end();
      await core.exited;
      const db = new DatabaseSync(path.join(dir, "databases", "account-u-live.db"));
      try {
        db.prepare("INSERT INTO workspace(id,json) VALUES (?,?)").run(WS, JSON.stringify({ id: WS, stations: [{ id: STATION_ID }] }));
        db.prepare("INSERT INTO thread(station,id,listed,last,json) VALUES (?,1,1,400,?)")
          .run(WS + "/" + STATION_ID, JSON.stringify({ id: 1, last: 400 }));
      } finally { db.close(); }
      core = new Core(dir, station.origin);
      onAbort(t, core, station, state);
      await core.waitFor(m => m.id === 0 && m.auth);
      await core.call(1, "client.device", { app: "desktop", build: BUILD });
      const { ok } = await core.call(2, "station.connect", { station: STATION_ID });
      const target = { station: ok.station, thread: 1 };
      assert.equal(target.station, WS + "/" + STATION_ID);
      await station.heard(e => e.path === "/events");
      let callId = 100;
      const seqs = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
      const waitHeld = async (held) => {
        // Wait until the core itself sees this batch in SQLite before replacing the station reply.
        for (;;) {
          const reply = await core.call(callId++, "chat.find", { ...target, query: "" });
          assert.ok(reply.ok, JSON.stringify(reply));
          if (reply.ok.held === held) break;
        }
      };
      const commit = async (ns, held) => {
        state.step = "commit " + ns[0] + " through " + ns.at(-1);
        station.threadPage = { last: 400, entries: ns.map(n => ({ thread: 1, n, kind: "message", text: "Line " + n })) };
        station.pushSse("chat-changed", { thread: 1 }, "abc." + held);
        await waitHeld(held);
      };
      state.step = "commit 50 through 110";
      station.pushSse("thread", { id: 1, entries: seqs(50, 110).map(n => ({ thread: 1, n, kind: "message", text: "Line " + n })) }, "abc.61");
      await waitHeld(61);
      assert.equal((await core.call(3, "chat.place", { ...target, seq: 100, offset: 2 })).ok, null);
      const subscribe = id => core.send({ id, subscribe: { topic: "chat", ...target } });
      subscribe(10);
      const opening = await core.waitFor(m => m.id === 10 && m.value);
      const check = (value, last) => {
        assert.equal(value.at, 100);
        assert.deepEqual(value.messages.map(m => m.seq), seqs(50, last));
      };
      check(opening.value, 110);
      await commit(seqs(112, 149), 99);
      await commit([111], 100);
      // Wait for the active subscription itself to receive the gap-closing update (since #11600,
      // an unrelated call runs only its own work and does not drain a wake's queued refreshes).
      let active = opening.value;
      let cursor = core.messages.indexOf(opening) + 1;
      while (active.messages.at(-1)?.seq !== 149) {
        const frame = await core.waitFor(m => m.id === 10 && core.messages.indexOf(m) >= cursor, "active subscription fills gap");
        cursor = core.messages.indexOf(frame) + 1;
        active = frame.value ?? applyKeyed(active, frame.delta);
      }
      check(active, 149);
      subscribe(11);
      check((await core.waitFor(m => m.id === 11 && m.value)).value, 149);
    } finally {
      state.ended = true;
      await core.stop();
      await station.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("live contract: chat.around resolves a quoted time in one entries request", { timeout: 60_000 }, async t => {
    const station = await new Loopback().listen();
    station.cloudDown = true;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-around-"));
    signedIn(dir, station);
    let core = new Core(dir, "");
    const state = { step: "seed the latest page" };
    try {
      await core.waitFor(m => m.id === 0 && m.auth);
      core.proc.stdin.end();
      await core.exited;
      const file = path.join(dir, "databases", "account-u-live.db");
      const target = { station: WS + "/" + STATION_ID, thread: 1 };
      const ts = "001.0200 +&/#?%中";
      const page = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => {
        const n = lo + i;
        return { thread: 1, n, kind: "message", ts: n === 27 ? ts : "t" + n, text: "Line " + n };
      });
      const tail = page(151, 200);
      const db = new DatabaseSync(file);
      try {
        db.prepare("INSERT INTO workspace(id,json) VALUES (?,?)").run(WS, JSON.stringify({ id: WS, stations: [{ id: STATION_ID }] }));
        db.prepare("INSERT INTO thread(station,id,listed,last,json) VALUES (?,1,1,200,?)")
          .run(target.station, JSON.stringify({ id: 1, last: 200 }));
        const put = db.prepare("INSERT INTO entry(station,thread,n,json) VALUES (?,1,?,?)");
        for (const row of tail) put.run(target.station, row.n, JSON.stringify(row));
      } finally { db.close(); }

      core = new Core(dir, station.origin);
      onAbort(t, core, station, state);
      await core.waitFor(m => m.id === 0 && m.auth);
      await core.call(1, "client.device", { app: "desktop", build: BUILD });
      assert.equal((await core.call(2, "station.connect", { station: STATION_ID })).ok?.station, target.station);
      await station.heard(e => e.path === "/events");
      // Subscribe only after the jump so opening the chat cannot fetch the first gap.
      const entries = e => e.path === "/threads/1/entries";
      assert.equal(station.seen.filter(entries).length, 0);
      station.threadPage = { seq: 27, last: 200, entries: page(1, 76) };
      state.step = "resolve the quoted time";
      core.send({ id: 3, call: "chat.around", params: { ...target, ts } });
      const first = await station.heard(entries);
      assert.equal(first.method, "GET");
      assert.deepEqual([...first.url.searchParams], [["from", "101"], ["to", "150"], ["aroundTs", ts]]);
      assert.equal(first.url.search, "?from=101&to=150&aroundTs=" + encodeURIComponent(ts));
      assert.deepEqual((await core.reply(3)).ok, { seq: 27 });

      state.step = "read the committed window";
      core.send({ id: 10, subscribe: { topic: "chat", ...target } });
      const { value } = await core.waitFor(m => m.id === 10 && m.value);
      assert.deepEqual([value.firstEntry, value.lastEntry], [1, 76]);
      assert.deepEqual(value.messages.map(m => m.seq), station.threadPage.entries.map(row => row.n));
      assert.equal(station.seen.filter(entries).length, 1);

      // The shell holds the account database exclusively until the core exits.
      state.step = "close the core before reading the stored entries";
      core.proc.stdin.end();
      await core.exited;
      assert.equal(core.proc.exitCode, 0);
      const saved = new DatabaseSync(file, { readOnly: true });
      try {
        const held = saved.prepare("SELECT n,json FROM entry WHERE station=? AND thread=1 ORDER BY n").all(target.station);
        assert.deepEqual(held.map(row => [row.n, JSON.parse(row.json)]), [...station.threadPage.entries, ...tail].map(row => [row.n, row]));
      } finally { saved.close(); }
      assert.equal(station.seen.filter(entries).length, 1);
    } finally {
      state.ended = true;
      if (core.proc.exitCode === null && core.proc.signalCode === null) await core.stop();
      await station.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
