import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

export function registerCoreTests(openDb, getPion, putChat, writes) {
  for (const change of ["station order", "workspace role"]) {
    test("an active profiles subscription follows " + change, async () => {
      const sql = openDb("profiles-" + change + ".db");
      try {
        const pion = getPion();
        await pion.open(sql);
        const workspace = "01J5N8Y2R4N7SZ6EM8KJQRXDC8";
        const email = "lin@example.com";
        const ids = ["oak", "ash"];
        const roster = (rev, stations, role) => ({
          id: workspace, rev, role, name: "Example", stations: stations.map(id => ({ id, name: id })),
        });
        sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify(roster(1, ids, "member"))]);
        sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
          user: { sub: "s1", email }, workspaces: [{ id: workspace, role: "member" }],
        })]);
        for (const id of ids) {
          sql.run("INSERT INTO station(address,kind,json) VALUES (?,'overview',?)", [workspace + "/" + id, JSON.stringify({
            id, name: id, online: true, profiles: [{ id: "c1", name: "Account", email, runtime: "claude", enabled: true, access: { kind: "subscription" } }],
          })]);
        }
        await pion.call(sql, "budget.open", { workspace, station: workspace + "/oak", email, sub: "s1", openAccount: true, startMs: 60_000 });
        const subscribe = { topic: "profiles", scope: workspace };
        const first = (await pion.call(sql, "core.wire", { msg: { id: 1, subscribe } })).value;
        const read = value => change === "station order" ? value.items[0].station : value.manages;
        const expected = change === "station order" ? ids.map(id => workspace + "/" + id) : [false, true];
        assert.equal(read(first), expected[0]);
        const keptRows = () => sql.all("SELECT address, key, rows FROM profile_row ORDER BY address, key");
        const kept = keptRows();
        assert.equal(kept.length, 2);
        pion.ran = [];
        const next = change === "station order" ? roster(2, [...ids].reverse(), "member") : roster(2, ids, "admin");
        const frames = await pion.call(sql, "budget.cloudWorkspace", { value: next });
        frames.push(...await pion.call(sql, "budget.advance", { ms: 0 }));
        let current = first;
        for (const f of frames.filter(f => f.id === 1)) {
          current = f.value ?? await pion.call(sql, "collections.applyKeyed", { value: current, ops: f.delta });
        }
        assert.equal(read(current), expected[1], "the original subscription follows " + change + " in the same turn");
        if (change === "station order") {
          assert.ok(writes(pion.ran).every(q => !/\bprofile_row\b/.test(q)), "reordering changes only the roster projection");
          assert.deepEqual(keptRows(), kept);
        }
      } finally {
        sql.close();
      }
    });
  }

  for (const change of ["language", "joined"]) {
    test("an existing static profiles subscription follows " + change + " immediately", async () => {
      const sql = openDb("static-profiles-" + change + ".db");
      try {
        const pion = getPion();
        await pion.open(sql);
        const workspace = "01J5N8Y2R4N7SZ6EM8KJQRXDC8";
        const station = workspace + "/st";
        const email = "lin@example.com";
        const roster = joined => ({
          id: workspace, name: "Example", rev: joined ? 2 : 1, role: "owner",
          stations: [{ id: "st", name: "Studio", joined }],
        });
        sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify(roster(false))]);
        sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
          user: { sub: "s1", email }, workspaces: [{ id: workspace, role: "owner" }],
        })]);
        sql.run("INSERT INTO station(address,kind,json) VALUES (?,'overview',?)", [station, JSON.stringify({
          id: "st", name: "Studio", online: true, profiles: [{
            id: "c1", name: "Claude", runtime: "claude", access: { kind: "subscription" }, enabled: true,
            quota: { state: "ok", windows: [{ kind: "weekly", label: "Weekly", usedPercent: 40 }] },
          }],
        })]);
        await pion.call(sql, "budget.open", { workspace, station, email, sub: "s1", openAccount: true, startMs: 60_000 });
        const wire = msg => pion.call(sql, "core.wire", { msg });
        assert.ok("ok" in await wire({ id: 10, call: "prefs.set", params: { language: "en" } }));
        const subscribe = { topic: "profiles", scope: workspace };
        const first = (await wire({ id: 1, subscribe })).value;
        const read = value => change === "joined" ? value.items[0].usable : value.items[0].profile.quota.windows[0].label;
        const expected = change === "joined" ? [true, false] : ["Weekly", "每周"];
        assert.equal(read(first), expected[0]);
        const kept = sql.all("SELECT key, rows FROM profile_row WHERE address=?", [station]);
        assert.equal(kept.length, 1);
        pion.ran = [];
        const frames = [];
        if (change === "joined") {
          frames.push(...await pion.call(sql, "budget.cloudWorkspace", { value: roster(true) }));
        } else {
          assert.ok("ok" in await wire({ id: 11, call: "prefs.set", params: { language: "zh" } }));
        }
        frames.push(...await pion.call(sql, "budget.advance", { ms: 0 }));
        let current = first;
        for (const frame of frames.filter(f => f.id === 1)) {
          current = frame.value ?? await pion.call(sql, "collections.applyKeyed", { value: current, ops: frame.delta });
        }
        assert.equal(read(current), expected[1], "the original subscription reflects the change before the next minute");
        if (change === "joined") {
          assert.ok(writes(pion.ran).every(q => !/\bprofile_row\b/.test(q)), "joining changes only the roster projection");
          assert.deepEqual(sql.all("SELECT key, rows FROM profile_row WHERE address=?", [station]), kept);
        }
      } finally {
        sql.close();
      }
    });
  }

  test("rewording a message timestamp sends the Markdown tree already prepared for its text", async () => {
    const sql = openDb("markdown-identity.db");
    const pion = getPion();
    const station = "ws/st";
    const now = Date.UTC(2026, 9, 6, 12);
    try {
      await pion.open(sql);
      sql.run("INSERT INTO workspace(id,json) VALUES ('ws',?)", [JSON.stringify({
        id: "ws", role: "owner", stations: [{ id: "st" }],
      })]);
      await pion.call(sql, "budget.open", {
        workspace: "ws", station, sub: "s1", email: "lin@example.com", openAccount: true, startMs: now,
      });
      await pion.call(sql, "budget.entries", {
        thread: 1, last: 1,
        entries: [{ thread: 1, n: 1, kind: "message", authorKind: "agent", ts: "1",
          text: "一段 **粗** 和 `code`\n\n- 一\n- 二", at: now - 120_000 }],
      });
      const result = await pion.call(sql, "budget.markdownIdentity", { topic: { topic: "chat", station, thread: 1 } });
      assert.deepEqual(result, { sameTree: true, changedMessage: true });
    } finally {
      sql.close();
    }
  });

  test("a chat row follows its session even when the stored id differs", async () => {
    const sql = openDb("named-chat.db");
    const pion = getPion();
    const station = "ws/st";
    try {
      await pion.open(sql);
      sql.run("INSERT INTO workspace(id,json) VALUES ('ws',?)", [JSON.stringify({ id: "ws", role: "owner", stations: [{ id: "st" }] })]);
      const row = (id, session, title) => ({ id, session, title, agents: [], lastActiveAt: 1 });
      const first = { ...row("a", "session-a", "First"), watch: "malformed" };
      const other = row("b", "session-b", "Second");
      for (const chat of [first, other]) sql.run("INSERT INTO chat(station,id,session,title,archived,ord,json) VALUES (?,?,?,?,0,1,?)",
        [station, chat.id, chat.session, chat.title, JSON.stringify(chat)]);
      await pion.call(sql, "budget.open", { workspace: "ws", station, sub: "s1", email: "lin@example.com", openAccount: true });
      const subscribe = (id, session) => pion.call(sql, "core.wire", { msg: { id, subscribe: { topic: "chatRow", station, session } } });
      const before = (await subscribe(21, first.session)).value;
      assert.equal(before.title, "First");
      assert.equal(before.watch, undefined, "a malformed optional field does not hide a valid chat row");
      assert.equal((await subscribe(22, other.session)).value.title, "Second");
      assert.equal((await subscribe(23, "session-c")).value, null);
      const observed = [];
      const traced = { ...sql, all(query, params) {
        if (/FROM chat\b/.test(query) && /session = \?/.test(query)) observed.push(params.at(-1));
        return sql.all(query, params);
      } };
      await pion.call(traced, "budget.snapshot", { chats: [{ ...first, title: "Changed" }, row("c", "session-c", "Arrived")] });
      const frames = await pion.call(sql, "budget.advance", { ms: 0 });
      assert.deepEqual(frames.map(f => f.id), [21, 23]);
      const updated = frames[0].value ?? await pion.call(sql, "collections.applyKeyed", { value: before, ops: frames[0].delta });
      assert.equal(updated.title, "Changed");
      const arrived = frames[1].value ?? await pion.call(sql, "collections.applyKeyed", { value: null, ops: frames[1].delta });
      assert.equal(arrived.title, "Arrived");
      assert.ok(observed.includes("session-a"));
      assert.ok(!observed.includes("session-b"));
    } finally {
      sql.close();
    }
  });

  test("a sub-chat search releases the station search when its last reader changes", async () => {
    const sql = openDb("subchat-dependency.db");
    const pion = getPion();
    const station = "ws/st";
    const parent = { id: "parent", thread: 1, session: "parent", title: "Parent", agents: [] };
    const child = { id: "child", thread: 2, session: "child", title: "Example child", agents: [] };
    try {
      await pion.open(sql);
      sql.run("INSERT INTO workspace(id,json) VALUES ('ws',?)", [JSON.stringify({ id: "ws", role: "owner", stations: [{ id: "st" }] })]);
      const put = (row) => sql.run("INSERT OR REPLACE INTO chat(station,id,thread,session,archived,ord,json) VALUES (?,?,?,?,0,1,?)",
        [station, row.id, row.thread, row.session, JSON.stringify(row)]);
      put({ ...parent, opened: [{ session: "child" }] });
      put(child);
      await pion.call(sql, "budget.open", { workspace: "ws", station, email: "lin@example.com", sub: "s1", openAccount: true });
      const wire = msg => pion.call(sql, "core.wire", { msg });
      const subscribe = { topic: "chatSubchats", station, thread: 1, q: "Example" };
      assert.equal((await wire({ id: 21, subscribe })).value.reading, true);
      let value = (await wire({ id: 22, subscribe })).value;
      const apply = async (frame) => frame.value ?? pion.call(sql, "collections.applyKeyed", { value, ops: frame.delta });
      for (const frame of await pion.call(sql, "budget.advance", { ms: 200 })) {
        if (frame.id === 22) value = await apply(frame);
      }
      await wire({ id: 21, unsubscribe: true });
      const search = { topic: "stationSearch", station, q: "Example", kind: "chat,message", limit: 200 };
      assert.deepEqual((await wire({ id: 31, subscribe: search })).value, {});
      await wire({ id: 31, unsubscribe: true });
      await pion.call(sql, "budget.snapshot", { chats: [{ ...parent, opened: [] }] });
      const [updated] = await pion.call(sql, "core.refreshTopic", { topic: "chatSubchats" });
      assert.equal(updated.id, 22);
      assert.deepEqual((await apply(updated)).items, []);
      assert.equal((await wire({ id: 32, subscribe: search })).waiting, true);
    } finally {
      sql.close();
    }
  });

  test("a cloud station removal refreshes only its active thread and log readers", async () => {
    const sql = openDb("forgotten-station.db");
    const pion = getPion();
    const workspace = "01J5N8Y2R4N7SZ6EM8KJQRXDC8";
    const st = workspace + "/maple";
    const sibling = workspace + "/oak";
    const email = "lin@example.com";
    const view = (rev, ids) => ({ id: workspace, role: "owner", rev, stations: ids.map(id => ({ id })) });
    try {
      await pion.open(sql);
      sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
        user: { sub: "s1", email }, workspaces: [{ id: workspace, role: "owner" }],
      })]);
      sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify(view(1, ["maple", "oak"]))]);
      for (const addr of [st, sibling]) {
        sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,1,1,1,?)", [addr, JSON.stringify({ id: 1, title: "Example", last: 1 })]);
        sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,1,1,?)", [addr, JSON.stringify({
          n: 1, kind: "message", authorKind: "person", author: email, text: "Kept message", at: 1,
        })]);
      }
      await pion.call(sql, "budget.open", { workspace, station: st, sub: "s1", email, openAccount: true });
      const ask = (id, topic, station) => pion.call(sql, "core.wire", { msg: { id, subscribe: { topic, station, thread: 1 } } });
      assert.equal((await ask(11, "chat", st)).value.messages[0].text, "Kept message");
      assert.ok((await ask(12, "chatOutline", st)).value);
      assert.equal((await ask(13, "chat", sibling)).value.messages[0].text, "Kept message");
      sql.exec("CREATE TRIGGER prevent_entry_forget BEFORE DELETE ON entry BEGIN SELECT RAISE(ABORT, 'held'); END");
      await assert.rejects(pion.call(sql, "budget.cloudWorkspace", { value: view(2, ["oak"]) }), /held/);
      assert.deepEqual(sql.all("SELECT station FROM thread ORDER BY station").map(row => row[0]), [st, sibling]);
      assert.deepEqual(await pion.call(sql, "budget.advance", { ms: 0 }), []);
      sql.exec("DROP TRIGGER prevent_entry_forget");
      const redirects = [[st, "chat:c-old", sibling, 1, 2], [sibling, "chat:c-middle", sibling, 2, 3]];
      for (const row of redirects) sql.run("INSERT INTO moved(station,session,there_station,thread,there) VALUES (?,?,?,?,?)", row);
      const frames = await pion.call(sql, "budget.cloudWorkspace", { value: view(2, ["oak"]) });
      assert.deepEqual(frames.filter(frame => frame.id > 0).map(frame => frame.id).sort(), [11, 12]);
      assert.deepEqual(sql.all("SELECT station FROM thread ORDER BY station").map(row => row[0]), [sibling]);
      assert.deepEqual(sql.all("SELECT station FROM entry ORDER BY station").map(row => row[0]), [sibling]);
      assert.deepEqual(sql.all("SELECT station,session,there_station,thread,there FROM moved ORDER BY station"), redirects);
    } finally {
      sql.close();
    }
  });

  test("a cloud roster forgets actual SQLite inventory and aborts if it cannot read it", async () => {
    const sql = openDb("forgotten-station-inventory.db");
    const pion = getPion();
    const workspace = "01J5N8Y2R4N7SZ6EM8KJQRXDC8";
    const station = workspace + "/oak";
    const stale = workspace + "/unlisted";
    const other = workspace + "0/elsewhere";
    const email = "lin@example.com";
    const roster = rev => ({ id: workspace, role: "owner", rev, stations: [{ id: "oak" }] });
    try {
      await pion.open(sql);
      sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
        user: { sub: "s1", email }, workspaces: [{ id: workspace, role: "owner" }],
      })]);
      sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify(roster(1))]);
      for (const addr of [station, stale, other]) {
        sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,1,1,0,?)", [
          addr, JSON.stringify({ id: 1, title: "Stored", last: 0 }),
        ]);
      }
      await pion.call(sql, "budget.open", { workspace, station, sub: "s1", email, openAccount: true, startMs: 60_000 });
      const observed = { ...sql, all(query, params) {
        if (query.includes("WITH RECURSIVE station_inventory") && query.includes("FROM thread ")) throw new Error("inventory read failed");
        return sql.all(query, params);
      } };
      const commit = db => pion.call(db, "budget.cloudWorkspace", { value: roster(2) });
      await assert.rejects(commit(observed), /inventory read failed/);
      assert.equal(JSON.parse(sql.all("SELECT json FROM workspace WHERE id=?", [workspace])[0][0]).rev, 1);
      assert.deepEqual(sql.all("SELECT station FROM thread ORDER BY station"), [[station], [stale], [other]]);
      await commit(sql);
      assert.deepEqual(sql.all("SELECT station FROM thread ORDER BY station"), [[station], [other]]);
    } finally { sql.close(); }
  });

  test("a cloud station removal clears active station search results without touching the sibling", async () => {
    const sql = openDb("forgotten-station-search.db");
    const pion = getPion();
    const workspace = "01J5N8Y2R4N7SZ6EM8KJQRXDC8";
    const station = workspace + "/maple";
    const sibling = workspace + "/oak";
    const email = "lin@example.com";
    const roster = (rev, ids) => ({ id: workspace, role: "owner", rev, stations: ids.map(id => ({ id })) });
    try {
      await pion.open(sql);
      sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
        user: { sub: "s1", email }, workspaces: [{ id: workspace, role: "owner" }],
      })]);
      sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify(roster(1, ["maple", "oak"]))]);
      for (const addr of [station, sibling]) {
        sql.run("INSERT INTO station(address,kind,json) VALUES (?,'overview','{}')", [addr]);
      }
      await pion.call(sql, "budget.open", { workspace, station, sub: "s1", email, openAccount: true, startMs: 60_000 });
      for (const [index, addr] of [station, sibling].entries()) {
        await pion.call(sql, "budget.stationReplies", { station: addr, workspace, replies: [
          { path: "/search?q=example", body: { items: [addr] } },
        ] });
        assert.equal((await pion.call(sql, "core.wire", { msg: {
          id: 31 + index, subscribe: { topic: "stationSearch", station: addr, q: "example" },
        } })).waiting, true);
      }
      const initial = await pion.call(sql, "budget.advance", { ms: 150 });
      assert.deepEqual(initial.filter(f => f.id >= 31).map(f => [f.id, f.value.items]).sort(), [[31, [station]], [32, [sibling]]]);
      const removed = await pion.call(sql, "budget.cloudWorkspace", { value: roster(2, ["oak"]) });
      const cleared = removed.filter(f => f.id === 31 || f.id === 32);
      assert.deepEqual(cleared.map(f => f.id), [31], "the removed station's active search clears");
      assert.ok(cleared[0].waiting || cleared[0].error || cleared[0].value === null, JSON.stringify(cleared[0]));
      assert.equal((await pion.call(sql, "budget.advance", { ms: 150 })).some(f => f.id === 31), false);
    } finally { sql.close(); }
  });

  test("a station deleting a thread tells its active outline without reading another thread", async () => {
    const sql = openDb("removed-thread-outline.db");
    const pion = getPion();
    const station = "ws/st";
    const email = "lin@example.com";
    try {
      await pion.open(sql);
      sql.run("INSERT INTO workspace(id,json) VALUES ('ws',?)", [
        JSON.stringify({ id: "ws", role: "owner", stations: [{ id: "st" }] }),
      ]);
      for (const thread of [1, 2]) {
        sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,1,?)", [
          station, thread, JSON.stringify({ id: thread, title: "Outline " + thread, last: 1 }),
        ]);
        sql.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,1,?)", [station, thread, JSON.stringify({
          n: 1, kind: "message", authorKind: "person", author: email, text: "Message " + thread, at: 1,
        })]);
      }
      await pion.call(sql, "budget.open", { workspace: "ws", station, sub: "s1", email, openAccount: true });
      for (const thread of [1, 2]) {
        const sub = await pion.call(sql, "core.wire", { msg: {
          id: thread, subscribe: { topic: "chatOutline", station, thread },
        } });
        assert.equal(sub.value.held, 1);
      }
      const reads = [];
      const observed = { ...sql, all(query, params) {
        if (/FROM (?:entry|thread)\b/i.test(query) && params[0] === station) reads.push(params[1]);
        return sql.all(query, params);
      } };
      const frames = await pion.call(observed, "budget.stationEvent", { event: "thread-removed", body: { id: 1 } });
      assert.deepEqual(frames.map(f => [f.id, f.error?.code]), [[1, "http_404"]]);
      assert.ok(!reads.includes(2));
      assert.deepEqual(sql.all("SELECT thread FROM entry ORDER BY thread"), [[2]]);
    } finally {
      sql.close();
    }
  });

  test("workspace marks read only the changed chat at both database sizes", async () => {
    for (const count of [40, 120]) {
      const sql = openDb("marks-" + count + ".db");
      const pion = getPion();
      const station = "ws/st";
      const sibling = "other/st";
      const email = "lin@example.com";
      try {
        await pion.open(sql);
        sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
          user: { sub: "s1", email },
          workspaces: ["ws", "other"].map(id => ({ id, name: id, role: "owner" })),
        })]);
        for (const workspace of ["ws", "other"]) {
          sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify({
            id: workspace, name: workspace, role: "owner", stations: [{ id: "st", name: "Studio" }],
          })]);
        }
        const input = (id, title, mine = true) => ({ id, title, session: id, mine, unread: mine, agents: [], lastActiveAt: 60_000 });
        for (const address of [station, sibling]) {
          for (let i = 0; i < count; i++) {
            const row = input("row-" + i, "Original");
            sql.run("INSERT INTO chat(station,archived,id,ord,last_active,mine,unread,tone,json) VALUES (?,0,?,?,?,?,?,?,?)",
              [address, row.id, i, row.lastActiveAt, 1, 1, "done", JSON.stringify(row)]);
          }
        }
        putChat(sql, "unmarked", input("unmarked", "Original", false));
        await pion.call(sql, "budget.open", { workspace: "ws", station, email, sub: "s1", openAccount: true });
        const subscribe = { topic: "workspaceMarks" };
        const first = await pion.call(sql, "core.wire", { msg: { id: 11, subscribe } });
        assert.equal(first.value.workspaces.ws.unread, count);
        assert.equal(first.value.workspaces.other.unread, count);
        const reads = [];
        const observed = {
          ...sql,
          all(query, params) {
            const rows = sql.all(query, params);
            if (/c\.tone IS NOT NULL OR c\.asks = 1/.test(query) || /tone IS NOT NULL OR asks = 1/.test(query)) {
              reads.push({ params, ids: rows.map(row => row[0]) });
            }
            return rows;
          },
        };
        const refresh = () => pion.call(observed, "core.refreshTopic", { topic: "workspaceMarks" });
        assert.deepEqual(await refresh(), []);
        assert.deepEqual(reads, [], "an unchanged workspace reads no marked rows");
        for (const state of ["offline", "reconnecting", "online"]) {
          await pion.call(observed, "budget.link", { station, state });
          assert.deepEqual(await refresh(), []);
        }
        assert.deepEqual(reads, [], "link changes leave the marks alone");
        const prefs = (params) => pion.call(observed, "core.wire", { msg: { id: 91, call: "prefs.set", params } });
        assert.ok("ok" in await prefs({ workspace: "other" }));
        assert.deepEqual(await refresh(), []);
        assert.deepEqual(reads, [], "switching workspaces reads no marked rows");
        assert.ok("ok" in await prefs({ workspace: "ws" }));
        await pion.call(sql, "budget.snapshot", { chats: [input("row-1", "Changed")] });
        const changed = await refresh();
        assert.equal(changed.length, 1);
        const frame = changed[0];
        const value = frame.value ?? await pion.call(sql, "collections.applyKeyed", { value: first.value, ops: frame.delta });
        assert.equal(value.workspaces.ws.items.find(row => row.session === "row-1").title, "Changed");
        assert.deepEqual(value.workspaces.other.items, first.value.workspaces.other.items);
        assert.deepEqual(reads.map(r => r.params.at(-1)), [station]);
        assert.deepEqual(reads[0].ids, ["row-1"]);
        reads.length = 0;
        await pion.call(sql, "budget.snapshot", { chats: [input("unmarked", "Unmarked edit", false)] });
        assert.deepEqual(await refresh(), []);
        assert.deepEqual(reads.map(r => r.ids), [[]], "an unmarked change reads no marked row");
        reads.length = 0;
        assert.ok("ok" in await prefs({ badgeKinds: { done: false } }));
        const frames = (await pion.call(observed, "budget.advance", { ms: 0 })).filter(frame => frame.id === 11);
        assert.ok(frames.length > 0, "the held marks subscription receives the new badge preference");
        // Workspace switches can already have queued full values for the same subscription.
        let withoutDone = value;
        for (const frame of frames) {
          withoutDone = frame.value ?? await pion.call(sql, "collections.applyKeyed", { value: withoutDone, ops: frame.delta });
        }
        assert.equal(withoutDone.badge, 0);
        assert.equal(withoutDone.badgeKinds.done, false);
        assert.deepEqual(reads, [], "changing badge rules reuses the row parts");
      } finally {
        sql.close();
      }
    }
  });

  test("workspace marks keep a read decision and dismiss only the matching failure", async () => {
    const sql = openDb("marks-decisions.db");
    const pion = getPion();
    const station = "ws/st";
    const email = "lin@example.com";
    try {
      await pion.open(sql);
      sql.run("INSERT INTO workspace(id,json) VALUES ('ws',?)", [JSON.stringify({
        id: "ws", name: "Example", role: "owner", stations: [{ id: "st", name: "Studio" }],
      })]);
      await pion.call(sql, "budget.open", { workspace: "ws", station, sub: "s1", email, openAccount: true });
      const chat = (id, thread, extra = {}) => ({
        id, thread, session: id, title: id, mine: true, unread: true, lastActiveAt: 120_000 + thread, agents: [], ...extra,
      });
      const options = [{ label: "Continue" }, { label: "Stop" }];
      const decision = chat("waiting", 1, { decision: {
        seq: 4, card: { type: "options", options, assignee: email }, message: { seq: 4, authorKind: "agent", text: "Proceed?" },
      } });
      const failed = (id, thread, creator, endedAt) => chat(id, thread, {
        creator: { email: creator }, agents: [
          { key: id, runtime: "claude", process: "cold", pending: 0, lastTurn: { kind: "message", outcome: "failed", endedAt } },
        ],
      });
      const own = failed("own-failure", 2, email, 17);
      // (a failure of a chat someone else started is no alert of theirs: read, it is listed nowhere; unread, it would be
      // listed as any unread chat of theirs, decisions.ts attention)
      await pion.call(sql, "budget.snapshot", { chats: [decision, own, { ...failed("peer-failure", 3, "other@example.com", 19), unread: false }] });
      const wire = msg => pion.call(sql, "core.wire", { msg });
      const subscribe = { topic: "workspaceMarks" };
      const first = (await wire({ id: 21, subscribe })).value;
      const items = value => value.workspaces.ws.items.map(item => [item.kind, item.session]);
      assert.deepEqual(items(first), [["alert", "own-failure"], ["wait", "waiting"]]);
      assert.equal(first.workspaces.ws.items[0].failure, "ws/st/own-failure@17");
      await pion.call(sql, "budget.snapshot", { chats: [{ ...decision, unread: false }] });
      const read = (await wire({ id: 22, subscribe })).value;
      assert.deepEqual(items(read), items(first));
      assert.equal(read.badge, 2);
      pion.ran = [];
      assert.ok("ok" in await wire({ id: 11, call: "prefs.set", params: { failsGone: { ws: ["ws/st/own-failure@17"] } } }));
      const dismissed = (await wire({ id: 23, subscribe })).value;
      assert.deepEqual(items(dismissed), [["wait", "waiting"]]);
      assert.equal(dismissed.badge, 1);
      assert.ok(pion.ran.every(q => !/\bFROM\s+(?:json_each.+\bJOIN\s+)?chat\b/.test(q)), "dismissing a failure reads no chat rows");
      await pion.call(sql, "budget.snapshot", { chats: [failed("own-failure", 2, email, 22)] });
      const failedAgain = (await wire({ id: 24, subscribe })).value;
      assert.deepEqual(items(failedAgain), items(first));
      assert.equal(failedAgain.workspaces.ws.items[0].failure, "ws/st/own-failure@22");
    } finally {
      sql.close();
    }
  });

  test("choosing another language immediately updates the active workspace marks subscription", async () => {
    const sql = openDb("marks-language.db");
    const pion = getPion();
    const station = "ws/st";
    try {
      await pion.open(sql);
      sql.run("INSERT INTO workspace(id,json) VALUES ('ws',?)", [JSON.stringify({
        id: "ws", name: "Example", role: "owner", stations: [{ id: "st", name: "Studio" }],
      })]);
      await pion.call(sql, "budget.open", { workspace: "ws", station, sub: "s1", email: "lin@example.com", openAccount: true });
      const wire = msg => pion.call(sql, "core.wire", { msg });
      assert.ok("ok" in await wire({ id: 10, call: "prefs.set", params: { language: "en" } }));
      await pion.call(sql, "budget.snapshot", { chats: [{ id: "run", session: "run", title: "Example", mine: true, unread: true, agents: [] }] });
      const first = (await wire({ id: 1, subscribe: { topic: "workspaceMarks" } })).value;
      assert.equal(typeof first.workspaces.ws.label, "string");
      assert.ok("ok" in await wire({ id: 11, call: "prefs.set", params: { language: "zh" } }));
      const frame = (await pion.call(sql, "budget.advance", { ms: 0 })).find(item => item.id === 1);
      assert.ok(frame, "changing language pushes to the original marks subscription");
      const value = frame.value ?? await pion.call(sql, "collections.applyKeyed", { value: first, ops: frame.delta });
      assert.notEqual(value.workspaces.ws.label, first.workspaces.ws.label);
      assert.equal(value.workspaces.ws.items[0].session, first.workspaces.ws.items[0].session);
    } finally { sql.close(); }
  });

  test("profiles and profilesOverview share the same kept station rows", async () => {
    const sql = openDb("profile-rows.db");
    try {
      const pion = getPion();
      await pion.open(sql);
      const workspace = "01J5N8Y2R4N7SZ6EM8KJQRXDC8";
      const station = workspace + "/st";
      const roster = (rev, name) => ({ id: workspace, rev, name: "Example", role: "owner", stations: [{ id: "st", name }] });
      sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
        user: { sub: "s1", email: "lin@example.com" }, workspaces: [{ id: workspace, role: "owner" }],
      })]);
      sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [
        workspace, JSON.stringify(roster(1, "Studio")),
      ]);
      sql.run("INSERT INTO station(address,kind,json) VALUES (?,'overview',?)", [station, JSON.stringify({
        id: "st", name: "Studio", online: true, profiles: [{
          id: "c1", name: "Claude", runtime: "claude", access: { kind: "subscription" }, enabled: true,
          quota: { state: "ok", windows: [{ label: "Weekly", kind: "weekly", minutes: 10080, usedPercent: 40 }] },
        }],
      })]);
      await pion.call(sql, "budget.open", { workspace, station, email: "lin@example.com", sub: "s1", openAccount: true });
      const first = await pion.call(sql, "core.wire", { msg: { id: 1, subscribe: { topic: "profiles", scope: workspace } } });
      assert.equal(first.value.items[0].profile.id, "c1");
      assert.equal(first.value.items[0].profile.quota.windows[0].minutes, undefined);
      assert.equal(first.value.items[0].profile.quota.windows[0].kind, "weekly");
      const kept = sql.all("SELECT key, rows FROM profile_row WHERE address=?", [station]);
      assert.equal(kept.length, 1);
      const sourceReads = [];
      const observed = {
        ...sql,
        all(query, params) {
          if (/\bprofiled\b/.test(query)) sourceReads.push(query);
          return sql.all(query, params);
        },
      };
      pion.ran = [];
      const overview = await pion.call(observed, "core.wire", {
        msg: { id: 2, subscribe: { topic: "profilesOverview", scope: workspace } },
      });
      assert.deepEqual(overview.value.pools.map(({ title, nowPct }) => [title, nowPct]), [["Claude", 60]]);
      assert.equal(sourceReads.length, 1);
      assert.match(sourceReads[0], /CASE WHEN r\.rows IS NULL THEN p\.profiled END/);
      assert.equal(writes(pion.ran).length, 0, "the prepared data serves both pages without replacing their source");
      assert.deepEqual(sql.all("SELECT key, rows FROM profile_row WHERE address=?", [station]), kept);
      assert.equal(first.value.items[0].where, "Studio 可用", "where it is usable, as `profiles.ts` says it");
      await pion.call(sql, "budget.snapshot", { chats: [{ id: "marked", session: "marked", title: "Marked", mine: true, unread: true, agents: [] }] });
      const marks = async id => (await pion.call(sql, "core.wire", { msg: { id, subscribe: { topic: "workspaceMarks" } } })).value.workspaces[workspace];
      assert.equal((await marks(4)).items[0].stationName, "Studio");
      pion.ran = [];
      const frames = await pion.call(sql, "budget.cloudWorkspace", { value: roster(2, "Renamed Studio") });
      const renamed = frames.find(f => f.id === 1);
      assert.ok(renamed, "the original profile subscription receives the rename");
      const renamedValue = renamed.value ?? await pion.call(sql, "collections.applyKeyed", { value: first.value, ops: renamed.delta });
      assert.equal(renamedValue.items[0].where, "Renamed Studio 可用");
      assert.equal((await marks(5)).items[0].stationName, "Renamed Studio");
      assert.ok(pion.ran.every(q => !/tone IS NOT NULL OR .*asks = 1/.test(q)), "renaming a station reads no marked rows");
      assert.ok(writes(pion.ran).every(q => !/\bprofile_row\b/.test(q)), "renaming a station changes only the merge");
      assert.deepEqual(sql.all("SELECT key, rows FROM profile_row WHERE address=?", [station]), kept);
    } finally {
      sql.close();
    }
  });

  test("a workspace switch reuses account rows and the account, usage and fleet pages still answer", async () => {
    const sql = openDb("profiles-workspace-switch.db");
    const pion = getPion();
    const email = "lin@example.com";
    const station = "ws/maple";
    try {
      await pion.open(sql);
      sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
        user: { sub: "s1", email },
        workspaces: ["ws", "other"].map(id => ({ id, name: id, role: "owner" })),
      })]);
      for (const [workspace, name] of [["ws", "Maple"], ["other", "Oak"]]) {
        sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify({
          id: workspace, name: workspace, role: "owner", stations: [{ id: "maple", name }],
        })]);
        sql.run("INSERT INTO station(address,kind,json) VALUES (?,'overview',?)", [workspace + "/maple", JSON.stringify({
          id: "maple", name, online: true, profiles: [{
            id: "profile-" + workspace, name: "Claude", email, runtime: "claude", access: { kind: "subscription" },
            enabled: true, usedBy: [], quota: { state: "ok", windows: [{ label: "Week", kind: "weekly", minutes: 10080, usedPercent: 40 }] },
          }],
        })]);
      }
      await pion.call(sql, "budget.open", { workspace: "ws", station, sub: "s1", email, openAccount: true });
      const wire = (db, msg) => pion.call(db, "core.wire", { msg });
      const ask = async (db, id, topic, params = {}) => {
        const frame = await wire(db, { id, subscribe: { topic, scope: "ws", ...params } });
        assert.ok("value" in frame, JSON.stringify(frame));
        return frame.value;
      };
      const warm = await ask(sql, 1, "profiles");
      assert.equal(warm.items[0].profile.id, "profile-ws");
      await wire(sql, { id: 1, unsubscribe: true });
      const pick = workspace => wire(sql, { id: 91, call: "prefs.set", params: { workspace } });
      assert.ok("ok" in await pick("other"));
      const other = await ask(sql, 2, "profiles", { scope: "other" });
      assert.equal(other.items[0].profile.id, "profile-other");
      await wire(sql, { id: 2, unsubscribe: true });
      const snapshot = () => sql.all("SELECT address,key,rows FROM profile_row ORDER BY address,key");
      const rows = snapshot();
      assert.equal(rows.length, 2);
      assert.ok("ok" in await pick("ws"));
      const reads = [];
      const observed = { ...sql, all(query, params) {
        reads.push(query);
        return sql.all(query, params);
      } };
      pion.ran = [];
      const kept = await ask(observed, 3, "profiles");
      assert.equal(JSON.stringify(kept), JSON.stringify(warm));
      assert.equal(reads.filter(sql => /CASE WHEN r\.rows IS NULL THEN p\.profiled END/.test(sql)).length, 1);
      assert.equal(writes(pion.ran).length, 0);
      const key = kept.items[0].key;
      const profile = await ask(sql, 4, "profile", { key });
      assert.ok(profile, "the key sent by profiles opens the account page");
      assert.equal(profile.key, key);
      assert.ok(profile.members.some(member => member.station === station));
      // `usage` reuses the warm `profile_rows_memo` populated by `profiles` above (0 SQLite reads);
      // `fleet` reads `profile_row` once without rewriting rows.
      for (const [id, topic, expectedProfileReads] of [[5, "usage", 0], [6, "fleet", 1]]) {
        reads.length = 0;
        const value = await ask(observed, id, topic, topic === "usage" ? { days: 7 } : {});
        if (topic === "usage") assert.ok(Array.isArray(value.lists));
        else assert.ok(value && typeof value === "object");
        assert.equal(reads.filter(sql => /CASE WHEN r\.rows IS NULL THEN p\.profiled END/.test(sql)).length, expectedProfileReads);
      }
      assert.deepEqual(snapshot(), rows);

      sql.exec("DELETE FROM profile_row; PRAGMA user_version = 1000; PRAGMA query_only = ON");
      pion.ran = [];
      await pion.call(sql, "budget.open", { workspace: "ws", station, sub: "s1", email, openAccount: true });
      const fromNewerDb = await ask(sql, 7, "profiles");
      assert.equal(JSON.stringify(fromNewerDb), JSON.stringify(warm));
      assert.equal(writes(pion.ran).length, 0, "a future database is read without preparing rows on disk");
      assert.deepEqual(snapshot(), []);
    } finally {
      sql.close();
    }
  });

  test("an account list excludes a borrowed profile withheld from the workspace", async () => {
    const sql = openDb("withheld-profile.db");
    try {
      const pion = getPion();
      await pion.open(sql);
      sql.run("INSERT INTO workspace(id,json) VALUES ('ws',?)", [JSON.stringify({
        id: "ws", name: "Example", role: "owner", stations: [{ id: "st" }, { id: "other" }],
      })]);
      const share = { id: "subscription", host: "st" };
      const profile = { name: "Claude", runtime: "claude", email: "lin@example.com", access: { kind: "subscription" } };
      const put = (id, p) => sql.run("INSERT OR REPLACE INTO station(address,kind,json) VALUES (?,'overview',?)", [
        "ws/" + id, JSON.stringify({ id, online: true, profiles: [p] }),
      ]);
      put("st", { ...profile, id: "local", serves: true, share: { ...share, role: "host" } });
      const copy = { ...profile, id: "copy", withheld: ["ws"], share: { ...share, role: "user" }, usedBy: ["connect"] };
      put("other", { ...copy, serves: false });
      const list = () => pion.call(sql, "l5real.kept", { topic: "profiles", lang: "en" });
      const hidden = (await list()).items;
      assert.deepEqual(hidden.map(x => [x.profile.id, x.usedCount]), [["local", 0]]);
      put("other", { ...copy, serves: true });
      assert.deepEqual((await list()).items.map(x => [x.profile.id, x.usedCount]), [["local", 1]]);
    } finally {
      sql.close();
    }
  });

  test("kept accounts refresh their refill words without rebuilding station profiles", async () => {
    const sql = openDb("profiles-refill.db");
    const pion = getPion();
    try {
      await pion.open(sql);
      const station = "ws/st";
      sql.run("INSERT INTO workspace(id,json) VALUES ('ws',?)", [JSON.stringify({
        id: "ws", name: "Example", role: "owner", stations: [{ id: "st", name: "Studio" }],
      })]);
      sql.run("INSERT INTO station(address,kind,json) VALUES (?,'overview',?)", [station, JSON.stringify({
        id: "st", name: "Studio", online: true, profiles: [{
          id: "one", name: "Claude", runtime: "claude", access: { kind: "subscription" },
          quota: { state: "ok", windows: [{ label: "Allowance", kind: "rolling", minutes: 300, usedPercent: 80, resetsAt: 300_000 }] },
        }],
      })]);
      await pion.call(sql, "budget.open", { workspace: "ws", station, sub: "s1", email: "lin@example.com", openAccount: true, startMs: 60_000 });
      const wire = msg => pion.call(sql, "core.wire", { msg });
      const subscribe = { topic: "profiles", scope: "ws" };
      for (const [index, lang] of ["en", "zh"].entries()) {
        const changed = await wire({ id: 12, call: "prefs.set", params: { language: lang } });
        assert.ok("ok" in changed, JSON.stringify(changed));
        const id = 21 + index;
        // (the list made whole as before, of the rows each station's part keeps: what is kept of the accounts apart let
        // go of first, so it is read so in each language)
        sql.run("DELETE FROM pc_view_gen");
        const made = (await wire({ id, subscribe })).value;
        // (then read of what is kept apart, once that is made whole in the turns after: the same list)
        let before = made;
        for (const frame of (await pion.call(sql, "budget.advance", { ms: 0 })).filter(frame => frame.id === id)) {
          before = frame.value ?? await pion.call(sql, "collections.applyKeyed", { value: before, ops: frame.delta });
        }
        assert.deepEqual(before, made, "the list of what is kept apart is the list made whole");
        const window = v => v.items[0].profile.quota.windows[0];
        assert.equal(typeof window(before).refills, "string");
        assert.equal(window(before).left, 20);
        // (its kind and refill moment sent as the app reads them, its length never: `RowQuotaWindow`)
        assert.equal(window(before).kind, "rolling");
        assert.equal(window(before).minutes, undefined);
        assert.equal(window(before).resetsAt, 300_000);
        const stored = sql.all("SELECT key,rows FROM profile_row WHERE address=?", [station]);
        assert.deepEqual(stored.map(r => r[0]), [`pion/1/${lang}/accounts-v5`]);
        const raw = JSON.parse(stored[0][1])[0].row.quota.windows[0];
        assert.deepEqual([raw.kind, raw.minutes, raw.resetsAt], ["rolling", 300, 300_000]);
        pion.ran = [];
        // (a second past the next minute, as the TypeScript core's clock ticks: store.ts `#tick`)
        const frame = (await pion.call(sql, "budget.advance", { ms: 61_000 })).find(frame => frame.id === id);
        assert.ok(frame, "the next minute publishes the changed refill words");
        const value = frame.value ?? await pion.call(sql, "collections.applyKeyed", { value: before, ops: frame.delta });
        assert.notEqual(window(value).refills, window(before).refills);
        assert.deepEqual(value, {
          ...before,
          items: before.items.map(row => ({ ...row, profile: { ...row.profile, quota: {
            ...row.profile.quota,
            windows: [{ ...window(before), refills: window(value).refills }],
          } } })),
        });
        assert.equal(writes(pion.ran).length, 0);
        assert.deepEqual(sql.all("SELECT key,rows FROM profile_row WHERE address=?", [station]), stored);
        await pion.call(sql, "budget.link", { station, state: "offline" });
        // (told as the link goes down, as `views.ts` reads `link`; else as asked again)
        const offline = (await pion.call(sql, "budget.advance", { ms: 0 })).find(frame => frame.id === id) ??
          (await pion.call(sql, "core.refreshTopic", { topic: "profiles" }))[0];
        const offlineValue = offline.value ?? await pion.call(sql, "collections.applyKeyed", { value, ops: offline.delta });
        assert.equal(offlineValue.items[0].usable, false);
        assert.deepEqual(sql.all("SELECT key,rows FROM profile_row WHERE address=?", [station]), stored);
        await pion.call(sql, "budget.link", { station, state: "online" });
        await wire({ id, unsubscribe: true });
      }
    } finally {
      sql.close();
    }
  });

  test("kept quota window kinds and lengths give the same pools in each language", async () => {
    const station = "ws/st";
    const now = Date.UTC(2026, 9, 6, 10);
    const languages = ["ja", "ko", "zh-TW", "en"];
    const answers = new Map();
    const manufacturing = createHash("sha256");
    for (const mode of ["kind", "minutes", "neither"]) {
      const sql = openDb(`profile-windows-${mode}.db`);
      const pion = getPion();
      try {
        await pion.open(sql);
        sql.run("INSERT INTO workspace(id,json) VALUES ('ws',?)", [JSON.stringify({
          id: "ws", name: "Example", role: "owner", stations: [{ id: "st", name: "Studio" }],
        })]);
        const windows = [
          { label: "burst-short", usedPercent: 90, resetsAt: now + 2 * 3_600_000 },
          { label: "weekly-allocation", usedPercent: 40, resetsAt: now + 55 * 3_600_000 },
        ].map((window, i) => ({
          ...window,
          minutes: mode === "minutes" ? [300, 10080][i] : null,
          ...(mode === "kind" ? { kind: ["rolling", "weekly"][i] } : {}),
        }));
        sql.run("INSERT INTO station(address,kind,json) VALUES (?,'overview',?)", [station, JSON.stringify({
          id: "st", name: "Studio", online: true, profiles: [{
            id: "one", name: "Claude", runtime: "claude", access: { kind: "subscription" }, enabled: true,
            quota: { state: "ok", windows },
          }],
        })]);
        await pion.call(sql, "budget.open", {
          workspace: "ws", station, email: "lin@example.com", sub: "s1", openAccount: true, startMs: now,
        });
        const wire = msg => pion.call(sql, "core.wire", { msg });
        for (const language of languages) {
          assert.ok("ok" in await wire({ id: 11, call: "prefs.set", params: { language } }));
          const { value: list } = await wire({ id: 12, subscribe: { topic: "profiles", scope: "ws" } });
          const sent = list.items[0].profile.quota.windows;
          assert.equal(sent.length, 2);
          for (const window of sent) {
            assert.equal("kind" in window, mode === "kind");
            assert.equal("minutes" in window, false);
          }
          const [[key, rows]] = sql.all("SELECT key, rows FROM profile_row WHERE address=?", [station]);
          assert.equal(key, `pion/1/${language}/accounts-v5`);
          manufacturing.update(JSON.stringify([key, mode, rows]) + "\n");
          const kept = JSON.parse(rows)[0].row.quota.windows;
          assert.deepEqual(kept.map(w => [w.kind, w.minutes ?? null]), windows.map(w => [w.kind, w.minutes]));
          const { value: overview } = await wire({ id: 13, subscribe: { topic: "profilesOverview", scope: "ws" } });
          const pool = overview.pools.find(p => p.title === "Claude");
          assert.ok(pool?.traj.length, `${language}/${mode} projects its kept quota pool`);
          answers.set(`${language}/${mode}`, { nowPct: pool.nowPct, traj: pool.traj });
          await wire({ id: 12, unsubscribe: true });
          await wire({ id: 13, unsubscribe: true });
        }
      } finally {
        sql.close();
      }
    }
    for (const language of languages) {
      assert.deepEqual(answers.get(`${language}/kind`), answers.get(`${language}/minutes`), language);
      assert.notDeepEqual(answers.get(`${language}/kind`), answers.get(`${language}/neither`), language);
    }
    assert.equal(manufacturing.digest("hex"), "6d5563faaf29074d5c9cc8b96f362bf5896fbbd1a7f0efa79d07b185bbf4b17f",
      "when prepared profile rows change, bump their making version and update this digest");
  });

  test("the same stored chat can appear in search with a share action and in the sidebar without it", async () => {
    const sql = openDb("search-shape.db");
    try {
      const pion = getPion();
      await pion.open(sql);
      const station = "ws/st";
      const email = "lin@example.com";
      for (const workspace of ["ws", "other"]) {
        sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify({
          id: workspace, role: "member", stations: workspace === "ws" ? [{ id: "st", name: "Studio" }] : [],
        })]);
      }
      sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
        user: { sub: "s1", email },
        workspaces: ["ws", "other"].map(id => ({ id, name: id, role: "member" })),
      })]);
      putChat(sql, "run", { session: "run", title: "Example", creator: { id: email }, agents: [{ runtime: "codex", agentText: "Codex", key: "test-session" }] });
      putChat(sql, "other-creator", { session: "other-creator", title: "Example by another person", creator: { id: "person-id", email }, agents: [] });
      await pion.call(sql, "budget.open", { workspace: "ws", station, email, sub: "s1", openAccount: true });
      const ask = (id, subscribe) => pion.call(sql, "core.wire", { msg: { id, subscribe: { scope: "ws", ...subscribe } } });
      for (let i = 0; i < 2; i++) {
        const searched = (await ask(i * 2 + 1, { topic: "chatSearch", query: "Example" })).value.items;
        const listed = (await ask(i * 2 + 2, { topic: "chats" })).value.days.flatMap(day => day.items);
        const searchAll = (await ask(i + 5, { topic: "search", query: "Example" })).value.items;
        for (const rows of [searched, searchAll]) {
          assert.equal(rows.find(row => row.id === "run").mayShare, true, "a member can share when the creator ID matches");
          assert.equal(rows.find(row => row.id === "other-creator").mayShare ?? false, false, "an email-only match grants no share action");
          assert.deepEqual(rows.find(row => row.id === "run").agents, [{ runtime: "codex", agentText: "Codex" }]);
        }
        assert.equal("mayShare" in listed.find(row => row.id === "run"), false);
        putChat(sql, "another", { session: "another", title: "Example too", agents: [] });
      }
    } finally {
      sql.close();
    }
  });

  test("subscribed peek cards refresh their time words from the last station reply", async () => {
    const sql = openDb("peek-time.db");
    const pion = getPion();
    const station = "ws/st";
    const now = Date.UTC(2026, 9, 6, 23, 58, 20);
    const pull = "https://github.com/example/project/pull/1";
    const run = "https://github.com/example/project/actions/runs/2";
    const path = "example.txt";
    try {
      await pion.open(sql);
      sql.run("INSERT INTO workspace(id,json) VALUES ('ws',?)", [JSON.stringify({
        id: "ws", name: "Example", role: "owner", stations: [{ id: "st", name: "Studio" }],
      })]);
      await pion.call(sql, "budget.open", {
        workspace: "ws", station, sub: "s1", email: "lin@example.com", openAccount: true, startMs: now,
      });
      const wire = msg => pion.call(sql, "core.wire", { msg });
      assert.ok("ok" in await wire({ id: 10, call: "prefs.set", params: { language: "en" } }));
      await pion.call(sql, "budget.stationReplies", { station, workspace: "ws", replies: [
        { path: "/link-preview?url=" + encodeURIComponent(pull), body: {
          kind: "github_pull_request", url: pull, repository: "example/project", number: 1, title: "Review", updatedAt: now - 120_000,
        } },
        { path: "/link-preview?url=" + encodeURIComponent(run), body: {
          kind: "github_actions_run", url: run, repository: "example/project", number: 2, title: "Build", startedAt: now - 120_000,
        } },
        { path: "/sessions/key/peek?path=" + path, body: {
          path, name: path, size: 20, mtime: now - 36 * 3_600_000, type: "text/plain", kind: "text",
        } },
      ] });
      const topics = [
        { topic: "linkPreview", station, url: pull },
        { topic: "linkPreview", station, url: run },
        { topic: "filePeek", station, key: "key", path },
      ];
      const ids = [21, 22, 23];
      const values = new Map();
      for (const [i, subscribe] of topics.entries()) {
        const frame = await wire({ id: ids[i], subscribe, keyed: false });
        if (frame?.value) values.set(frame.id, frame.value);
      }
      const advance = async ms => (await pion.call(sql, "budget.advance", { ms })).filter(f => ids.includes(f.id));
      for (const f of await advance(0)) if (f.value) values.set(f.id, f.value);
      const recent = values.get(21);
      const running = values.get(22);
      const older = values.get(23);
      const changed = async (frame, before) => {
        if (frame?.value !== undefined) return frame.value;
        assert.ok(Array.isArray(frame?.delta), JSON.stringify(frame));
        return pion.call(sql, "collections.applyKeyed", { value: before, ops: frame.delta });
      };
      assert.equal(typeof recent.time.updatedAt.ago, "string");
      assert.equal(typeof running.elapsed, "string");
      assert.equal(typeof older.time.mtime.ago, "string");
      // (a second past the minute, as the TypeScript core's clock ticks: store.ts `#tick`)
      assert.deepEqual(await advance(40_000), []);
      const minute = await advance(1_000);
      assert.deepEqual(minute.map(f => f.id).sort(), [21, 22]);
      assert.notEqual((await changed(minute.find(f => f.id === 21), recent)).time.updatedAt.ago, recent.time.updatedAt.ago);
      assert.notEqual((await changed(minute.find(f => f.id === 22), running)).elapsed, running.elapsed);
      const midnight = (await advance(60_000)).find(f => f.id === 23);
      const nextDay = await changed(midnight, older);
      assert.notEqual(nextDay.time.mtime.ago, older.time.mtime.ago);
      assert.ok("ok" in await wire({ id: 14, call: "prefs.set", params: { language: "ja" } }));
      const reworded = (await advance(0)).find(f => f.id === 23);
      assert.notEqual((await changed(reworded, nextDay)).time.mtime.ago, nextDay.time.mtime.ago);
    } finally {
      sql.close();
    }
  });

  test("a subscribed search updates its recent chat's relative time at the minute", async () => {
    const sql = openDb("search-time.db");
    try {
      const pion = getPion();
      await pion.open(sql);
      const station = "ws/st";
      sql.run("INSERT INTO workspace(id,json) VALUES ('ws', ?)", [JSON.stringify({ id: "ws", role: "owner", stations: [{ id: "st", name: "Studio" }] })]);
      const now = 3 * 86_400_000 - 120_000;
      await pion.call(sql, "budget.open", { workspace: "ws", station, email: "lin@example.com", sub: "s1", openAccount: true, startMs: now });
      for (const [id, time] of [["old", 86_400_000 + 60_000], ["recent", now - 120_000]]) {
        putChat(sql, id, { title: id, session: id, lastActiveAt: time, agents: [] });
        sql.run("UPDATE chat SET last_active=? WHERE station=? AND id=?", [time, station, id]);
      }
      const subscribe = { topic: "search", scope: "ws", query: "" };
      const first = await pion.call(sql, "core.wire", { msg: { id: 10, subscribe, keyed: true } });
      const stamps = value => Object.fromEntries(value.items.map(row => [row.id, row.time.lastActiveAt]));
      const reads = [];
      const observed = { ...sql, all(query, params) {
        reads.push(query);
        return sql.all(query, params);
      } };
      let ticks = 0;
      const tick = async value => {
        // (a second past the minute, as the TypeScript core's clock ticks: store.ts `#tick`)
        const frames = await pion.call(observed, "budget.advance", { ms: ticks++ === 0 ? 61_000 : 60_000 });
        assert.deepEqual(reads, [], "changing the clock never rereads the stored search results");
        const frame = frames.find(frame => frame.id === 10);
        assert.ok(frame?.delta, "the clock sends an incremental search update");
        return pion.call(sql, "collections.applyKeyed", { value, ops: frame.delta });
      };
      const before = stamps(first.value);
      const next = await tick(first.value);
      const after = stamps(next);
      assert.deepEqual(after.old, before.old);
      assert.notEqual(after.recent.ago, before.recent.ago);
      const midnight = stamps(await tick(next));
      assert.notEqual(midnight.old.ago, after.old.ago);
      await pion.call(sql, "core.wire", { msg: { id: 10, unsubscribe: true } });
      assert.equal((await pion.call(sql, "budget.advance", { ms: 60_000 })).some(frame => frame.id === 10), false);
    } finally {
      sql.close();
    }
  });

  test("subscribed search messages and groups refresh their times without SQLite reads", async () => {
    const sql = openDb("search-message-and-group-time.db");
    const pion = getPion();
    const workspace = "ws";
    const station = "ws/st";
    const now = 3 * 86_400_000 - 240_000;
    const at = now - 120_000;
    const wire = msg => pion.call(sql, "core.wire", { msg });
    const topic = kind => ({ topic: "search", scope: workspace, kind, query: "needle" });
    try {
      await pion.open(sql);
      sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [
        workspace, JSON.stringify({ id: workspace, role: "owner", stations: [{ id: "st", name: "Studio" }] }),
      ]);
      putChat(sql, "chat", { title: "Stored chat", session: "chat", thread: 1 });
      sql.run("UPDATE chat SET thread=1 WHERE station=? AND id='chat'", [station]);
      sql.run("INSERT INTO said(station,thread,seq,n,at,text) VALUES (?,1,1,1,?,'a needle')", [station, at]);
      await pion.call(sql, "budget.open", { workspace, station, email: "lin@example.com", sub: "s1", openAccount: true, startMs: now });
      await pion.call(sql, "budget.stationReplies", { station, workspace, replies: [
        { path: "/search?q=needle&kinds=message&limit=50", body: { groups: [] } },
        { path: "/search?q=needle&kinds=job&limit=50", body: {
          groups: [{ kind: "job", hits: [{ key: "job-1", title: "needle", text: "a needle", at }] }],
        } },
      ] });
      const current = new Map();
      const take = async frames => {
        for (const frame of frames) {
          if (frame.id !== 10 && frame.id !== 11) continue;
          if (frame.delta) {
            current.set(frame.id, await pion.call(sql, "collections.applyKeyed", { value: current.get(frame.id), ops: frame.delta }));
          } else if (frame.value) {
            current.set(frame.id, frame.value);
          }
        }
      };
      await take([await wire({ id: 10, subscribe: topic("message") }), await wire({ id: 11, subscribe: topic("job") })]);
      await take(await pion.call(sql, "budget.advance", { ms: 150 }));
      const messageTime = value => value.messages[0].time.createdAt;
      const groupTime = value => value.groups[0].items[0].time.createdAt;
      const firstMessage = messageTime(current.get(10));
      const firstGroup = groupTime(current.get(11));
      const reads = [];
      const observed = { ...sql, all(query, params) {
        reads.push(query);
        return sql.all(query, params);
      } };
      // (a second past each minute, as the TypeScript core's clock ticks: store.ts `#tick`)
      for (let i = 0; i < 3; i++) await take(await pion.call(observed, "budget.advance", { ms: i === 0 ? 61_000 : 60_000 }));
      assert.deepEqual(reads, [], "minutes do not reread SQLite");
      assert.notEqual(messageTime(current.get(10)).ago, firstMessage.ago, "the held message ages");
      assert.notEqual(groupTime(current.get(11)).ago, firstGroup.ago, "the held group item ages");
      const message = await wire({ id: 20, subscribe: topic("message") });
      const group = await wire({ id: 21, subscribe: topic("job") });
      assert.deepEqual(messageTime(current.get(10)), messageTime(message.value));
      assert.deepEqual(groupTime(current.get(11)), groupTime(group.value));
    } finally { sql.close(); }
  });

  test("an empty search in a non-UTC zone does not reread SQLite at the minute", async () => {
    const sql = openDb("empty-search-clock.db");
    const pion = getPion();
    const station = "ws/st";
    try {
      await pion.open(sql);
      sql.run("INSERT INTO workspace(id,json) VALUES ('ws',?)", [JSON.stringify({
        id: "ws", name: "Example", role: "owner", stations: [{ id: "st" }],
      })]);
      await pion.call(sql, "budget.open", {
        workspace: "ws", station, sub: "s1", email: "lin@example.com", openAccount: true,
        startMs: Date.UTC(2026, 9, 6, 12), offsetMin: 540,
      });
      const first = await pion.call(sql, "core.wire", { msg: {
        id: 1, subscribe: { topic: "chatSearch", scope: "ws", query: "absent" },
      } });
      assert.deepEqual(first.value.items, []);
      const reads = [];
      const observed = { ...sql, all(q, params) { reads.push(q); return sql.all(q, params); } };
      assert.deepEqual(await pion.call(observed, "budget.advance", { ms: 120_000 }), []);
      assert.deepEqual(reads, [], "clock-only work is independent of empty SQLite result sets");
    } finally { sql.close(); }
  });

  test("an unchanged accounts page without a refill has no minute reads", async () => {
    const sql = openDb("static-profile-clock.db");
    try {
      const pion = getPion();
      await pion.open(sql);
      const workspace = "01J5N8Y2R4N7SZ6EM8KJQRXDC8";
      const station = workspace + "/st";
      const roster = (rev, name) => ({ id: workspace, rev, name: "Example", role: "owner", stations: [{ id: "st", name }] });
      sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
        user: { sub: "s1", email: "lin@example.com" }, workspaces: [{ id: workspace, role: "owner" }],
      })]);
      sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [
        workspace, JSON.stringify(roster(1, "Studio")),
      ]);
      sql.run("INSERT INTO station(address,kind,json) VALUES (?,'overview',?)", [station, JSON.stringify({
        id: "st", name: "Studio", online: true, profiles: [{
          id: "c1", name: "Claude", runtime: "claude", access: { kind: "subscription" }, enabled: true,
          quota: { state: "ok", windows: [{ label: "Weekly", kind: "weekly", minutes: 10080, usedPercent: 40 }] },
        }],
      })]);
      await pion.call(sql, "budget.open", { workspace, station, email: "lin@example.com", sub: "s1", openAccount: true });
      const first = await pion.call(sql, "core.wire", { msg: { id: 1, subscribe: { topic: "profiles", scope: workspace } } });
      assert.equal(first.value.items[0].profile.id, "c1");
      assert.equal(first.value.items[0].profile.quota.windows[0].minutes, undefined);
      assert.equal(first.value.items[0].profile.quota.windows[0].kind, "weekly");
      const reads = [];
      const observed = { ...sql, all(q, params) { reads.push(q); return sql.all(q, params); } };
      await pion.call(observed, "budget.advance", { ms: 60000 });
      const rowReads = reads.filter(q => q.includes("JOIN profile_row"));
      assert.equal(rowReads.length, 0, "unchanged no-refill page reread station profile rows");
    } finally { sql.close(); }
  });
  test("forward read-only account answers profiles and marks without write attempts", async () => {
    const sql = openDb("forward-current-views.db");
    try {
      const pion = getPion();
      await pion.open(sql);
      const workspace = "01J5N8Y2R4N7SZ6EM8KJQRXDC8";
      const station = workspace + "/st";
      const roster = (rev, name) => ({ id: workspace, rev, name: "Example", role: "owner", stations: [{ id: "st", name }] });
      sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
        user: { sub: "s1", email: "lin@example.com" }, workspaces: [{ id: workspace, role: "owner" }],
      })]);
      sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [
        workspace, JSON.stringify(roster(1, "Studio")),
      ]);
      sql.run("INSERT INTO station(address,kind,json) VALUES (?,'overview',?)", [station, JSON.stringify({
        id: "st", name: "Studio", online: true, profiles: [{
          id: "c1", name: "Claude", runtime: "claude", access: { kind: "subscription" }, enabled: true,
          quota: { state: "ok", windows: [{ label: "Weekly", kind: "weekly", minutes: 10080, usedPercent: 40 }] },
        }],
      })]);
      sql.run("INSERT INTO profile_row(address,key,rows) VALUES (?,'pion/1/ja/accounts-v2','[]')", [station]);
      sql.exec("PRAGMA user_version = 1000; PRAGMA query_only = ON");
      pion.ran = [];
      await pion.call(sql, "budget.open", { workspace, station, email: "lin@example.com", sub: "s1", openAccount: true });
      const first = await pion.call(sql, "core.wire", { msg: { id: 1, subscribe: { topic: "profiles", scope: workspace } } });
      assert.equal(first.value.items[0].profile.id, "c1");
      assert.equal(first.value.items[0].profile.quota.windows[0].minutes, undefined);
      assert.equal(first.value.items[0].profile.quota.windows[0].kind, "weekly");
      const m = await pion.call(sql, "core.wire", { msg: { id: 5, subscribe: { topic: "workspaceMarks" } } });
      assert.equal(m.value.workspaces[workspace].items.length, 0);
      const o = await pion.call(sql, "core.wire", { msg: { id: 6, subscribe: { topic: "profilesOverview", scope: workspace } } });
      assert.equal(o.value.pools[0].title, "Claude");
      const reads = [];
      const observed = { ...sql, all(q, params) { reads.push(q); return sql.all(q, params); } };
      assert.ok("ok" in await pion.call(observed, "core.wire", { msg: { id: 7, call: "client.device", params: { app: "web", locale: "en-US" } } }));
      assert.deepEqual(writes(pion.ran), []);
      assert.ok(!reads.some(q => q.includes("SELECT 1 FROM profile_row") || q.includes("SELECT 1 FROM chat_row")),
        "a language change does not look for writable cache keys in a forward read-only account");
    } finally { sql.close(); }
  });

  test("chat #opened stays memoized across parent streaming and row updates on real SQLite, and invalidates on sub-chat edits", async () => {
    const sql = openDb("chat-opened-memo-real.db");
    const pion = getPion();
    const workspace = "01J5N8Y2R4N7SZ6EM8KJQRXDC8";
    const station = workspace + "/st";
    const email = "lin@example.com";
    const now = Date.UTC(2026, 9, 6, 12);
    const opened = Array.from({ length: 10 }, (_, i) => ({
      station: "st", session: `sub-${i}`, title: `Raw ${i}`, led: i % 2 === 0,
    }));
    const parentRow = (k) => ({
      id: "parent-0", session: "parent-0", thread: 7, title: "Lead",
      agents: [{ key: "parent-0", runtime: "claude", model: "claude-opus-5-5", process: "running" }],
      last: { seq: k, text: `stream ${k}` }, unread: false, mine: true,
      lastActiveAt: now + k * 100, opened,
    });
    const subRow = (i, title, archived) => ({
      id: `sub-${i}`, session: `sub-${i}`, thread: (archived ? 200 : 100) + i, title,
      agents: [{ key: `sub-${i}`, runtime: "claude", model: "claude-opus-5-5", ...(archived ? {} : { process: "running" }) }],
      unread: false, mine: false, lastActiveAt: now - i * 1000,
      ...(archived ? { archived: true, archivedAt: now - i * 1000 } : {}),
    });
    const isMovedSql = (q) => q.includes("WITH RECURSIVE opened_path(");
    const isNamedManySql = (q) => q.includes("AS req_id, c.ord, c.title, c.thread, c.archived_mark, c.mine FROM json_each(?1)");
    const isRecordsManySql = (q) => q.includes("SELECT c.station, c.archived, c.id, c.json FROM json_each(?1)");
    const isOpenedSql = (q) => isMovedSql(q) || isNamedManySql(q) || isRecordsManySql(q);
    try {
      await pion.open(sql);
      sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
        user: { sub: "s1", email }, workspaces: [{ id: workspace, role: "owner" }],
      })]);
      sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify({
        id: workspace, rev: 1, name: "Example", role: "owner", stations: [{ id: "st", name: "Studio" }],
      })]);
      sql.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,7,1,1,?)", [station, JSON.stringify({
        id: 7, surface: "ember", channel: "EMBER", threadTs: "7.0", title: "Lead", home: "parent-0", createdAt: now - 10, last: 1,
      })]);
      await pion.call(sql, "budget.open", { workspace, station, sub: "s1", email, openAccount: true, startMs: now });
      await pion.call(sql, "budget.snapshot", {
        chats: [
          parentRow(1),
          ...Array.from({ length: 5 }, (_, i) => subRow(i, `Active ${i}`, false)),
          ...Array.from({ length: 5 }, (_, i) => subRow(i + 5, `Archived ${i + 5}`, true)),
        ],
      });
      await pion.call(sql, "budget.entries", {
        thread: 7, last: 1,
        entries: [{ thread: 7, n: 1, ts: "7.1", kind: "message", authorKind: "agent", text: "stream 1", at: now }],
      });
      const initReads = [];
      const observedInit = { ...sql, all(q, params) { initReads.push(q); return sql.all(q, params); } };
      let current = (await pion.call(observedInit, "core.wire", { msg: { id: 70, subscribe: { topic: "chat", station, thread: 7 } } })).value;
      assert.equal(current.opened.length, 10);
      assert.equal(current.opened.find(x => x.session === "sub-0").title, "Active 0");
      assert.equal(current.opened.find(x => x.session === "sub-0").stationName, "Studio");
      assert.equal(current.opened.find(x => x.session === "sub-5").title, "Archived 5");
      assert.ok(initReads.some(isMovedSql), "initial open runs real SQLite moved_stations_for");
      assert.ok(initReads.some(isNamedManySql), "initial open runs real SQLite chat_named_many");

      const streamReads = [];
      const observedStream = { ...sql, all(q, params) { streamReads.push(q); return sql.all(q, params); } };
      for (let k = 2; k <= 6; k++) {
        await pion.call(observedStream, "budget.entries", {
          thread: 7, last: k,
          entries: [{ thread: 7, n: k, ts: `7.${k}`, kind: "message", authorKind: "agent", text: `stream ${k}`, at: now + k * 100 }],
        });
        await pion.call(observedStream, "budget.snapshot", { chats: [parentRow(k)] });
        for (const f of await pion.call(observedStream, "budget.advance", { ms: 0 })) {
          if (f.id === 70) current = f.value ?? await pion.call(sql, "collections.applyKeyed", { value: current, ops: f.delta });
        }
      }
      assert.equal(streamReads.filter(isOpenedSql).length, 0, "streaming parent entries and row updates must run 0 #opened SQL queries on real SQLite");
      assert.equal(current.opened.length, 10);

      // Active sub-chat title update invalidates and recomputes on real SQLite.
      const editReads = [];
      const observedEdit = { ...sql, all(q, params) { editReads.push(q); return sql.all(q, params); } };
      await pion.call(observedEdit, "budget.snapshot", { chats: [subRow(0, "Active 0 renamed", false)] });
      for (const f of await pion.call(observedEdit, "budget.advance", { ms: 0 })) {
        if (f.id === 70) current = f.value ?? await pion.call(sql, "collections.applyKeyed", { value: current, ops: f.delta });
      }
      assert.ok(editReads.some(isOpenedSql), "active sub-chat edit must recompute #opened on real SQLite");
      assert.equal(current.opened.find(x => x.session === "sub-0").title, "Active 0 renamed");

      // Archived sub-chat title update invalidates and recomputes on real SQLite.
      await pion.call(sql, "budget.snapshot", { chats: [subRow(5, "Archived 5 renamed", true)] });
      for (const f of await pion.call(sql, "budget.advance", { ms: 0 })) {
        if (f.id === 70) current = f.value ?? await pion.call(sql, "collections.applyKeyed", { value: current, ops: f.delta });
      }
      assert.equal(current.opened.find(x => x.session === "sub-5").title, "Archived 5 renamed");
    } finally { sql.close(); }
  });
}
