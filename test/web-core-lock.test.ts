import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";

// Run the worker in a separate realm per tab. Supply its imports and Vite's build flags here.
const source = (name: string) => readFileSync(new URL(`../web/src/core/${name}.ts`, import.meta.url), "utf8");
const worker = stripTypeScriptTypes(source("worker")
  .replace(/^import .* from "\.\/worker-page\.ts";$/m, () => source("worker-page").replaceAll("export ", ""))
  .replace(/^import .*$/gm, "").replaceAll("import.meta.env.DEV", "false"));
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
const coreLock = "stillfail-core";
const guardLock = "stillfail-core-takeover";

function origin(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const steals: string[] = [];
  const tabs = new Map<string, Promise<void>>();
  const probes: { name: string; data: unknown; answer: (data: unknown) => void; closed: boolean }[] = [];
  const locks = {
    markers: new Map<string, string>(), grants: [] as string[],
    marker: undefined as Promise<void> | undefined, denyMarker: false,
    holder: "frozen",
    guards: new Map<string, string>(), attempts: [] as string[], queued: [] as string[],
    get checks() { return this.attempts.length; },
    get busy() { return this.guards.size + this.markers.size !== 0; },
    refuse: false, permit: undefined as Promise<void> | undefined,
    query: (): unknown => ({ held: [
      { name: coreLock, clientId: locks.holder },
      ...Array.from(locks.guards, ([name, clientId]) => ({ name, clientId })),
      ...Array.from(locks.markers, ([name, clientId]) => ({ name, clientId })),
      ...Array.from(tabs.keys(), (name) => ({ name, clientId: name.slice("stillfail-tab-".length) })),
    ] }),
  };
  function open(id: string, delayTab = false) {
    const sent: unknown[] = [], page: unknown[] = [], received: unknown[] = [];
    const start = Promise.withResolvers<void>(), lifetime = Promise.withResolvers<void>();
    const tab = Promise.withResolvers<void>(), disconnected: number[] = [];
    let grant!: () => void, grantTab!: () => void, emit!: (client: number, message: unknown) => void;
    const channels = new Map<string, Channel>();
    class Channel {
      onmessage!: (event: { data: unknown }) => void;
      name: string;
      closed = false;
      constructor(name: string) { this.name = name; channels.set(name, this); }
      postMessage(message: unknown) {
        if (!this.name.startsWith("stillfail-page-")) return void sent.push(structuredClone(message));
        const channel = this;
        probes.push({ name: this.name, data: structuredClone(message), get closed() { return channel.closed; },
          answer: (data) => this.onmessage?.({ data }) });
      }
      close() { this.closed = true; }
    }
    const scope = {
      BUILT_AT: 1, CORE_LOCK: coreLock, crypto: { randomUUID: () => id }, BroadcastChannel: Channel, Date, setTimeout, clearTimeout,
      addEventListener() {}, close() {}, onmessage: (_event: { data: unknown }) => {},
      postMessage(message: unknown) { page.push(structuredClone(message)); },
      startPionWeb({ emit: send }: { emit: typeof emit }) {
        emit = send;
        return start.promise.then(() => ({
          connect: () => 1, receive: (_client: number, message: unknown) => received.push(message),
          disconnect: (client: number) => disconnected.push(client),
          stop: async () => {},
        }));
      },
      navigator: { locks: {
        query: locks.query,
        async request(name: string, options: { steal?: boolean; ifAvailable?: boolean } | (() => void), run: (lock: unknown) => unknown) {
          if (name.startsWith("stillfail-tab-")) {
            if (typeof options !== "function") throw new Error("missing tab callback");
            if (name !== `stillfail-tab-${id}`) {
              await tabs.get(name);
              return options();
            }
            grantTab = () => {
              tabs.set(name, tab.promise);
              Promise.resolve(options()).then(tab.resolve, tab.reject);
            };
            return tab.promise;
          }
          if (name === coreLock) {
            if (typeof options === "function") {
              locks.queued.push(id);
              grant = () => { locks.holder = id; options(); };
            } else {
              assert.equal(options.steal, true);
              steals.push(id);
              locks.holder = id;
              // The lock changes hands before the browser delivers its callback or any broadcast.
              grant = () => run({ name });
            }
            return lifetime.promise;
          }
          assert.ok(typeof options === "object" && options.ifAvailable);
          if (name.startsWith("stillfail-attempt-")) {
            locks.grants.push(name);
            if (locks.marker) await locks.marker;
            if (locks.denyMarker) throw new Error("marker refused");
            if (locks.markers.has(name)) return run(null);
            locks.markers.set(name, id);
            try { return await run({ name }); } finally { locks.markers.delete(name); }
          }
          locks.attempts.push(name);
          if (locks.permit) await locks.permit;
          if (locks.refuse) throw new Error("unavailable");
          if (locks.guards.has(name)) return run(null);
          locks.guards.set(name, id);
          try { return await run({ name }); } finally { locks.guards.delete(name); }
        },
      } },
    };
    runInNewContext(worker, scope);
    if (!delayTab) grantTab();
    const send = (data: unknown, name = "stillfail-core-1") => channels.get(name)!.onmessage?.({ data });
    return {
      id, sent, page, received, send, grant: () => grant(), ready: start.resolve, disconnected,
      grantTab, failTab: () => tab.reject(new Error("tab lock denied")), exit: tab.resolve,
      reply: (message: unknown) => emit(1, message),
      post: (data: unknown) => scope.onmessage({ data }), retire: () => send({ built: 2 }, "stillfail-core-builds"),
      lose: () => lifetime.reject({ name: "AbortError" }),
    };
  }
  const tick = async (ms = 3000) => { t.mock.timers.tick(ms); await settled(); };
  async function checkWinner(...workers: ReturnType<typeof open>[]) {
    const [id] = steals;
    assert.deepEqual(steals, [id]);
    const winner = workers.find((tab) => tab.id === id);
    assert.ok(winner);
    const others = workers.filter((tab) => tab !== winner);
    winner.grant();
    assert.deepEqual(winner.sent.at(-1), { holder: id });
    for (const other of others) other.send(winner.sent.at(-1));
    const checks = locks.checks;
    await tick();
    assert.equal(locks.checks, checks);
    winner.ready();
    await settled();
    for (const other of others) other.send(winner.sent.at(-1));
    await tick(9000);
    assert.equal(locks.checks, checks);
    assert.deepEqual(steals, [id]);
  }
  return { locks, open, steals, tick, checkWinner, probes };
}

