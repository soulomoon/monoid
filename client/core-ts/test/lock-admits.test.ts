// What lets someone or something into a workspace whose chain moved to its people's own logs, end to end on a core
// (views/pair.ts, views/lock.ts, personal-lock.ts): a web page approved face to face is an entry `web {id, label, exp}`
// of its person's own log, one for every moved workspace it asked in, the person asked once, the chains of those that
// did not move signed as before in the same approval; renewed by a later `web` of the same id, taken off by
// `web.remove`; let in until its `exp`; only its own person's device approves it. Adding a member is the cloud's alone
// there (nothing signed, nobody asked); a station enrolled and confirmed by its code is a statement `station {key}`.
//
// The world (as test/lock-statements.test.ts's): `ws`, its chain the rig's genesis and a `moved` to s1's own log (this
// device on it, its key known here), which says the settings (the cloud's grant keys), bob (r2) an admin and A a station;
// bob's says xena (r3) a member. `w2`: moved the same way (`w2: "moved"`, B its station), or a chain of its own that
// names no station and this device (`w2: "chain"`), or none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { type Entry as StationEntry, entryHash as stationHash } from "../../../shared/lock.ts";
import { key, signed } from "../../../station/test/lock-world-sim.ts";
import { CoreError } from "../src/error.ts";
import { PAIR_PENDING_TABLE } from "../src/data.ts";
import { type Entry, type Head, type Signer, WEB_DEVICE_SECS, entryHash, next, shortCode } from "../src/lock.ts";
import { bodyHash, inForce, wsTag } from "../src/lock-moved.ts";
import { Lock, added, enrolled, held, inForceOf, lockView, offOwnLock, outOf, pairs, read, roster } from "../src/views/lock.ts";
import * as brand from "../src/brand.ts";
import * as format from "../src/format.ts";
import * as prefs from "../src/prefs.ts";
import { hooks } from "../src/core/execute.ts";
import { t } from "../src/i18n.ts";
import { buildPairHello, buildPairHelloForPeer, dialer, ownLogFor, ownLogsFor, serveTrusted, tryOne, waitingIn } from "../src/views/pair.ts";
import { ME, committed, genesis, grant, pipe, rig } from "./lock-rig.ts";

const A = "aa".repeat(32);
const B = "bb".repeat(32);
const C = "cc".repeat(32);
const D = "dd".repeat(32);
/// The signing key alice's app (her own log's genesis device) signs workspaces' locks with: it may let a newcomer in.
const ALICE_SIGNS = "ed25519:" + "a1".repeat(32);
/// The web page asking: its base key.
const WEB = "ee".repeat(32);
const T = Date.UTC(2026, 9, 6, 9, 0, 0) / 1000;
const MINE = 7001;
const seedOf = (n: number) => {
  const s = new Uint8Array(32);
  new DataView(s.buffer).setUint32(28, n);
  return s;
};

type Log = { sub: string; k: ReturnType<typeof key>; chain: StationEntry[]; said: string | null; said2: string | null; n: number };
function person(sub: string, n: number, id: string, signKey?: string): Log {
  const k = key(n);
  const g = signed({ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: T, kind: "genesis", body: { sub, device: { key: k.id, id, label: `${sub}'s app`, ...(signKey !== undefined ? { sign_key: signKey } : {}) } } } as Omit<StationEntry, "sig">, k);
  return { sub, k, chain: [g], said: null, said2: null, n: 0 };
}
const gOf = (l: Log) => stationHash(l.chain[0]!);
function say(l: Log, kind: string, more: Record<string, unknown>, ws: "ws" | "w2" = "ws"): Record<string, unknown> {
  const b = { ws, kind, ...more, prev: ws === "ws" ? l.said : l.said2, salt: (++l.n + 0x5a00 * l.chain.length).toString(16).padStart(32, "0") };
  const h = bodyHash(b)!;
  const last = l.chain[l.chain.length - 1]!;
  l.chain.push(signed({ v: 1, ws: `person:${l.sub}`, seq: l.chain.length, prev: stationHash(last), at: T, kind: "ws", body: { t: wsTag(ws, gOf(l)), h } } as Omit<StationEntry, "sig">, l.k));
  if (ws === "ws") l.said = h;
  else l.said2 = h;
  return b;
}
type Brought = { at: string; length: number; bodies: unknown[] | null };
type Asked = { at: string; method: string; path: string; body: string };

