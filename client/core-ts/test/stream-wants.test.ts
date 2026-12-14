// Compare the production wanted callback with a scan of the store throughout an entry's lifetime.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Inner } from "../src/core.ts";
import { holdLanguage } from "../src/i18n.ts";
import type { Topic } from "../src/protocol.ts";
import { Runner } from "../src/runtime.ts";
import type { StationsSync } from "../src/station/sync.ts";
import { StationTopics } from "../src/station/topics.ts";
import { EVICT_AFTER_MS, Store } from "../src/store.ts";
import { FakeHost, flush } from "../src/testing.ts";

holdLanguage();

test("stream wants follow the original order through callbacks, idle, resume, replacement and disposal", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const store = new Store(host, runner);
  const a = "ws/a";
  const b = "ws/b";
  const link = { memory: new Set<string>(), hostUnreadable: false };
  const sync = { link: (address: string) => address === a ? link : undefined } as unknown as StationsSync;
  new StationTopics({ store } as Inner, sync);
  const check = () => {
    for (const address of [a, b, ""]) {
      const topics = store.liveTopics().filter((t) => t.station === address);
      const local = (topic: string) => ({ topic, station: address });
      const initial = topics.some((t) => t.topic === "host") && (address !== a || !link.memory.has("host") || link.hostUnreadable);
      assert.deepEqual(sync.wanted(address), {
        host: store.subscribed(local("host")) || store.inUse(local("net")) || store.inUse(local("hostLive")) || initial,
        rates: store.inUse(local("stationRates")),
        logs: topics.filter((t) => t.topic === "jobLog").map((t) => [t.job, t.lines]),
        logins: [...new Set(topics.filter((t) => t.topic === "machineLoginScreen").map((t) => t.id))],
        open: [...new Set(topics.filter((t) => t.topic === "live" && store.watched(t)).map((t) => t.key))].sort(),
      });
    }
  };
  const live = { topic: "live", station: a, key: "z" };
  const other = { ...live, station: b };
  const log = { topic: "jobLog", station: a, job: "first", lines: 8 };
  const calls: string[] = [];
  store.setSource({
    start(t) {
      check();
      if (t === live) {
        calls.push("start");
        store.subscribe(2, 2, other);
      }
    },
    idle: check,
    resume(t) {
      check();
      if (t === live) calls.push("resume");
    },
    stop(t) {
      check();
      if (t === log) {
        calls.push("stop");
        store.subscribe(3, 1, log);
      }
    },
    compute(t) {
      if (t.topic === "page") return { ok: store.get({ topic: "host", station: a }) ?? null };
      return undefined;
    },
  });
  const items: Topic[] = [
    live, log, { ...log, lines: 2 }, { ...log, station: b }, { topic: "machineLoginScreen", station: a, id: "z" },
    { topic: "machineLoginScreen", station: a, id: "a" }, { ...live, key: "a" }, { ...live, key: "" },
    { ...live, station: "" }, { topic: "page" }, { topic: "overview", station: a }, { topic: "stationRates", station: b },
  ];
  try {
    items.forEach((t, i) => store.subscribe(1, i + 1, t));
    store.invalidate({ topic: "page" });
    await host.time.pass(500, 20);
    check();
    assert.equal(sync.wanted(a).host, true);
    link.memory.add("host");
    check();
    link.hostUnreadable = true;
    check();
    const saved = sync.wanted(a);
    const before = structuredClone(saved);
    const watch = store.watch(live, check);
    store.subscribe(1, 1, other);
    watch.drop();
    assert.deepEqual(sync.wanted(a).open, ["", "a"]);
    store.subscribe(1, 1, live);
    store.unsubscribe(1, 2);
    check();
    assert.deepEqual(sync.wanted(a).logs, [["first", 8], ["first", 2]]);
    await host.time.pass(EVICT_AFTER_MS * 1.25, 100);
    check();
    assert.deepEqual(sync.wanted(a).logs, [["first", 2], ["first", 8]]);
    assert.deepEqual(calls, ["start", "resume", "stop"]);
    assert.deepEqual(saved, before);
  } finally {
    runner.shutdown();
    await flush();
  }
  assert.deepEqual(store.liveTopics(), []);
  check();
});