test("a tab holds its own lock before the leader can watch it leave", async (t) => {
  const { open, locks, tick, steals } = origin(t);
  const a = open("a"), b = open("b", true);
  const requests = [1, 2, 3, 4].map((id) => ({ id, subscribe: "topic" }));
  a.grant();
  a.ready();
  await settled();
  b.post(requests[0]);
  b.send(a.sent.at(-1));
  for (const request of requests.slice(1)) b.post(request);
  await tick();
  assert.deepEqual(b.sent, [{ built: 1 }]);
  assert.deepEqual(locks.queued, ["a"]);
  assert.deepEqual(steals, []);
  b.grantTab();
  assert.deepEqual(b.sent.at(-1), { hello: "b" });
  assert.deepEqual(locks.queued, ["a", "b"]);
  a.send(b.sent.at(-1));
  b.send(a.sent.at(-1));
  for (const up of b.sent.slice(2)) a.send(up);
  await settled();
  assert.deepEqual(a.received, requests);
  assert.deepEqual(a.disconnected, []);
  a.reply({ auth: true });
  b.send(a.sent.at(-1));
  assert.deepEqual(b.page, [{ auth: true }]);
  b.exit();
  await settled();
  assert.deepEqual(a.disconnected, [1]);
});

test("a retired worker ignores a late grant of its tab lock", async (t) => {
  const { open, locks, tick } = origin(t);
  const a = open("a", true);
  a.retire();
  a.grantTab();
  await tick();
  assert.deepEqual(a.page, [{ retired: true }]);
  assert.deepEqual(a.sent, [{ built: 1 }]);
  assert.deepEqual(locks.queued, []);
});

test("the page can restart the worker if its tab lock fails", async (t) => {
  const { open, locks } = origin(t);
  const a = open("a", true);
  a.failTab();
  await settled();
  assert.deepEqual(a.page, [{ fatal: "could not hold the tab lock" }]);
  assert.deepEqual(locks.queued, []);
});

