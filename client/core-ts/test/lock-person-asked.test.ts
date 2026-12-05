// A person's lock read of their stations (views/lock.ts `personAsk`): one GET /lock/person out at a time a station, those
// asked meanwhile sharing the next (sent once that one is in, so each hears what was said after it asked), and asked
// again with the tag of what it said last, a station telling only that it is unchanged (station/src/mesh/serve.ts
// `tagged`). At a start every account's read, each station's as its link opened and the lock's as it was held asked
// the same station at once: a desktop app asked one station's 107 times in 25 minutes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect } from "effect";
import type { Inner } from "../src/core.ts";
import { CoreError } from "../src/error.ts";
import { Runner } from "../src/runtime.ts";
import { StationAddr } from "../src/station/addr.ts";
import { Requests } from "../src/station/requests.ts";
import type { StationWire } from "../src/station/wire.ts";
import { FakeHost } from "../src/testing.ts";
import { Tracer } from "../src/trace.ts";
import { personalStations } from "../src/views/lock.ts";

const SUB = "s1";
const S1 = "01".repeat(32);

test("reads of a person's lock asked at once of a station go as one, and those asked while it is out as the next; one asked after, anew", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const at = Math.floor(host.nowMs() / 1000);
  const sent: { held: unknown; release: Deferred.Deferred<void> }[] = [];
  let chains: unknown[] = [];
  const inner = {
    host,
    runner,
    workspaces: { owned: () => [["ws", SUB]], owner: () => null },
    provider: { kind: "stillfail" },
    data: { shared: () => ({ stations: [{ id: S1, last_seen: at - 60 }] }), record: () => null, put: () => undefined },
    stations: {
      requests: {
        call: (_to: StationAddr, method: string, path: string, _body: unknown, options: { held?: unknown } = {}) => {
          assert.equal(`${method} ${path}`, "GET /lock/person");
          const release = Deferred.makeUnsafe<void>();
          sent.push({ held: options.held ?? null, release });
          // (what the station keeps as it answers, not as it was asked)
          return Effect.andThen(Deferred.await(release), Effect.sync(() => ({ chains })));
        },
      },
    },
  } as unknown as Inner;
  const env = personalStations(inner);
  const answers: unknown[] = [];
  const read = () => runner.fork(Effect.map(env.read(SUB), (r) => void answers.push(r)));
  try {
    // Asked at once (an account's read and the link's): one request.
    read();
    read();
    await host.time.pass(10);
    assert.equal(sent.length, 1, "one request for both");
    // Asked while it is out (a `person` event: what changed after it was sent): the next, sent once it is in, shared.
    chains = [{ genesis: "g1", entries: [] }];
    read();
    read();
    read();
    await host.time.pass(10);
    assert.equal(sent.length, 1, "the next waits for the one out");
    await runner.run(Deferred.succeed(sent[0]!.release, undefined));
    await host.time.pass(10);
    assert.equal(sent.length, 2, "the next sent once the first is in, for the three asked meanwhile");
    chains = [{ genesis: "g2", entries: [] }];
    await runner.run(Deferred.succeed(sent[1]!.release, undefined));
    await host.time.pass(10);
    assert.equal(answers.length, 5, "every read answered");
    // (each with what the station said to the request it shared: the first two before the change, the three after)
    assert.deepEqual(answers.map((a) => (a as unknown[]).length), [1, 1, 1, 1, 1], JSON.stringify(answers));
    // Asked after: anew.
    read();
    await host.time.pass(10);
    assert.equal(sent.length, 3, "a read asked after is sent anew");
    await runner.run(Deferred.succeed(sent[2]!.release, undefined));
    await host.time.pass(10);
    assert.equal(answers.length, 6);
    // One out longer than a read waits on a station: the next goes without it.
    read();
    await host.time.pass(10);
    read();
    await host.time.pass(2_100);
    assert.equal(sent.length, 5, "a station silent past OTHERS_MS holds no read back");
    for (const s of sent.slice(3)) await runner.run(Deferred.succeed(s.release, undefined));
    await host.time.pass(10);
  } finally {
    runner.shutdown();
  }
});

