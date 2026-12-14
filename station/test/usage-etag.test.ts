// Unit tests for Station GET /usage:
// - `remoteRuns=0` + `remoteFrom`, deterministic ETag / `304 Not Modified`, SSE compat
// - Node 9-file async stat + `names` + `catalog().version` + `usageDbSig()` 304 pre-check (0 reader calls on hit, immediate invalidation on change)
// - Bounded `thread_sessions_thread_joined` covering index (installs on <= 64 rows, skips large legacy stores > 64 rows).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { usageRoutes } from "../src/api/routes/usage.ts";
import { json, type Request, type Answer } from "../src/api/request.ts";
import type { Tools } from "../src/api/admin.ts";
import { Store } from "../src/store/store.ts";
import { learn as learnCatalog } from "../src/accounts/catalog.ts";

function req(
  pathStr: string,
  query: [string, string][],
  headers: Record<string, string> = {},
  viewerOverrides: Partial<Request["viewer"]> = {},
): Request {
  return {
    method: "GET",
    path: pathStr,
    query,
    headers,
    body: Buffer.alloc(0),
    lang: "en",
    viewer: {
      sub: "u1",
      email: "alice@example.com",
      name: "Alice",
      role: "owner",
      workspace: "ws1",
      device: "dev1",
      home: true,
      ...viewerOverrides,
    },
  };
}