test("hellos before the grant and a late hello keep one slow core and preserve message order", async (t) => {
  const { open, steals, tick } = origin(t);
  const a = open("a"), b = open("b");
  a.send({ hello: "b" });
  b.send({ hello: "a" });
  a.post("local");
  b.post("first");
  a.grant();
  assert.deepEqual(a.sent.at(-1), { holder: "a" });
  b.send(a.sent.at(-1));
  const c = open("c");
  a.send({ hello: "c" });
  assert.deepEqual(a.sent.at(-1), { holder: "a", to: "c" });
  c.send(a.sent.at(-1));
  b.post("second");
  for (const round of [2, 3]) {
    await tick();
    for (const [id, tab] of [["b", b], ["c", c]] as const) {
      assert.equal(tab.sent.length, 1 + round);
      assert.deepEqual(tab.sent.at(-1), { hello: id });
      a.send(tab.sent.at(-1));
      assert.deepEqual(a.sent.at(-1), { holder: "a", to: id });
      tab.send(a.sent.at(-1));
    }
  }
  await tick(1500);
  assert.deepEqual(steals, []);
  assert.deepEqual(a.received, []);
  const before = b.sent.length;
  a.ready();
  await settled();
  assert.deepEqual(a.received, ["local"]);
  assert.deepEqual(a.sent.at(-1), { leader: "a" });
  b.send(a.sent.at(-1));
  assert.deepEqual(b.sent.slice(before), [{ from: "b", to: "a", up: "first" }, { from: "b", to: "a", up: "second" }]);
  c.send(a.sent.at(-1));
  const sent = [a.sent.slice(), b.sent.slice(), c.sent.slice()];
  await tick();
  assert.deepEqual([a.sent, b.sent, c.sent], sent);
  b.grant();
  b.ready();
  await settled();
  c.send(b.sent.at(-1));
  assert.deepEqual(b.page, [{ coreHolder: "b" }, { rejoin: true }]);
  assert.deepEqual(c.page, [{ rejoin: true }]);
  assert.deepEqual(c.sent.at(-1), { from: "c", to: "b", up: { join: true } });
});

for (const replies of [1, 3]) {
  test(`a holder freezes before startup ends (replies: ${replies})`, async (t) => {
    const { open, locks, tick, steals } = origin(t);
    const a = open("a");
    for (let i = 0; i < replies; i++) {
      if (i === 1) locks.holder = "replacement";
      a.send(i === 1 ? { holder: locks.holder } : { holder: locks.holder, to: "a" });
      await tick();
      assert.equal(locks.checks, 0);
      assert.deepEqual(steals, []);
      assert.equal(a.sent.length, i + 3);
      assert.deepEqual(a.sent.at(-1), { hello: "a" });
    }
    await tick(2999);
    assert.deepEqual(steals, []);
    await tick(1);
    assert.deepEqual(steals, ["a"]);
    assert.equal(locks.checks, 1);
  });
}

for (const phase of ["permit", "query", "stalled query", "deadline"]) {
  test(`a reply during the ${phase} starts only one new round and cancels the old takeover`, async (t) => {
    const { open, locks, tick, steals } = origin(t);
    const snapshot = locks.query(), pending = Promise.withResolvers<void>();
    let queries = 0;
    if (phase === "permit") locks.permit = pending.promise;
    if (phase === "query" || phase === "stalled query") locks.query = () => ++queries === 2 ? pending.promise.then(() => snapshot) : snapshot;
    if (phase === "deadline") locks.refuse = true;
    const a = open("a");
    await tick();
    assert.equal(locks.checks, 1);
    await tick(500);
    a.send({ holder: "frozen", to: "a" });
    if (phase === "query") pending.resolve();
    await settled();
    await tick(2500);
    assert.deepEqual(steals, []);
    assert.deepEqual(a.sent.slice(2), [{ hello: "a" }]);
    locks.refuse = false;
    pending.resolve();
    await settled();
    assert.equal(locks.busy, false);
    assert.deepEqual(steals, []);
    assert.equal(a.sent.length, 3);
    await tick();
    assert.deepEqual(steals, ["a"]);
    assert.equal(locks.checks, 2);
    await tick();
    assert.deepEqual(steals, ["a"]);
  });
}

