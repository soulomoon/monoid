import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { DirectoryDb, type DirectoryHost } from "../src/directory/db.ts";
import { initSchema } from "../src/directory/schema.ts";
import { DirectorySockets } from "../src/directory/sockets.ts";
import { SILENT_MS, type Delivery } from "../src/directory/types.ts";
import type { Env } from "../src/env.ts";
import { MeshRelayEvents } from "../src/mesh-relay-events.ts";
import { harness } from "./harness.ts";

test("the account hears failed frames first and a frame queued during delivery exactly once", async () => {
  const h = await harness();
  try {
    const tokens = await h.login("alice");
    const dir = await h.object("DIRECTORY", "primary");
    const response = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${tokens.access_token}` } });
    const ws = response.webSocket!;
    const got: string[] = [];
    ws.addEventListener("message", (e) => { if (e.data !== "pong") got.push(JSON.parse(e.data as string).type); });
    ws.accept();
    const target = `account ${tokens.subject}`;
    await dir.failTo(target);
    await dir.tellAll({ type: "relays" }, null);
    await h.settled();
    await dir.failTo();
    await dir.holdSend(target);
    await dir.tellAll({ type: "workspaces" }, null);
    await dir.sendHeld();
    await dir.tellAll({ type: "release" }, null);
    await dir.letSend();
    await h.heard(ws);
    assert.deepEqual(got, ["relays", "workspaces", "release"]);
    assert.deepEqual(await dir.waiting(), []);
  } finally {
    await h.close();
  }
});

// Use the real Directory queries with a clock and storage we can restart, roll back and inspect.
const now = 1_900_000_000;
function directory(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const plans: string[] = [];
  const alarm = { at: null as number | null };
  const storage = {
    sql: {
      exec(query: string, ...args: SQLInputValue[]) {
        assert.ok(args.length <= 100);
        if (/^\s*(SELECT|UPDATE|DELETE)\b.*\boutbox\b/i.test(query)) {
          for (const row of sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...args)) plans.push(String(row.detail));
        }
        if (!args.length && !/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
          sqlite.exec(query);
          return { toArray: () => [] };
        }
        const rows = sqlite.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
    transactionSync(fn: () => void) {
      sqlite.exec("BEGIN");
      try {
        fn();
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    async getAlarm() { return alarm.at; },
    async setAlarm(at: number) { alarm.at = at; },
  };
  const db = new DirectoryDb({ storage } as unknown as DurableObjectState, {} as Env);
  const calls: [string, Delivery][] = [];
  const host: Pick<DirectoryHost, "send"> = {
    async send(kind, key, body) {
      calls.push([`${kind} ${key}`, body]);
      return { live: true };
    },
  };
  const restart = () => {
    initSchema(db, { freePlan() {}, stationMembers() {}, stationCapFloor() {} });
    return new DirectorySockets(db, host as DirectoryHost, new MeshRelayEvents());
  };
  const sockets = restart();
  const seed = (key: string, frame: string, next: number, kind = "account") =>
    db.run("INSERT INTO outbox(kind, key, body, tries, next_at) VALUES (?, ?, ?, ?, ?)", kind, key, JSON.stringify({ frames: [frame] }), next ? 1 : 0, next);
  return { db, sqlite, storage, alarm, host, calls, plans, restart, sockets, seed };
}

test("a cold outbox orders targets by their first due id and preserves the next retry and heartbeat", async (t) => {
  const { sqlite, seed, restart, calls, alarm, plans } = directory(t);
  sqlite.exec("DROP INDEX IF EXISTS outbox_retry");
  seed("b", "old", now + 30);
  seed("a", "first", now);
  seed("b", "fresh", 0);
  seed("b", "station", now + 5, "station");
  seed("last", "later", now + 200);
  const sockets = restart();
  await sockets.arm();
  assert.equal(alarm.at, now * 1000);
  alarm.at = null;
  await sockets.alarm(() => false);
  assert.deepEqual(calls, [
    ["account a", { frames: ["first"] }],
    ["account b", { frames: ["old", "fresh"] }],
  ]);
  assert.equal(alarm.at, (now + 5) * 1000);
  t.mock.timers.tick(5000);
  alarm.at = null;
  await sockets.alarm(() => true);
  assert.deepEqual(calls.at(-1), ["station b", { frames: ["station"], state: true, frame: null }]);
  assert.equal(alarm.at, Date.now() + SILENT_MS);
  t.mock.timers.tick(SILENT_MS);
  alarm.at = null;
  await sockets.alarm(() => false);
  assert.equal(alarm.at, (now + 200) * 1000);
  assert.ok(plans.some((p) => /SEARCH outbox USING .*outbox_retry .*next_at/.test(p)), plans.join("\n"));
  assert.ok(!plans.some((p) => /SCAN outbox\b/.test(p)), plans.join("\n"));
});

test("a rolled-back id can be reused by another target, including after the queue drains", async (t) => {
  const { sockets, storage, calls, plans } = directory(t);
  await sockets.alarm(() => false);
  assert.equal(plans.length, 1, "an empty alarm only checks the id tail");
  for (const key of ["a", "b"]) {
    assert.throws(() => storage.transactionSync(() => {
      sockets.deliver("account", "wrong", { frames: ["rolled back"] }, { always: true });
      throw new Error("rollback");
    }), /rollback/);
    await sockets.settled();
    sockets.deliver("account", key, { frames: [key] }, { always: true, urgent: true });
    await sockets.delivered();
  }
  assert.deepEqual(calls.map(([k]) => k), ["account a", "account b"]);
  assert.ok(!plans.some((p) => /SCAN outbox\b/.test(p)), plans.join("\n"));
});

test("a failed in-flight batch leaves later ids fresh, drains them in order and respects a reopened socket", async (t) => {
  const { sockets, db, host } = directory(t);
  db.run("INSERT INTO live(kind, key, gen) VALUES ('account', 'a', 1)");
  let release!: () => void, sending!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { sending = resolve; });
  const batches: Delivery[] = [];
  host.send = async (_kind, _key, body) => {
    batches.push(body);
    if (batches.length === 1) {
      sending();
      await gate;
      throw new Error("down");
    }
    assert.deepEqual(db.rows("SELECT tries FROM outbox ORDER BY id").map((r) => r.tries), [1, 0]);
    db.run("UPDATE live SET gen = 2");
    return { live: false };
  };
  sockets.deliver("account", "a", { frames: ["first"], beta: true });
  await started;
  sockets.deliver("account", "a", { frames: ["second"], beta: false }, { urgent: true });
  const urgent = sockets.delivered();
  release();
  await urgent;
  assert.deepEqual(batches, [{ frames: ["first"], beta: true }, { frames: ["first", "second"], beta: false }]);
  assert.equal(db.one("SELECT gen FROM live")?.gen, 2);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM outbox")?.n, 0);
});

test("a multi-statement deletion rolls back as a unit and a retry reads the complete original batch", async (t) => {
  const { sqlite, sockets, db, calls } = directory(t);
  sqlite.exec("CREATE TRIGGER fail_last BEFORE DELETE ON outbox WHEN old.id = 105 BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  const frames = Array.from({ length: 205 }, (_, n) => String(n));
  for (const frame of frames) sockets.deliver("account", "a", { frames: [frame] }, { always: true });
  await sockets.settled();
  assert.equal(db.one("SELECT COUNT(*) AS n FROM outbox WHERE tries = 1")?.n, frames.length);
  sqlite.exec("DROP TRIGGER fail_last; UPDATE outbox SET next_at = 0");
  await sockets.alarm(() => false);
  assert.deepEqual(calls.map(([, body]) => body.frames), [frames, frames]);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM outbox")?.n, 0);
});

test("a send that enqueues another frame before returning drains it without a second sender", async (t) => {
  const { sockets, host, db } = directory(t);
  const frames: string[][] = [];
  let sending = false;
  host.send = async (_kind, key, body) => {
    assert.equal(sending, false);
    sending = true;
    frames.push(body.frames!);
    if (frames.length === 1) sockets.deliver("account", key, { frames: ["next"] }, { always: true });
    await Promise.resolve();
    sending = false;
    return { live: true };
  };
  sockets.deliver("account", "a", { frames: ["first"] }, { always: true });
  await sockets.settled();
  assert.deepEqual(frames, [["first"], ["next"]]);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM outbox")?.n, 0);
});

test("a rolled-back retry update leaves even ids below the cursor deliverable", async (t) => {
  const { sockets, host, sqlite, db, alarm, calls } = directory(t);
  const send = host.send;
  host.send = async () => { throw new Error("down"); };
  const errors = t.mock.method(console, "error", () => {});
  sqlite.exec("CREATE TRIGGER fail_update BEFORE UPDATE ON outbox WHEN old.id = 101 BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  const frames = Array.from({ length: 105 }, (_, n) => String(n));
  for (const frame of frames) sockets.deliver("account", "a", { frames: [frame] }, { always: true });
  await sockets.settled();
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM outbox WHERE tries = 0")?.n, frames.length);
  assert.equal(alarm.at, (now + 2) * 1000);
  await sockets.arm();
  assert.equal(alarm.at, (now + 2) * 1000, "rearming keeps the backoff even after the update rolled back");
  host.send = send;
  t.mock.timers.tick(2000);
  alarm.at = null;
  await sockets.alarm(() => false);
  assert.deepEqual(calls, [["account a", { frames }]]);
  assert.equal(alarm.at, null);
});

test("a failed snapshot read retries without another enqueue and leaves the other target independent", async (t) => {
  const { sockets, storage, db, calls, alarm } = directory(t);
  const exec = storage.sql.exec;
  let fail = true;
  storage.sql.exec = (query, ...args) => {
    if (fail && query.startsWith("SELECT id, body, tries FROM outbox")) {
      fail = false;
      throw new Error("temporary read failure");
    }
    return exec(query, ...args);
  };
  const frame = JSON.stringify({ type: "workspace", id: "w", set: { invitations: [] } });
  db.run("INSERT INTO members (workspace, sub, role, added_at) VALUES ('w', 'a', 'owner', 1)");
  sockets.deliver("account", "a", { frames: [frame] }, { always: true });
  sockets.deliver("account", "b", { frames: ["other"] }, { always: true });
  await sockets.settled();
  assert.deepEqual(calls, [["account b", { frames: ["other"] }]]);
  assert.equal(db.one("SELECT tries FROM outbox WHERE key = 'a'")?.tries, 1);
  assert.equal(alarm.at, (now + 2) * 1000);
  db.run("DELETE FROM members WHERE sub = 'a'");
  t.mock.timers.tick(2000);
  alarm.at = null;
  await sockets.alarm(() => false);
  assert.deepEqual(calls[1], ["account a", { frames: [JSON.stringify({ type: "workspace", id: "w" })] }]);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM outbox")?.n, 0);
});

test("a failed read of a later chunk backs off the whole snapshot from the largest previous retry count", async (t) => {
  const { sockets, storage, seed, db, alarm } = directory(t);
  for (let i = 0; i < 105; i++) seed("a", String(i), now);
  db.run("UPDATE outbox SET tries = 9 WHERE id = 104");
  const exec = storage.sql.exec;
  storage.sql.exec = (query, ...args) => {
    if (query.startsWith("SELECT id, body, tries FROM outbox") && args[0] === 101) throw new Error("second chunk");
    return exec(query, ...args);
  };
  await sockets.alarm(() => false);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM outbox WHERE tries = 10 AND next_at = ?", now + 600)?.n, 105);
  assert.equal(alarm.at, (now + 600) * 1000);
});

test("a failed alarm write reports the error after draining an append and preserves a later retry", async (t) => {
  const { sockets, storage, host, db, calls, alarm, seed } = directory(t);
  const errors = t.mock.method(console, "error", () => {});
  const send = host.send;
  host.send = async () => {
    host.send = send;
    throw new Error("down");
  };
  const set = storage.setAlarm;
  storage.setAlarm = async () => {
    storage.setAlarm = set;
    sockets.deliver("account", "a", { frames: ["new"] }, { always: true });
    throw new Error("alarm write failed");
  };
  seed("a", "old", 0);
  seed("b", "later", now + 10);
  await assert.rejects(sockets.alarm(() => false), /alarm write failed/);
  await sockets.settled();
  assert.ok(errors.mock.callCount() > 0);
  assert.deepEqual(calls, [["account a", { frames: ["old", "new"] }]]);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM outbox")?.n, 1);
  assert.ok(alarm.at !== null && alarm.at <= (now + 10) * 1000);
  t.mock.timers.tick(10000);
  alarm.at = null;
  await sockets.alarm(() => false);
  assert.deepEqual(calls[1], ["account b", { frames: ["later"] }]);
});

test("a failed stale live cleanup cannot resend a deleted batch or lose an append", async (t) => {
  const { sockets, db, sqlite, host, calls } = directory(t);
  const errors = t.mock.method(console, "error", () => {});
  db.run("INSERT INTO live(kind, key, gen) VALUES ('account', 'a', 1)");
  sqlite.exec("CREATE TRIGGER fail_cleanup BEFORE DELETE ON live BEGIN SELECT RAISE(ABORT, 'test cleanup'); END");
  const send = host.send;
  host.send = async (kind, key, body) => {
    host.send = send;
    await send(kind, key, body);
    sockets.deliver(kind, key, { frames: ["new"] });
    return { live: false };
  };
  sockets.deliver("account", "a", { frames: ["old"] });
  await sockets.settled();
  assert.equal(errors.mock.callCount(), 1);
  assert.deepEqual(calls.map(([, body]) => body.frames), [["old"], ["new"]]);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM outbox")?.n, 0);
});

test("a synchronous alarm read error does not pin a rejected promise or lose the heartbeat", async (t) => {
  const { sockets, storage, alarm } = directory(t);
  const get = storage.getAlarm;
  storage.getAlarm = () => {
    storage.getAlarm = get;
    throw new Error("alarm read failed");
  };
  await assert.rejects(sockets.alarm(() => true), /alarm read failed/);
  assert.equal(alarm.at, Date.now() + SILENT_MS);
});