test("GET /usage parses remoteRuns=0, emits deterministic ETag, pre-checks 304 with 0 reader calls, and invalidates on DB/config/names/catalog/directory edits", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-usage-etag-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ v: 1 }));
  fs.writeFileSync(path.join(dir, "slack-names.json"), JSON.stringify({ U1: "Alice Old" }));
  fs.writeFileSync(path.join(dir, "remote-connects.json"), JSON.stringify({ c1: { name: "Old Conn" } }));
  const store = Store.open(path.join(dir, "station.db"));
  t.after(() => store.close());

  const seenArgs: Record<string, unknown>[] = [];
  let readCalls = 0;
  let catalogPrice = 1;
  const names = new Map<string, string>([["s1", "Station 1"]]);
  const tools = {
    data: dir,
    store,
    names,
    read: async (_r: Request, op: string, args: Record<string, unknown>): Promise<Answer> => {
      assert.equal(op, "usage");
      readCalls++;
      seenArgs.push(args);
      const slackNames = JSON.parse(fs.readFileSync(path.join(dir, "slack-names.json"), "utf8"));
      const remoteConnects = JSON.parse(fs.readFileSync(path.join(dir, "remote-connects.json"), "utf8"));
      const cfg = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
      const tgFile = path.join(dir, "telegram-names.json");
      const tgName = fs.existsSync(tgFile) ? JSON.parse(fs.readFileSync(tgFile, "utf8"))["u:b:1"].person.name : "";
      const baseBody = {
        from: 1000,
        to: 2000,
        rows: [{ day: "2026-12-11", calls: 1, cost: catalogPrice }],
        people: { U1: slackNames.U1 },
        connectName: remoteConnects.c1?.name ?? "",
        cfgV: cfg.v,
        tgName,
        nameCount: names.size,
      };
      const body = args.remoteRuns === false ? baseBody : { ...baseBody, remoteRuns: [{ at: 1500, session: "s1" }] };
      return json(200, JSON.stringify(body));
    },
    host: { flushWorkload: async () => {} },
  } as unknown as Tools;

  const route = usageRoutes(tools, () => false).find((rt) => rt.pattern.test("/usage"))!;
  assert.ok(route);

  // 1. remoteRuns=0 passes remoteRuns: false and returns 200 with deterministic ETag.
  const r1 = await route.handle(req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]]), []);
  assert.equal(r1.status, 200);
  assert.equal(readCalls, 1);
  assert.equal(seenArgs[0]!.remoteRuns, false);
  assert.ok(typeof r1.headers.etag === "string" && r1.headers.etag.startsWith('"'));
  const parsed1 = JSON.parse((r1.body as Buffer).toString("utf8"));
  assert.equal("remoteRuns" in parsed1, false);
  assert.equal(parsed1.people.U1, "Alice Old");

  // 2. Repeating with matching If-None-Match hits pre-check 304 with 0 reader calls!
  const beforePrecheck = readCalls;
  const r2 = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": r1.headers.etag }),
    [],
  );
  assert.equal(r2.status, 304);
  assert.equal(r2.headers.etag, r1.headers.etag);
  assert.equal((r2.body as Buffer).length, 0);
  assert.equal(readCalls - beforePrecheck, 0, "304 pre-check must make 0 reader calls");

  // 3. Changing config.json invalidates pre-check (reader runs once) and updates ETag.
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ v: 2, pad: "changed" }));
  const beforeCfg = readCalls;
  const rCfg = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": r1.headers.etag }),
    [],
  );
  assert.equal(readCalls - beforeCfg, 1, "config.json change must re-run reader");
  assert.equal(rCfg.status, 200);
  assert.notEqual(rCfg.headers.etag, r1.headers.etag);

  // 4. Changing names map invalidates pre-check.
  names.set("s2", "Station 2");
  const beforeNames = readCalls;
  const rNames = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": rCfg.headers.etag }),
    [],
  );
  assert.equal(readCalls - beforeNames, 1, "names map change must re-run reader");
  assert.equal(rNames.status, 200);

  // 5. Same-length edit to slack-names.json invalidates pre-check and returns 200 + new name + new ETag.
  const etagBeforeSlack = rNames.headers.etag as string;
  fs.writeFileSync(path.join(dir, "slack-names.json"), JSON.stringify({ U1: "Alice New" }));
  const rSlack = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": etagBeforeSlack }),
    [],
  );
  assert.equal(rSlack.status, 200, "slack-names.json edit must never return stale 304");
  assert.notEqual(rSlack.headers.etag, etagBeforeSlack);
  assert.equal(JSON.parse((rSlack.body as Buffer).toString("utf8")).people.U1, "Alice New");

  // 5b. The same for telegram-names.json: made, then edited to the same length (a stale 304 would show old names).
  const etagBeforeTg = rSlack.headers.etag as string;
  fs.writeFileSync(path.join(dir, "telegram-names.json"), JSON.stringify({ "u:b:1": { person: { name: "Eve" } } }));
  const rTgMade = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": etagBeforeTg }),
    [],
  );
  assert.equal(rTgMade.status, 200, "a new telegram-names.json must never return stale 304");
  assert.notEqual(rTgMade.headers.etag, etagBeforeTg);
  fs.writeFileSync(path.join(dir, "telegram-names.json"), JSON.stringify({ "u:b:1": { person: { name: "Eva" } } }));
  const rTgEdit = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": rTgMade.headers.etag }),
    [],
  );
  assert.equal(rTgEdit.status, 200, "a same-length telegram-names.json edit must never return stale 304");
  assert.notEqual(rTgEdit.headers.etag, rTgMade.headers.etag);

  // 6. Modifying remote-connects.json invalidates pre-check and returns 200 + new connectName + new ETag.
  const etagBeforeRemote = rTgEdit.headers.etag as string;
  fs.writeFileSync(path.join(dir, "remote-connects.json"), JSON.stringify({ c1: { name: "New Conn" } }));
  const rRemote = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": etagBeforeRemote }),
    [],
  );
  assert.equal(rRemote.status, 200, "remote-connects.json edit must never return stale 304");
  assert.notEqual(rRemote.headers.etag, etagBeforeRemote);
  assert.equal(JSON.parse((rRemote.body as Buffer).toString("utf8")).connectName, "New Conn");

  // 7. Modifying in-memory model catalog invalidates pre-check.
  const etagBeforeCat = rRemote.headers.etag as string;
  catalogPrice = 99;
  learnCatalog({ "test-model-r4": { cost: { input: 10, output: 20 } } });
  const rCat = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"], ["remoteRuns", "0"]], { "if-none-match": etagBeforeCat }),
    [],
  );
  assert.equal(rCat.status, 200, "in-memory catalog change must invalidate 304 pre-check");
  assert.notEqual(rCat.headers.etag, etagBeforeCat);

  // 8. Default (remoteRuns omitted) passes remoteRuns: true and produces a distinct ETag.
  const r3 = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"]], { "if-none-match": rCat.headers.etag }),
    [],
  );
  assert.equal(r3.status, 200);
  assert.equal(seenArgs[seenArgs.length - 1]!.remoteRuns, true);
  assert.notEqual(r3.headers.etag, rCat.headers.etag);

  // 9. Legacy SSE request (`accept: text/event-stream`) still streams `event: usage`.
  const rSse = await route.handle(
    req("/usage", [["from", "1000"], ["to", "2000"], ["tz", "0"]], { accept: "text/event-stream" }),
    [],
  );
  assert.equal(rSse.status, 200);
  assert.equal(rSse.headers["content-type"], "text/event-stream");
  const chunks: string[] = [];
  for await (const c of rSse.body as AsyncIterable<Buffer>) chunks.push(c.toString("utf8"));
  assert.ok(chunks.join("").includes("event: usage\n"));
});