test("only one waiter takes a frozen lock, even before the new holder can speak", async (t) => {
  const { open, tick, locks, steals } = origin(t);
  const a = open("a"), b = open("b");
  await tick(1);
  const c = open("c");
  await tick(2998);
  assert.deepEqual(steals, []);
  await tick(1);
  assert.deepEqual(steals, ["a"]);
  assert.equal(locks.busy, false);
  await tick(1);
  assert.deepEqual(steals, ["a"]);
  a.grant();
  b.send(a.sent.at(-1));
  c.send(a.sent.at(-1));
  await tick();
  assert.deepEqual(steals, ["a"]);
  a.lose();
  await settled();
  a.ready();
  await settled();
  assert.deepEqual(a.sent.at(-1), { holder: "a" });
  assert.deepEqual(a.page, [{ coreHolder: "a" }, { fatal: "core lock taken by another tab" }]);
});

test("a different holder gets a hello and its own time to answer", async (t) => {
  const { open, locks, tick, steals, checkWinner } = origin(t);
  const a = open("a"), b = open("b");
  a.send({ holder: "old", to: "somebody-else" });
  locks.holder = "new";
  await tick();
  assert.deepEqual(steals, []);
  assert.deepEqual(a.sent.slice(2), [{ hello: "a" }]);
  assert.deepEqual(b.sent.slice(2), [{ hello: "b" }]);
  await tick();
  await checkWinner(a, b);
  assert.equal(locks.busy, false);
});

for (const change of ["retire", "grant", "leader"]) {
  test(`a ${change} during the second query cancels the takeover`, async (t) => {
    const { open, locks, tick, steals } = origin(t);
    const snapshot = locks.query(), pending = Promise.withResolvers<unknown>();
    let queries = 0;
    locks.query = () => ++queries === 1 ? snapshot : pending.promise;
    const a = open("a");
    await tick();
    assert.equal(queries, 2);
    if (change === "retire") a.retire();
    else if (change === "grant") a.grant();
    else a.send({ [change]: "live" });
    if (change === "retire") await tick();
    const sent = a.sent.slice();
    pending.resolve(snapshot);
    await settled();
    await tick();
    assert.deepEqual(steals, []);
    assert.equal(locks.busy, false);
    assert.deepEqual(a.sent, sent);
  });
}

for (const count of [1, 3]) {
  test(`three waiters take over in one window with frozen guards (count: ${count})`, async (t) => {
    const { open, locks, tick, steals, checkWinner } = origin(t);
    locks.guards.set(guardLock, "old");
    for (let i = 1; i < count; i++) locks.guards.set(`${guardLock}-${i}`, `old-${i}`);
    const tabs = [open("a"), open("b"), open("c")];
    await tick(2999);
    assert.deepEqual(steals, []);
    await tick(1);
    assert.deepEqual(locks.attempts, Array(3).fill(`${guardLock}-${count}`));
    await checkWinner(...tabs);
    assert.equal(locks.guards.size, count);
  });
}

for (const release of ["before", "after"]) {
  test(`the busy guard clears ${release} the second tab joins a new round`, async (t) => {
    const { open, locks, tick, steals, checkWinner } = origin(t);
    const early = open("early");
    locks.guards.set(guardLock, "old");
    await tick();
    assert.deepEqual(steals, []);
    if (release === "before") locks.guards.clear();
    const late = open("late");
    locks.guards.clear();
    await tick(2999);
    assert.deepEqual(steals, []);
    await tick(1);
    if (release === "after") {
      assert.deepEqual(steals, []);
      await tick();
    }
    await checkWinner(early, late);
  });
}

test("a new guard owner gives a later tab its own full window of silence", async (t) => {
  const { open, locks, tick, steals, checkWinner } = origin(t);
  locks.guards.set(guardLock, "old");
  locks.guards.set(`${guardLock}-1`, "still frozen");
  const first = open("first");
  await tick(1000);
  locks.guards.set(guardLock, "new");
  const next = open("next");
  await tick(2000);
  assert.deepEqual(steals, []);
  assert.deepEqual(first.sent.slice(2), [{ hello: "first" }]);
  await tick(999);
  assert.deepEqual(steals, []);
  await tick(1);
  assert.deepEqual(locks.attempts, [`${guardLock}-2`, `${guardLock}-2`]);
  await checkWinner(first, next);
});

