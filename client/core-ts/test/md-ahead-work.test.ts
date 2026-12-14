// A change to one message must not make the background reader hash the rest of the page again.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Data } from "../src/data.ts";
import { MdAhead } from "../src/md-ahead.ts";
import { Effect } from "effect";
import { MD_READING, mdKey, olderMdKeys, parse } from "../src/markdown.ts";
import type { StepCtx, Task } from "../src/db/maintenance.ts";
import { Runner } from "../src/runtime.ts";

test("a_message_change_keeps_unchanged_readings_ready_without_hashing_their_words_again", () => {
  const stable = "An already cached long reply: " + "same words. ".repeat(100);
  const changed = "An edited reply with different words.";
  const stableKey = mdKey(stable);
  const changedKey = mdKey(changed);
  const entries = new Map<number, unknown>([
    [1, { n: 1, kind: "message", thread: 7, authorKind: "agent", text: stable }],
    [2, { n: 2, kind: "message", thread: 7, authorKind: "person", text: "first" }],
  ]);
  const checks: string[] = [];
  const data = {
    logEnds: () => ({ min: 1, max: Math.max(...entries.keys()), count: entries.size }),
    logRange: () => entries,
    // (where a chat opens when not at its end, and what a step read written: none here)
    thread: () => undefined,
    record: () => undefined,
    flushMd: () => {},
    mdStore: () => ({ has: (key: string) => { checks.push(key); return true; } }),
  } as unknown as Data;
  const ahead = new MdAhead(data, {} as Runner, () => 0);
  const readChar = String.prototype.charCodeAt;
  let stableChars = 0;
  String.prototype.charCodeAt = function (at: number) {
    if (String(this) === stable) stableChars++;
    return readChar.call(this, at);
  };
  try {
    ahead.thread("w/s", 7);
    assert.ok(stableChars > 0, "the first time, the old reply is identified for the cache");
    stableChars = 0;
    checks.length = 0;
    entries.set(2, { n: 2, kind: "message", thread: 7, authorKind: "person", text: "second" });
    ahead.thread("w/s", 7);
    assert.deepEqual(checks, [stableKey], "still check the cache, since it can have evicted a reading");
    assert.equal(stableChars, 0, "an unchanged reply's words need no second hash");
    entries.set(3, { n: 3, kind: "edit", target: 1, text: stable, attachments: ["a new attachment"] });
    checks.length = 0;
    ahead.thread("w/s", 7);
    assert.deepEqual(checks, [stableKey]);
    assert.equal(stableChars, 0, "an edit of the attachments leaves the reply's words alone");
    entries.set(3, { n: 3, kind: "edit", target: 1, text: changed });
    checks.length = 0;
    ahead.thread("w/s", 7);
    assert.deepEqual(checks, [changedKey], "an edit is checked by its new words");
    entries.delete(3);
    checks.length = 0;
    ahead.thread("w/s", 7);
    assert.deepEqual(checks, [stableKey], "removing the edit restores the original reply's key");
    assert.equal(stableChars, 0);
  } finally {
    String.prototype.charCodeAt = readChar;
  }
});

test("a_reply_is_prepared_again_when_its_cached_reading_has_been_evicted", async () => {
  const text = `**A saved reply.** ${Math.random()}`;
  const key = mdKey(text);
  const entries = new Map([[1, Object.freeze({ n: 1, kind: "message", thread: 7, authorKind: "agent", text })]]);
  const cached = new Map([[key, "old cached tree"]]);
  let ready!: () => void;
  const prepared = new Promise<void>((resolve) => { ready = resolve; });
  const store = {
    has: (k: string) => cached.has(k),
    get: (k: string) => cached.get(k) ?? null,
    put: (k: string, value: string) => { cached.set(k, value); ready(); },
  };
  const data = {
    logEnds: () => ({ min: 1, max: 1, count: 1 }),
    logRange: () => entries,
    // (where a chat opens when not at its end, and what a step read written: none here)
    thread: () => undefined,
    record: () => undefined,
    flushMd: () => {},
    mdStore: () => store,
  } as unknown as Data;
  const runner = new Runner();
  const ahead = new MdAhead(data, runner, () => 0);
  try {
    ahead.thread("w/s", 7);
    cached.delete(key);
    ahead.thread("w/s", 7);
    await prepared;
    assert.deepEqual(JSON.parse(cached.get(key)!), parse(text));
  } finally {
    runner.shutdown();
  }
});