test("thread_sessions_thread_joined installs on small/new store without TEMP B-TREE and skips large legacy stores (> 64 rows)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-usage-idx-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, "station.db");
  const store = Store.open(dbPath);
  t.after(() => { try { store.close(); } catch {} });

  // 1. Small/new store automatically has thread_sessions_thread_joined and avoids TEMP B-TREE.
  const plan = store.db.prepare(
    "EXPLAIN QUERY PLAN SELECT ts.connect FROM thread_sessions ts WHERE ts.thread = 1 AND ts.connect != 'chat' ORDER BY ts.joined_at, ts.rowid LIMIT 1",
  ).all() as Array<{ detail?: string }>;
  const details = plan.map((r) => String(r.detail ?? "")).join(" | ");
  assert.ok(details.includes("thread_sessions_thread_joined"), `expected covering index in plan: ${details}`);
  assert.ok(!details.includes("TEMP B-TREE"), `expected no TEMP B-TREE in plan: ${details}`);

  // 2. Large legacy store (> 64 rows in thread_sessions) with index dropped must skip synchronous index build on reopen.
  const tid = store.openThread("chat", "CHAT", "legacy-1", null, null).id;
  store.db.exec("DROP INDEX IF EXISTS thread_sessions_thread_joined");
  const insTs = store.db.prepare("INSERT OR REPLACE INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'slack', ?)");
  for (let i = 1; i <= 200; i++) {
    insTs.run(tid, `s-leg-${i}`, 1_765_000_000_000 + i * 1000);
  }
  store.close();
  const reopened = Store.open(dbPath);
  t.after(() => reopened.close());
  const idx = reopened.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'thread_sessions_thread_joined'").get();
  assert.equal(idx, undefined, "large legacy store (>64 thread_sessions) must skip synchronous index creation on open");
});