for (const failure of ["missing", "rejected", "stalled", "refused"]) {
  test(`a ${failure} lock check cannot leave a page waiting forever`, async (t) => {
    const { open, locks, tick, steals } = origin(t);
    if (failure === "refused") locks.refuse = true;
    if (failure === "missing") Reflect.deleteProperty(locks, "query");
    if (failure === "rejected") locks.query = () => Promise.reject(new Error("unavailable"));
    if (failure === "stalled") locks.query = () => new Promise(() => {});
    open("a");
    await tick();
    if (failure === "missing") assert.deepEqual(steals, ["a"]);
    await tick();
    assert.deepEqual(steals, ["a"]);
  });
}

test("a delayed query cannot start another takeover after the deadline", async (t) => {
  const { open, locks, tick, steals } = origin(t);
  const snapshot = locks.query(), pending = Promise.withResolvers<unknown>();
  let queries = 0;
  locks.query = () => ++queries === 1 ? snapshot : pending.promise;
  const a = open("a");
  await tick();
  assert.equal(locks.busy, true);
  await tick();
  assert.equal(locks.busy, false);
  assert.deepEqual(steals, ["a"]);
  pending.resolve(snapshot);
  await settled();
  await tick();
  assert.deepEqual(steals, ["a"]);
  assert.deepEqual(a.sent, [{ built: 1 }, { hello: "a" }]);
});

test("a worker releases and takes the same guard while a later waiter skips it", async (t) => {
  const { locks, open, tick, steals, checkWinner } = origin(t);
  const snapshot = locks.query, hold = Promise.withResolvers<void>();
  let queries = 0;
  locks.query = () => ++queries === 2 ? hold.promise.then(snapshot) : snapshot();
  const first = open("first");
  await tick();
  assert.equal(locks.guards.get(guardLock), "first");
  locks.holder = "changed";
  // The later worker sees the first grant. Its second snapshot arrives after the same worker gets the guard again.
  let laterQueries = 0;
  locks.query = () => ++laterQueries === 1 ? snapshot() : Promise.resolve().then(snapshot);
  const late = open("late");
  hold.resolve();
  await settled();
  assert.equal(locks.busy, false);
  assert.deepEqual(steals, []);
  await tick(2999);
  assert.deepEqual(steals, []);
  await tick(1);
  assert.deepEqual(locks.attempts, [guardLock, guardLock + "-1", guardLock]);
  await checkWinner(first, late);
  assert.equal(new Set(locks.grants).size, 3);
  assert.equal(locks.busy, false);
});

for (const failure of ["refused", "delayed", "answered"]) {
  test(`the guard marker cannot start two takeovers (${failure})`, async (t) => {
    const { locks, open, tick, steals } = origin(t);
    const pending = Promise.withResolvers<void>();
    if (failure === "refused") locks.denyMarker = true;
    else locks.marker = pending.promise;
    const a = open("a");
    await tick();
    assert.equal(locks.checks, 0);
    assert.deepEqual(steals, []);
    if (failure === "answered") a.send({ holder: "frozen" });
    await tick();
    pending.resolve();
    await settled();
    assert.equal(locks.checks, 0);
    assert.equal(locks.busy, false);
    if (failure === "answered") {
      assert.deepEqual(steals, []);
      await tick();
    }
    assert.deepEqual(steals, ["a"]);
  });
}

function busy(t: TestContext) {
  const world = origin(t);
  const holder = world.open("owner");
  holder.grant();
  const waiter = world.open("waiter");
  const answer = async () => {
    await settled();
    const probe = world.probes.at(-1)!;
    assert.equal(probe.name, "stillfail-page-1-owner");
    const { ask } = probe.data as { ask: string };
    assert.equal(typeof ask, "string");
    probe.answer({ reply: ask });
    return probe;
  };
  return { ...world, holder, waiter, answer };
}

test("a responsive page buys a silent worker at most fifteen seconds in all", async (t) => {
  const { holder, probes, waiter, answer, steals, tick } = busy(t);
  assert.deepEqual(holder.page, [{ coreHolder: "owner" }]);
  waiter.post("pending");
  for (let i = 0; i < 5; i++) {
    await answer();
    await tick(2999);
    assert.deepEqual(steals, []);
    assert.deepEqual(waiter.page, []);
    assert.ok(waiter.sent.every((m) => !("up" in (m as object))));
    await tick(1);
  }
  assert.deepEqual(steals, ["waiter"]);
  assert.equal(new Set(probes.map((p) => JSON.stringify(p.data))).size, 5);
  assert.ok(probes.every((p) => p.closed));
});