test("the_chats_read_ahead_as_the_core_starts_are_looked_up_a_chat_a_turn", async () => {
  // (all at once it held the core a second and more as a phone's first chat was opened: md-ahead.ts seed)
  const said: string[] = [];
  const db = { stations: () => ["w/a", "w/b"], meta: () => String(MD_READING) };
  const entries = new Map([[1, Object.freeze({ n: 1, kind: "message", thread: 1, authorKind: "agent", text: "kept" })]]);
  const data = {
    dbs: () => [db],
    recentThreads: (station: string) => (station === "w/a" ? [1, 2] : [3]),
    logEnds: (_t: string, station: string, id: string) => { said.push(`read ${station} ${id}`); return { min: 1, max: 1, count: 1 }; },
    logRange: () => entries,
    // (where a chat opens when not at its end, and what a step read written: none here)
    thread: () => undefined,
    record: () => undefined,
    flushMd: () => {},
    mdStore: () => ({ has: () => true }),
  } as unknown as Data;
  const runner = new Runner();
  const ahead = new MdAhead(data, runner, () => 0, () => {}, () => Effect.sync(() => said.push("turn")).pipe(Effect.andThen(Effect.yieldNow)));
  try {
    ahead.seed();
    assert.deepEqual(said.filter((s) => s.startsWith("read")), [], "no chat is read as it is asked");
    while (said.filter((s) => s.startsWith("read")).length < 3) await new Promise((r) => setImmediate(r));
    assert.deepEqual(said.filter((s) => s.startsWith("read")), ["read w/a 1", "read w/a 2", "read w/b 3"]);
    for (let i = 0; i < said.length; i++) if (said[i]!.startsWith("read")) assert.equal(said[i - 1], "turn", "each chat after a turn of its own");
  } finally {
    runner.shutdown();
  }
});

test("refresh_notifies_each_waiting_owner_once_only_after_its_final_queued_block_finishes", async () => {
  const stores = new Map<string, Map<string, string>>();
  const storeOf = (station: string) => {
    let map = stores.get(station);
    if (!map) {
      map = new Map<string, string>();
      stores.set(station, map);
    }
    return {
      has: (k: string) => map.has(k),
      get: (k: string) => map.get(k) ?? null,
      put: (k: string, value: string) => void map.set(k, value),
    };
  };
  const data = {
    dbs: () => [],
    logEnds: () => null,
    logRange: () => new Map(),
    thread: () => undefined,
    record: () => undefined,
    flushMd: () => {},
    mdStore: (station: string) => storeOf(station),
  } as unknown as Data;

  const events: [string, string, boolean][] = [];
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  const textOne = "**one** block";
  const textTwo = "**two** block";
  const runner = new Runner();
  const ahead = new MdAhead(data, runner, () => 0, (station, of) => {
    const map = stores.get(station)!;
    const ready = of === "t:1" && station === "w/a"
      ? map.has(mdKey(textOne)) && map.has(mdKey(textTwo))
      : of === "t:2"
        ? map.has(mdKey(textTwo))
        : map.has(mdKey(textOne));
    events.push([station, of, ready]);
    if (events.length === 3) resolveDone();
  });
  try {
    ahead.refresh("w/a", "t:1", textOne);
    ahead.refresh("w/a", "t:1", textOne);
    ahead.refresh("w/a", "t:1", textTwo);
    ahead.refresh("w/a", "t:2", textTwo);
    ahead.refresh("w/b", "t:1", textOne);
    await done;
    assert.deepEqual(events.map(([st, of]) => `${st}:${of}`).sort(), ["w/a:t:1", "w/a:t:2", "w/b:t:1"]);
    for (const [, , ready] of events) assert.equal(ready, true);

    const batchSize = 200;
    let resolveBatch!: () => void;
    const batchDone = new Promise<void>((resolve) => { resolveBatch = resolve; });
    const batchEvents: string[] = [];
    const batchStore = new Map<string, string>();
    const batchAhead = new MdAhead(
      { ...data, mdStore: () => ({ has: (k: string) => batchStore.has(k), get: (k: string) => batchStore.get(k) ?? null, put: (k: string, v: string) => void batchStore.set(k, v) }) } as unknown as Data,
      runner,
      () => 0,
      (station, of) => {
        batchEvents.push(`${station}:${of}:${batchStore.size}`);
        resolveBatch();
      },
    );
    for (let i = 0; i < batchSize; i++) batchAhead.refresh("w/a", "t:9", `item ${i}`);
    await batchDone;
    assert.deepEqual(batchEvents, [`w/a:t:9:${batchSize}`]);
  } finally {
    runner.shutdown();
  }
});

