// FB-98: borrowed subscriptions on a slow mesh or with a large account pool. A borrower asks each host's `share.status`
// a few at a time (not one ask per account at once, which timed the host out as unreachable); a host answers from its
// cached allowance when its provider is slow (not past the borrower's 30 s answer deadline); and a borrowed account
// marked unavailable (`borrowFailed`) is asked again on the allowance round even when nobody follows the station, so a
// station serving only Slack or Feishu does not fall over to pay-as-you-go accounts for good.
import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Accounts, type AccountsDeps } from "../src/accounts/index.ts";
import { checkConfig } from "../src/accounts/check.ts";
import type { ProfileQuota } from "../src/accounts/profiles.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store } from "../src/store/store.ts";
import { temp } from "./accounts-fakes.ts";
import { settle, testClock } from "./hub-fakes.ts";

const QUOTA_EVERY_MS = 5 * 60_000;

const okQuota = (at: number, usedPercent = 0): ProfileQuota => ({
  state: "ok",
  windows: [{ label: "5 小时", usedPercent, resetsAt: null }],
  detail: null,
  checkedAt: at,
});

const lent = (id: string, host: string) => ({
  id,
  name: id,
  runtime: "claude",
  home: `homes/${id}`,
  access: { kind: "subscription" },
  share: { borrowed: true, host, id: `share-${id}` },
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

function accountsRig(o: { profiles: unknown[]; shared?: AccountsDeps["shared"]; quota?: AccountsDeps["quota"]; clock?: AccountsDeps["clock"]; following?: () => boolean }) {
  const data = temp("fb98");
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: o.profiles, connects: [] }));
  const config = new ConfigFile(data);
  config.check = checkConfig;
  const accounts = new Accounts({
    data,
    store: Store.open(":memory:", null),
    config,
    machine: null,
    checkOnStart: false,
    check: async () => ({ state: "ok", detail: "fake", models: [], checkedAt: 0 }),
    quota: o.quota ?? (async () => okQuota(0)),
    resetQuota: null,
    discover: async () => ({ state: "unsupported", detail: "", model: null, provider: null, models: [], fingerprint: "" }) as any,
    hub: { accounts: { setHealth: () => {}, healthOf: () => ({}), setRecheck: () => {} } },
    shared: o.shared,
    clock: o.clock,
    following: o.following,
  });
  accounts.start();
  return accounts;
}

const okStatus = (id: string) => ({ check: { state: "ok", detail: `checked ${id}`, models: [], checkedAt: 1 }, quota: okQuota(1) });

test("FB-98: rechecking many borrowed accounts asks each host at most 4 at a time, and one host's queue never holds back another's", async () => {
  const onA = Array.from({ length: 12 }, (_, i) => lent(`a${i}`, "host-a"));
  const onB = [lent("b0", "host-b"), lent("b1", "host-b")];
  const running = new Map<string, number>();
  const most = new Map<string, number>();
  const waiting: { host: string; id: string; answer: () => void }[] = [];
  const asked: string[] = [];
  const accounts = accountsRig({
    profiles: [...onA, ...onB],
    shared: {
      view: () => null,
      status: async (p) => {
        const host = (p.share as { host: string }).host;
        asked.push(p.id);
        running.set(host, (running.get(host) ?? 0) + 1);
        most.set(host, Math.max(most.get(host) ?? 0, running.get(host)!));
        const d = deferred<void>();
        waiting.push({ host, id: p.id, answer: d.resolve });
        await d.promise;
        running.set(host, running.get(host)! - 1);
        return okStatus(p.id);
      },
    },
  });
  try {
    accounts.recheckBorrowed();
    await settle();
    assert.equal(running.get("host-a"), 4, "host-a is asked 4 at a time");
    assert.equal(running.get("host-b"), 2, "host-b is asked at once, not behind host-a's queue");
    // Answer one by one: each answer lets one more of host-a's in, never more than 4.
    while (waiting.length > 0) {
      waiting.shift()!.answer();
      await settle();
    }
    assert.equal(most.get("host-a"), 4);
    assert.equal(most.get("host-b"), 2);
    assert.equal(asked.length, 14, "every borrowed account was asked once");
    for (const p of [...onA, ...onB]) assert.equal(accounts.health(p.id).check?.state, "ok");

    // A single host coming back is rechecked alone.
    asked.length = 0;
    accounts.recheckBorrowed("host-b");
    await settle();
    while (waiting.length > 0) {
      waiting.shift()!.answer();
      await settle();
    }
    assert.deepEqual(asked.sort(), ["b0", "b1"]);
  } finally {
    await accounts.close();
  }
});

test("FB-98: a host answers a borrower from its cached allowance when its provider is slow, and waits in full only with nothing cached", async () => {
  const time = testClock();
  let slow: ReturnType<typeof deferred<ProfileQuota>> | null = null;
  let reads = 0;
  const accounts = accountsRig({
    clock: time.clock,
    profiles: [{ id: "max", name: "max", runtime: "claude", home: "homes/max", access: { kind: "subscription" } }],
    quota: async () => {
      reads++;
      if (slow) return slow.promise;
      return okQuota(0, 10);
    },
  });
  try {
    // Nothing cached: the borrower waits for the first reading, however long it takes.
    slow = deferred<ProfileQuota>();
    let first: unknown = null;
    void accounts.lentHealth("max").then((h) => (first = h));
    await settle();
    await time.adjust(10_000);
    await settle();
    assert.equal(first, null, "with no allowance read yet, the host waits for one");
    slow.resolve(okQuota(0, 10));
    await settle();
    assert.equal((first as any)?.quota?.windows?.[0]?.usedPercent, 10);

    // A round later its provider hangs: the borrower is answered with the cached allowance within 5 s.
    await time.adjust(QUOTA_EVERY_MS);
    slow = deferred<ProfileQuota>();
    const before = reads;
    let second: Awaited<ReturnType<Accounts["lentHealth"]>> | null = null;
    void accounts.lentHealth("max").then((h) => (second = h));
    await settle();
    assert.equal(reads, before + 1, "the allowance is asked again");
    assert.equal(second, null);
    await time.adjust(5_000);
    await settle();
    const answered = second as Awaited<ReturnType<Accounts["lentHealth"]>> | null;
    assert.ok(answered, "the host answers within 5 s from its cache");
    assert.equal(answered.quota?.windows?.[0]?.usedPercent, 10, "the cached allowance is told");

    // The slow reading finishes behind and is what the next ask reads.
    slow.resolve(okQuota(time.clock.currentTimeMillisUnsafe(), 42));
    await settle();
    const third = await accounts.lentHealth("max");
    assert.equal(third.quota?.windows?.[0]?.usedPercent, 42);
  } finally {
    await accounts.close();
  }
});

test("FB-98: a borrowed account its host could not lend is asked again on the allowance round with nobody following", async () => {
  const time = testClock();
  let hostUp = false;
  const accounts = accountsRig({
    clock: time.clock,
    following: () => false,
    profiles: [lent("max", "host-a")],
    shared: {
      view: () => null,
      status: async (p) => {
        if (!hostUp) throw new Error("peer unavailable");
        return okStatus(p.id);
      },
    },
  });
  try {
    accounts.markBorrowUnavailable("max");
    assert.equal(accounts.health("max").check?.state, "failed");
    hostUp = true;
    await time.adjust(QUOTA_EVERY_MS);
    await settle();
    assert.equal(accounts.health("max").check?.state, "ok", "the round asked its host again although nobody follows");
  } finally {
    await accounts.close();
  }
});
