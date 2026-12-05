// `cmft.usage` over a Comma connect: a report its socket could not take is sent again under the same id once the
// connect is back, and a turn's model is the one it spent on, not the last of the session's models by name.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CmftConnectRuntime, cmftConnectSessionKey } from "../src/comma/cmft.ts";
import { Store } from "../src/store/store.ts";

const SERVER = "https://salix-staging.comma.surf";
const THREAD = "cmft:worker:p1:a1:s1";

function world() {
  const dir = mkdtempSync(join(tmpdir(), "sf-cmft-usage-"));
  const store = Store.open(join(dir, "stillfail.db"));
  let up = true;
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const hub = {
    config: () => ({
      dataDir: dir,
      connects: [{ id: "comma-2", kind: "comma", enabled: true, bind: { runtime: "claude", model: "claude-opus-5-5", profiles: ["prof"] } }],
      profiles: [{ id: "prof", enabled: true, runtimes: ["claude"], models: ["claude-opus-5-5", "claude-sonnet-5-5"], named: [] }],
    }),
    workspaces: () => ["ws-1"],
    projectsOn: () => false,
    accounts: { pick: (fits: any[]) => fits[0]! },
    deliver: (thread: number, n: number) => {
      store.db.prepare("UPDATE deliveries SET delivered_at = ?1 WHERE thread = ?2 AND n = ?3").run(store.now(), thread, n);
    },
    notifySessionChanged: async () => {},
    unarchiveSession: () => {},
    live: { addHeldListener: () => () => {}, flushUsage: async () => {} },
  } as any;
  const cmft = new CmftConnectRuntime({
    hub, store, dataDir: dir, connectServerUrl: () => SERVER,
    sendNotification: (_connect, method, params) => {
      if (!up) return false;
      sent.push({ method, params });
      return true;
    },
  });
  cmft.start();
  let seq = 0;
  /// One call of `model` in session `key`, `tokens` input tokens.
  const spend = (key: string, model: string, tokens: number, fast = false) => {
    seq++;
    store.recordUsage(`/t-${key}.jsonl`, { session: key, offset: seq, model: null }, "claude", [[
      { id: `c${seq}`, at: store.now(), model, subagent: false, fast, input: tokens, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 1, calls: 1, context: null, window: null },
      { turn: null, person: "ann@x", thread: null, profile: "prof" },
    ]] as never);
  };
  /// A turn of session `key` that spends as `during` says; its usage report, once sent.
  const turn = async (key: string, during: () => void) => {
    store.setRunning(key, true);
    during();
    store.setRunning(key, false);
    // The report is made after the usage counter is flushed (a promise): let it settle.
    for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const usages = () => sent.filter((s) => s.method === "cmft.usage").map((s) => s.params);
  const dispatch = (id: string) => cmft.dispatch("comma-2", SERVER, "ws-1", { id, thread_key: THREAD, text: "go" });
  const close = async () => {
    await cmft.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { store, cmft, spend, turn, usages, dispatch, close, setUp: (v: boolean) => { up = v; } };
}

test("a cmft.usage its connect could not take is sent again, under the same id, once Comma reaches the connect again", async () => {
  const w = world();
  try {
    await w.dispatch("m1");
    const key = cmftConnectSessionKey("comma-2", THREAD);
    w.setUp(false);
    await w.turn(key, () => w.spend(key, "claude-opus-5-5", 100));
    assert.equal(w.usages().length, 0, "nothing reached Comma while its socket was down");
    assert.equal(w.cmft.pendingUsageReports().length, 1);
    const kept = w.cmft.pendingUsageReports()[0]!;
    w.setUp(true);
    await w.dispatch("m2");
    assert.deepEqual(w.usages(), [kept], "the same report, once");
    assert.equal(w.usages()[0]!.input_tokens, 100);
    assert.equal(w.cmft.pendingUsageReports().length, 0);
    // The next turn's report counts only what it spent: the one sent late is not counted again.
    await w.turn(key, () => w.spend(key, "claude-opus-5-5", 7));
    assert.deepEqual(w.usages().map((u) => u.input_tokens), [100, 7]);
    assert.notEqual(w.usages()[1]!.id, kept.id);
  } finally {
    await w.close();
  }
});

test("a report waiting to be sent again goes before the next of its connect, in order", async () => {
  const w = world();
  try {
    await w.dispatch("m1");
    const key = cmftConnectSessionKey("comma-2", THREAD);
    w.setUp(false);
    await w.turn(key, () => w.spend(key, "claude-opus-5-5", 1));
    await w.turn(key, () => w.spend(key, "claude-opus-5-5", 2));
    w.setUp(true);
    await w.turn(key, () => w.spend(key, "claude-opus-5-5", 3));
    assert.deepEqual(w.usages().map((u) => u.input_tokens), [1, 2, 3]);
  } finally {
    await w.close();
  }
});

test("a turn's model is the one it spent on: B after A, though A sorts after B, and Fast as its calls were", async () => {
  const w = world();
  try {
    await w.dispatch("m1");
    const key = cmftConnectSessionKey("comma-2", THREAD);
    // Before: the session ran Sonnet; now it runs Opus, which sorts before it.
    await w.turn(key, () => w.spend(key, "claude-sonnet-5-5", 500));
    await w.turn(key, () => w.spend(key, "claude-opus-5-5", 40, true));
    const [first, second] = w.usages();
    assert.equal(first!.model, "claude-sonnet-5-5");
    assert.equal(first!.fast, false);
    assert.equal(second!.model, "claude-opus-5-5", "the turn's own model, not the session's last by name");
    assert.equal(second!.fast, true);
    assert.equal(second!.input_tokens, 40);
    assert.equal(second!.cache_write_1h_tokens, 0);
  } finally {
    await w.close();
  }
});
