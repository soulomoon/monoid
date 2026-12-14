import assert from "node:assert/strict";
import { CHAT_READS } from "../../../client/core-ts/src/db/chat-reads.ts";

export async function checkDeclaredReads(db, pion) {
  const station = "ws/st";
  const base = { station, stations: [station], id: "a", key: "client-a", thread: 7, session: "s1",
    pairs: [[station, "a"]], from: 0, to: 10000, offset: 0, day: 10000,
    project: "p", projects: ["p", ""], groups: ["p", ""], hasNull: true, tag: "red", projectMode: 2, limit: 2, hidden: 0, mine: false, watching: false, unread: false,
    archived: false, threads: [], sessions: [],
    p1: "archived", p2: "", p3: "", ids: ["a"], threadIds: [7] };
  const apart = { ...base, hidden: 2, mine: true, threads: [station + "\u00017"], sessions: [station + "\u0001s1"] };
  const reads = Object.values(CHAT_READS).flatMap(read => [base, apart].map((p, i) => {
    const bound = read.params(p);
    // node:sqlite binds anonymous slots positionally. Expand repeated numbered slots
    // with their original values so the statement is identical on either host.
    const params = [];
    const sql = read.sql.replace(/\?(\d+)/g, (_, n) => { params.push(bound[Number(n) - 1]); return "?"; });
    return { name: read.name + i, records: read.records, sql, params: params.length ? params : bound };
  }));
  const fresh = d => JSON.stringify(db.all(d.sql, d.params).map(row => d.records
    ? [row, ...db.all("SELECT json,unread FROM chat WHERE station=? AND archived=? AND id=?", row.slice(0, 3))] : row));
  const row = { id: "a", session: "s1", clientKey: "client-a", thread: 7, title: "First", mine: true,
    lastActiveAt: 100, project: "p", tags: ["red"], unread: true, agents: [{ key: "s1", process: "running" }] };
  const changes = [
    {title: "Another"}, {thread: 17}, {thread: null, origin: {thread: 7}}, {session: "s2"}, {clientKey: "new"}, {ord: 12},
    {lastActiveAt: 999}, {pinned: 20}, {mine: false}, {hidden: true}, {opener: {led: true}},
    {project: null, hidden: false}, {tags: ["blue"]}, {unread: false}, {tone: "wait"}, {asks: 1},
    {agents: [{key: "s2", process: "cold", watch: {names: ["watch"]}}]},
  ];
  const changed = new Set();
  async function write(event, data, scope = station) {
    const before = reads.map(fresh);
    const told = await pion.call(db, "l5real.chatReadChanges", { station: scope, event, data, reads });
    const expected = reads.filter((r, i) => fresh(r) !== before[i]).map(r => r.name);
    assert.deepEqual(told.toSorted(), expected.toSorted(), event + " " + JSON.stringify(data));
    for (const name of expected) changed.add(name.slice(0, -1));
    return told.length;
  }
  await write("chat-shared", row);
  assert.equal(await write("chat-shared", row), 0);
  assert.equal(await write("chat-shared", row, "ws/other"), 0);
  for (const change of changes) await write("chat-shared", { ...row, ...change });
  const second = { ...row, id: "b", thread: 8, session: "b", lastActiveAt: 200 };
  await write("snapshot", [row, second]);
  await write("snapshot", [second, row]);
  await write("chat-shared-removed", {id: row.id});
  for (const change of [{}, {title: "Archived write"}, {archived: {at: 300}}]) {
    await write("chat-shared", { ...row, archived: {at: 200}, ...change });
  }
  assert.deepEqual([...changed].sort(), Object.values(CHAT_READS).map(r => r.name).sort());
}