test("a busy worker can finish before the limit and receive the queued subscriptions", async (t) => {
  const { holder, waiter, answer, tick, steals, probes } = busy(t);
  for (let i = 0; i < 4; i++) {
    waiter.post(i);
    await settled();
    if (probes.length) await answer();
    await tick();
  }
  assert.deepEqual(steals, []);
  holder.ready();
  await settled();
  waiter.send(holder.sent.at(-1));
  for (const up of waiter.sent.slice(-4)) holder.send(up);
  await settled();
  assert.deepEqual(holder.received, [0, 1, 2, 3]);
  assert.ok(probes.every((p) => p.closed));
  await tick(15000);
  assert.deepEqual(steals, []);
});

test("an old page reply cannot help a frozen page in the next window", async (t) => {
  const { answer, probes, steals, tick } = busy(t);
  const first = await answer();
  await tick();
  assert.deepEqual(steals, []);
  assert.equal(first.closed, true);
  const stale = { reply: (first.data as { ask: string }).ask };
  first.answer(stale);
  probes.at(-1)!.answer(stale);
  await tick();
  assert.deepEqual(steals, ["waiter"]);
});

test("a sibling without the core cannot extend a silent window", async (t) => {
  const { open, tick, steals, probes } = origin(t);
  const sibling = open("sibling");
  sibling.send({ leader: "frozen" });
  open("waiter");
  await tick();
  assert.deepEqual(probes, []);
  assert.deepEqual(steals, ["waiter"]);
});

for (const change of ["holder", "replacement"]) {
  test(`a ${change} starts a new silence budget`, async (t) => {
    const { answer, probes, waiter, locks, open, tick, steals } = busy(t);
    for (let i = 0; i < 4; i++) { await answer(); await tick(); }
    const last = await answer();
    if (change === "holder") waiter.send({ holder: "owner", to: "waiter" });
    else open("other").grant();
    await tick();
    assert.deepEqual(steals, []);
    const fresh = probes.at(-1)!;
    assert.equal(fresh.name, change === "holder" ? last.name : "stillfail-page-1-other");
    fresh.answer({ reply: (fresh.data as { ask: string }).ask });
    await tick();
    assert.deepEqual(steals, []);
    assert.equal(locks.busy, false);
    await tick();
    assert.deepEqual(steals, ["waiter"]);
  });
}

test("the waiting worker closes the probe when a leader answers before the deadline", async (t) => {
  const { waiter, probes, tick, steals, locks } = busy(t);
  await settled();
  assert.equal(probes.length, 1);
  waiter.send({ leader: "owner" });
  assert.equal(probes[0]!.closed, true);
  await tick(18000);
  assert.equal(probes.length, 1);
  assert.equal(locks.checks, 0);
  assert.deepEqual(steals, []);
});

test("several frozen guards can keep their markers while a waiter takes over", async (t) => {
  const { locks, open, tick, checkWinner } = origin(t);
  for (const [name, owner] of [[guardLock, "x"], [guardLock + "-1", "y"]] as const) {
    locks.guards.set(name, owner);
    locks.markers.set(`stillfail-attempt-${owner}-1`, owner);
  }
  const a = open("a"), b = open("b");
  await tick();
  await checkWinner(a, b);
  assert.equal(locks.markers.size, 2);
});

for (const failure of ["refused", "stalled"]) {
  test(`a page reply keeps the waiter out of arbitration when the marker is ${failure}`, async (t) => {
    const { locks, tick, answer, steals, probes } = busy(t);
    const pending = Promise.withResolvers<void>();
    if (failure === "refused") locks.denyMarker = true;
    else locks.marker = pending.promise;
    for (let i = 0; i < 4; i++) {
      await answer();
      await tick();
      assert.deepEqual(steals, []);
    }
    assert.equal(probes.length, 5);
    assert.deepEqual(locks.grants, []);
    assert.deepEqual(locks.attempts, []);
    // The page freezes. The next silent window permits a single takeover.
    locks.denyMarker = false;
    pending.resolve();
    await tick(2999);
    assert.deepEqual(steals, []);
    await tick(1);
    assert.deepEqual(steals, ["waiter"]);
    assert.equal(locks.grants.length, 1);
    assert.deepEqual(locks.attempts, [guardLock]);
    assert.equal(locks.busy, false);
  });
}