test("thread_checks_cached_readings_in_one_batched_hasMany_call", () => {
  const entries = new Map<number, unknown>();
  const keptKeys = new Set<string>();
  const missingTexts: string[] = [];
  for (let n = 1; n <= 50; n++) {
    const text = `Agent reply #${n} with **markdown**`;
    entries.set(n, { n, kind: "message", thread: 7, authorKind: "agent", text });
    if (n % 5 === 0) missingTexts.push(text);
    else keptKeys.add(mdKey(text));
  }
  let hasCalls = 0;
  let hasManyCalls = 0;
  const enqueued: string[] = [];
  const data = {
    logEnds: () => ({ min: 1, max: 50, count: 50 }),
    logRange: () => entries,
    thread: () => undefined,
    record: () => undefined,
    flushMd: () => {},
    mdStore: () => ({
      has: (k: string) => { hasCalls++; return keptKeys.has(k); },
      hasMany: (keys: readonly string[]) => {
        hasManyCalls++;
        return new Set(keys.filter((k) => keptKeys.has(k)));
      },
      get: () => null,
      put: (k: string) => { enqueued.push(k); },
    }),
  } as unknown as Data;
  const runner = new Runner();
  const ahead = new MdAhead(data, runner, () => 0);
  try {
    ahead.thread("w/s", 7);
    assert.equal(hasManyCalls, 1, "one batched hasMany lookup for all 50 replies");
    assert.equal(hasCalls, 0, "no per-message store.has() calls during thread() scan");
  } finally {
    runner.shutdown();
  }
});

test("an_older_reading_is_upgraded_by_one_read_of_its_owners_old_keys_and_leaves_once_they_are_all_met", async () => {
  // Three old trees of one owner, met on its sources' first and third pages: their keys are read once, and the
  // pages after the last is met are never read (a `SELECT 1` a page asked again whether any was left).
  const texts = ["**first**", "**second**", "**third**"];
  const oldOf = (text: string) => olderMdKeys(mdKey(text), 1)[0]!;
  const page = (from: number, said: (string | null)[]) =>
    said.map((text, i) => ({ n: from - i, json: { n: from - i, kind: "message", text: text ?? `plain ${from - i}` } }));
  const pages = [page(200, ["plain a", texts[0]!]), page(150, [null, null]), page(100, [texts[1]!, texts[2]!]), page(50, [null])];
  const run = async (old: string[], expectPages: number) => {
    const kept = new Map<string, string>(old.map((k) => [k, "old tree"]));
    const said: string[] = [];
    let task: Task | undefined;
    const db = {
      readOnly: false,
      meta: () => null,
      setMeta: (key: string, value: string) => said.push(`meta ${key}=${value}`),
      stations: () => [],
      oldMdOwners: (_reading: number, after: { station: string; of: string }) => (after.of === "" ? [{ station: "w/s", of: "t:7" }] : []),
      oldMdKeys: () => { said.push("old keys"); return new Set([...kept.keys()].filter((k) => k.startsWith(`${MD_READING - 1}.`))); },
      mdSourcePage: (_s: string, _of: string, before: number) => { said.push(`page ${before}`); return pages.find((p) => p[0]!.n < before) ?? []; },
    };
    const store = {
      has: (k: string) => kept.has(k),
      hasMany: (keys: string[]) => new Set(keys.filter((k) => kept.has(k))),
      get: (k: string) => kept.get(k) ?? null,
      put: (k: string, value: string, oldKey?: string) => { if (oldKey !== undefined) kept.delete(oldKey); kept.set(k, value); },
    };
    const data = {
      dbs: () => [db],
      recentThreads: () => [],
      maintain: (_db: unknown, t: Task) => { task = t; },
      mdStore: () => store,
      flushMd: () => {},
    } as unknown as Data;
    const runner = new Runner();
    try {
      new MdAhead(data, runner, () => 0).seed();
      assert.ok(task !== undefined);
      const ctx = { n: 8 } as StepCtx;
      for (let i = 0; i < 100; i++) if (!(task.step(ctx) as { more: boolean }).more) break;
    } finally {
      runner.shutdown();
    }
    assert.equal(said.filter((s) => s === "old keys").length, 1, "the owner's old keys read once");
    assert.equal(said.filter((s) => s.startsWith("page")).length, expectPages, said.join(" | "));
    assert.equal(said.at(-1), `meta md_reading_ahead=${MD_READING}`);
    return kept;
  };
  const kept = await run(texts.map(oldOf), 3);
  for (const text of texts) {
    assert.ok(kept.has(mdKey(text)) && !kept.has(oldOf(text)), "each old tree read again in this reading");
  }
  // One old tree whose text no page holds: every page is read, to the end of the owner's sources.
  await run([...texts.map(oldOf), oldOf("**never said**")], 5);
  // No old tree at all: no page is read.
  await run([], 0);
});
