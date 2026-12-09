// A workspace's lock that moved nowhere, read as its stations read it (src/lock-moved.ts `linearOf`, station/src/cloud/
// state.ts `linearOf`): each member it binds to their own log (`person`) has the devices their log says, none of the
// chain's; a member bound to none keeps the chain's. And `lock.switchToMonoid` on such a chain: an owner's `settings`,
// once every station of the lock takes it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { CoreError } from "../src/error.ts";
import { type Entry, type Head, entryHash } from "../src/lock.ts";
import { allFoldedDevices, inForce } from "../src/lock-moved.ts";
import { held, lockView, read } from "../src/views/lock.ts";
import { waitingIn } from "../src/views/pair.ts";
import { call } from "./helpers.ts";
import { ME, genesis, grant, rig } from "./lock-rig.ts";
import { bases, signers } from "../../../station/test/lock-chains.ts";
import * as fixture from "../../../station/test/lock-linear.ts";

// (the station's fixtures, signed as the core's entries are: only their types differ)
const { AT, SUB, WS, bobOld, bobPhone, bobWeb, carolWeb } = fixture;
const bobLog = (steps: Parameters<typeof fixture.bobLog>[0] = []) => fixture.bobLog(steps) as unknown as Entry[];
const linearChain = (bound = true, extra: Parameters<typeof fixture.linearChain>[1] = []) => fixture.linearChain(bound, extra) as unknown as Entry[];

const ids = (f: ReturnType<typeof inForce>["f"]) => allFoldedDevices(f).map((d) => `${d.sub}:${d.kind}:${String(d.id).slice(0, 6)}`).sort();
const tag = (sub: string, kind: string, k: { hex: string }) => `${sub}:${kind}:${k.hex.slice(0, 6)}`;

test("a chain that moved nowhere binding a member to their log: their devices are the log's, at once, the chain's not; one bound to none keeps the chain's", () => {
  const chain = linearChain();
  const root = entryHash(bobLog()[0]!);
  const at = (logs: Entry[][], now = AT + 3600) => inForce(WS, chain, new Map(logs.map((l) => [entryHash(l[0]!), l])), [], now * 1000);
  const none = at([]);
  assert.equal(none.said, "chain");
  assert.ok(!ids(none.f).some((x) => x.startsWith("bob:")), "his log not held: none of his listed");
  assert.ok(ids(none.f).includes(tag(SUB.carol, "web", carolWeb)), "carol's, bound to none, the chain's");
  assert.equal(none.f.persons.get(SUB.bob), root);
  const on = at([bobLog(["phone", "web"])]);
  assert.deepEqual(ids(on.f).filter((x) => x.startsWith("bob:")), [tag(SUB.bob, "app", bases[1]!), tag(SUB.bob, "app", bobPhone), tag(SUB.bob, "web", bobWeb)].sort());
  assert.ok(!ids(on.f).includes(tag(SUB.bob, "app", bobOld)), "the old device only the chain names: never");
  assert.ok(on.checked !== undefined && on.checked.devices.has(bobPhone.hex) && !on.checked.devices.has(bobOld.hex), "the vaults go by the same");
  const off = at([bobLog(["phone", "laptop.remove"])]);
  assert.ok(!ids(off.f).includes(tag(SUB.bob, "app", bases[1]!)), "taken off his log: out");
  assert.ok(!ids(at([bobLog(["phone", "web"])], AT + 31 * 86400).f).includes(tag(SUB.bob, "web", bobWeb)), "his web page run out");
  const unbound = inForce(WS, linearChain(false), new Map(), [], (AT + 3600) * 1000);
  assert.equal(unbound.checked, undefined, "binding nobody: the chain folded, as before");
  assert.ok(ids(unbound.f).includes(tag(SUB.bob, "app", bobOld)));
});