/// `root: "alice"`: alice's log (r1) is the root and says those, and s1 as `mine` (`none`: not at all). `view`: the
/// workspace's view's members (the control plane's word of each one's role). `own`: s1's own log, this device on it
/// (`on`), none at all (`none`), or one of another device of theirs this device is not on (`other`).
async function setUp(o: { w2?: "moved" | "chain"; w2Web?: string; root?: "me" | "alice"; mine?: "owner" | "admin" | "member" | "none"; view?: { sub: string; email: string; role: string }[]; own?: "on" | "none" | "other"; keyMade?: number; quiet?: "A" | "C"; origins?: string[]; rp_id?: string; keepCarriedS2?: boolean; carriedS2App?: boolean } = {}) {
  const g = grant();
  const settings = { origins: o.origins ?? ["https://stillfail.test"], rp_id: o.rp_id ?? "stillfail.test", cloud_keys: g.keys };
  const me = person("s1", MINE, ME);
  const bob = person("r2", 6002, key(6102).hex);
  const xena = person("r3", 6004, key(6104).hex);
  const alice = person("r1", 6001, key(6101).hex, ALICE_SIGNS);
  const elsewhere = person("s1", 6111, key(6112).hex);
  const root = o.root === "alice" ? alice : me;
  const bodies: unknown[] = [];
  bodies.push(say(root, "open", { ...settings, email: "a@x.com" }));
  // (the chain's own list, the rig's genesis: s1 its owner, s2 a member, carried once it moved until a removal of each
  // is said, rules `state4_moved`; the root says one of each but its own person, so what follows says the list alone)
  if (!o.keepCarriedS2) bodies.push(say(root, "member.remove", { sub: "s2", cancels: [] }));
  if (o.root === "alice") bodies.push(say(alice, "member.remove", { sub: "s1", cancels: [] }));
  if (o.root === "alice" && o.mine !== "none") bodies.push(say(alice, "member", { sub: "s1", email: "s1@x.com", lock: gOf(me), role: o.mine ?? "owner" }));
  bodies.push(say(root, "member", { sub: "r2", email: "b@x.com", lock: gOf(bob), role: "admin" }));
  bodies.push(say(root, "station", { key: A }));
  bodies.push(say(bob, "member", { sub: "r3", email: "c@x.com", lock: gOf(xena), role: "member" }));
  const bodies2: unknown[] = [];
  if (o.w2 === "moved") bodies2.push(say(me, "open", { ...settings, email: "a@x.com" }, "w2"), say(me, "member.remove", { sub: "s2", cancels: [] }, "w2"), say(me, "station", { key: B }, "w2"));
  let mine: Signer | null = null;
  const s2App = o.carriedS2App ? [{ id: "22".repeat(32), sub: "s2", kind: "app", label: "s2's old app", sign_key: key(6222).id }] : [];
  const r = await rig((signer) => ((mine = signer), {
    ws: genesis("ws", signer, true, [{ key: A, name: "a" }], g.keys, ME, s2App),
    ...(o.w2 === "moved" ? { w2: genesis("w2", signer, true, [{ key: B, name: "b" }], g.keys, ME) } : o.w2 === "chain" ? { w2: genesis("w2", signer, true, [], g.keys, ME, o.w2Web === undefined ? [] : [{ id: o.w2Web, sub: "s1", kind: "web", label: "old page", exp: 4102444800 }]) } : {}),
  }), (host) => {
    // (`keyMade`: a key of its own made before, on no log, as an app that made one and never began)
    if (o.keyMade !== undefined) {
      host.storage.set("personal-signer-id", new TextEncoder().encode(key(o.keyMade).id));
      host.secure.set("personal-signer", { value: seedOf(o.keyMade), user: true });
    }
    if (o.own !== undefined && o.own !== "on") return;
    host.storage.set(`personal-lock-${Buffer.from("s1").toString("hex")}`, new TextEncoder().encode(JSON.stringify(me.chain)));
    host.storage.set("personal-signer-id", new TextEncoder().encode(me.k.id));
    host.secure.set("personal-signer", { value: seedOf(MINE), user: true });
  }, [A, C], [A, C], undefined, o.w2 === "moved" ? [B, D] : [], o.view === undefined ? {} : { members: o.view });
  const inner = r.core.inner;
  const signer = mine! as Signer;
  const headOf = (c: Entry[]): Head => ({ seq: c.length - 1, hash: entryHash(c[c.length - 1]!), genesis: entryHash(c[0]!) });
  const g0 = r.cloud.chains.get("ws")![0]!;
  const st = { chain: [g0, signer.sign(next("ws", headOf([g0]), 1001, "moved", { root: gOf(root) }))] as Entry[], logs: o.root === "alice" ? [alice, bob, xena] : [bob, xena], bodies, brought: [] as Brought[], silent: false, own: (o.own === "none" ? [] : o.own === "other" ? elsewhere.chain : me.chain) as unknown as Entry[], asked: [] as Asked[] };
  const g2 = o.w2 === "moved" ? r.cloud.chains.get("w2")![0]! : null;
  const st2 = { chain: g2 === null ? [] : [g2, signer.sign(next("w2", headOf([g2]), 1001, "moved", { root: gOf(me) }))] as Entry[], logs: [] as Log[], bodies: bodies2, brought: [] as Brought[], silent: false };
  const answer = (at: string, method: string, path: string, body: unknown, x: Omit<typeof st, "own" | "asked"> = st): Effect.Effect<unknown, CoreError> => {
    st.asked.push({ at, method, path, body: JSON.stringify(body ?? null) });
    // (`quiet`: that station, seen lately, never answers a read of the person's own lock: asleep since)
    if (o.quiet !== undefined && at.endsWith(`/${o.quiet}`) && method === "GET" && path === "/lock/person") return Effect.never;
    const serves = { takes: ["person"], serves: ["person", "devices", "told", "forks", "bodies", "logs"] };
    if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) return Effect.succeed({ head: headOf(x.chain), entries: x.chain, ...serves });
    // (a device the list does not name is given no log and no body: it is told it is left out, `asking`)
    const named = o.mine !== "none" || x !== st;
    if (method === "GET" && path === "/lock/logs") return Effect.succeed({ chains: named ? x.logs.map((l) => ({ genesis: gOf(l), entries: l.chain })) : [] });
    if (method === "GET" && path === "/lock/bodies") return Effect.succeed({ bodies: named ? x.bodies : [], lacking: [] });
    if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
    if (method === "GET" && path === "/lock/person") return Effect.succeed({ chains: st.own.length === 0 ? [] : [{ genesis: entryHash(st.own[0]!), entries: st.own }] });
    if (x.silent && method === "POST") return Effect.never;
    if (method === "POST" && path === "/lock/person") {
      const b = body as { chain?: Entry[]; bodies?: unknown[] };
      const chain = b.chain ?? [];
      x.brought.push({ at, length: chain.length, bodies: b.bodies ?? null });
      if (chain.length > st.own.length) st.own = chain;
      // (a body taken against an entry kept that commits to it, as a station takes one)
      const kept = [st.own, ...x.logs.map((l) => l.chain as unknown as Entry[])];
      for (const n of b.bodies ?? []) if (committed(at.split("/")[0]!, kept, n) && !x.bodies.some((y) => bodyHash(y) === bodyHash(n))) x.bodies.push(n);
      return Effect.succeed({ genesis: entryHash(chain[0]!), length: chain.length });
    }
    if (method === "POST") return Effect.succeed({ taken: 1, head: headOf(x.chain) });
    return Effect.fail(new CoreError("http_404", "no route", 404));
  };
  const original = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    if ((id === A || id === C) && path.startsWith("/lock")) return answer(`${ws}/${id === A ? "A" : "C"}`, method, path, body);
    if ((id === B || id === D) && path.startsWith("/lock")) return answer(`${ws}/${id === B ? "B" : "D"}`, method, path, body, st2);
    return (original as (...x: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
  const run = async <X>(e: Effect.Effect<X, any>): Promise<{ ok?: X; error?: CoreError }> => {
    let out: { ok?: X; error?: CoreError } | null = null;
    inner.runner.fork(Effect.match(e, { onSuccess: (ok) => void (out = { ok }), onFailure: (error) => void (out = { error }) }));
    await r.host.time.passUntil(20_000, () => out !== null);
    assert.ok(out !== null, "no answer");
    await r.host.time.pass(100);
    return out;
  };
  const ask = (name: string, params: Record<string, unknown>) => run(Effect.tryPromise({ try: () => r.ask(name, params), catch: (e) => e as CoreError }));
  await run(inner.adb.personal().refresh("s1"));
  await run(read(inner, "ws"));
  assert.equal(held(inner, "ws")?.entries.at(-1)?.kind, "moved", "the chain held moved");
  if (o.w2 !== undefined) await run(read(inner, "w2"));
  if (o.w2 === "moved") assert.equal(held(inner, "w2")?.entries.at(-1)?.kind, "moved", "w2's chain held moved");
  assert.equal(inner.adb.personal().standing("s1"), o.own === "none" ? "none" : o.own === "other" ? "outside" : "member", "this device's standing on its own lock");
  const prompts = await r.watch({ topic: "lockPrompts" });
  /// What this device's own log says now, past what it said before: each entry's kind and, for a web page's, its id's
  /// first four. (this device said again on it with the key it signs workspaces' locks with, as any act with the seed
  /// in hand does where its entry lacks it: personal-lock.ts `#restate`; left out)
  const own = () => inner.adb.personal().entries("s1").slice(me.chain.length).filter((e) => !(e.kind === "device" && (e.body as { id?: string }).id === ME));
  const said = () => own().map((e) => (e.kind === "web" || e.kind === "web.remove" ? `${e.kind} ${String((e.body as { id: string }).id).slice(0, 4)}` : e.kind));
  const asked = () => r.host.secureAsked.length;
  /// The web page's hello, with credentials for `places` as `sub`, and the trusted device's answer.
  const hello = async (places: string[], sub = "s1") => {
    const [trusted, page] = await pipe();
    inner.runner.fork(serveTrusted(inner, WEB, ME, trusted));
    const first = await run(Effect.andThen(page.send({ t: "hello", v: 1, workspaces: places.map((ws) => ({ ws, credential: g.credential(ws, WEB, sub) })), kind: "web", label: "Chrome", sign_key: null }), page.next()));
    return { page, answer: first.ok as { t: string; workspaces?: string[]; error?: string } };
  };
  /// The code shown here typed on the page: the trusted device's answer.
  const prove = async (page: Awaited<ReturnType<typeof hello>>["page"], where: string[]) => {
    const code = ((await prompts()).pairing as { device: string; code: string }[]).find((p) => p.device === WEB)!.code;
    return run(tryOne(inner, { id: ME, d: page, workspaces: where }, WEB, code));
  };
  /// The web page as the state of `ws` made of s1's own log and the bodies kept lets it in at `ms`.
  const lets = (ws: "ws" | "w2", ms = r.host.nowMs()) => {
    const chains = new Map<string, readonly Entry[]>([[gOf(me), inner.adb.personal().entries("s1")], ...(ws === "ws" ? [bob, xena] : []).map((l) => [gOf(l), l.chain as unknown as Entry[]] as const)]);
    const f = inForce(ws, held(inner, ws)!.entries, chains, ws === "ws" ? st.bodies : st2.bodies, ms).f;
    return f.devices.get(WEB)?.kind === "web";
  };
  /// Someone's first device asking (`id` its base key; an app, with `log` the log of its own it brings) as `sub`.
  const helloApp = async (sub: string, id: string, log: StationEntry[] | null, also: string[] = [], claims?: { email?: string; name?: string }) => {
    const [trusted, phone] = await pipe();
    inner.runner.fork(serveTrusted(inner, id, ME, trusted));
    const first = await run(Effect.andThen(phone.send({ t: "hello", v: 1, workspaces: ["ws", ...also].map((ws) => ({ ws, credential: g.credential(ws, id, sub, 4102444800, "member", claims) })), kind: "app", label: "Pixel", sign_key: "ed25519:" + "11".repeat(32), ...(log !== null ? { log } : {}) }), phone.next()));
    return { phone, answer: first.ok as { t: string; workspaces?: string[]; error?: string; admitCheck?: boolean } };
  };
  const helloFallbackApp = async (sub: string, id: string) => {
    const [trusted, phone] = await pipe();
    inner.runner.fork(serveTrusted(inner, id, ME, trusted));
    const first = await run(Effect.andThen(phone.send({ t: "hello", v: 1, workspaces: [], fallbackWorkspaces: [{ ws: "ws", sub }], kind: "app", label: "", sign_key: null }), phone.next()));
    return { phone, answer: first.ok as { t: string; workspaces?: string[]; error?: string; admitCheck?: boolean } };
  };
  const proveApp = async (phone: Awaited<ReturnType<typeof helloApp>>["phone"], id: string, later?: unknown) => {
    const code = ((await prompts()).pairing as { device: string; code: string }[]).find((p) => p.device === id)!.code;
    return run(tryOne(inner, { id: ME, d: phone, workspaces: ["ws"] }, id, code, undefined, undefined, later));
  };
  /// The bodies of this device's statements past what s1's log said before: kind, whom, role, log.
  const stated = () => own().filter((e) => e.kind === "ws").map((e) => {
    const h = (e.body as { h: string }).h;
    const b = [...st.bodies, ...((inner.data.record("lockBodies", "ws") as { bodies?: unknown[] } | null)?.bodies ?? [])].find((x) => bodyHash(x) === h) as Record<string, unknown> | undefined;
    return b === undefined ? "(no body)" : [b.kind, b.sub ?? "", b.role ?? "", typeof b.lock === "string" ? b.lock.slice(0, 6) : ""].join(" ").trim();
  });
  const members = () => [...inForceOf(inner, "ws").f.members].map(([sub, m]) => `${sub} ${m.role}`).sort().join(", ");
  return { r, inner, st, st2, run, ask, said, own, asked, hello, prove, lets, me, bob, prompts, helloApp, helloFallbackApp, proveApp, stated, members, xena, alice, bodies, elsewhere, g };
}

test("a web page approved face to face where the chain moved: a `web` entry of the person's own log, the person asked once, let in until its `exp`", async () => {
  const w = await setUp();
  const before = w.asked();
  const { page, answer } = await w.hello(["ws"]);
  assert.deepEqual(answer, { t: "code", workspaces: ["ws"], v: 2 }, "a code shown for it");
  assert.equal(w.asked(), before, "nobody asked for showing a code");
  const done = await w.prove(page, ["ws"]);
  assert.equal(done.error, undefined, done.error?.message);
  assert.deepEqual((done.ok as { approved: { workspaces: string[] } }).approved.workspaces, ["ws"]);
  assert.equal(w.asked() - before, 1, "the person asked once");
  assert.deepEqual(w.said(), ["web eeee"], "one `web` entry on s1's own log, no statement");
  const e = w.own().find((x) => x.kind === "web")!;
  const b = e.body as { id: string; label: string; exp: number };
  assert.deepEqual(Object.keys(b).sort(), ["exp", "id", "label"]);
  assert.equal(b.id, WEB);
  assert.equal(b.label, "Chrome");
  assert.equal(b.exp, e.at + WEB_DEVICE_SECS, "for WEB_DEVICE_SECS from when it was signed");
  assert.ok(w.st.own.some((x) => x.kind === "web") && w.st.brought.every((x) => x.bodies === null), "brought to the stations as a device entry is, no body");
  assert.equal(inForceOf(w.inner, "ws").f.devices.get(WEB)?.kind, "web", "let in by the state in force here");
  assert.equal(w.lets("ws", (b.exp - 1) * 1000), true, "until its exp");
  assert.equal(w.lets("ws", b.exp * 1000), false, "not from its exp on");
});

test("renewed: a later `web` of the same id; taken off: `web.remove`; each asks the person once", async () => {
  const w = await setUp();
  const { page } = await w.hello(["ws"]);
  await w.prove(page, ["ws"]);
  const exp1 = (w.own().find((x) => x.kind === "web")!.body as { exp: number }).exp;
  await w.r.host.time.pass(60_000);
  const before = w.asked();
  const renewed = await w.ask("lock.renew", { workspace: "ws", device: WEB });
  assert.equal(renewed.error, undefined, renewed.error?.message);
  assert.equal(w.asked() - before, 1, "the person asked once to renew");
  assert.deepEqual(w.said(), ["web eeee", "web eeee"]);
  const exp2 = (w.own().filter((x) => x.kind === "web").at(-1)!.body as { exp: number }).exp;
  assert.ok(exp2 > exp1, `a later exp (${exp1} then ${exp2})`);
  const off = await w.ask("lock.removeDevice", { workspace: "ws", device: WEB });
  assert.equal(off.error, undefined, off.error?.message);
  assert.equal(w.asked() - before, 2, "the person asked once to take it off");
  assert.deepEqual(w.said(), ["web eeee", "web eeee", "web.remove eeee"]);
  assert.equal(inForceOf(w.inner, "ws").f.devices.has(WEB), false, "no longer let in");
});

test("a web page asking in two moved workspaces: one `web` entry lets it into both, the person asked once", async () => {
  const w = await setUp({ w2: "moved" });
  const before = w.asked();
  const { page, answer } = await w.hello(["ws", "w2"]);
  assert.deepEqual(answer, { t: "code", workspaces: ["ws", "w2"], v: 2 });
  const done = await w.prove(page, ["ws", "w2"]);
  assert.equal(done.error, undefined, done.error?.message);
  assert.equal(w.asked() - before, 1, "the person asked once, not once a workspace");
  assert.deepEqual(w.said(), ["web eeee"], "one `web` entry");
  assert.equal(inForceOf(w.inner, "ws").f.devices.get(WEB)?.kind, "web");
  assert.equal(inForceOf(w.inner, "w2").f.devices.get(WEB)?.kind, "web");
});

/// w2's chain (moved nowhere) binding s1 to the log this device is on: `bindPerson` signs it as w2 is read, its stations
/// taking `person`.
async function boundW2(w: Awaited<ReturnType<typeof setUp>>) {
  await w.r.host.time.passUntil(20_000, () => w.r.cloud.posted.some((p) => p.ws === "w2" && p.kind === "person"));
  await w.run(read(w.inner, "w2"));
  assert.equal(held(w.inner, "w2")?.entries.at(-1)?.kind, "person", "w2's chain binds s1 to their own log");
}

test("a web page asking in a moved workspace and one whose chain did not move but binds the person to their own log: one `web` entry lets it into both, nothing on either chain", async () => {
  const w = await setUp({ w2: "chain" });
  await boundW2(w);
  const before = w.asked();
  const { page, answer } = await w.hello(["ws", "w2"]);
  assert.deepEqual(answer, { t: "code", workspaces: ["ws", "w2"], v: 2 });
  const done = await w.prove(page, ["ws", "w2"]);
  assert.equal(done.error, undefined, done.error?.message);
  assert.deepEqual([...(done.ok as { approved: { workspaces: string[] } }).approved.workspaces].sort(), ["w2", "ws"]);
  assert.equal(w.asked() - before, 1, "the person asked once for both");
  assert.deepEqual(w.said(), ["web eeee"]);
  assert.deepEqual(w.r.cloud.posted.filter((p) => p.ws === "w2" && p.kind !== "person").map((p) => `${p.kind} ${p.id?.slice(0, 4)}`), [], "w2's chain: nothing but the binding (`bindPerson`)");
  assert.equal(w.r.cloud.posted.filter((p) => p.ws === "ws").length, 0, "nothing on ws's chain");
  assert.equal(inForceOf(w.inner, "w2").f.devices.get(WEB)?.kind, "web", "let into w2 by the person's own log");
  assert.equal(inForceOf(w.inner, "ws").f.devices.get(WEB)?.kind, "web", "and into ws");
});

test("where the chain moved nowhere and binds the person: their log's web page renewed and taken off on their log (a copy the chain names too taken off it as well); one the chain alone names taken off the chain", async () => {
  const OLD = "e1".repeat(32);
  const w = await setUp({ w2: "chain", w2Web: OLD });
  await boundW2(w);
  const { page } = await w.hello(["w2"]);
  const done = await w.prove(page, ["w2"]);
  assert.equal(done.error, undefined, done.error?.message);
  assert.deepEqual(w.said(), ["web eeee"], "approved on the person's own log");
  const before = w.asked();
  const renewed = await w.ask("lock.renew", { workspace: "w2", device: WEB });
  assert.equal(renewed.error, undefined, renewed.error?.message);
  assert.deepEqual(w.said(), ["web eeee", "web eeee"], "renewed on their log");
  const off = await w.ask("lock.removeDevice", { workspace: "w2", device: WEB });
  assert.equal(off.error, undefined, off.error?.message);
  assert.equal(w.asked() - before, 2, "the person asked once each");
  assert.deepEqual(w.said(), ["web eeee", "web eeee", "web.remove eeee"], "taken off their log");
  assert.deepEqual(w.r.cloud.posted.filter((p) => p.ws === "w2" && p.kind !== "person").map((p) => p.kind), [], "nothing on w2's chain for it");
  assert.equal(inForceOf(w.inner, "w2").f.devices.has(WEB), false, "out of w2 at once");
  // (one only the chain names, approved there before: taken off the chain, the log not touched)
  assert.equal(inForceOf(w.inner, "w2").f.devices.get(OLD)?.kind, "web", "the chain's own page still by its entry");
  const old = await w.ask("lock.removeDevice", { workspace: "w2", device: OLD });
  assert.equal(old.error, undefined, old.error?.message);
  assert.deepEqual(w.r.cloud.posted.filter((p) => p.ws === "w2" && p.kind !== "person").map((p) => `${p.kind} ${p.id?.slice(0, 4)}`), ["device.remove e1e1"], "taken off the chain");
  assert.deepEqual(w.said(), ["web eeee", "web eeee", "web.remove eeee"], "their log as it was");
});

test("where the chain moved nowhere and binds the person: a web page both their log and the chain name is taken off both", async () => {
  const w = await setUp({ w2: "chain" });
  await boundW2(w);
  const { page } = await w.hello(["w2"]);
  const done = await w.prove(page, ["w2"]);
  assert.equal(done.error, undefined, done.error?.message);
  assert.deepEqual(w.said(), ["web eeee"]);
  // (the same page on the chain too, as an app from before signs one there)
  const copy = await w.run(new Lock(w.inner, "w2", "s1", null).append("device", { id: WEB, sub: "s1", kind: "web", label: "Chrome", exp: Math.floor(w.r.host.nowMs() / 1000) + 86400 }));
  assert.equal(copy.error, undefined, copy.error?.message);
  const off = await w.ask("lock.removeDevice", { workspace: "w2", device: WEB });
  assert.equal(off.error, undefined, off.error?.message);
  assert.deepEqual(w.said(), ["web eeee", "web.remove eeee"], "off their log");
  assert.deepEqual(w.r.cloud.posted.filter((p) => p.ws === "w2" && p.kind !== "person").map((p) => `${p.kind} ${p.id?.slice(0, 4)}`), ["device eeee", "device.remove eeee"], "and off the chain: no copy left");
  await w.run(read(w.inner, "w2"));
  assert.equal(inForceOf(w.inner, "w2").f.devices.has(WEB), false);
});

test("someone else's web page (another member's credential): no code where the chain moved, nothing signed, nobody asked", async () => {
  const w = await setUp();
  const before = w.asked();
  const { answer } = await w.hello(["ws"], "r2");
  assert.deepEqual(answer, { t: "no", error: "not_here" });
  assert.equal(w.asked(), before);
  assert.deepEqual(w.said(), []);
});

test("adding a member where the chain moved: the cloud's part alone, nothing signed, nobody asked", async () => {
  const w = await setUp();
  const before = w.asked();
  const answer = { joined: ["d@x.com"], added: ["e@x.com"], already: [], view: { members: [{ sub: "r4", email: "d@x.com", role: "member" }] } };
  const out = await w.run(added(w.inner, "s1", "ws", "admin", answer));
  assert.equal(out.error, undefined, out.error?.message);
  assert.equal(out.ok, null);
  assert.equal(w.asked(), before, "nobody asked");
  assert.deepEqual(w.said(), [], "nothing on s1's own log");
  assert.equal(w.st.asked.filter((q) => q.method === "POST").length, 0, "nothing brought to a station");
  assert.equal(w.r.cloud.posted.length, 0, "nothing on the chain");
  assert.equal(inForceOf(w.inner, "ws").f.members.has("r4"), false, "not in the list until their first device is let in");
});

test("a station enrolled and confirmed by its code where the chain moved: its commands pin the chain held, then `station {key}` said, the person asked once", async () => {
  const w = await setUp();
  const made = await w.run(enrolled(w.inner, "s1", "ws", { command: "stillfail enroll" }));
  assert.equal(made.error, undefined, made.error?.message);
  const head = entryHash(held(w.inner, "ws")!.entries.at(-1)!);
  assert.equal((made.ok as { lock: string }).lock, head, "the chain's head pinned");
  assert.equal((made.ok as { command: string }).command, `stillfail enroll --lock ${head}`);
  const before = w.asked();
  const wrong = await w.ask("lock.addStation", { workspace: "ws", station: C, code: "XXXX" });
  assert.ok(wrong.error !== undefined, "a wrong code refused");
  assert.equal(w.asked(), before, "nobody asked for a wrong code");
  const out = await w.ask("lock.addStation", { workspace: "ws", station: C, code: shortCode(C) });
  assert.equal(out.error, undefined, out.error?.message);
  assert.equal(w.asked() - before, 1, "the person asked once");
  assert.deepEqual(w.said(), ["ws"], "one statement on s1's own log");
  const h = (w.own().at(-1)!.body as { h: string }).h;
  const body = [...w.st.bodies].find((b) => bodyHash(b) === h) as { kind: string; key: string };
  assert.deepEqual([body.kind, body.key], ["station", C]);
  assert.ok(inForceOf(w.inner, "ws").f.stations.has(C), "C in the list");
  assert.equal(w.r.cloud.posted.length, 0, "nothing on the chain");
});

test("rig enrollment in a moved workspace turned off omits --lock even though cloud view says locked; whole station, moved+on, waiting, and reopened still pin --lock (FB-118)", async () => {
  const w = await setUp();
  const head = entryHash(held(w.inner, "ws")!.entries.at(-1)!);
  const raw = { token: "tok", command: "stillfail enroll", install: "curl | sh -s -- tok", installWindows: "iwr | iex tok", installDocker: "docker run x tok" };
  // 1. Moved + ON: both rig and whole station pin --lock.
  const onRig = await w.run(enrolled(w.inner, "s1", "ws", raw, true));
  assert.equal(onRig.error, undefined, onRig.error?.message);
  assert.equal((onRig.ok as { lock?: string }).lock, head, "moved+on rig pins the chain head");
  assert.equal((onRig.ok as { command: string }).command, `stillfail enroll --lock ${head}`);

  // 2. Root turns safe mode OFF (`inForceOf.said === "off"`), while cloud view still reports `locked: true`.
  const offRes = await w.ask("lock.disable", { workspace: "ws" });
  assert.equal(offRes.error, undefined, offRes.error?.message);
  assert.equal(inForceOf(w.inner, "ws").said, "off", "moved workspace is now off");

  const offRig = await w.run(enrolled(w.inner, "s1", "ws", raw, true));
  assert.equal(offRig.error, undefined, offRig.error?.message);
  assert.equal((offRig.ok as { lock?: string }).lock, undefined, "moved+off rig omits lock even when cloud view says locked");
  assert.equal((offRig.ok as { command: string }).command, "stillfail enroll", "moved+off rig command omits --lock");
  assert.equal((offRig.ok as { install: string }).install, "curl | sh -s -- tok", "moved+off rig install omits head hash");

  // Whole station enrollment (`rig = false`) still pins --lock on moved+off (unchanged).
  const offWhole = await w.run(enrolled(w.inner, "s1", "ws", raw));
  assert.equal(offWhole.error, undefined, offWhole.error?.message);
  assert.equal((offWhole.ok as { lock?: string }).lock, head, "moved+off whole station still pins head");
  assert.equal((offWhole.ok as { command: string }).command, `stillfail enroll --lock ${head}`);

  // 3. Reopened (`left` refusal cached while local state is `off` and station now refuses): fail-safe, rig pins --lock!
  const part = w.inner.workspaces.get("ws")!.own.get("lock") as { left: Map<string, unknown> };
  const prevCall = w.inner.stations.requests.call;
  w.inner.stations.requests.call = (() => Effect.fail(new CoreError("lock_unconfirmed", "refused", 403))) as typeof w.inner.stations.requests.call;
  part.left.set(A, { approvers: [ME], apps: true, first: false, v: 2 });
  const reopenedRig = await w.run(enrolled(w.inner, "s1", "ws", raw, true));
  w.inner.stations.requests.call = prevCall;
  part.left.delete(A);
  assert.equal(reopenedRig.error, undefined, reopenedRig.error?.message);
  assert.equal((reopenedRig.ok as { lock?: string }).lock, head, "reopened moved+off rig fails safe and pins --lock");

  // 4. Missing root log (`inForceOf.said === "waiting"`): fail-safe, rig pins --lock!
  const wWait = await setUp({ root: "alice" });
  const headWait = entryHash(held(wWait.inner, "ws")!.entries.at(-1)!);
  wWait.st.logs.length = 0;
  wWait.st.bodies.length = 0;
  wWait.inner.data.put("lockLogs", "ws", { logs: [] });
  wWait.inner.data.put("lockBodies", "ws", { bodies: [] });
  assert.equal(inForceOf(wWait.inner, "ws").said, "waiting", "without root log, state is waiting");
  const waitingRig = await wWait.run(enrolled(wWait.inner, "s1", "ws", raw, true));
  assert.equal(waitingRig.error, undefined, waitingRig.error?.message);
  assert.equal((waitingRig.ok as { lock?: string }).lock, headWait, "waiting moved workspace fails safe and pins --lock");
});

/// Someone's first device (NEW, its base key) and the log of their own it brings.
const NEW = key(6109).hex;
const newcomer = (sub = "r9", n = 6009, device = NEW) => person(sub, n, device);
const VIEW = [{ sub: "s1", email: "s1@x.com", role: "owner" }, { sub: "r2", email: "b@x.com", role: "admin" }, { sub: "r3", email: "c@x.com", role: "member" }];

/// The person on this device adds `email` to `ws` as `role` (the cloud's answer: `r9` joined under it, or, `sub` null,
/// added before they have an account).
const addHere = (w: Awaited<ReturnType<typeof setUp>>, role: string, sub: string | null = "r9", email = "r9@x.com") =>
  w.run(added(w.inner, "s1", "ws", role, sub === null ? { joined: [], added: [email], already: [], view: { members: [] } } : { joined: [email], added: [], already: [], view: { members: [{ sub, email, role }] } }));
/// The whole first admission of r9 (NEW, the log it brings): the hello's answer, then, a code shown, the proof's.
async function admitR9(w: Awaited<ReturnType<typeof setUp>>) {
  const log = newcomer();
  const { phone, answer } = await w.helloApp("r9", NEW, log.chain);
  if (answer.t !== "code") return { log, answer, done: null };
  return { log, answer, done: await w.proveApp(phone, NEW) };
}

test("someone's first device where the chain moved: the code shown by an owner's device, then `member` with the log it brought and the role this person gave them here, the person asked once", async () => {
  const w = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "admin" }] });
  assert.equal((await addHere(w, "admin")).error, undefined, "added here as an admin");
  const log = newcomer();
  const before = w.asked();
  const { phone, answer } = await w.helloApp("r9", NEW, log.chain);
  assert.deepEqual(answer, { t: "code", workspaces: ["ws"], v: 2 }, "a code shown");
  assert.equal(w.asked(), before, "nobody asked for showing it");
  const prompt = ((await w.prompts()).pairing as { device: string; roleText?: string; deviceText: string }[]).find((p) => p.device === NEW)!;
  assert.equal(prompt.roleText, "批准后以管理员身份加入", "the prompt says the role approving lets them in as");
  assert.doesNotMatch(prompt.deviceText, /身份加入/, "not said as a member besides");
  const done = await w.proveApp(phone, NEW);
  assert.equal(done.error, undefined, done.error?.message);
  assert.deepEqual((done.ok as { approved: { workspaces: string[] } }).approved.workspaces, ["ws"]);
  assert.equal(w.asked() - before, 1, "the person asked once");
  assert.deepEqual(w.stated(), [`member r9 admin ${gOf(log).slice(0, 6)}`], "one statement: r9 with their own log, as the admin this person added them as here");
  assert.equal(w.members(), "r2 admin, r3 member, r9 admin, s1 owner");
  assert.equal(inForceOf(w.inner, "ws").f.persons.get("r9"), gOf(log), "bound to the log it brought");
  assert.equal(w.r.cloud.posted.length, 0, "nothing on the chain");
});

