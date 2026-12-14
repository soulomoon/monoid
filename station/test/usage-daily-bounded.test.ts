// The real Node route and Pion reader on the same station. The old full read
// supplies the independent expected detail and summary fields.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { learn } from "../src/accounts/catalog.ts";
import type { Tools } from "../src/api/admin.ts";
import { json, queryPairs, type Request } from "../src/api/request.ts";
import { usageRoutes } from "../src/api/routes/usage.ts";
import { Readers } from "../src/read/pool.ts";
import { Store } from "../src/store/store.ts";

const DAY = 86_400_000;
const today = Date.parse("2024-03-01");
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

test("GET /usage daily gives the full rollup before any blocks and reads only the changed day", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "usage-daily-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const readers = new Readers(data, 1);
  t.after(() => { readers.close(); store.close(); rmSync(data, { recursive: true, force: true }); });
  const names = readers.names;
  names.set("a@example.com", "A");
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "cc", name: "🌕\ud800", runtime: "claude" }] }));
  learn({ "daily-model": { cost: { input: 1, output: 2 } } });
  for (const key of ["a", "b"]) {
    store.insertSession({ key, ws: key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key,
      createdAt: 1, lastActiveAt: 1, createdBy: key + "@example.com" } as Parameters<Store["insertSession"]>[0]);
  }
  const thread = store.openThread("ember", "CHAT", "one", "一 🌕", null).id;
  store.joinThread(thread, "a", "ember");
  let id = 0;
  function record(at: number, session = "a") {
    const model = "daily-model";
    store.recordUsage("/t/" + session, { session, offset: ++id, model }, "claude", [[{
      id: "call" + id, at, model, subagent: false, fast: false, input: 1000, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0,
      output: 100, calls: 1, context: null, window: null,
    }, { turn: null, thread: session === "a" ? thread : null, person: "system:auto", profile: "cc" }]] as never);
  }
  record(today - DAY);
  record(today);
  record(today, "b");
  const requests: string[] = [];
  const route = usageRoutes({
    store, data, names,
    read: async (r: Request, op: string, args: unknown) => {
      requests.push(String((args as { daily?: string }).daily ?? "classic"));
      return json(200, await readers.readBytes(op, args, r.lang));
    },
  } as unknown as Tools, () => false).find((r) => r.pattern.test("/usage"))!;
  const window = (tz = 0, end = today + DAY) => {
    const to = end - tz * 60_000;
    return `from=${to - 60 * DAY}&tz=${tz}&history=1&historyFrom=${to - 365 * DAY}&historyTo=${to}&remoteRuns=0`;
  };
  const request = async (query: string, tag = "", lang: Request["lang"] = "en", workspace = "a") => {
    const reply = await route.handle({
      method: "GET", path: "/usage", query: queryPairs(query), headers: { "if-none-match": tag }, body: Buffer.alloc(0), lang,
      viewer: { sub: "x", email: "a@example.com", role: "owner", workspace, home: false, name: "A", device: "dev" },
    }, []);
    assert.ok(Buffer.isBuffer(reply.body));
    return { status: reply.status, etag: reply.headers.etag, value: reply.status === 304 ? null : JSON.parse(reply.body.toString()) };
  };
  const index = window() + "&daily=index";
  const classic = await request(window());
  const before = await request(index, classic.etag);
  const first = before.value;
  assert.equal(before.status, 200);
  assert.equal(first.daily, 1);
  assert.equal(first.rollup._rollup, 6);
  assert.equal(first.rollup.from, classic.value.from);
  assert.equal(first.rollup.maxDay, "2024-03-01");
  assert.deepEqual(first.rollup.rows.map((r: unknown[]) => [r[0], r[9]]), [["2024-02-29", 1], ["2024-03-01", 1]]);
  assert.deepEqual(Object.keys(first.rollup.dayTotals).sort(), ["2024-02-29", "2024-03-01"]);
  assert.equal(first.rollup.hasRemoteRuns, false);
  assert.equal(first.rollup.hasOwners, true);
  assert.deepEqual(first.rollup.history, classic.value.history);
  assert.deepEqual(first.owners, classic.value.owners);
  assert.equal(classic.value.people["system:auto"], null);
  assert.equal(first.rollup.people["system:auto"], undefined);
  assert.deepEqual(first.rollup.people["a@example.com"], classic.value.people["a@example.com"]);
  assert.deepEqual(first.rollup.profiles, classic.value.profiles);
  assert.equal(first.rollup.detailsPreparing, false);
  assert.ok(first.blocks.every((b: object) => !("body" in b)));
  assert.equal(first.to, classic.value.to);
  assert.equal(first.remoteRuns, undefined);
  assert.deepEqual(first.blocks.map((b: { day: string }) => b.day), ["2024-02-29", "2024-03-01"]);
  const older = first.rollup.rows.slice(0, 1);
  assert.equal(first.prefixBefore, "2024-03-01");
  assert.equal(first.prefixKept, false);
  assert.equal(first.ownersKept, false);
  assert.equal(first.prefixSha, hash(first.scope + "\0" + first.prefixBefore + "\0" + JSON.stringify(older)));
  assert.equal(first.ownersSha, hash(first.scope + "\0" + JSON.stringify(first.owners)));
  const reuse = index + "&prefix=" + first.prefixSha + "&owners=" + first.ownersSha;
  assert.equal((await request(reuse, before.etag)).status, 304);
  assert.deepEqual(requests, ["classic", "index"]);
  const blocks = "tz=0&daily=blocks&parts=";
  const both = (await request(blocks + "2024-03-01.0,2024-02-29.0", before.etag)).value;
  assert.equal(both.scope, first.scope);
  const rows = [], threads = {};
  for (const [i, b] of both.blocks.entries()) {
    const body = JSON.parse(b.body);
    assert.equal(body.scope, first.scope);
    assert.deepEqual(first.blocks[i], { day: body.day, part: body.part, sha256: hash(b.body), bytes: Buffer.byteLength(b.body) });
    rows.push(...body.rows);
    Object.assign(threads, body.threads);
  }
  assert.deepEqual(rows, classic.value.rows);
  assert.deepEqual(threads, classic.value.threads);
  assert.deepEqual((await request(window(0, today + 2 * DAY) + "&daily=index")).value.blocks, first.blocks);
  record(today + 900_000);
  const delta = await request(reuse, before.etag);
  assert.equal(delta.status, 200);
  assert.notEqual(delta.etag, before.etag);
  assert.equal(delta.value.prefixKept, true);
  assert.equal(delta.value.ownersKept, true);
  assert.ok(!("owners" in delta.value));
  const full = await request(index);
  assert.equal(delta.etag, full.etag);
  const updated = full.value;
  assert.deepEqual({ ...delta.value.rollup, rows: [...older, ...delta.value.rollup.rows] }, updated.rollup);
  assert.deepEqual((await request(index + "&prefix=" + "0".repeat(64) + "&owners=bad")).value, updated);
  const partial = (await request(index + "&prefix=" + first.prefixSha)).value;
  assert.equal(partial.prefixKept, true);
  assert.equal(partial.ownersKept, false);
  assert.deepEqual(partial.owners, first.owners);
  assert.deepEqual(updated.blocks[0], first.blocks[0]);
  assert.notEqual(updated.blocks[1].sha256, first.blocks[1].sha256);
  const readToday = async () => {
    await readers.meterAll({ take: true, cold: true });
    const answer = (await request(blocks + "2024-03-01.0")).value;
    const meter = await readers.meterAll({ take: true }) as { entries: { text: string; calls: number; steps: number }[] }[];
    const groups = meter.flatMap((r) => r.entries).filter((s) => s.text.includes("FROM usage_15m c"));
    assert.equal(groups.length, 1);
    assert.equal(groups[0].calls, 1);
    return { answer, steps: groups[0].steps };
  };
  const { answer: one, steps } = await readToday();
  assert.equal(one.blocks.length, 1);
  assert.equal(hash(one.blocks[0].body), updated.blocks[1].sha256);
  assert.equal(JSON.parse(one.blocks[0].body).rows[0].calls, 2);
  for (const tz of [-210, 7, 330]) {
    const shifted = (await request(window(tz) + "&daily=index")).value;
    const shiftedClassic = (await request(window(tz))).value;
    assert.notEqual(shifted.scope, first.scope);
    assert.equal(shifted.rollup._rollup, 6);
    assert.equal(shifted.rollup.from, shiftedClassic.from);
    assert.deepEqual(shifted.rollup.history, shiftedClassic.history);
    assert.deepEqual(shifted.rollup.profiles, shiftedClassic.profiles);
    assert.equal(shifted.rollup.rows.length, shiftedClassic.rows.length);
    for (const b of shifted.blocks) {
      const result = (await request(`tz=${tz}&daily=blocks&parts=${b.day}.${b.part}`)).value;
      assert.equal(hash(result.blocks[0].body), b.sha256);
    }
  }
  // A clock ahead of the viewer still contributes to the full document.
  record(today + DAY);
  const ahead = (await request(index)).value;
  const aheadClassic = (await request(window())).value;
  assert.equal(ahead.rollup._rollup, 6);
  assert.equal(ahead.rollup.maxDay, "2024-03-02");
  assert.equal(ahead.rollup.rows.length, aheadClassic.rows.length);
  assert.deepEqual(ahead.rollup.history, aheadClassic.history);
  await readers.meterAll({ take: true, cold: true });
  const sparse = (await request(blocks + "2024-02-29.0,2024-03-02.0")).value;
  const meters = await readers.meterAll({ take: true }) as { entries: { text: string; calls: number }[] }[];
  const queries = meters.flatMap((r) => r.entries).filter((s) => s.text.includes("FROM usage_15m c"));
  assert.equal(queries.reduce((sum, s) => sum + s.calls, 0), 2);
  assert.deepEqual(sparse.blocks.map((b: { body: string }) => hash(b.body)), [ahead.blocks[0].sha256, ahead.blocks[2].sha256]);
  const remote = window().replace("remoteRuns=0", "remoteRuns=1&remoteFrom=" + today);
  const withRemote = (await request(remote + "&daily=index")).value;
  const remoteClassic = (await request(remote)).value;
  assert.deepEqual(withRemote.remoteRuns, remoteClassic.remoteRuns);
  assert.equal(withRemote.rollup._rollup, 6);
  assert.equal(withRemote.rollup.hasRemoteRuns, true);
  assert.deepEqual(withRemote.rollup.history, remoteClassic.history);
  const other = (await request(index, before.etag, "en", "b")).value;
  assert.notEqual(other.scope, first.scope);
  assert.equal(other.blocks.length, 1);
  assert.notEqual((await request(index, before.etag, "zh")).value.scope, first.scope);
  learn({ "daily-model": { cost: { input: 2, output: 3 } } });
  const repriced = (await request(index)).value;
  assert.notEqual(repriced.blocks[0].sha256, first.blocks[0].sha256);
  learn({});
  const unpriced = (await request(index)).value;
  assert.notEqual(unpriced.blocks[0].sha256, repriced.blocks[0].sha256);
  store.db.prepare("UPDATE threads SET title = 'changed' WHERE id = ?").run(thread);
  assert.notEqual((await request(index)).value.blocks[0].sha256, unpriced.blocks[0].sha256);
  // More old quarters must add no work to today's group query.
  store.db.prepare(`WITH RECURSIVE q(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM q WHERE n < 1024)
    INSERT INTO usage_15m SELECT 'a', ? - n, 'old', 0, '', '', 'claude', '', 0, 1, 1, 1, 0, 0, 0, 0, 0, 0 FROM q`).run(today / 900_000);
  assert.equal((await readToday()).steps, steps);
  store.db.exec("DELETE FROM usage_15m");
  assert.deepEqual((await request(index)).value.blocks, []);
  assert.deepEqual((await request(blocks + "2024-03-01.0")).value.blocks, []);
  for (const q of ["daily=index", index + "&to=" + today, index + "&parts=2024-03-01.0"]) {
    await assert.rejects(request(q), /invalid usage window/);
  }
  for (const key of ["2023-02-29.0", "2024-03-01.00", "2024-03-01.0,2024-03-01.0"]) {
    await assert.rejects(request(blocks + key), /invalid usage parts/);
  }
});