/// A wire answering as a station of tags does (mesh/serve.ts `tagged`): 304 with no body to a request holding the tag
/// of what it would answer.
function taggingWire(said: () => string, asked: [string, string][][]): StationWire {
  const bytes = (s: string) => new TextEncoder().encode(s);
  return {
    request: (_station: StationAddr, head: { headers: [string, string][] }) => Effect.sync(() => {
      asked.push(head.headers);
      const body = said();
      const tag = `"${body.length.toString(16).padStart(8, "0")}"`;
      const held = head.headers.find(([k]) => k === "if-none-match")?.[1];
      const reply = held === tag ? { status: 304, text: "" } : { status: 200, text: body };
      let left: Uint8Array | null = reply.text === "" ? null : bytes(reply.text);
      return {
        status: reply.status,
        headers: [["etag", tag], ...(reply.status === 200 ? [["content-type", "application/json"]] : [])] as [string, string][],
        body: { take: Effect.sync(() => { const c = left; left = null; return c; }) },
      };
    }),
  } as unknown as StationWire;
}

test("a read asked with the tag of what the station said last: unchanged, the answer held; changed, the new one and its tag", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const tracer = new Tracer(host, runner, 1);
  const core = { host, runner, tracer, workspaces: { ofStation: () => ({ status: { begin: () => ({ end: () => {}, received: () => {} }), received: () => {} } }) } } as unknown as Inner;
  let body = '{"chains":[]}';
  const asked: [string, string][][] = [];
  const requests = new Requests(core, taggingWire(() => body, asked));
  let answered = 0;
  requests.onAnswered = () => void answered++;
  const at = StationAddr.parse(`ws/${S1}`);
  try {
    let tag: string | null = null;
    const first = await runner.run(requests.call(at, "GET", "/lock/person", null, { quiet: true, tagged: (t) => void (tag = t) }));
    assert.deepEqual(first, { chains: [] });
    assert.ok(tag !== null, "tagged");
    assert.equal(asked[0]!.some(([k]) => k === "if-none-match"), false, "nothing held: asked whole");
    const held = { tag: tag!, answer: first };
    let again: string | null = null;
    const same = await runner.run(requests.call(at, "GET", "/lock/person", null, { quiet: true, held, tagged: (t) => void (again = t) }));
    assert.equal(asked[1]!.find(([k]) => k === "if-none-match")?.[1], tag, "asked with the tag held");
    assert.equal(same, first, "unchanged (304): the answer held");
    assert.equal(answered, 2, "a 304 is the station answering too (its link counted as there)");
    assert.equal(again, tag);
    body = '{"chains":[{"genesis":"g"}]}';
    const changed = await runner.run(requests.call(at, "GET", "/lock/person", null, { quiet: true, held, tagged: (t) => void (again = t) }));
    assert.deepEqual(changed, { chains: [{ genesis: "g" }] });
    assert.notEqual(again, tag, "the new tag told");
  } finally {
    runner.shutdown();
  }
});

test("a read out longer than a later one keeps not the tag it lands with: the next read sends the later one's", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const at = Math.floor(host.nowMs() / 1000);
  const sent: { held: { tag: string } | null; release: Deferred.Deferred<void>; tag: string }[] = [];
  const inner = {
    host,
    runner,
    workspaces: { owned: () => [["ws", SUB]], owner: () => null },
    provider: { kind: "stillfail" },
    data: { shared: () => ({ stations: [{ id: S1, last_seen: at - 60 }] }), record: () => null, put: () => undefined },
    stations: {
      requests: {
        call: (_to: StationAddr, _method: string, _path: string, _body: unknown, options: { held?: { tag: string } | null; tagged?: (t: string | null) => void } = {}) => {
          const release = Deferred.makeUnsafe<void>();
          const s = { held: options.held ?? null, release, tag: `"t${sent.length + 1}"` };
          sent.push(s);
          return Effect.andThen(Deferred.await(release), Effect.sync(() => (options.tagged?.(s.tag), { chains: [] })));
        },
      },
    },
  } as unknown as Inner;
  const env = personalStations(inner);
  try {
    runner.fork(env.read(SUB));
    await host.time.pass(10);
    // (out past OTHERS_MS: the next goes without it)
    runner.fork(env.read(SUB));
    await host.time.pass(2_100);
    assert.equal(sent.length, 2);
    await runner.run(Deferred.succeed(sent[1]!.release, undefined));
    await host.time.pass(10);
    // The first lands now, older than the second.
    await runner.run(Deferred.succeed(sent[0]!.release, undefined));
    await host.time.pass(10);
    runner.fork(env.read(SUB));
    await host.time.pass(10);
    assert.equal(sent.length, 3);
    assert.equal(sent[2]!.held?.tag, '"t2"', "asked with the tag of the later answer");
    await runner.run(Deferred.succeed(sent[2]!.release, undefined));
    await host.time.pass(10);
  } finally {
    runner.shutdown();
  }
});