test("GET /usage/workload: ETag of the window and asker but its asOf, 304 on it; a sealed window asked again with nothing written answers with no read", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "station-workload-etag-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = Store.open(path.join(dir, "station.db"));
  t.after(() => store.close());
  let reads = 0;
  let flushes = 0;
  let agent = 1000;
  let turnRunning = false;
  const tools = {
    data: dir,
    store,
    names: new Map<string, string>(),
    read: async (_r: Request, op: string, args: Record<string, unknown>): Promise<Answer> => {
      assert.equal(op, "usageWorkload");
      reads++;
      // (a turn under way counts up to asOf: the open bucket's agent time grows with it, nothing written)
      const running = turnRunning ? Math.max(0, Number(args.asOf) - Number(args.from)) : 0;
      return json(200, JSON.stringify({ from: Number(args.from), to: Number(args.to), stepMs: Number(args.stepMs), asOf: Number(args.asOf), buckets: [{ at: Number(args.from), agent: agent + running }] }));
    },
    host: { flushWorkload: async () => { flushes++; } },
  } as unknown as Tools;
  const route = usageRoutes(tools, () => false).find((r) => r.pattern.test("/usage/workload"))!;
  const Q = 900_000;
  const sealedTo = Math.floor(Date.now() / Q) * Q - 4 * Q;
  const sealed = (asOf: number, headers: Record<string, string> = {}) =>
    route.handle(req("/usage/workload", [["from", String(sealedTo - 8 * Q)], ["to", String(sealedTo)], ["stepMs", String(Q)], ["asOf", String(asOf)]], headers), []);

  const first = await sealed(sealedTo);
  assert.equal(first.status, 200);
  const tag = first.headers?.etag as string;
  assert.match(tag, /^"[0-9a-f]{32}"$/);
  assert.equal(reads, 1);
  assert.equal(flushes, 0, "a sealed window flushes nothing");

  // Asked again holding it, nothing written: 304, no read.
  const again = await sealed(sealedTo, { "if-none-match": tag });
  assert.equal(again.status, 304);
  assert.equal(again.headers?.["x-stillfail-as-of"], String(sealedTo), "a 304 says the asOf it stands for");
  assert.equal(again.headers?.etag, tag);
  assert.equal((again.body as Buffer).length, 0);
  assert.equal(reads, 1, "answered with no read");
  // Asked again not holding it: what was answered, no read.
  const plain = await sealed(sealedTo);
  assert.equal(plain.status, 200);
  assert.equal(plain.headers?.etag, tag);
  assert.equal(reads, 1);

  // Another asker: another tag.
  const other = await route.handle(req("/usage/workload", [["from", String(sealedTo - 8 * Q)], ["to", String(sealedTo)], ["stepMs", String(Q)]], {}, { role: "member" }), []);
  assert.notEqual(other.headers?.etag, tag);

  // Something written: read again; the same answer keeps its tag (304 on it), another answer another tag.
  store.db.exec("CREATE TABLE IF NOT EXISTS etag_poke (x INTEGER); INSERT INTO etag_poke VALUES (1)");
  const same = await sealed(sealedTo, { "if-none-match": tag });
  assert.equal(same.status, 304, "read again, the same: 304");
  const readsBefore = reads;
  agent = 2000;
  store.db.exec("INSERT INTO etag_poke VALUES (2)");
  const moved = await sealed(sealedTo, { "if-none-match": tag });
  assert.equal(moved.status, 200);
  assert.notEqual(moved.headers?.etag, tag);
  assert.equal(reads, readsBefore + 1);

  // A window still running: flushed first; its asOf (the read's own clock) does not change its tag.
  const now = Date.now();
  const liveTo = Math.ceil(now / Q) * Q + Q;
  const live = (asOf: number, headers: Record<string, string> = {}) =>
    route.handle(req("/usage/workload", [["from", String(liveTo - 8 * Q)], ["to", String(liveTo)], ["stepMs", String(Q)], ["asOf", String(asOf)]], headers), []);
  const l1 = await live(now - 5000);
  assert.equal(l1.status, 200);
  assert.ok(flushes >= 1, "a running window is flushed before it is read");
  const readsLive = reads;
  const l2 = await live(now - 1000, { "if-none-match": l1.headers?.etag as string });
  assert.equal(l2.status, 304, "nothing written since, what it says unmoved: 304 whatever asOf says");
  assert.equal(l2.headers?.["x-stillfail-as-of"], String(now - 1000), "a 304 says the asOf it stands for");
  assert.equal(reads, readsLive + 1, "as of later: read again, never answered from what was kept of another asOf");
  // A turn under way writes nothing until it ends, yet counts up to asOf: as of later, a new answer (200), not 304.
  turnRunning = true;
  const l3 = await live(now - 900, { "if-none-match": l1.headers?.etag as string });
  const l4 = await live(now - 400, { "if-none-match": l3.headers?.etag as string });
  assert.equal(l4.status, 200, "a turn under way: as of later is another answer");
  assert.notEqual(l4.headers?.etag, l3.headers?.etag);
});