// Asking into a moved workspace and another beside it (one prompt, both listed): the role is said with the name of the
// workspace it is for, not bare, which would read as said of every workspace listed.
test("someone's first device asking into a moved workspace and another: the role approving lets them in as said with that workspace's name", async () => {
  const w = await setUp({ w2: "chain", view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "admin" }] });
  assert.equal((await addHere(w, "admin")).error, undefined, "added here as an admin");
  const { answer } = await w.helloApp("r9", NEW, newcomer().chain, ["w2"]);
  assert.deepEqual(answer, { t: "code", workspaces: ["ws", "w2"], v: 2 }, "a code shown for both");
  const prompt = ((await w.prompts()).pairing as { device: string; roleText?: string; workspaces: unknown[] }[]).find((p) => p.device === NEW)!;
  assert.equal(prompt.workspaces.length, 2, "both listed");
  assert.match(prompt.roleText ?? "", /^「.+」：批准后以管理员身份加入$/, "said with the workspace's name");
});

/// What this device noted of whom its person added to `ws` (views/lock.ts `lockAdded`): each one's name.
const notedHere = (w: Awaited<ReturnType<typeof setUp>>) => (((w.inner.data.record("lockAdded", "ws") as { notes?: { who: string }[] } | null)?.notes) ?? []).map((n) => n.who);

test("the role at a first admission is never the view's word: one the view calls an owner or an admin whom nobody added on this device is said a member", async () => {
  for (const role of ["owner", "admin"]) {
    const w = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role }] });
    const { log, answer, done } = await admitR9(w);
    assert.deepEqual(answer, { t: "code", workspaces: ["ws"], v: 2 }, `the view says ${role}: a code shown`);
    assert.equal(done?.error, undefined, done?.error?.message);
    assert.deepEqual(w.stated(), [`member r9 member ${gOf(log).slice(0, 6)}`], `the view says ${role}: a member`);
  }
});

test("the role at a first admission: what this person chose here as they added them (by sub, or by email before they had an account), used once; one added on another device a member; the view's viewer a viewer", async () => {
  for (const sub of ["r9", null]) {
    const w = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "admin" }] });
    const before = w.asked();
    assert.equal((await addHere(w, "admin", sub)).error, undefined);
    assert.equal(w.asked(), before, "adding asks nobody");
    assert.equal(w.stated().length, 0, "adding signs nothing");
    assert.equal(notedHere(w).length, 1, `noted on this device (${sub ?? "by email"})`);
    const { log, done } = await admitR9(w);
    assert.equal(done?.error, undefined, done?.error?.message);
    assert.deepEqual(w.stated(), [`member r9 admin ${gOf(log).slice(0, 6)}`], `added here as an admin (${sub ?? "by email"}): an admin`);
    assert.deepEqual(notedHere(w), [], "the note gone once used");
  }
  const other = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "admin" }] });
  const elsewhere = await admitR9(other);
  assert.deepEqual(other.stated(), [`member r9 member ${gOf(elsewhere.log).slice(0, 6)}`], "added as an admin on another device (the view says admin): a member");
  const v = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "viewer" }] });
  const viewer = await admitR9(v);
  assert.equal(viewer.done?.error, undefined, viewer.done?.error?.message);
  assert.deepEqual(v.stated(), [`member r9 viewer ${gOf(viewer.log).slice(0, 6)}`], "the view says viewer: a viewer");
});

test("a note this device's signer may not give (an admin's device, a note saying owner): no code, nobody asked, never an owner; a note it may give (admin) is said", async () => {
  const a = await setUp({ root: "alice", mine: "admin", view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
  a.inner.data.put("lockAdded", "ws", { notes: [{ by: "s1", who: "r9", role: "owner" }] });
  const before = a.asked();
  const { answer } = await admitR9(a);
  assert.deepEqual(answer, { t: "no", error: "not_here" }, "refused before a code is shown");
  assert.equal(a.asked(), before, "nobody asked");
  assert.deepEqual(a.stated(), []);
  const b = await setUp({ root: "alice", mine: "admin", view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "admin" }] });
  assert.equal((await addHere(b, "admin")).error, undefined);
  const { log, done } = await admitR9(b);
  assert.equal(done?.error, undefined, done?.error?.message);
  assert.deepEqual(b.stated(), [`member r9 admin ${gOf(log).slice(0, 6)}`], "an admin gives admin");
});

test("the role at a first admission is the lower of the note and the view: noted an admin, the view's viewer a viewer, the view's member a member", async () => {
  for (const [viewed, said] of [["viewer", "viewer"], ["member", "member"]]) {
    const w = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role: viewed }] });
    assert.equal((await addHere(w, "admin")).error, undefined);
    const { log, done } = await admitR9(w);
    assert.equal(done?.error, undefined, done?.error?.message);
    assert.deepEqual(w.stated(), [`member r9 ${said} ${gOf(log).slice(0, 6)}`], `noted an admin, the view says ${viewed}: a ${said}`);
  }
});

test("a role changed for someone added whose first device has not come: nothing said, nobody asked, the note the new role", async () => {
  // (added here as a member, made an admin here; then on a device that held no note for them)
  for (const first of [true, false]) {
    const w = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "admin" }] });
    if (first) assert.equal((await addHere(w, "member")).error, undefined);
    const before = w.asked();
    const changed = await w.run(roster(w.inner, "s1", "ws", { member: "r9", role: "admin" }));
    assert.equal(changed.error, undefined, changed.error?.message);
    assert.equal(w.asked(), before, "nobody asked for the change");
    assert.deepEqual(w.stated(), [], "nothing said");
    const { log, done } = await admitR9(w);
    assert.equal(done?.error, undefined, done?.error?.message);
    assert.equal(w.asked() - before, 1, "the person asked once, for the admission");
    assert.deepEqual(w.stated(), [`member r9 admin ${gOf(log).slice(0, 6)}`], `made an admin here (${first ? "added here" : "added elsewhere"}): an admin`);
  }
  const a = await setUp({ root: "alice", mine: "admin", view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
  assert.equal((await addHere(a, "member")).error, undefined);
  const owner = await a.run(roster(a.inner, "s1", "ws", { member: "r9", role: "owner" }));
  assert.equal(owner.error, undefined, owner.error?.message);
  assert.deepEqual((a.inner.data.record("lockAdded", "ws") as { notes: { who: string; role: string }[] }).notes.map((n) => `${n.who} ${n.role}`), ["r9 member"], "an admin makes no owner: the note as it was");
  const { log, done } = await admitR9(a);
  assert.equal(done?.error, undefined, done?.error?.message);
  assert.deepEqual(a.stated(), [`member r9 member ${gOf(log).slice(0, 6)}`], "a member said");
});

test("a note goes as the member is taken out before their first device came", async () => {
  const w = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
  await addHere(w, "admin");
  assert.deepEqual(notedHere(w), ["r9"]);
  const out = await w.run(roster(w.inner, "s1", "ws", { member: "r9", gone: true }));
  assert.equal(out.error, undefined, out.error?.message);
  assert.deepEqual(notedHere(w), [], "the note gone");
});

test("someone's first device bringing a log not of the credential's person, or one it is not on, or none: no code, nothing signed, nobody asked", async () => {
  const w = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
  const before = w.asked();
  for (const [why, log] of [["another person's log", newcomer("r8", 6008).chain], ["a log it is not on", newcomer("r9", 6009, key(6110).hex).chain], ["no log", null]] as const) {
    const { answer } = await w.helloApp("r9", NEW, log);
    assert.deepEqual(answer, { t: "no", error: "not_here" }, why);
  }
  assert.equal(w.asked(), before);
  assert.deepEqual(w.stated(), []);
});

test("an admin letting in someone the view calls an owner: no code, refused before the person is asked; a member's device shows none", async () => {
  const a = await setUp({ root: "alice", mine: "admin", view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "owner" }] });
  const before = a.asked();
  assert.deepEqual((await a.helloApp("r9", NEW, newcomer().chain)).answer, { t: "no", error: "not_here" });
  assert.equal(a.asked(), before, "nobody asked");
  assert.deepEqual(a.stated(), []);
  const m = await setUp({ root: "alice", mine: "member", view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
  assert.deepEqual((await m.helloApp("r9", NEW, newcomer().chain)).answer, { t: "no", error: "not_here" });
  assert.deepEqual(m.stated(), []);
});

test("a member already bound in the roster under another log: refused by first-device admission (never silently replaced under 添加成员)", async () => {
  const w = await setUp({ view: VIEW });
  const before = w.asked();
  const log = newcomer("r3", 6014);
  const { answer } = await w.helloApp("r3", NEW, log.chain);
  assert.deepEqual(answer, { t: "no", error: "not_here" });
  assert.equal(w.asked(), before, "nobody asked");
  assert.deepEqual(w.stated(), [], "nothing signed");
  assert.equal(inForceOf(w.inner, "ws").f.persons.get("r3"), gOf(w.xena), "original personal lock binding untouched");
});

test("a device on its person's own log brings that log where the chain moved: in its hello to the trusted device, and in its hello to the stations, which take a member's log only so", async () => {
  const w = await setUp();
  const log = await w.run(ownLogFor(w.inner, ["ws"]));
  assert.equal(log.error, undefined, log.error?.message);
  assert.equal(entryHash((log.ok as Entry[])[0]!), stationHash(w.me.chain[0]!), "the log it is on, named as it is");
  const carried = w.inner.cloudSync.carryPerson?.("ws") ?? null;
  assert.ok(carried !== null && entryHash(carried[0]!) === stationHash(w.me.chain[0]!), "carried to the stations");
  assert.equal((await w.run(ownLogFor(w.inner, []))).ok, null, "none where no workspace it waits in moved");
});

// A newcomer's first app where the chain moved brings a log of its own, begun as it asks to be let in (`ownLogFor`). It is
// begun as before a move: with nobody asked where this device made no key of its own before, else the person asked in
// this device's words (2026-11-14, the locks' end to end after #6102: asked 「批准你的新设备」, the approver's words, as
// its key was made then).
test("a device with no log of its person's where the chain moved: one begun as it asks to be let in, nobody asked, its key made then", async () => {
  const w = await setUp({ own: "none" });
  const before = w.asked();
  const log = await w.run(ownLogFor(w.inner, ["ws"]));
  assert.equal(log.error, undefined, log.error?.message);
  assert.equal((log.ok as Entry[] | null)?.[0]?.kind, "genesis", "a log begun");
  assert.equal(w.inner.adb.personal().standing("s1"), "member", "this device on it");
  assert.deepEqual(w.r.host.secureAsked.slice(before), [], "nobody asked");
});

test("two asks to be let in at once where the chain moved: one log begun, nobody asked for the one that lost the race", async () => {
  const w = await setUp({ own: "none" });
  // (each station answers about the person's lock a second after it is asked: both asks read none, then one begins it
  // while the other waits for its turn)
  const call = w.inner.stations.requests.call.bind(w.inner.stations.requests);
  w.inner.stations.requests.call = ((addr: unknown, method: string, path: string, ...rest: unknown[]) => {
    const asked = () => (call as (...x: unknown[]) => Effect.Effect<unknown, CoreError>)(addr, method, path, ...rest);
    return path === "/lock/person" ? Effect.andThen(Effect.sleep("1 second"), Effect.suspend(asked)) : asked();
  }) as typeof w.inner.stations.requests.call;
  const before = w.asked();
  const both = await w.run(Effect.all([ownLogFor(w.inner, ["ws"]), ownLogFor(w.inner, ["ws"])], { concurrency: 2 }));
  assert.equal(both.error, undefined, both.error?.message);
  const [a, b] = both.ok as (Entry[] | null)[];
  assert.equal(entryHash(a![0]!), entryHash(b![0]!), "one log");
  assert.deepEqual(w.r.host.secureAsked.slice(before), [], "nobody asked");
});

// (before 2026-11-14 it waited for the station, told so in words the owner refused: kept out of the workspace on a
// machine the person may not be able to turn on, where before a move they got in)
test("a device with no log of its person's where the chain moved, a station of theirs seen lately not answering: its log begun as it asks, nobody asked, not held out", async () => {
  const w = await setUp({ own: "none", quiet: "C" });
  const before = w.asked();
  const log = await w.run(ownLogFor(w.inner, ["ws"]));
  assert.equal(log.error, undefined, log.error?.message);
  assert.equal((log.ok as Entry[] | null)?.[0]?.kind, "genesis", "a log begun");
  assert.equal(w.inner.adb.personal().standing("s1"), "member", "this device on it");
  assert.deepEqual(w.r.host.secureAsked.slice(before), [], "nobody asked");
});

test("a device with no log of its person's where the chain moved, a station of theirs answering with only a chain that does not hold: no log begun, nobody asked, told what to do", async () => {
  const w = await setUp({ own: "none" });
  // (another person's lock: it does not hold as s1's, personal-lock.ts `heardNone`'s `acted`)
  w.st.own = w.xena.chain as unknown as Entry[];
  const before = w.asked();
  const log = await w.run(ownLogFor(w.inner, ["ws"]));
  assert.equal(log.error?.code, "personal_unknown");
  assert.equal(log.error?.message, t("core-misc.personal.unknown"));
  assert.equal(w.inner.adb.personal().standing("s1"), "none", "no log begun");
  assert.deepEqual(w.r.host.secureAsked.slice(before), [], "nobody asked");
});

test("a device with no log of its person's where the chain moved, its key made before: one begun, the person asked once in this device's words", async () => {
  const w = await setUp({ own: "none", keyMade: 7444 });
  const before = w.asked();
  const log = await w.run(ownLogFor(w.inner, ["ws"]));
  assert.equal(log.error, undefined, log.error?.message);
  assert.equal(w.inner.adb.personal().standing("s1"), "member", "this device on it");
  assert.deepEqual(w.r.host.secureAsked.slice(before).map((a) => a.reason), ["确认这是你的设备"], "asked once, in this device's words");
});