test("a web page both the chain and its member's log name: listed as the log says it now (renewed there, its later exp), as the stations read it", () => {
  const chainWeb = fixture.after("device", { id: bobWeb.hex, sub: SUB.bob, kind: "web", label: "page", exp: AT + 86400 }, signers[1]!);
  const chain = linearChain(true, [chainWeb]);
  const log = bobLog(["phone", "web"]);
  const exp = (log.at(-1)!.body as { exp: number }).exp;
  assert.ok(exp > AT + 86400, "the log's later");
  const made = inForce(WS, chain, new Map([[entryHash(log[0]!), log]]), [], (AT + 3600) * 1000);
  assert.equal(made.f.devices.get(bobWeb.hex)?.exp, exp, "the log's exp, not the chain's");
  assert.equal(made.checked?.devices.get(bobWeb.hex)?.exp, exp, "and so for the vaults");
});

/// The lock's one station.
const A = "aa".repeat(32);

/// A station of the lock as station/src/mesh/serve.ts answers it, taking what `takes` says.
function station(first: Entry, takes: string[]) {
  const chain: Entry[] = [first];
  const head = (): Head => ({ seq: chain.length - 1, hash: entryHash(chain.at(-1)!), genesis: entryHash(chain[0]!) });
  const answer = (method: string, path: string, body: unknown): Effect.Effect<unknown, CoreError> => {
    if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) {
      const after = path === "/lock" ? -1 : Number(path.split("=")[1]);
      return Effect.succeed({ head: head(), entries: chain.filter((e) => e.seq > after), takes, serves: ["person", "devices", "told"] });
    }
    if (method === "POST" && path === "/lock") {
      for (const e of (body as { entries: Entry[] }).entries) if (e.seq === chain.length) chain.push(e);
      return Effect.succeed({ taken: 1, head: head() });
    }
    if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
    if (method === "GET" && path === "/lock/person") return Effect.succeed({ chains: [] });
    if (method === "POST" && path === "/lock/person") return Effect.succeed({ taken: 1 });
    return Effect.fail(new CoreError("http_404", "no route", 404));
  };
  return { chain, answer };
}

