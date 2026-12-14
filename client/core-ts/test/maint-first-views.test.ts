// What an account's database keeps up waits for the first views through a real core (core.ts, store.ts `firstViews`,
// db/maintenance.ts `firstValues`): with nothing subscribed no step runs however long the core runs, though a whole
// task is due to be forced (an index at its third open); a page's first value goes out before the first step, of a
// database open before it was asked and of one this page's first value opened (an account deferred till then).
import assert from "node:assert/strict";
import { test } from "node:test";
import { STORAGE_KEY, type StoredAccount } from "../src/accounts.ts";
import { Core } from "../src/core.ts";
import { dbName } from "../src/data.ts";
import { keptKey } from "../src/db/maintenance.ts";
import type { NodeSql } from "../src/hosts/node-sql.ts";
import type { Topic } from "../src/protocol.ts";
import { FakeHost, flush, jsonResponse } from "../src/testing.ts";
import { call, subscribe } from "./helpers.ts";
import { run } from "./run.ts";

const account = (sub: string, expires: number): StoredAccount => ({ sub, email: `${sub}@example.com`, name: sub, picture: "", access: `access-${sub}`, refresh: `refresh-${sub}`, access_expires: expires });

/// Two accounts, the workspace in view `ws2`'s (s2), s1 deferred till its first chats are out; each database holding an
/// entry with no `entry_n`, which this open leaves to after the first views and, its third, forces.
async function seeded(): Promise<FakeHost> {
  const host = new FakeHost();
  const expires = host.nowMs() / 1000 + 3600;
  host.store(STORAGE_KEY, [account("s1", expires), account("s2", expires)]);
  host.store("device/prefs", { device: { workspace: "ws2" } });
  const me: Record<string, unknown> = {
    "Bearer access-s1": { user: { sub: "s1" }, workspaces: [{ id: "ws1", name: "WS 1" }], invitations: [], relay_url: "https://relay.test" },
    "Bearer access-s2": { user: { sub: "s2" }, workspaces: [{ id: "ws2", name: "WS 2" }], invitations: [], relay_url: "https://relay.test" },
  };
  host.onFetch((req) => {
    const auth = req.headers.find(([k]) => k.toLowerCase() === "authorization")?.[1] ?? "";
    if (req.url.endsWith("/v1/me")) return jsonResponse(200, me[auth] ?? { user: {}, workspaces: [] });
    if (req.url.includes("/v1/workspaces/")) {
      const id = decodeURIComponent(req.url.split("/v1/workspaces/")[1]!.split("/")[0]!);
      return jsonResponse(200, { id, name: id, members: [], stations: [] });
    }
    return jsonResponse(200, {});
  });
  const seed = await Core.create(host, { sample: 0, clock: host.time.clock });
  seed.inner.data.put("me", "s1", me["Bearer access-s1"]);
  seed.inner.data.put("me", "s2", me["Bearer access-s2"]);
  seed.inner.cloudSync.recomputeOwners();
  seed.inner.data.set({ topic: "workspace", workspace: "ws2" }, { id: "ws2", name: "WS 2", members: [], stations: [{ id: "st2", name: "Station 2", online: true }] });
  seed.inner.data.db("s2")!.setChats("ws2/st2", false, [{ id: "c1", session: "c1", title: "Primary Chat", agents: [], unread: false, lastActiveAt: 1000, thread: 1 }], 1000);
  await run(seed.inner.data.written);
  await seed.close();
  for (const sub of ["s1", "s2"]) {
    const sql = host.sqls.get(dbName(sub))!;
    sql.exec("DROP INDEX IF EXISTS entry_n");
    sql.run("INSERT INTO entry (station, thread, n, json) VALUES ('ws/st', 1, 1, '{}')");
    sql.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [keptKey("index:entry_n"), JSON.stringify({ n: 0, o: 2 })]);
  }
  return host;
}

/// What happened in order: a message to a page (`emit <id>`), an index made (`made <db>`).
function watched(host: FakeHost): string[] {
  const seen: string[] = [];
  const emit = host.emit.bind(host);
  host.emit = (client, message) => {
    seen.push(`emit ${String((message as { id?: unknown }).id)}`);
    emit(client, message);
  };
  for (const sub of ["s1", "s2"]) {
    const sql = host.sqls.get(dbName(sub)) as NodeSql;
    const exec = sql.exec.bind(sql);
    sql.exec = (q: string) => {
      if (/CREATE INDEX IF NOT EXISTS entry_n\b/.test(q)) seen.push(`made ${sub}`);
      exec(q);
    };
  }
  return seen;
}