test("a person's own new app device (the personal exchange) where the chains moved: put on their own log alone, and so let into every moved workspace of theirs, nothing signed on a chain", async () => {
  const w = await setUp({ w2: "moved" });
  const k = key(7009);
  const id = key(7109).hex;
  const chains = { ws: held(w.inner, "ws")!.entries.length, w2: held(w.inner, "w2")!.entries.length };
  const before = w.asked();
  const [trusted, phone] = await pipe();
  w.inner.runner.fork(serveTrusted(w.inner, id, ME, trusted));
  const first = await w.run(Effect.andThen(phone.send({ t: "hello", v: 1, workspaces: [], kind: "app", label: "Pixel", sign_key: "ed25519:" + "12".repeat(32), personal: { subs: ["s1"], key: k.id } }), phone.next()));
  assert.deepEqual(first.ok, { t: "code", workspaces: ["person:s1"], v: 2 });
  const code = ((await w.prompts()).pairing as { device: string; code: string }[]).find((p) => p.device === id)!.code;
  const done = await w.run(tryOne(w.inner, { id: ME, d: phone, workspaces: ["person:s1"] }, id, code));
  assert.equal(done.error, undefined, done.error?.message);
  assert.equal(w.asked() - before, 1, "the person asked once");
  assert.ok(w.own().some((e) => e.kind === "device" && (e.body as { id: string }).id === id), "on s1's own log");
  assert.equal(inForceOf(w.inner, "ws").f.devices.get(id)?.kind, "app", "let into ws");
  assert.equal(inForceOf(w.inner, "w2").f.devices.get(id)?.kind, "app", "and into w2");
  assert.equal(held(w.inner, "ws")!.entries.length, chains.ws, "nothing on ws's chain");
  assert.equal(held(w.inner, "w2")!.entries.length, chains.w2, "nor on w2's");
  assert.equal(w.r.cloud.posted.filter((p) => p.ws === "ws" || p.ws === "w2").length, 0, "nothing sent to the chains' cloud");
});

test("a device whose person was taken out where the chain moved: the refusal's removal and the log entry that commits to it taken, and who took it out and when said", async () => {
  const w = await setUp({ root: "alice", mine: "member" });
  assert.equal(outOf(w.inner, "ws"), null, "in the list: nobody took it out");
  const admit = w.bodies.find((b) => (b as { kind: string; sub?: string }).kind === "member" && (b as { sub: string }).sub === "s1")!;
  const removal = say(w.alice, "member.remove", { sub: "s1", cancels: [bodyHash(admit)!] });
  const out = { bodies: [removal], logs: [{ genesis: gOf(w.alice), entries: w.alice.chain }] };
  hooks.lockRefused?.(w.inner, "ws", A, null, { out });
  await w.r.host.time.pass(100);
  assert.equal(inForceOf(w.inner, "ws").f.members.has("s1"), false, "the list made here no longer names it");
  assert.deepEqual(outOf(w.inner, "ws"), { by: "r1", at: w.alice.chain.at(-1)!.at }, "taken out by alice, at her entry's time");
  const ms = w.alice.chain.at(-1)!.at * 1000;
  const alice = inForceOf(w.inner, "ws").f.members.get("r1")?.email;
  assert.equal(lockView(w.inner, "ws").me.outText, `${alice} 于 ${format.dateClock(ms, w.r.host.utcOffsetMin(ms))} 将你移出了此 workspace 的安全模式。需要继续使用的话，请联系 ${alice} 或其他管理员重新添加`, "the page says who, when, and whom to ask");
  const other = await setUp({ root: "alice", mine: "member" });
  hooks.lockRefused?.(other.inner, "ws", A, null, { out: { bodies: [removal], logs: [] } });
  assert.equal(inForceOf(other.inner, "ws").f.members.has("s1"), true, "a body no log kept commits to is not taken");
  assert.equal(outOf(other.inner, "ws"), null);
  assert.equal(lockView(other.inner, "ws").me.outText, undefined);
});

// A web page whose person was taken out, its refusal saying as well that the list names no app of theirs (`left`'s
// `apps`): who took them out and whom to ask, not to install an app first, which would let nobody in again.
test("a web page whose person was taken out where the chain moved, the list naming no app of theirs: who took them out, not told to install an app", async () => {
  const w = await setUp({ root: "alice", mine: "member" });
  (w.inner.host as { appKeys?: boolean }).appKeys = false;
  const admit = w.bodies.find((b) => (b as { kind: string; sub?: string }).kind === "member" && (b as { sub: string }).sub === "s1")!;
  const removal = say(w.alice, "member.remove", { sub: "s1", cancels: [bodyHash(admit)!] });
  const out = { bodies: [removal], logs: [{ genesis: gOf(w.alice), entries: w.alice.chain }] };
  hooks.lockRefused?.(w.inner, "ws", A, null, { out, left: { approvers: [], apps: false } });
  await w.r.host.time.pass(100);
  const me = lockView(w.inner, "ws").me;
  assert.match(String(me.outText ?? ""), / 于 .+ 将你移出了此 workspace 的安全模式/, "who and whom to ask");
  assert.equal(me.needsAppText, undefined, "not told to install an app");
});

/// The new device's side: s1's device (ME) waiting in `ws`, whose list (alice's log the root) does not name s1: given
/// no log, told by station A's refusal it is left out and to ask alice's app (station/src/mesh/serve.ts `leftOf`). It
/// asks with `lock.pair`; alice's app (it signs workspaces' locks, an owner) is dialled, and what it is sent is kept (it
/// answers no: only the hello is looked at here).
async function asking(own: "on" | "none" | "other") {
  const w = await setUp({ root: "alice", mine: "none", own });
  const ALICE_APP = key(6101).hex;
  hooks.lockRefused?.(w.inner, "ws", A, null, { left: { approvers: [ALICE_APP] } });
  w.inner.mesh = () => Effect.succeed({ deviceId: () => ME, sign: () => ({ publicKey: new Uint8Array(32), signature: new Uint8Array(64) }), link: () => Effect.fail(CoreError.plainly("mesh", "no station link here")) } as never);
  w.inner.cloudSync.credential = () => Effect.succeed({ credential: "signed-member", issued_at: 1000, expires_at: 4102444800, relay_url: "https://relay.example" });
  const hellos: { workspaces?: { ws: string }[]; log?: Entry[]; personal?: unknown }[] = [];
  const dialled: string[] = [];
  dialer.open = (_inner, id) => Effect.flatMap(Effect.promise(() => pipe()), ([here, there]) => Effect.sync(() => {
    dialled.push(id);
    w.inner.runner.fork(Effect.gen(function* () {
      hellos.push((yield* there.next()) as never);
      yield* there.send({ t: "no", error: "not_here" });
    }));
    return here;
  }));
  /// `lock.pair` asked: its error, if any, once the first hello went or it ended.
  const pair = async () => {
    const was = hellos.length;
    const out = await w.run(Effect.tryPromise({ try: () => w.r.ask("lock.pair", { workspace: "ws" }), catch: (e) => e as CoreError }));
    await w.r.host.time.passUntil(20_000, () => hellos.length > was);
    return { error: out.error, hello: hellos.length > was ? hellos.at(-1)! : null };
  };
  return { ...w, pair, dialled, hellos, ALICE_APP };
}

// (asked once for the log before the lead's decision of 2026-11-14: after a move a device asks exactly where it would
// before one, so a log begun with a key made then asks nobody; where its key was made before, the tests above)
test("the new device whose person has no log of their own: it begins one as it asks, nobody asked (its key made then), and its hello carries it", async () => {
  const w = await asking("none");
  const before = w.asked();
  const { error, hello } = await w.pair();
  assert.equal(error, undefined, error?.message);
  const personal = w.inner.adb.personal();
  assert.equal(personal.standing("s1"), "member", "a log of s1's own begun, this device on it");
  assert.equal(w.asked() - before, 0, "nobody asked");
  assert.ok(hello !== null, `alice's app dialled (${w.dialled.join(", ")})`);
  assert.deepEqual(hello.workspaces?.map((x) => x.ws), ["ws"], "asking in ws");
  assert.equal(hello.personal, undefined, "not the personal exchange");
  const log = hello.log ?? [];
  assert.equal(log.length > 0 && entryHash(log[0]!), entryHash(personal.entries("s1")[0]!), "its hello carries the log begun");
  assert.equal((log[0]?.body as { sub?: string; device?: { key?: string } } | undefined)?.device?.key, personal.keyId(), "this device's key its genesis's");
});

// A device not let in where the chain moved is given no state, so what it knows of whom to ask is its person's own log
// (`standing`): one it is not on is what it joins, as before a move where they bound it (views/lock.ts `offOwnLock`). Its
// page says so (`me.ownLock`, the pair shown being that log's) and its refusal names its own trusted devices alone
// (2026-11-14, the locks' end to end after #6102: J's page never said `ownLock`, and its refusal sent it to an admin too).
test("the new device whose person has a log it is not on, where the chain moved: its page says it joins that log (so its refusal names its own trusted devices, no admin)", async () => {
  const w = await asking("other");
  const lock = await w.r.watch({ topic: "lock", workspace: "ws" });
  const me = (await lock()).me;
  assert.equal(me?.ownLock, true, `joins its own log: ${JSON.stringify(me)}`);
  assert.equal(offOwnLock(w.inner, "ws"), true);
});

test("the new device whose person has a log it is not on: nothing asked in the moved workspace, no log begun; once on that log (the personal exchange) it asks there with it, nobody asked", async () => {
  const w = await asking("other");
  const before = w.asked();
  const first = await w.pair();
  assert.ok(first.hello === null || !(first.hello.workspaces ?? []).some((x) => x.ws === "ws"), "not asking in ws");
  const personal = w.inner.adb.personal();
  assert.equal(personal.standing("s1"), "outside", "no log begun");
  assert.equal(w.asked(), before, "nobody asked");
  // (put on the log by a device of theirs on it: the personal exchange, from that device's side)
  const mine = (await w.run(personal.makeKey())).ok!;
  const last = w.elsewhere.chain.at(-1)!;
  // (a new array: a chain once folded is read as it was, personal-lock.ts `checkChain`)
  w.elsewhere.chain = [...w.elsewhere.chain, signed({ v: 1, ws: "person:s1", seq: w.elsewhere.chain.length, prev: stationHash(last), at: T, kind: "device", body: { key: mine, id: ME, label: "this" } } as Omit<StationEntry, "sig">, w.elsewhere.k)];
  w.st.own = w.elsewhere.chain as unknown as Entry[];
  // (as the personal exchange's answer is taken: views/pair.ts `personalProve`)
  const joined = await w.run(personal.joined("s1", w.elsewhere.chain as unknown as Entry[]));
  assert.equal(joined.error, undefined, joined.error?.message);
  assert.equal(personal.standing("s1"), "member", "on the log");
  const asked = w.asked();
  const again = await w.pair();
  assert.equal(again.error, undefined, again.error?.message);
  assert.ok(again.hello !== null, "alice's app dialled");
  assert.deepEqual(again.hello.workspaces?.map((x) => x.ws), ["ws"], "asking in ws now");
  assert.equal(entryHash((again.hello.log ?? [])[0]!), stationHash(w.elsewhere.chain[0]!), "with the log it is on, as it is");
  assert.equal(w.asked(), asked, "nobody asked");
});

// The same, nothing pinned here and the stations keeping several geneses of theirs (personal-lock.ts
// `approversUnverified`): whom it dials for them is the stations' word alone, so the hello to each says nothing of this
// device but whom it asks for, neither a workspace's credential nor its keys, name or box certificates, which go with the
// confirmation to the one whose code the person typed (views/pair.ts `laterHello`; issue #9639).
test("the new device asking into its person's log where several geneses are kept and none pinned: those devices told only whom it asks for", async () => {
  const w = await asking("other");
  const personal = w.inner.adb.personal();
  (personal as { approversUnverified: (sub: string) => boolean }).approversUnverified = () => true;
  const { error } = await w.pair();
  assert.equal(error, undefined, error?.message);
  await w.r.host.time.pass(1_000);
  const asked = w.hellos.filter((h) => h.personal !== undefined) as Record<string, unknown>[];
  assert.ok(asked.length > 0, `a device on their log dialled (${w.dialled.join(", ")})`);
  for (const h of asked) {
    assert.deepEqual([h.workspaces, h.label, h.sign_key, h.log, h.logs, h.box, h.boxCerts], [[], "", null, undefined, undefined, undefined, undefined], JSON.stringify(h));
    assert.equal((h.personal as { later?: boolean; key?: string }).later, true);
    assert.equal((h.personal as { key?: string }).key, undefined, "no key before the code");
  }
  // (the page that waits says those names are the stations' word alone, as the code step does; and goes on saying it as
  // the try began, whatever a later read says: `Trying`'s `unverified`)
  const lock = await w.r.watch({ topic: "lock", workspace: "ws" });
  assert.equal((await lock()).me?.pair?.approversUnverifiedText, t("core-misc.personal.elsewhereUnverified"), JSON.stringify((await lock()).me?.pair));
  (personal as { approversUnverified: (sub: string) => boolean }).approversUnverified = () => false;
  assert.equal(pairs.unverified(w.inner, "s1"), true);
  // (and so do 共享调试's and 密钥's lists of whom it asks, `adbShare`'s `personal`)
  const row = ((w.inner.adb as unknown as { value(): { personal: Record<string, unknown>[] } }).value().personal).find((r) => r.sub === "s1")!;
  assert.equal(row.standing, "outside");
  assert.ok((row.approvers as unknown[]).length > 0);
  assert.equal(row.approversUnverifiedText, t("core-misc.personal.elsewhereUnverified"));
});

// A web page where the chain moved dials its own person's devices too, those of their own lock as it heard it
// (views/pair.ts `waitingIn`), the workspace's credential in its hello: never where those are several geneses'
// devices with none pinned, the stations' word alone (`approversUnverified`), as it has no key to ask them with the
// confirmation alone.
test("a web page where the chain moved: its person's devices named by the stations alone are not dialled with the workspace's credential", async () => {
  const w = await setUp({ root: "alice", mine: "none", own: "on" });
  (w.inner.host as { appKeys?: boolean }).appKeys = false;
  const personal = w.inner.adb.personal() as unknown as { approvers: (sub: string) => { id: string; key: string; label: string }[]; approversUnverified: (sub: string) => boolean };
  const told = "77".repeat(32);
  personal.approvers = () => [{ id: told, key: "ed25519:" + "77".repeat(32), label: "phone" }];
  for (const unverified of [false, true]) {
    personal.approversUnverified = () => unverified;
    const ids = waitingIn(w.inner, ME).approvers.get("ws") ?? [];
    assert.equal(ids.includes(told), !unverified, `${unverified ? "unverified" : "verified"}: ${ids.join(", ")}`);
  }
});

test("the new device already on its person's log: no log begun, nobody asked, its hello carries that log", async () => {
  const w = await asking("on");
  const before = w.asked();
  const length = w.inner.adb.personal().entries("s1").length;
  const { error, hello } = await w.pair();
  assert.equal(error, undefined, error?.message);
  assert.ok(hello !== null, "alice's app dialled");
  assert.deepEqual(hello.workspaces?.map((x) => x.ws), ["ws"]);
  assert.equal(entryHash((hello.log ?? [])[0]!), stationHash(w.me.chain[0]!), "the log it is on");
  assert.equal(w.inner.adb.personal().entries("s1").length, length, "nothing signed on it");
  assert.equal(w.asked(), before, "nobody asked");
});

// Asked into the person's own lock, a trusted device shows its code with nobody asked: the person is asked once, by
// the device whose code was typed right, as it approves, never as a code shows nor as one typed wrong; a device whose
// code was not typed asks nothing at all. One ask for every account asked into, the person's no ending them all.
const personalHello = (id: string, k: { id: string }, subs: string[]) => ({ t: "hello", v: 1, workspaces: [], kind: "app", label: "Pixel", sign_key: "ed25519:" + "12".repeat(32), personal: { subs, key: k.id } });

test("two trusted devices showing their codes to a new app of the person's: nobody asked as they show or as a code is typed wrong; the one whose code is typed asks once as it approves, the other never", async () => {
  const a = await setUp();
  const b = await setUp();
  const k = key(7010);
  const id = key(7110).hex;
  const before = [a.asked(), b.asked()];
  const asked = () => [a.asked() - before[0]!, b.asked() - before[1]!];
  const shown = await Promise.all([a, b].map(async (w) => {
    const [trusted, phone] = await pipe();
    w.inner.runner.fork(serveTrusted(w.inner, id, ME, trusted));
    const first = await w.run(Effect.andThen(phone.send(personalHello(id, k, ["s1"])), phone.next()));
    assert.deepEqual(first.ok, { t: "code", workspaces: ["person:s1"], v: 2 });
    return phone;
  }));
  assert.deepEqual(asked(), [0, 0], "nobody asked as the codes show");
  const wrong = await a.run(tryOne(a.inner, { id: ME, d: shown[0]!, workspaces: ["person:s1"] }, id, "000000"));
  assert.ok(wrong.ok !== undefined && "left" in wrong.ok, `a wrong code is not taken: ${JSON.stringify(wrong.ok ?? wrong.error?.message)}`);
  assert.deepEqual(asked(), [0, 0], "nor as a code is typed wrong");
  const code = ((await a.prompts()).pairing as { device: string; code: string }[]).find((p) => p.device === id)!.code;
  const done = await a.run(tryOne(a.inner, { id: ME, d: shown[0]!, workspaces: ["person:s1"] }, id, code));
  assert.equal(done.error, undefined, done.error?.message);
  assert.deepEqual(asked(), [1, 0], "asked once where the code was typed, never on the other");
  assert.deepEqual(a.r.host.secureAsked.slice(before[0]).map((x) => x.reason), [t("core-misc.personal.reason.add")]);
  assert.ok(a.own().some((e) => e.kind === "device" && (e.body as { id: string }).id === id), "on s1's own log");
});