test("a read as the stations are first reached takes the answer of one out; where that one fails, it asks anew", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const at = Math.floor(host.nowMs() / 1000);
  const sent: { release: Deferred.Deferred<void>; fail: boolean }[] = [];
  const inner = {
    host,
    runner,
    workspaces: { owned: () => [["ws", SUB]], owner: () => null },
    provider: { kind: "stillfail" },
    data: { shared: () => ({ stations: [{ id: S1, last_seen: at - 60 }] }), record: () => null, put: () => undefined },
    stations: {
      requests: {
        call: () => {
          const s = { release: Deferred.makeUnsafe<void>(), fail: false };
          sent.push(s);
          return Effect.andThen(Deferred.await(s.release), Effect.suspend(() => (s.fail ? Effect.fail(new CoreError("station_offline", "link gone")) : Effect.succeed({ chains: [] }))));
        },
      },
    },
  } as unknown as Inner;
  const env = personalStations(inner);
  const answers: unknown[] = [];
  try {
    runner.fork(env.read(SUB));
    await host.time.pass(10);
    runner.fork(Effect.map(env.read(SUB, undefined, true), (r) => void answers.push(r)));
    await host.time.pass(10);
    assert.equal(sent.length, 1, "joined the one out");
    await runner.run(Deferred.succeed(sent[0]!.release, undefined));
    await host.time.pass(10);
    assert.equal(answers.length, 1, "answered with it");
    // One out that fails (its link gone): the read that joined it asks anew.
    runner.fork(env.read(SUB));
    await host.time.pass(10);
    runner.fork(Effect.map(env.read(SUB, undefined, true), (r) => void answers.push(r)));
    await host.time.pass(10);
    assert.equal(sent.length, 2);
    sent[1]!.fail = true;
    await runner.run(Deferred.succeed(sent[1]!.release, undefined));
    await host.time.pass(10);
    assert.equal(sent.length, 3, "asked anew");
    await runner.run(Deferred.succeed(sent[2]!.release, undefined));
    await host.time.pass(10);
    assert.equal(answers.length, 2);
  } finally {
    runner.shutdown();
  }
});

test("a later answer with no tag (a station from before tags) is not undone by an older tagged one landing after it", async () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const at = Math.floor(host.nowMs() / 1000);
  const tags: (string | null)[] = ['"old"', null, null];
  const sent: { held: { tag: string } | null; release: Deferred.Deferred<void> }[] = [];
  const inner = {
    host,
    runner,
    workspaces: { owned: () => [["ws", SUB]], owner: () => null },
    provider: { kind: "stillfail" },
    data: { shared: () => ({ stations: [{ id: S1, last_seen: at - 60 }] }), record: () => null, put: () => undefined },
    stations: {
      requests: {
        call: (_to: StationAddr, _method: string, _path: string, _body: unknown, options: { held?: { tag: string } | null; tagged?: (t: string | null) => void } = {}) => {
          const i = sent.length;
          const release = Deferred.makeUnsafe<void>();
          sent.push({ held: options.held ?? null, release });
          return Effect.andThen(Deferred.await(release), Effect.sync(() => (options.tagged?.(tags[i] ?? null), { chains: [] })));
        },
      },
    },
  } as unknown as Inner;
  const env = personalStations(inner);
  try {
    runner.fork(env.read(SUB));
    await host.time.pass(10);
    runner.fork(env.read(SUB));
    await host.time.pass(2_100);
    assert.equal(sent.length, 2);
    // The later answers first, with no tag; the older, tagged, after it.
    await runner.run(Deferred.succeed(sent[1]!.release, undefined));
    await host.time.pass(10);
    await runner.run(Deferred.succeed(sent[0]!.release, undefined));
    await host.time.pass(10);
    runner.fork(env.read(SUB));
    await host.time.pass(10);
    assert.equal(sent.length, 3);
    assert.equal(sent[2]!.held, null, "asked whole: the older answer's tag not taken back");
    await runner.run(Deferred.succeed(sent[2]!.release, undefined));
    await host.time.pass(10);
  } finally {
    runner.shutdown();
  }
});