const built = (host: FakeHost, sub: string) => host.sqls.get(dbName(sub))!.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'entry_n'").length > 0;

test("a_core_with_nothing_subscribed_runs_no_step_of_what_its_databases_keep_up_though_a_whole_task_is_due_to_be_forced", async () => {
  const host = await seeded();
  const seen = watched(host);
  const core = await Core.create(host, { sample: 0, clock: host.time.clock });
  for (let i = 0; i < 10; i++) {
    host.advance(5_000);
    await host.settle();
  }
  assert.deepEqual(seen.filter((s) => s.startsWith("made")), [], "no index made with no page shown");
  assert.equal(built(host, "s1") || built(host, "s2"), false);
  await core.close();
});

test("a_page_s_first_value_goes_out_before_the_first_step_of_a_database_open_before_and_of_one_its_first_value_opened", async () => {
  const host = await seeded();
  const seen = watched(host);
  const core = await Core.create(host, { sample: 0, clock: host.time.clock });
  await host.settle();
  assert.equal(core.inner.data.isDeferred("s1"), true, "s1 deferred till the first chats are out");
  assert.deepEqual(seen.filter((s) => s.startsWith("made")), [], "nothing subscribed: nothing made");
  const chats: Topic = { topic: "chats", scope: "ws2", mine: false, watching: false, hidden: false };
  subscribe(core, core.connect(), 7, chats);
  for (let i = 0; i < 4; i++) {
    await host.settle();
    await flush();
  }
  const first = seen.indexOf("emit 7");
  assert.ok(first >= 0, `the page's first value out: ${seen.join(", ")}`);
  assert.equal(core.inner.data.isDeferred("s1"), false, "s1 opened by the first chats");
  for (const sub of ["s2", "s1"]) {
    const made = seen.indexOf(`made ${sub}`);
    assert.ok(made > first, `${sub}'s index made after the page's first value: ${seen.join(", ")}`);
    assert.ok(built(host, sub), `${sub} forced at its third open`);
  }
  await core.close();
});

test("a_page_whose_first_value_never_comes_holds_what_the_databases_keep_up_30_s_at_most", async () => {
  const host = await seeded();
  const seen = watched(host);
  const core = await Core.create(host, { sample: 0, clock: host.time.clock });
  // (a page's topic whose value never comes and that waits on no station: nothing it shows can ever be made)
  const stuck: Topic = { topic: "thread", station: "ws2/void", thread: 1 } as Topic;
  const router = core.inner.router as unknown as { compute?: (t: Topic) => unknown; waits?: (t: Topic) => boolean };
  const compute = router.compute?.bind(router);
  const waits = router.waits?.bind(router);
  const isStuck = (t: Topic) => t.topic === "thread" && (t as { station?: string }).station === "ws2/void";
  router.compute = (t) => (isStuck(t) ? undefined : compute?.(t));
  router.waits = (t) => (isStuck(t) ? false : (waits?.(t) ?? false));
  const ui = core.connect();
  subscribe(core, ui, 8, stuck);
  subscribe(core, ui, 7, { topic: "chats", scope: "ws2", mine: false, watching: false, hidden: false });
  await host.settle();
  await host.time.pass(20_000, 10);
  assert.ok(seen.includes("emit 7"), "the other page's first value out");
  assert.ok(!seen.includes("emit 8"), "the stuck page shown nothing");
  assert.deepEqual(seen.filter((s) => s.startsWith("made")), [], "within its 30 s: waited on");
  await host.time.pass(15_000, 10);
  await host.settle();
  assert.ok(built(host, "s2"), `past them: the upkeep goes on (${seen.filter((s) => s.startsWith("made")).join(", ")})`);
  call(core, ui, 9, "cache.usage", {});
  for (let i = 0; i < 4; i++) {
    await host.settle();
    await flush();
  }
  assert.ok(host.emitted.some(([, m]) => (m as { id?: unknown }).id === 9 && "ok" in (m as object)), "cache.usage answered");
  await core.close();
});