/// A trusted device signed into two accounts of the person's, both asked into (`subs`): the person's own lock of each
/// as this device has it, s2's played here (on it, as s1's is), what approving puts on it noted.
async function twoAccounts() {
  const w = await setUp();
  const real = w.inner.adb.personal();
  const seeds: (Uint8Array | null)[] = [];
  const s2Added: string[] = [];
  const over: Record<string, unknown> = {
    standing: (sub: string) => (sub === "s2" ? "member" : real.standing(sub)),
    seedFor: (sub: string, reason: string) => Effect.suspend(() => (seeds.push(null), real.seedFor(sub === "s2" ? "s1" : sub, reason))),
    addDevice: (sub: string, d: { id: string }, reason: string, seed: Uint8Array | null) => {
      if (sub !== "s2") return real.addDevice(sub, d as never, reason, seed);
      seeds.push(seed);
      s2Added.push(d.id);
      return Effect.succeed([] as Entry[]);
    },
  };
  const personal = new Proxy(real, { get: (t, p) => (p in over ? over[p as string] : typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p]) });
  w.inner.adb.personal = () => personal as never;
  const list = w.inner.accounts.list.bind(w.inner.accounts);
  w.inner.accounts.list = () => {
    const all = list();
    return [...all, { ...all.find((x) => x.sub === "s1")!, sub: "s2", email: "s2@x.com" }];
  };
  return { w, seeds, s2Added };
}

for (const refused of [false, true]) {
  test(`a new app asking into two accounts of the person's: nobody asked as the code shows; ${refused ? "the person saying no as the code is typed right is asked once, for neither account" : "the code typed right asks once for both"}`, async () => {
    const { w, seeds, s2Added } = await twoAccounts();
    const k = key(7011);
    const id = key(7111).hex;
    const before = w.asked();
    const [trusted, phone] = await pipe();
    w.inner.runner.fork(serveTrusted(w.inner, id, ME, trusted));
    const first = await w.run(Effect.andThen(phone.send(personalHello(id, k, ["s1", "s2"])), phone.next()));
    assert.deepEqual(first.ok, { t: "code", workspaces: ["person:s1", "person:s2"], v: 2 });
    assert.equal(w.asked() - before, 0, "nobody asked as the code shows");
    const code = ((await w.prompts()).pairing as { device: string; code: string }[]).find((p) => p.device === id)!.code;
    w.r.host.secureRefused = refused;
    const done = await w.run(tryOne(w.inner, { id: ME, d: phone, workspaces: ["person:s1", "person:s2"] }, id, code));
    w.r.host.secureRefused = false;
    assert.equal(w.asked() - before, 1, "asked once in all");
    if (refused) {
      assert.ok(done.error !== undefined, "not approved");
      assert.deepEqual(s2Added, [], "nothing put on either");
      assert.ok(!w.own().some((e) => e.kind === "device" && (e.body as { id: string }).id === id), "not on s1's");
    } else {
      assert.equal(done.error, undefined, done.error?.message);
      assert.deepEqual(s2Added, [id], "put on s2's");
      assert.ok(w.own().some((e) => e.kind === "device" && (e.body as { id: string }).id === id), "and on s1's");
      assert.equal(seeds.filter((x) => x === null).length, 1, "the key read once");
      assert.ok(seeds.at(-1) instanceof Uint8Array, "s2's put on with the key read for s1");
    }
  });
}

test("moved workspace turned off: serveTrusted answers {t: 'no', error: 'off'} for a verified member (and triggers a background reread) and 'not_here' for wrong key, wrong device, or wrong workspace credentials", async () => {
  const w = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
  const off = await w.ask("lock.disable", { workspace: "ws" });
  assert.equal(off.error, undefined, off.error?.message);
  assert.equal(inForceOf(w.inner, "ws").said, "off", "moved workspace is off");
  // Verified member receives explicit `off`, and the approver refreshes its lock in case it is behind.
  const askedBefore = w.st.asked.length;
  const { answer } = await w.helloApp("r9", NEW, newcomer().chain);
  assert.deepEqual(answer, { t: "no", error: "off" });
  await w.r.host.time.pass(200);
  assert.ok(w.st.asked.slice(askedBefore).some((a) => a.method === "GET" && a.path.startsWith("/lock")), "approver triggered background lock reread");
  // Unverified callers (invalid signature, replayed credential for another device, credential for another workspace)
  // all receive `not_here` (no oracle leak).
  const validCred = w.g.credential("ws", NEW, "r9");
  const [jwtH, jwtB, jwtS] = validCred.split(".");
  const wrongSig = `${jwtH}.${jwtB}.${jwtS![0] === "A" ? "B" : "A"}${jwtS!.slice(1)}`;
  const cases = [
    ["wrong signing key / bad signature", wrongSig],
    ["wrong device endpoint (replay)", w.g.credential("ws", "ff".repeat(32), "r9")],
    ["wrong workspace", w.g.credential("other-ws", NEW, "r9")],
  ] as const;
  for (const [label, cred] of cases) {
    const [trusted, phone] = await pipe();
    w.inner.runner.fork(serveTrusted(w.inner, NEW, ME, trusted));
    const res = await w.run(Effect.andThen(phone.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential: cred }], kind: "app", label: "Pixel", sign_key: "ed25519:" + "11".repeat(32) }), phone.next()));
    assert.deepEqual(res.ok, { t: "no", error: "not_here" }, label);
  }
});

test("carried unbound owner/admin (beginsHere) approves a newcomer app in a moved workspace in one ask", async () => {
  const g = grant();
  const settings = { origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: g.keys };
  const alice = person("r1", 6201, key(6301).hex, ALICE_SIGNS);
  const bodies: unknown[] = [
    say(alice, "open", { ...settings, email: "a@x.com" }),
    say(alice, "member.remove", { sub: "s2", cancels: [] }),
    say(alice, "station", { key: A }),
  ];
  // s1 is on the workspace chain as owner (carried unbound: alice never removed or bound s1) and has no personal lock yet.
  let mine: Signer | null = null;
  const r = await rig((signer) => ((mine = signer), {
    ws: genesis("ws", signer, true, [{ key: A, name: "a" }], g.keys, ME),
  }), undefined, [A], [A], undefined, [], { members: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
  const inner = r.core.inner;
  const signer = mine! as Signer;
  const headOf = (c: Entry[]): Head => ({ seq: c.length - 1, hash: entryHash(c[c.length - 1]!), genesis: entryHash(c[0]!) });
  const g0 = r.cloud.chains.get("ws")![0]!;
  const chain: Entry[] = [g0, signer.sign(next("ws", headOf([g0]), 1001, "moved", { root: gOf(alice) }))];
  let ownChain: Entry[] = [];
  const original = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    if (id === A && path.startsWith("/lock")) {
      const serves = { takes: ["person"], serves: ["person", "devices", "told", "forks", "bodies", "logs", "carried", "bind"] };
      if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) return Effect.succeed({ head: headOf(chain), entries: chain, ...serves });
      if (method === "GET" && path === "/lock/logs") return Effect.succeed({ chains: [{ genesis: gOf(alice), entries: alice.chain }, ...(ownChain.length > 0 ? [{ genesis: entryHash(ownChain[0]!), entries: ownChain }] : [])] });
      if (method === "GET" && path === "/lock/bodies") return Effect.succeed({ bodies, lacking: [] });
      if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
      if (method === "GET" && path === "/lock/person") return Effect.succeed({ chains: ownChain.length === 0 ? [] : [{ genesis: entryHash(ownChain[0]!), entries: ownChain }] });
      if (method === "POST" && path === "/lock/person") {
        const b = body as { chain?: Entry[]; bodies?: unknown[] };
        const incoming = b.chain ?? [];
        if (incoming.length > ownChain.length) ownChain = incoming;
        const kept = [ownChain, alice.chain as unknown as Entry[]];
        for (const n of b.bodies ?? []) if (committed(ws!, kept, n) && !bodies.some((y) => bodyHash(y) === bodyHash(n))) bodies.push(n);
        return Effect.succeed({ genesis: entryHash(incoming[0]!), length: incoming.length });
      }
    }
    return (original as (...x: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
  const run = async <X>(e: Effect.Effect<X, any>): Promise<{ ok?: X; error?: CoreError }> => {
    let out: { ok?: X; error?: CoreError } | null = null;
    inner.runner.fork(Effect.match(e, { onSuccess: (ok) => void (out = { ok }), onFailure: (error) => void (out = { error }) }));
    await r.host.time.passUntil(20_000, () => out !== null);
    assert.ok(out !== null, "no answer");
    await r.host.time.pass(100);
    return out;
  };
  await run(inner.adb.personal().refresh("s1"));
  await run(read(inner, "ws"));
  assert.equal(inner.adb.personal().standing("s1"), "none", "approver has no personal lock yet");
  const prompts = await r.watch({ topic: "lockPrompts" });
  const beforeAsk = r.host.secureAsked.length;
  const nc = newcomer();
  const [trusted, phone] = await pipe();
  inner.runner.fork(serveTrusted(inner, NEW, ME, trusted));
  const first = await run(Effect.andThen(phone.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential: g.credential("ws", NEW, "r9") }], kind: "app", label: "Pixel", sign_key: "ed25519:" + "11".repeat(32), log: nc.chain }), phone.next()));
  assert.deepEqual(first.ok, { t: "code", workspaces: ["ws"], v: 2 }, "carried unbound approver shows a code for newcomer app");
  assert.equal(r.host.secureAsked.length, beforeAsk, "nobody asked before code typed");
  const code = ((await prompts()).pairing as { device: string; code: string }[]).find((p) => p.device === NEW)!.code;
  const done = await run(tryOne(inner, { id: ME, d: phone, workspaces: ["ws"] }, NEW, code));
  assert.equal(done.error, undefined, done.error?.message);
  assert.equal(inner.adb.personal().standing("s1"), "member", "approver began personal lock on approval");
  assert.equal(inForceOf(inner, "ws").f.members.get("r9")?.role, "member", "newcomer admitted to moved workspace");
});