async function setUp(takes: string[], origins = ["https://app.still.fail/"]) {
  const g = grant();
  const r = await rig((signer) => ({ ws: genesis("ws", signer, true, [{ key: A, name: "a" }], g.keys, ME, [], origins, "app.still.fail") }), undefined, A);
  const inner = r.core.inner;
  const st = station(r.cloud.chains.get("ws")![0]!, takes);
  const original = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    if (ws === "ws" && id === A && path.startsWith("/lock")) return st.answer(method, path, body);
    return (original as (...a: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
  const run = async <X>(e: Effect.Effect<X, any>) => {
    let done = false;
    let failed: unknown;
    let out: X | undefined;
    inner.runner.fork(Effect.match(e, { onSuccess: (x) => { out = x; done = true; }, onFailure: (f) => { failed = f; done = true; } }));
    await r.host.time.passUntil(5000, () => done);
    assert.ok(done, "no answer");
    if (failed !== undefined) throw failed;
    return out as X;
  };
  await run(inner.adb.personal().makeKey());
  await run(read(inner, "ws"));
  const ask = async (name: string, params: Record<string, unknown>) => {
    const ui = r.core.connect();
    const id = 9100 + Math.floor(r.host.nowMs() % 100);
    let answer: Record<string, unknown> | undefined;
    call(r.core, ui, id, name, params);
    await r.host.time.passUntil(60_000, () => {
      for (const [, m] of r.host.takeEmitted()) {
        const msg = m as Record<string, unknown>;
        if (msg.id === id && ("ok" in msg || "error" in msg)) answer = msg;
      }
      return answer !== undefined;
    });
    assert.ok(answer !== undefined, `${name}: no answer`);
    return answer as { ok?: unknown; error?: { code: string; message: string } };
  };
  return { r, inner, st, ask };
}

test("lock.switchToMonoid on a chain that moved nowhere: an owner's `settings`, monoid's origin first and its rp_id, once its stations take it; nothing where its origin is not still.fail's", async () => {
  const w = await setUp(["person", "settings"], ["https://app.still.fail/", "https://custom.example"]);
  assert.equal((lockView(w.inner, "ws") as { legacyOrigin?: string }).legacyOrigin, "https://app.still.fail", "offered to its owner");
  const before = w.r.cloud.chains.get("ws")!.length;
  const out = await w.ask("lock.switchToMonoid", { workspace: "ws" });
  assert.equal(out.error, undefined, out.error?.message);
  const chain = w.r.cloud.chains.get("ws")!;
  assert.equal(chain.length, before + 1, "committed to the cloud first");
  const e = chain.at(-1)!;
  assert.equal(e.kind, "settings");
  assert.deepEqual((e.body as { origins: string[] }).origins, ["https://app.monoid.build", "https://custom.example"]);
  assert.equal((e.body as { rp_id: string }).rp_id, "app.monoid.build");
  assert.equal(held(w.inner, "ws")!.entries.at(-1)!.kind, "settings", "held at once");
  assert.equal((lockView(w.inner, "ws") as { legacyOrigin?: string }).legacyOrigin, undefined, "offered no more");
  // (switched: nothing more to do)
  const again = await w.ask("lock.switchToMonoid", { workspace: "ws" });
  assert.equal(again.error, undefined);
  assert.equal(w.r.cloud.chains.get("ws")!.length, before + 1, "nothing signed again");
});

test("lock.switchToMonoid on a chain that moved nowhere: refused, nothing signed, where a station of the lock does not take `settings`", async () => {
  const w = await setUp(["person"]);
  const before = w.r.cloud.chains.get("ws")!.length;
  const out = await w.ask("lock.switchToMonoid", { workspace: "ws" });
  assert.equal(out.error?.code, "lock_station_old");
  assert.equal(w.r.cloud.chains.get("ws")!.length, before);
});

// A new device of a member the chain binds to no log (e2e/locks-moved.ts: ivy's app J), let in nowhere yet and so
// holding no member's own log, where the chain binds its owner to theirs: the state in force names none of the owner's
// devices (`linearOf`, fail closed), but whom it dials (views/pair.ts `waitingIn`) are the chain's owner's app devices
// still, each checking everything itself.
test("a new device waiting in a chain that moved nowhere and binds its owner to a log it does not hold: the owner's app device dialled", async () => {
  let signer: { sign(e: Omit<Entry, "sig">): Entry } | undefined;
  const r = await rig((s) => ((signer = s), { ws: genesis("ws", s, true, [{ key: A, name: "a" }], grant().keys) }), undefined, A);
  const inner = r.core.inner;
  const g = r.cloud.chains.get("ws")![0]!;
  const bind = signer!.sign({ v: 1, ws: "ws", seq: 1, prev: entryHash(g), at: 1010, kind: "person", body: { sub: "s1", person: "ef".repeat(32) } } as Omit<Entry, "sig">);
  const st = station(g, ["person", "settings"]);
  st.chain.push(bind);
  const original = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    if (ws === "ws" && id === A && path.startsWith("/lock")) return st.answer(method, path, body);
    return (original as (...a: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
  let done = false;
  inner.runner.fork(Effect.match(read(inner, "ws"), { onSuccess: () => { done = true; }, onFailure: () => { done = true; } }));
  await r.host.time.passUntil(5000, () => done);
  assert.equal(held(inner, "ws")?.entries.length, 2, "the binding held");
  // (as ivy: a member the chain binds to no log, her new device on none of theirs, here a web page's view of it, whose
  // person's log the owner's binding does not touch, `offOwnLock`)
  (inner.workspaces as { owned(): Iterable<[string, string]> }).owned = () => [["ws", "s2"]];
  (inner.host as { appKeys?: boolean }).appKeys = false;
  const NEW = "9a".repeat(32);
  const w = waitingIn(inner, NEW);
  assert.deepEqual(w.workspaces, ["ws"]);
  assert.deepEqual(w.approvers.get("ws"), [ME], "the owner's app device on the chain dialled");
});