test("serveTrusted refreshes stale workspace members and reopened moved lock before rejecting, and accepts multi-account hello.logs", async () => {
  // 1) Stale workspace members view: r9 missing initially, populated on readWorkspaceNow.
  const w = await setUp({ view: VIEW });
  let refreshed = 0;
  w.inner.cloudSync.readWorkspaceNow = (ws: string) => Effect.sync(() => {
    refreshed++;
    const topic = { topic: "workspace" as const, workspace: ws };
    const cur = w.inner.data.shared(topic) as Record<string, unknown>;
    w.inner.data.set(topic, { ...cur, members: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
    return true;
  });
  const nc = newcomer();
  const r1 = await w.helloApp("r9", NEW, nc.chain);
  assert.equal(refreshed, 1, "refreshed stale workspace member list");
  assert.deepEqual(r1.answer, { t: "code", workspaces: ["ws"], v: 2 });

  // 2) Multi-account hello.logs: hello.log is another account's log, hello.logs["r9"] carries r9's own log.
  const other = person("r8", 6998, key(6999).hex);
  const [trusted2, phone2] = await pipe();
  w.inner.runner.fork(serveTrusted(w.inner, NEW, ME, trusted2));
  const r2 = await w.run(Effect.andThen(phone2.send({
    t: "hello", v: 1, workspaces: [{ ws: "ws", credential: w.g.credential("ws", NEW, "r9") }],
    kind: "app", label: "Pixel", sign_key: "ed25519:" + "11".repeat(32),
    log: other.chain, logs: { r8: other.chain, r9: nc.chain },
  }), phone2.next()));
  assert.deepEqual(r2.ok, { t: "code", workspaces: ["ws"], v: 2 }, "admitOf reads per-account hello.logs[sub]");

  // 3) Reopened moved workspace: approver caches `off`, station has newer `open` -> serveTrusted refreshes and shows code.
  const w3 = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
  const off = await w3.ask("lock.disable", { workspace: "ws" });
  assert.equal(off.error, undefined, off.error?.message);
  assert.equal(inForceOf(w3.inner, "ws").said, "off");
  // Simulate another device reopening safe mode on the station (extending w3.st.own after `off`) while w3 still caches `off`.
  const offChain = w3.st.own as unknown as StationEntry[];
  const offBody = w3.st.bodies.filter((b) => (b as { kind?: string }).kind === "off").at(-1)!;
  const reopen = { ws: "ws", kind: "open", origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: w3.g.keys, email: "a@x.com", prev: bodyHash(offBody)!, salt: "00".repeat(15) + "99" };
  const reopenEntry = signed({
    v: 1, ws: "person:s1", seq: offChain.length, prev: stationHash(offChain.at(-1)!), at: T + 10,
    kind: "ws", body: { t: wsTag("ws", gOf(w3.me)), h: bodyHash(reopen)! },
  } as Omit<StationEntry, "sig">, w3.me.k);
  w3.st.own = [...w3.st.own, reopenEntry as unknown as Entry];
  w3.st.bodies.push(reopen);
  const r3 = await w3.helloApp("r9", NEW, nc.chain);
  assert.deepEqual(r3.answer, { t: "code", workspaces: ["ws"], v: 2 }, "approver refreshed moved lock and saw reopen");

  // 4) Transient refresh failure returns { t: "no", error: "retry" } so the newcomer redials and succeeds next try.
  const w4 = await setUp({ view: VIEW });
  let attempts = 0;
  w4.inner.cloudSync.readWorkspaceNow = (ws: string) => Effect.sync(() => {
    attempts++;
    if (attempts === 1) return false;
    const topic = { topic: "workspace" as const, workspace: ws };
    const cur = w4.inner.data.shared(topic) as Record<string, unknown>;
    w4.inner.data.set(topic, { ...cur, members: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
    return true;
  });
  const firstFail = await w4.helloApp("r9", NEW, nc.chain);
  assert.deepEqual(firstFail.answer, { t: "no", error: "retry" }, "transient refresh failure asks newcomer to retry");
  const secondOk = await w4.helloApp("r9", NEW, nc.chain);
  assert.deepEqual(secondOk.answer, { t: "code", workspaces: ["ws"], v: 2 }, "retry succeeds once refresh completes");

  // 5) Stale local personal lock cache: approver was just added to its personal lock elsewhere; serveTrusted refreshes personal lock.
  const w5 = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
  const realPersonal = w5.inner.adb.personal();
  let stalePersonal = true;
  let personalRefreshed = 0;
  const proxyPersonal = new Proxy(realPersonal, {
    get(target, prop) {
      if (prop === "standing") return (sub: string) => (stalePersonal && sub === "s1" ? "outside" : target.standing(sub));
      if (prop === "refresh") {
        return (sub: string, ...args: unknown[]) => Effect.sync(() => {
          personalRefreshed++;
          if (sub === "s1") stalePersonal = false;
        }).pipe(Effect.andThen((target.refresh as (...x: unknown[]) => Effect.Effect<unknown, unknown>)(sub, ...args)));
      }
      const val = (target as unknown as Record<PropertyKey, unknown>)[prop];
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
  w5.inner.adb.personal = () => proxyPersonal as never;
  const r5 = await w5.helloApp("r9", NEW, nc.chain);
  assert.equal(personalRefreshed, 1, "refreshed stale personal lock");
  assert.deepEqual(r5.answer, { t: "code", workspaces: ["ws"], v: 2 }, "approver shows code after personal lock refresh");

  // 6) Cached `off` moved workspace whose refresh fails returns `{ t: "no", error: "retry" }` instead of prematurely returning `off`.
  const w6 = await setUp({ view: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
  const off6 = await w6.ask("lock.disable", { workspace: "ws" });
  assert.equal(off6.error, undefined, off6.error?.message);
  assert.equal(inForceOf(w6.inner, "ws").said, "off");
  const origCall6 = w6.inner.stations.requests.call.bind(w6.inner.stations.requests);
  w6.inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    if (method === "GET" && path.startsWith("/lock")) return Effect.fail(CoreError.plainly("network", "station unreachable"));
    return (origCall6 as (...x: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof w6.inner.stations.requests.call;
  const r6 = await w6.helloApp("r9", NEW, nc.chain);
  assert.deepEqual(r6.answer, { t: "no", error: "retry" }, "failed refresh of cached off workspace returns retry");
});

test("buildPairHello enforces UTF-8 byte cap across oversized credentials, boxCerts, and multi-account logs", () => {
  const bigCred = "x".repeat(600);
  const base = {
    t: "hello", v: 1, kind: "app", label: "测试设备", sign_key: "ed25519:" + "11".repeat(32), build: "0.1.0",
    workspaces: Array.from({ length: 10 }, (_, i) => ({ ws: `w${i}`, credential: bigCred })),
    box: "pub", boxCerts: { p1: { cert: "z".repeat(800) } },
  };
  // 1) Base frame alone exceeds maxBytes: drops optional boxCerts and trims workspaces to stay within cap.
  const trimmed = buildPairHello(base, null, null, 2000);
  assert.ok(trimmed !== null && Buffer.byteLength(JSON.stringify(trimmed), "utf8") <= 2000, "trimmed hello fits within byte budget");
  assert.equal(trimmed.boxCerts, undefined, "dropped optional boxCerts when base frame exceeded budget");
  assert.ok(Array.isArray(trimmed.workspaces) && trimmed.workspaces.length < 10 && trimmed.workspaces.length >= 1, "trimmed excess credentials");

  // 2) Non-droppable fields alone exceed maxBytes -> returns null rather than an oversized frame.
  const impossible = buildPairHello({ t: "hello", v: 1, kind: "app", label: "x".repeat(400), workspaces: [] }, null, null, 200);
  assert.equal(impossible, null, "returns null when even minimal frame cannot fit maxBytes");

  // 3) Two logs where only one fits degrades to single `log` field without `logs`.
  const logA = [{ kind: "genesis", body: { pad: "a".repeat(500) } }] as unknown as Entry[];
  const logB = [{ kind: "genesis", body: { pad: "b".repeat(500) } }] as unknown as Entry[];
  const smallBase = { t: "hello", v: 1, kind: "app", label: "Mac", workspaces: [{ ws: "w0", credential: "c" }] };
  const oneLog = buildPairHello(smallBase, { a: logA, b: logB }, logA, 900);
  assert.ok(oneLog !== null && Buffer.byteLength(JSON.stringify(oneLog), "utf8") <= 900);
  assert.equal(oneLog.logs, undefined, "degraded to single log when second log did not fit");
  assert.deepEqual(oneLog.log, logA);

  // 4) Per-peer scoping delivers account B's log to B's approver even when baseHello fits alone and A+B logs exceed cap.
  const multiCreds = [{ ws: "wA", credential: "cA" }, { ws: "wB", credential: "cB" }];
  const peerB = buildPairHelloForPeer(
    { t: "hello", v: 1, kind: "app", label: "Mac", workspaces: multiCreds },
    multiCreds,
    { a: logA, b: logB },
    logA,
    new Set(["wB"]),
    (ws) => (ws === "wB" ? "b" : "a"),
    900,
  );
  assert.ok(peerB !== null && Buffer.byteLength(JSON.stringify(peerB), "utf8") <= 900);
  assert.deepEqual(peerB.workspaces, [{ ws: "wB", credential: "cB" }]);
  assert.deepEqual(peerB.log, logB, "account B's approver receives account B's log");

  // 5) Two logs fit in `logs`, but duplicating `log` would exceed budget -> sends `logs` only.
  const twoOnly = buildPairHello(smallBase, { a: logA, b: logB }, logA, 1500);
  assert.ok(twoOnly !== null && Buffer.byteLength(JSON.stringify(twoOnly), "utf8") <= 1500);
  assert.deepEqual(Object.keys(twoOnly.logs), ["a", "b"]);
  assert.equal(twoOnly.log, undefined, "omitted redundant legacy log when duplicating it would exceed budget");
});

test("carried unbound approver (beginsHere) refuses to show a code when personal-lock refresh fails or finds an existing lock", async () => {
  const g = grant();
  const settings = { origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: g.keys };
  const alice = person("r1", 6211, key(6311).hex, ALICE_SIGNS);
  const bodies: unknown[] = [
    say(alice, "open", { ...settings, email: "a@x.com" }),
    say(alice, "member.remove", { sub: "s2", cancels: [] }),
    say(alice, "station", { key: A }),
  ];
  let mine: Signer | null = null;
  const r = await rig((signer) => ((mine = signer), {
    ws: genesis("ws", signer, true, [{ key: A, name: "a" }], g.keys, ME),
  }), undefined, [A], [A], undefined, [], { members: [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }] });
  const inner = r.core.inner;
  const signer = mine! as Signer;
  const headOf = (c: Entry[]): Head => ({ seq: c.length - 1, hash: entryHash(c[c.length - 1]!), genesis: entryHash(c[0]!) });
  const g0 = r.cloud.chains.get("ws")![0]!;
  const chain: Entry[] = [g0, signer.sign(next("ws", headOf([g0]), 1001, "moved", { root: gOf(alice) }))];
  let failPerson = false;
  let remoteOwn: Entry[] = [];
  const original = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [, id] = addr.toString().split("/");
    if (id === A && path.startsWith("/lock")) {
      const serves = { takes: ["person"], serves: ["person", "devices", "told", "forks", "bodies", "logs", "carried", "bind"] };
      if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) return Effect.succeed({ head: headOf(chain), entries: chain, ...serves });
      if (method === "GET" && path === "/lock/logs") return Effect.succeed({ chains: [{ genesis: gOf(alice), entries: alice.chain }] });
      if (method === "GET" && path === "/lock/bodies") return Effect.succeed({ bodies, lacking: [] });
      if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
      if (method === "GET" && path === "/lock/person") {
        if (failPerson) return Effect.fail(CoreError.plainly("network", "person refresh failed"));
        return Effect.succeed({ chains: remoteOwn.length === 0 ? [] : [{ genesis: entryHash(remoteOwn[0]!), entries: remoteOwn }] });
      }
    }
    return (original as (...x: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
  const run = async <X>(e: Effect.Effect<X, any>): Promise<{ ok?: X; error?: CoreError }> => {
    let out: { ok?: X; error?: CoreError } | null = null;
    inner.runner.fork(Effect.match(e, { onSuccess: (ok) => void (out = { ok }), onFailure: (error) => void (out = { error }) }));
    await r.host.time.passUntil(20_000, () => out !== null);
    assert.ok(out !== null, "no answer");
    await r.host.time.pass(100);
    return out;
  };
  await run(inner.adb.personal().refresh("s1"));
  await run(read(inner, "ws"));
  const nc = newcomer();

  // 1) Personal-lock refresh fails: must return `retry`, NOT a bogus code.
  failPerson = true;
  const [t1, p1] = await pipe();
  inner.runner.fork(serveTrusted(inner, NEW, ME, t1));
  const res1 = await run(Effect.andThen(p1.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential: g.credential("ws", NEW, "r9") }], kind: "app", label: "Pixel", sign_key: "ed25519:" + "11".repeat(32), log: nc.chain }), p1.next()));
  assert.deepEqual(res1.ok, { t: "no", error: "retry" }, "failed beginsHere personal refresh returns retry instead of showing code");

  // 2) Personal-lock refresh returns Success but `keptNone: false` (e.g. station returned unheld/unconfirmed result):
  // must STILL return `retry` instead of showing a code that `seedForWith` would refuse at signing time.
  failPerson = false;
  const realPersonal = inner.adb.personal();
  const origRefresh = realPersonal.refresh.bind(realPersonal);
  realPersonal.refresh = ((sub: string, at?: string, within?: any) => (
    sub === "s1" ? Effect.succeed({ no: 99, heardNone: false, keptNone: false }) : origRefresh(sub, at, within)
  )) as typeof realPersonal.refresh;
  const [t1b, p1b] = await pipe();
  inner.runner.fork(serveTrusted(inner, NEW, ME, t1b));
  const res1b = await run(Effect.andThen(p1b.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential: g.credential("ws", NEW, "r9") }], kind: "app", label: "Pixel", sign_key: "ed25519:" + "11".repeat(32), log: nc.chain }), p1b.next()));
  assert.deepEqual(res1b.ok, { t: "no", error: "retry" }, "Success refresh with keptNone=false returns retry instead of showing code");
  realPersonal.refresh = origRefresh;

  // 3) Another device created s1's personal lock on the station: refresh discovers `outside`, returns `not_here`, no code.
  failPerson = false;
  const otherS1 = person("s1", 6299, key(6399).hex);
  remoteOwn = otherS1.chain as unknown as Entry[];
  const [t2, p2] = await pipe();
  inner.runner.fork(serveTrusted(inner, NEW, ME, t2));
  const res2 = await run(Effect.andThen(p2.send({ t: "hello", v: 1, workspaces: [{ ws: "ws", credential: g.credential("ws", NEW, "r9") }], kind: "app", label: "Pixel", sign_key: "ed25519:" + "11".repeat(32), log: nc.chain }), p2.next()));
  assert.deepEqual(res2.ok, { t: "no", error: "not_here" }, "discovered existing personal lock prevents showing bogus code");
});

test("ownLogsFor across two accounts on a fresh device creates both personal locks serially under one device key", async () => {
  const g = grant();
  const alice = person("r1", 6221, key(6321).hex, ALICE_SIGNS);
  const otherDev = key(6322).hex;
  let mine: Signer | null = null;
  const r = await rig((signer) => ((mine = signer), {
    ws: genesis("ws", signer, true, [{ key: A, name: "a" }], g.keys, otherDev),
    w2: genesis("w2", signer, true, [{ key: B, name: "b" }], g.keys, otherDev),
  }), undefined, [A], [A], undefined, [B]);
  const inner = r.core.inner;
  const signer = mine! as Signer;
  const headOf = (c: Entry[]): Head => ({ seq: c.length - 1, hash: entryHash(c[c.length - 1]!), genesis: entryHash(c[0]!) });
  const g1 = r.cloud.chains.get("ws")![0]!;
  const g2 = r.cloud.chains.get("w2")![0]!;
  const chain1: Entry[] = [g1, signer.sign(next("ws", headOf([g1]), 1001, "moved", { root: gOf(alice) }))];
  const chain2: Entry[] = [g2, signer.sign(next("w2", headOf([g2]), 1001, "moved", { root: gOf(alice) }))];
  let s1Own: Entry[] = [];
  let s2Own: Entry[] = [];
  const origCall = inner.stations.requests.call.bind(inner.stations.requests);
  inner.stations.requests.call = ((addr: { toString(): string }, method: string, path: string, body: unknown, ...rest: unknown[]) => {
    const [ws, id] = addr.toString().split("/");
    if ((id === A || id === B) && path.startsWith("/lock")) {
      const serves = { takes: ["person"], serves: ["person", "devices", "told", "forks", "bodies", "logs"] };
      const c = ws === "ws" ? chain1 : chain2;
      if (method === "GET" && (path === "/lock" || path.startsWith("/lock?after="))) return Effect.succeed({ head: headOf(c), entries: c, ...serves });
      if (method === "GET" && path === "/lock/logs") return Effect.succeed({ chains: [] });
      if (method === "GET" && path === "/lock/bodies") return Effect.succeed({ bodies: [], lacking: [] });
      if (method === "GET" && path === "/lock/devices") return Effect.succeed({ devices: [] });
      if (method === "GET" && path === "/lock/person") {
        const own = ws === "ws" ? s1Own : s2Own;
        return Effect.succeed({ chains: own.length === 0 ? [] : [{ genesis: entryHash(own[0]!), entries: own }] });
      }
      if (method === "POST" && path === "/lock/person") {
        const incoming = (body as { chain?: Entry[] }).chain ?? [];
        if (ws === "ws" && incoming.length > s1Own.length) s1Own = incoming;
        if (ws === "w2" && incoming.length > s2Own.length) s2Own = incoming;
        return Effect.succeed({ genesis: entryHash(incoming[0]!), length: incoming.length });
      }
    }
    return (origCall as (...x: unknown[]) => unknown)(addr, method, path, body, ...rest);
  }) as typeof inner.stations.requests.call;
  const run = async <X>(e: Effect.Effect<X, any>): Promise<{ ok?: X; error?: CoreError }> => {
    let out: { ok?: X; error?: CoreError } | null = null;
    inner.runner.fork(Effect.match(e, { onSuccess: (ok) => void (out = { ok }), onFailure: (error) => void (out = { error }) }));
    await r.host.time.passUntil(20_000, () => out !== null);
    assert.ok(out !== null, "no answer");
    await r.host.time.pass(100);
    return out;
  };
  await run(read(inner, "ws"));
  await run(read(inner, "w2"));
  assert.equal(held(inner, "ws")?.entries.at(-1)?.kind, "moved", "ws held moved chain");
  assert.equal(held(inner, "w2")?.entries.at(-1)?.kind, "moved", "w2 held moved chain");
  const w2Held = held(inner, "w2");
  const w2View = inner.data.shared({ topic: "workspace", workspace: "w2" });
  const origRecord = inner.data.record.bind(inner.data);
  inner.data.record = ((table: string, key: string) => (table === "lock" && key === "w2" ? w2Held : origRecord(table, key))) as typeof inner.data.record;
  const origShared = inner.data.shared.bind(inner.data);
  inner.data.shared = ((topic: { topic?: string; workspace?: string }) => (topic.topic === "workspace" && topic.workspace === "w2" ? w2View : origShared(topic as never))) as typeof inner.data.shared;
  const origOwner = inner.workspaces.owner.bind(inner.workspaces);
  inner.workspaces.owner = (ws: string) => (ws === "w2" ? "s2" : origOwner(ws));
  const origOwned = inner.workspaces.owned.bind(inner.workspaces);
  inner.workspaces.owned = () => origOwned().map(([ws, sub]) => [ws, ws === "w2" ? "s2" : sub] as const);
  const origList = inner.accounts.list.bind(inner.accounts);
  inner.accounts.list = () => {
    const all = origList();
    return [...all, { ...all.find((a) => a.sub === "s1")!, sub: "s2", email: "s2@x.com" }];
  };
  const origToken = inner.accounts.accessToken.bind(inner.accounts);
  inner.accounts.accessToken = (sub: string) => origToken(sub === "s2" ? "s1" : sub);
  const personal = inner.adb.personal();
  assert.equal(personal.keyId(), null, "fresh device starts with no personal signing key");
  const out = await run(ownLogsFor(inner, ["ws", "w2"]));
  assert.equal(out.error, undefined, out.error?.message);
  const res = out.ok!;
  assert.ok(res.logs !== null && Object.hasOwn(res.logs, "s1") && Object.hasOwn(res.logs, "s2"), `created logs for both accounts: ${JSON.stringify(res.logs ? Object.keys(res.logs) : null)}`);
  assert.equal(personal.standing("s1"), "member", "s1 is member on its own lock");
  assert.equal(personal.standing("s2"), "member", "s2 is member on its own lock");
  const k1 = (res.logs!.s1![0]?.body as { device?: { key?: string } } | undefined)?.device?.key;
  const k2 = (res.logs!.s2![0]?.body as { device?: { key?: string } } | undefined)?.device?.key;
  assert.ok(typeof k1 === "string" && k1 === k2 && k1 === personal.keyId(), "both accounts share the single created device key without racing #madeKey");
});

test("lock.pair delivers the last account's log to its approver when total multi-account logs exceed MAX_HELLO_BYTES", async () => {
  const w = await asking("on");
  const inner = w.inner;
  const wsHeld = held(inner, "ws");
  const wsView = inner.data.shared({ topic: "workspace", workspace: "ws" });
  const accounts = ["s1", "s2", "s3", "s4", "s5", "s6"] as const;
  const wsList = ["ws", "w2", "w3", "w4", "w5", "w6"] as const;
  const approvers = accounts.map((_, i) => key(6401 + i).hex);
  const logsBySub = new Map<string, Entry[]>();
  for (let i = 0; i < accounts.length; i++) {
    const sub = accounts[i]!;
    // ~10.5 KiB per account (< CARRY_BYTES 12 KiB), 6 accounts total ~63 KiB (> 56 KiB MAX_HELLO_BYTES and > 36 KiB).
    logsBySub.set(sub, [{ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: T, kind: "genesis", body: { sub, pad: String(i).repeat(10_200) }, sig: { key: key(6501 + i).id, alg: "Ed25519", sig: "00".repeat(64) } }] as unknown as Entry[]);
    hooks.lockRefused?.(inner, wsList[i]!, A, null, { left: { approvers: [approvers[i]!] } });
  }
  const origRecord = inner.data.record.bind(inner.data);
  inner.data.record = ((table: string, keyName: string) => (table === "lock" && (wsList as readonly string[]).includes(keyName) ? wsHeld : origRecord(table, keyName))) as typeof inner.data.record;
  const origShared = inner.data.shared.bind(inner.data);
  inner.data.shared = ((topic: { topic?: string; workspace?: string }) => (topic.topic === "workspace" && typeof topic.workspace === "string" && (wsList as readonly string[]).includes(topic.workspace) ? wsView : origShared(topic as never))) as typeof inner.data.shared;
  const ownerMap = new Map<string, string>(wsList.map((ws, i) => [ws, accounts[i]!]));
  inner.workspaces.owner = (ws: string) => ownerMap.get(ws) ?? null;
  inner.workspaces.owned = () => wsList.map((ws, i) => [ws, accounts[i]!] as [string, string]);
  const realPersonal = inner.adb.personal();
  const overPersonal: Record<string, unknown> = {
    standing: () => "member",
    refresh: () => Effect.succeed({ no: 1, heardNone: false, keptNone: false }),
    entries: (sub: string) => logsBySub.get(sub) ?? [],
    root: () => null,
    approvers: () => [],
  };
  const proxyPersonal = new Proxy(realPersonal, { get: (t, p) => (p in overPersonal ? overPersonal[p as string] : typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p]) });
  inner.adb.personal = () => proxyPersonal as never;
  inner.cloudSync.credential = (ws: string) => Effect.succeed({ credential: `cred-${ws}`, issued_at: 1000, expires_at: 4102444800, relay_url: "https://relay.example" });
  const received = new Map<string, any>();
  const prevOpen = dialer.open;
  dialer.open = (_inner, id) => Effect.flatMap(Effect.promise(() => pipe()), ([here, there]) => Effect.sync(() => {
    inner.runner.fork(Effect.gen(function* () {
      received.set(id, yield* there.next());
      yield* there.send({ t: "no", error: "not_here" });
    }));
    return here;
  }));
  try {
    const out = await w.run(Effect.tryPromise({ try: () => w.r.ask("lock.pair", { workspace: "ws" }), catch: (e) => e as CoreError }));
    assert.equal(out.error, undefined, out.error?.message);
    await w.r.host.time.passUntil(20_000, () => received.size === accounts.length);
    assert.equal(received.size, accounts.length, `dialled all ${accounts.length} approvers (got ${received.size})`);
    const lastApprover = approvers[accounts.length - 1]!;
    const lastHello = received.get(lastApprover);
    assert.ok(lastHello !== undefined, "6th account's approver received a hello");
    assert.ok(Buffer.byteLength(JSON.stringify(lastHello), "utf8") <= 56 * 1024, "wire hello fits within MAX_HELLO_BYTES");
    assert.deepEqual(lastHello.workspaces?.map((x: { ws: string }) => x.ws), ["w6"], "6th approver scoped to w6");
    assert.deepEqual(lastHello.log, logsBySub.get("s6"), "6th approver received s6's own log without premature dropping");

    // The same approver serves an ordinary workspace and a first admission under a different account.
    hooks.lockRefused?.(inner, "w6", A, null, { left: { first: true, apps: false, v: 2, approvers: [approvers[0]!] } });
    const fetched: string[] = [];
    inner.cloudSync.credential = (ws) => Effect.sync(() => {
      fetched.push(ws);
      return { credential: `cred-${ws}`, issued_at: 1000, expires_at: 4102444800, relay_url: "https://relay.example" };
    });
    received.clear();
    const first = await w.run(Effect.tryPromise({ try: () => w.r.ask("lock.pair", { workspace: "w6" }), catch: (e) => e as CoreError }));
    assert.equal(first.error, undefined, first.error?.message);
    await w.r.host.time.passUntil(20_000, () => received.size > 0);
    assert.deepEqual(fetched, ["w6"]);
    assert.deepEqual([...received.values()], [{ t: "hello", v: 1, workspaces: [], fallbackWorkspaces: [{ ws: "w6", sub: "s6" }], kind: "app", label: "", sign_key: null }]);

    // A fresh read finishes w6's first admission while the other five workspaces still wait.
    hooks.lockRefused?.(inner, "w6", A, null, { left: { first: true, apps: false, v: 2, approvers: [approvers[0]!] } });
    const cameOnline = inner.stations.cameOnline.bind(inner.stations);
    let refreshed = false;
    inner.stations.cameOnline = (address) => {
      if (address === `w6/${A}`) {
        refreshed = true;
        hooks.lockRefused?.(inner, "w6", A, null, {});
      } else cameOnline(address);
    };
    fetched.length = 0;
    received.clear();
    const finished = await w.run(Effect.tryPromise({ try: () => w.r.ask("lock.pair", { workspace: "w6" }), catch: (e) => e as CoreError }));
    assert.equal(finished.error, undefined, finished.error?.message);
    assert.equal(refreshed, true);
    assert.deepEqual(fetched, []);
    assert.equal(received.size, 0);

    // Clearing w6's first admission during lock.pair's pre-begin read also keeps the first-only scope.
    inner.stations.cameOnline = cameOnline;
    hooks.lockRefused?.(inner, "w6", A, null, { left: { first: true, apps: false, v: 2, approvers: [approvers[0]!] } });
    const prevStanding = overPersonal.standing;
    const prevRefresh = overPersonal.refresh;
    let clearedBeforeBegin = false;
    overPersonal.standing = () => "none";
    overPersonal.refresh = (sub: string) => Effect.sync(() => {
      if (sub === "s6") {
        clearedBeforeBegin = true;
        hooks.lockRefused?.(inner, "w6", A, null, {});
      }
      return { no: 1, heardNone: false, keptNone: false };
    });
    try {
      fetched.length = 0;
      received.clear();
      const cleared = await w.run(Effect.tryPromise({ try: () => w.r.ask("lock.pair", { workspace: "w6" }), catch: (e) => e as CoreError }));
      assert.equal(cleared.error, undefined, cleared.error?.message);
      assert.equal(clearedBeforeBegin, true);
      assert.deepEqual(fetched, []);
      assert.equal(received.size, 0);
    } finally {
      overPersonal.standing = prevStanding;
      overPersonal.refresh = prevRefresh;
    }

  } finally {
    dialer.open = prevOpen;
  }
});

test("lock.switchToMonoid switches a moved workspace's safe-mode origin to monoid, clears legacyOrigin, is idempotent, and rejects non-root/off workspaces", async () => {
  // 1. Root owner on a moved workspace with legacy still.fail origin sees legacyOrigin and can switch to monoid.
  const w = await setUp({ origins: ["https://app.still.fail"], rp_id: "app.still.fail" });
  const beforeView = lockView(w.inner, "ws");
  assert.equal(beforeView.legacyOrigin, "https://app.still.fail");
  assert.deepEqual(inForceOf(w.inner, "ws").settings?.origins, ["https://app.still.fail"]);

  const switched = await w.ask("lock.switchToMonoid", { workspace: "ws" });
  assert.equal(switched.error, undefined, switched.error?.message);
  await w.run(read(w.inner, "ws"));
  const forceAfter = inForceOf(w.inner, "ws");
  assert.equal(forceAfter.said, "on");
  assert.deepEqual(forceAfter.settings?.origins, ["https://app.monoid.build"]);
  assert.equal(forceAfter.settings?.rp_id, "app.monoid.build");
  assert.equal(lockView(w.inner, "ws").legacyOrigin, undefined);

  // 2. Idempotent repeat does not sign a duplicate statement or prompt again.
  const askedBefore = w.asked();
  const ownBefore = w.own().length;
  const repeat = await w.ask("lock.switchToMonoid", { workspace: "ws" });
  assert.equal(repeat.error, undefined, repeat.error?.message);
  assert.equal(w.asked(), askedBefore);
  assert.equal(w.own().length, ownBefore);

  // 3. Turning safe mode off refuses switchToMonoid (never silently re-enables).
  const disabled = await w.ask("lock.disable", { workspace: "ws" });
  assert.equal(disabled.error, undefined, disabled.error?.message);
  await w.run(read(w.inner, "ws"));
  assert.equal(inForceOf(w.inner, "ws").said, "off");
  const whileOff = await w.ask("lock.switchToMonoid", { workspace: "ws" });
  assert.equal(whileOff.error?.code, "forbidden");

  // 4. Non-root owner does not see legacyOrigin and cannot call lock.switchToMonoid.
  const other = await setUp({ root: "alice", mine: "owner", origins: ["https://app.still.fail"], rp_id: "app.still.fail" });
  assert.equal(lockView(other.inner, "ws").legacyOrigin, undefined);
  const denied = await other.ask("lock.switchToMonoid", { workspace: "ws" });
  assert.equal(denied.error?.code, "lock_root_only");

  // 5. Custom non-legacy origins are preserved alongside app.monoid.build (which moves first).
  const custom = await setUp({ origins: ["https://custom.example", "https://app.still.fail"], rp_id: "app.still.fail" });
  assert.equal(lockView(custom.inner, "ws").legacyOrigin, "https://app.still.fail");
  const swCustom = await custom.ask("lock.switchToMonoid", { workspace: "ws" });
  assert.equal(swCustom.error, undefined, swCustom.error?.message);
  await custom.run(read(custom.inner, "ws"));
  assert.deepEqual(inForceOf(custom.inner, "ws").settings?.origins, ["https://app.monoid.build", "https://custom.example"]);
  assert.equal(lockView(custom.inner, "ws").legacyOrigin, undefined);
});

test("carried unbound member first-device admission: enforces roster email match, hides spoofed cloud name, refuses members with apps or mid-flight bindings", async () => {
  const s2View = [...VIEW, { sub: "s2", email: "b@x.com", role: "member" }];

  // 1) Carried unbound member WITH an existing app device on the roster is refused (their own app must approve).
  const withApp = await setUp({ view: s2View, keepCarriedS2: true, carriedS2App: true });
  const beforeApp = withApp.asked();
  assert.deepEqual((await withApp.helloApp("s2", NEW, newcomer("s2", 6201).chain, [], { email: "b@x.com" })).answer, { t: "no", error: "not_here" });
  assert.equal(withApp.asked(), beforeApp);
  assert.deepEqual(withApp.stated(), []);

  // 2) Carried unbound member with 0 apps, but credential email disagrees with signed roster email (`b@x.com`): refused.
  const mismatch = await setUp({ view: s2View, keepCarriedS2: true });
  const beforeMismatch = mismatch.asked();
  assert.deepEqual((await mismatch.helloApp("s2", NEW, newcomer("s2", 6202).chain, [], { email: "spoofed@x.com", name: "Attacker" })).answer, { t: "no", error: "not_here" });
  assert.equal(mismatch.asked(), beforeMismatch);
  assert.deepEqual(mismatch.stated(), []);

  // 3) Matching email (case-insensitive) with spoofed cloud name: shows roster email alone (`name: ""`) and writes roster email.
  const ok = await setUp({ view: s2View, keepCarriedS2: true });
  const logOk = newcomer("s2", 6203);
  const rOk = await ok.helloApp("s2", NEW, logOk.chain, [], { email: "B@X.COM", name: "Spoofed Name" });
  assert.deepEqual(rOk.answer, { t: "code", workspaces: ["ws"], v: 2 });
  const shownPrompt = ((await ok.prompts()).pairing as { device: string; name: string; email: string }[]).find((p) => p.device === NEW)!;
  assert.equal(shownPrompt.email, "b@x.com", "prompt shows roster email");
  assert.equal(shownPrompt.name, "", "prompt hides untrusted cloud name for carried roster entry");
  const doneOk = await ok.proveApp(rOk.phone, NEW);
  assert.equal(doneOk.error, undefined, doneOk.error?.message);
  assert.deepEqual(ok.stated(), ["member.remove s2", `member s2 member ${gOf(logOk).slice(0, 6)}`]);
  assert.equal(inForceOf(ok.inner, "ws").f.members.get("s2")?.email, "b@x.com", "roster email written");
  assert.equal(inForceOf(ok.inner, "ws").f.persons.get("s2"), gOf(logOk));

  // 4) Mid-flight binding counter-case: s2 is bound by bob after code is shown but before code is confirmed -> refused before signing.
  const race = await setUp({ view: s2View, keepCarriedS2: true });
  const logRace = newcomer("s2", 6204);
  const rRace = await race.helloApp("s2", NEW, logRace.chain, [], { email: "b@x.com" });
  assert.deepEqual(rRace.answer, { t: "code", workspaces: ["ws"], v: 2 });
  const otherLock = newcomer("s2", 6205, key(6206).hex);
  race.st.bodies.push(say(race.bob, "member.remove", { sub: "s2", cancels: [] }));
  race.st.bodies.push(say(race.bob, "member", { sub: "s2", email: "b@x.com", lock: gOf(otherLock), role: "member" }));
  race.st.logs.push(otherLock);
  await race.run(read(race.inner, "ws"));
  assert.equal(inForceOf(race.inner, "ws").f.persons.get("s2"), gOf(otherLock), "bob's binding in force on approver");
  const beforeRaceSign = race.asked();
  const proved = await race.proveApp(rRace.phone, NEW);
  assert.equal(proved.error?.code, "pair_unsigned", "refused to sign replacement (nothing signed)");
  assert.ok(proved.error?.message.includes("b@x.com"), `interpolated conflict message: ${proved.error?.message}`);
  assert.ok(!proved.error?.message.includes("{what}"), `no raw placeholder: ${proved.error?.message}`);
  assert.equal(race.asked(), beforeRaceSign, "did not even prompt biometrics after guard failed");
  assert.deepEqual(race.stated(), [], "nothing signed");
  assert.equal(inForceOf(race.inner, "ws").f.persons.get("s2"), gOf(otherLock), "existing binding preserved");

  // 5) Concurrent first-approval counter-case: the first approval commits through the cloud's CAS and pins at once,
  // even while the station is silent (its fast-path forward never answers). A second concurrent request for another
  // root MUST then be refused by the guard on `after` (never removing the first admission, never prompting), and a
  // third arriving afterwards receives no code.
  const pend = await setUp({ view: s2View, keepCarriedS2: true });
  const devA = key(6210).hex;
  const devB = key(6211).hex;
  const devC = key(6212).hex;
  const logA = newcomer("s2", 6213, devA);
  const logB = newcomer("s2", 6214, devB);
  const logC = newcomer("s2", 6215, devC);
  const rA = await pend.helloApp("s2", devA, logA.chain, [], { email: "b@x.com" });
  const rB = await pend.helloApp("s2", devB, logB.chain, [], { email: "b@x.com" });
  assert.deepEqual(rA.answer, { t: "code", workspaces: ["ws"], v: 2 });
  assert.deepEqual(rB.answer, { t: "code", workspaces: ["ws"], v: 2 });
  pend.st.silent = true;
  const doneA = await pend.proveApp(rA.phone, devA);
  assert.equal(doneA.error, undefined, doneA.error?.message);
  assert.equal(inForceOf(pend.inner, "ws").f.persons.has("s2"), true, "the first approval is in force once the cloud's CAS takes it");
  const entriesBefore = pend.inner.adb.personal().entries("s1").length;
  const askedBeforeB = pend.asked();
  // Confirming B (which already had a code) MUST fail on `after` without prompting biometrics or signing member.remove.
  const doneB = await pend.proveApp(rB.phone, devB);
  assert.equal(doneB.error?.code, "pair_unsigned", "second request refused once the first approval is in force");
  assert.ok(doneB.error?.message.includes("b@x.com"), `conflict message names member: ${doneB.error?.message}`);
  assert.equal(pend.asked(), askedBeforeB, "no biometrics prompt for second request");
  assert.equal(pend.inner.adb.personal().entries("s1").length, entriesBefore, "nothing more signed (first admission not removed)");
  // A third request arriving afterwards gets no code at all.
  assert.deepEqual((await pend.helloApp("s2", devC, logC.chain, [], { email: "b@x.com" })).answer, { t: "no", error: "not_here" });

  // 6) Minimal fallbackWorkspaces hello (`{ws, sub}`, NO JWT in hello) on serveTrusted: advertises admitCheck: true,
  // verifies signed cloud credential + email match + log in confirm.later after PAKE, denies missing/mismatched JWT
  // before biometrics, and refuses already-bound r3 with admitCheck: true.
  const fb = await setUp({ view: VIEW, keepCarriedS2: true });
  let reads = 0;
  fb.inner.cloudSync.readWorkspaceNow = (ws) => Effect.sync(() => {
    reads++;
    const topic = { topic: "workspace" as const, workspace: ws };
    fb.inner.data.set(topic, { ...fb.inner.data.shared(topic) as Record<string, unknown>, members: s2View });
    return true;
  });
  const logFb = newcomer("s2", 6220);
  // Missing JWT in confirm.later -> denied without biometrics.
  const rNoCred = await fb.helloFallbackApp("s2", NEW);
  assert.deepEqual(rNoCred.answer, { t: "code", workspaces: ["ws"], admitCheck: true, v: 2 });
  assert.equal(reads, 1, "read the missing member for this workspace before showing the code");
  const askedBeforeNoCred = fb.asked();
  const deniedNoCred = await fb.proveApp(rNoCred.phone, NEW, { label: "Phone", sign_key: "ed25519:" + "11".repeat(32), log: logFb.chain });
  assert.equal(deniedNoCred.error?.code, "pair_denied", "missing credential in confirm.later denied");
  assert.equal(fb.asked(), askedBeforeNoCred, "no biometrics when credential missing");
  // Mismatched-email JWT in confirm.later -> denied without biometrics.
  const rBadEmail = await fb.helloFallbackApp("s2", NEW);
  assert.deepEqual(rBadEmail.answer, { t: "code", workspaces: ["ws"], admitCheck: true, v: 2 });
  const deniedBadEmail = await fb.proveApp(rBadEmail.phone, NEW, {
    label: "Phone",
    sign_key: "ed25519:" + "11".repeat(32),
    credentials: { ws: fb.g.credential("ws", NEW, "s2", 4102444800, "member", { email: "spoofed@x.com" }) },
    log: logFb.chain,
  });
  assert.equal(deniedBadEmail.error?.code, "pair_denied", "mismatched email credential in confirm.later denied");
  assert.equal(fb.asked(), askedBeforeNoCred, "no biometrics when credential email disagrees with roster");
  // Matching JWT + valid log in confirm.later -> succeeds and writes roster email.
  const rFb = await fb.helloFallbackApp("s2", NEW);
  assert.deepEqual(rFb.answer, { t: "code", workspaces: ["ws"], admitCheck: true, v: 2 });
  const fbPrompt = ((await fb.prompts()).pairing as { device: string; name: string; email: string }[]).find((p) => p.device === NEW)!;
  assert.equal(fbPrompt.email, "b@x.com");
  assert.equal(fbPrompt.name, "");
  const doneFb = await fb.proveApp(rFb.phone, NEW, {
    label: "Phone",
    sign_key: "ed25519:" + "11".repeat(32),
    credentials: { ws: fb.g.credential("ws", NEW, "s2", 4102444800, "member", { email: "B@X.COM", name: "Spoofed" }) },
    log: logFb.chain,
  });
  assert.equal(doneFb.error, undefined, doneFb.error?.message);
  assert.equal(inForceOf(fb.inner, "ws").f.persons.get("s2"), gOf(logFb), "bound via minimal fallback + confirm.later");
  assert.equal(inForceOf(fb.inner, "ws").f.members.get("s2")?.email, "b@x.com");
  // Already-bound r3 via minimal fallback hello is refused with admitCheck: true.
  assert.deepEqual((await fb.helloFallbackApp("r3", key(6221).hex)).answer, { t: "no", error: "not_here", admitCheck: true });
});

test("lock.pair on a moved first-admission workspace asks only that member's own trusted app when standing is outside", async () => {
  const w = await asking("on");
  const inner = w.inner;
  const wsHeld = held(inner, "ws");
  const wsView = inner.data.shared({ topic: "workspace", workspace: "ws" });
  const ownerApp = key(6601).hex;
  const ownApp = key(6602).hex;
  const s2OwnApp = key(6603).hex;
  const bApprover = key(6604).hex;
  const accounts = ["s1", "s2"] as const;
  const wsList = ["ws", "w2", "w3"] as const;
  const ownerMap = new Map<string, string>([["ws", "s1"], ["w2", "s2"], ["w3", "s1"]]);

  const origRecord = inner.data.record.bind(inner.data);
  inner.data.record = ((table: string, keyName: string) => (table === "lock" && (wsList as readonly string[]).includes(keyName) ? wsHeld : origRecord(table, keyName))) as typeof inner.data.record;
  const origShared = inner.data.shared.bind(inner.data);
  inner.data.shared = ((topic: { topic?: string; workspace?: string }) => (topic.topic === "workspace" && typeof topic.workspace === "string" && (wsList as readonly string[]).includes(topic.workspace) ? wsView : origShared(topic as never))) as typeof inner.data.shared;
  inner.workspaces.owner = (ws: string) => ownerMap.get(ws) ?? null;
  inner.workspaces.owned = () => wsList.map((ws) => [ws, ownerMap.get(ws)!] as [string, string]);
  inner.accounts.list = () => accounts.map((sub) => ({ sub, email: `${sub}@x.com` })) as never;

  hooks.lockRefused?.(inner, "ws", A, null, { left: { first: true, apps: false, v: 2, approvers: [ownerApp] } });
  hooks.lockRefused?.(inner, "w2", B, null, { left: { approvers: [s2OwnApp] } });
  hooks.lockRefused?.(inner, "w3", B, null, { left: { approvers: [bApprover] } });

  const realPersonal = inner.adb.personal();
  const overPersonal: Record<string, unknown> = {
    standing: (sub: string) => (sub === "s1" || sub === "s2" ? "outside" : "none"),
    outside: (subs: string[]) => subs.filter((s) => s === "s1" || s === "s2"),
    refresh: () => Effect.succeed({ no: 1, heardNone: false, keptNone: false }),
    entries: () => [],
    root: () => null,
    approvers: (sub: string) => (sub === "s1"
      ? [{ id: ownApp, key: key(6612).id, label: "s1's trusted phone" }]
      : sub === "s2"
        ? [{ id: s2OwnApp, key: key(6613).id, label: "s2's trusted phone" }]
        : []),
    approversUnverified: () => false,
    elsewhereDevices: () => [],
  };
  const proxyPersonal = new Proxy(realPersonal, { get: (t, p) => (p in overPersonal ? overPersonal[p as string] : typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p]) });
  inner.adb.personal = () => proxyPersonal as never;

  const fetched: string[] = [];
  inner.cloudSync.credential = (ws: string) => Effect.sync(() => {
    fetched.push(ws);
    return { credential: `cred-${ws}`, issued_at: 1000, expires_at: 4102444800, relay_url: "https://relay.example" };
  });

  const received = new Map<string, any>();
  const dialStates: string[] = [];
  const prevOpen = dialer.open;
  dialer.open = (_inner, id) => Effect.flatMap(Effect.promise(() => pipe()), ([here, there]) => Effect.sync(() => {
    inner.runner.fork(Effect.gen(function* () {
      received.set(id, yield* there.next());
      dialStates.push(String((lockView(inner, "ws") as { me?: { pair?: { state?: string } } }).me?.pair?.state ?? ""));
      yield* there.send({ t: "no", error: "not_here" });
    }));
    return here;
  }));
  try {
    const out = await w.run(Effect.tryPromise({ try: () => w.r.ask("lock.pair", { workspace: "ws" }), catch: (e) => e as CoreError }));
    assert.equal(out.error, undefined, out.error?.message);
    assert.deepEqual(dialStates.length > 0 ? dialStates : [String((lockView(inner, "ws") as { me?: { pair?: { state?: string } } }).me?.pair?.state ?? "")], ["finding"]);
    await w.r.host.time.passUntil(20_000, () => received.size > 0);
    assert.deepEqual([...received.keys()], [ownApp], "dials only s1's own trusted app");
    assert.deepEqual(fetched, [], "does not fetch workspace credentials before joining own lock");
    const sentHello = received.get(ownApp) as { workspaces?: unknown[]; personal?: { subs?: string[] } };
    assert.deepEqual(sentHello.workspaces, [], "own-lock hello targets no workspace chain");
    assert.deepEqual(sentHello.personal?.subs, ["s1"], "asks only for s1 (not s2)");
    const pairView = (lockView(inner, "ws") as { me?: { pair?: { state?: string; approvers?: { id: string }[] } } }).me?.pair;
    assert.ok(pairView !== null && pairView !== undefined, "ws lockView reflects active own-lock pairing try");
    assert.ok(pairView.state === "finding" || pairView.state === "code" || pairView.state === "none");
    assert.deepEqual(pairView.approvers?.map((a) => a.id), [ownApp]);
  } finally {
    dialer.open = prevOpen;
  }
});

test("monoidHint and mixedBrands follow Scheme A (still.fail-only migration hint on migrated workspace/station or mixed devices; mixedBrands on both brands)", async () => {
  // 1. deviceBrand classifies brands across locales and keeps legacy "still.fail mbui" as still.fail even on monoid.
  brand.setCloud("https://app.monoid.build");
  try {
    assert.equal(prefs.deviceBrand("monoid 桌面版 · Lin Mac"), "monoid");
    assert.equal(prefs.deviceBrand("monoid.zone Android · Pixel"), "monoid");
    assert.equal(prefs.deviceBrand("monoid Web · Chrome · macOS"), "monoid");
    assert.equal(prefs.deviceBrand("still.fail 桌面版 · Lin Mac"), "still.fail");
    assert.equal(prefs.deviceBrand("youdid.wtf Desktop · Lin Mac"), "still.fail");
    assert.equal(prefs.deviceBrand("still.fail mbui 桌面版 · Lin Mac"), "still.fail");
    assert.equal(prefs.deviceBrand("Custom App 桌面版 · Mac"), null);
    assert.equal(prefs.deviceBrand("My Laptop"), null);
  } finally {
    brand.setCloud("https://app.still.fail");
  }

  // 2. Pure still.fail workspace (legacy origin, no monoid station/device) emits neither monoidHint nor mixedBrands.
  const w = await setUp({ origins: ["https://app.still.fail"], rp_id: "app.still.fail" });
  const pure = lockView(w.inner, "ws");
  assert.equal(pure.monoidHint, undefined);
  assert.equal(pure.mixedBrands, undefined);

  // 3. Switching workspace safe mode to monoid triggers monoidHint="workspace" on still.fail, absent on monoid.
  const sw = await w.ask("lock.switchToMonoid", { workspace: "ws" });
  assert.equal(sw.error, undefined, sw.error?.message);
  await w.run(read(w.inner, "ws"));
  assert.equal(lockView(w.inner, "ws").monoidHint, "workspace");
  brand.setCloud("https://app.monoid.build");
  try {
    assert.equal(lockView(w.inner, "ws").monoidHint, undefined);
  } finally {
    brand.setCloud("https://app.still.fail");
  }

  // 4. Safe mode off: station connected to app.monoid.build triggers monoidHint="workspace"; removed station does not.
  const off = await w.ask("lock.disable", { workspace: "ws" });
  assert.equal(off.error, undefined, off.error?.message);
  await w.run(read(w.inner, "ws"));
  assert.equal(lockView(w.inner, "ws").monoidHint, undefined);
  w.inner.data.set({ topic: "overview", station: `ws/${A}` }, { mesh: { origin: "https://app.monoid.build", state: "connected" } });
  assert.equal(lockView(w.inner, "ws").monoidHint, "workspace");
  w.inner.data.set({ topic: "overview", station: `ws/${A}` }, { mesh: { origin: "https://app.monoid.build", state: "removed" } });
  assert.equal(lockView(w.inner, "ws").monoidHint, undefined);
  w.inner.data.set({ topic: "overview", station: `ws/${A}` }, { mesh: { origin: "https://app.still.fail", state: "connected" } });
  assert.equal(lockView(w.inner, "ws").monoidHint, undefined);

  // 5. Adding a monoid device on the viewer's personal lock triggers monoidHint="mixed" even with safe mode off,
  //    and triggers both monoidHint="mixed" (still.fail only) and mixedBrands=true (both brands) when safe mode is on.
  const monoidDevId = key(6701).hex;
  const monoidDevKey = key(6702).id;
  const addedDev = await w.run(w.inner.adb.personal().addDevice("s1", { key: monoidDevKey, id: monoidDevId, label: "monoid 桌面版 · Lin Mac" }, "test", null));
  assert.equal(addedDev.error, undefined, addedDev.error?.message);
  assert.equal(lockView(w.inner, "ws").monoidHint, "mixed", "personal-lock monoid device triggers mixed even when safe mode is off");

  // Also add an explicitly branded still.fail device (in real life every app registers its brand in its label)
  // so that switching brand.setCloud to monoid still sees both a still.fail and a monoid device.
  const sfDevId = key(6703).hex;
  const sfDevKey = key(6704).id;
  const addedSf = await w.run(w.inner.adb.personal().addDevice("s1", { key: sfDevKey, id: sfDevId, label: "still.fail 桌面版 · Old Mac" }, "test", null));
  assert.equal(addedSf.error, undefined, addedSf.error?.message);

  // Re-open safe mode so both devices appear in members[you].
  const reopened = await w.ask("lock.open", { workspace: "ws" });
  assert.equal(reopened.error, undefined, reopened.error?.message);
  await w.run(read(w.inner, "ws"));
  const mixedStillFail = lockView(w.inner, "ws");
  assert.equal(mixedStillFail.monoidHint, "mixed");
  assert.equal(mixedStillFail.mixedBrands, true);

  brand.setCloud("https://app.monoid.build");
  try {
    const mixedMonoid = lockView(w.inner, "ws");
    assert.equal(mixedMonoid.monoidHint, undefined, "monoid client never shows list-top migration hint");
    assert.equal(mixedMonoid.mixedBrands, true, "monoid client still shows mixed-brands reminder in Security");
  } finally {
    brand.setCloud("https://app.still.fail");
  }

  // 6. monoidHintDismissed pref round-trips cleanly.
  prefs.set(w.inner.data, { monoidHintDismissed: true }, false, 1000);
  prefs.set(w.inner.data, { monoidMixedDismissed: true }, false, 1001);
  const shownPrefs = prefs.shown(w.inner.data.shared({ topic: "prefs" })) as { monoidHintDismissed?: boolean; monoidMixedDismissed?: boolean };
  assert.equal(shownPrefs.monoidHintDismissed, true);
  assert.equal(shownPrefs.monoidMixedDismissed, true);
});

test("a web page refused where the chain moved nowhere and binds its person: the person's own log the refusal brings is kept, and says the page in and out at once", async () => {
  const w = await setUp({ w2: "chain", own: "other" });
  const bound = await w.run(new Lock(w.inner, "w2", "s1", null).append("person", { sub: "s1", person: gOf(w.me) }));
  assert.equal(bound.error, undefined, bound.error?.message);
  (w.inner.host as { appKeys?: boolean }).appKeys = false;
  const at = Math.floor(w.r.host.nowMs() / 1000);
  const add = (kind: string, body: unknown) => {
    const last = w.me.chain[w.me.chain.length - 1]!;
    w.me.chain.push(signed({ v: 1, ws: "person:s1", seq: w.me.chain.length, prev: stationHash(last), at, kind, body } as Omit<StationEntry, "sig">, w.me.k));
  };
  add("web", { id: WEB, label: "Chrome", exp: at + 86400 });
  hooks.lockRefused!(w.inner, "w2", "st", null, { person: [{ genesis: gOf(w.me), entries: [...w.me.chain] }] });
  assert.equal(inForceOf(w.inner, "w2").f.devices.get(WEB)?.kind, "web", "its person's log kept: the page is in by it");
  add("web.remove", { id: WEB });
  hooks.lockRefused!(w.inner, "w2", "st", null, { person: [{ genesis: gOf(w.me), entries: [...w.me.chain] }] });
  assert.equal(inForceOf(w.inner, "w2").f.devices.has(WEB), false, "taken off there: out at once, nothing stale shown");
});

test("a personal pin settles a bound web request on disk without another read of lockPrompts", async () => {
  const w = await setUp({ w2: "chain" });
  await boundW2(w);
  const row = { id: "page", account: "s1", device: WEB, name: "", email: "", kind: "web", label: "Chrome", build: "", signKey: null, places: [{ ws: "w2", sub: "s1", account: "s1" }], created_at: 1, expiresAt: w.r.host.nowMs() + 86400000 };
  w.inner.data.put(PAIR_PENDING_TABLE, "s1", { v: 1, items: [row] });
  await w.run(w.inner.data.writtenDurableForAccount("s1"));
  assert.equal(pairs.pending(w.inner).length, 1);
  const result = await w.run(w.inner.adb.personal().web("s1", "web", { id: WEB, label: "Chrome", exp: Math.floor(w.r.host.nowMs() / 1000) + 86400 }, "approve"));
  assert.equal(result.error, undefined);
  await w.run(w.inner.data.writtenDurableForAccount("s1"));
  assert.equal(w.inner.data.record(PAIR_PENDING_TABLE, "s1"), undefined);
  assert.deepEqual(w.inner.data.db("s1")!.sql.all("SELECT json FROM account_doc WHERE name = 'pair-pending-joins'"), []);
  assert.deepEqual((await w.prompts()).pendingApprovals, []);
});

test("a saved admission cannot grant a role withdrawn or lowered in the meantime", async () => {
  for (const members of [VIEW, [...VIEW, { sub: "r9", email: "r9@x.com", role: "member" }]]) {
    const w = await setUp({ view: members });
    const admit = { lock: gOf(newcomer()), role: "admin", email: "r9@x.com", again: false };
    const item = { id: "admit", account: "s1", device: NEW, name: "", email: admit.email, kind: "app", label: "Pixel", build: "", signKey: null, places: [{ ws: "ws", sub: "r9", account: "s1", moved: true, joins: true, admit }], created_at: 1, expiresAt: w.r.host.nowMs() + 86400000 };
    w.inner.data.put(PAIR_PENDING_TABLE, "s1", { v: 1, items: [item] });
    const result = await w.run(pairs.approvePending(w.inner, item.id));
    assert.equal(result.error?.code, "lock_changed", JSON.stringify(result));
    assert.deepEqual(w.stated(), []);
  }
});

test("a moved device only settles the saved admission for its member and personal root", async () => {
  const w = await setUp({});
  const item = (id: string, sub: string, lock: string) => ({
    id, account: "s1", device: key(6102).hex, name: "", email: "b@x.com", kind: "app", label: "", build: "", signKey: null,
    places: [{ ws: "ws", sub, account: "s1", moved: true, joins: true, admit: { lock, role: "admin", email: "b@x.com", again: false } }],
    created_at: 1, expiresAt: w.r.host.nowMs() + 86400000,
  });
  w.inner.data.put(PAIR_PENDING_TABLE, "s1", { v: 1, items: [item("done", "r2", gOf(w.bob)), item("member", "r3", gOf(w.xena)), item("root", "r2", gOf(w.xena))] });
  assert.deepEqual(pairs.pending(w.inner).map((row) => row.id), ["member", "root"]);
});
