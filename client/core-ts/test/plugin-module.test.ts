// An installed plugin's module kept on this device for the app (`plugin.module`, src/views/plugin-module.ts) against a
// station made up here and the device's kept files (drive-kept.ts over a FakeHost's database and storage): read a
// piece at a time and kept as the account's of its workspace, answered from what is kept with nothing asked again,
// read again once what is kept is found changed, never kept where the station sent anything but the module the
// registry names, refused where the registry held here does not let it run, and let go with the account, the workspace
// and the last registry naming it. The Pion core's `cc_plugin_module_test.pion` holds it to the same.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Deferred, Effect } from "effect";
import type { Inner } from "../src/core.ts";
import { callAuthTarget } from "../src/core.ts";
import { parseCall } from "../src/core/calls.ts";
import { DriveKept, pluginKeptId } from "../src/drive-kept.ts";
import { CoreError } from "../src/error.ts";
import { holdLanguage } from "../src/i18n.ts";
import { MAX_CHUNK, pieceLength } from "../src/plugin-asks.ts";
import { parsePlugin } from "../src/plugin-parse.ts";
import { type PluginRegistry, registryHeadPayload, signedHead } from "../src/plugin-registry.ts";
import { type PluginsRead, readOf } from "../src/plugins-view.ts";
import { Beside } from "../src/protocol.ts";
import { FakeHost } from "../src/testing.ts";
import { hex, sha256 } from "../src/util.ts";
import { forgetAccount, forgetWorkspace, modulesOf, pruneWorkspace } from "../src/views/plugin-module.ts";
import { type PluginsEnv, runPlugin } from "../src/views/plugins.ts";
import { answers, call, subscribe } from "./helpers.ts";
import { SUB, WS, answerOf, entryOf, registryOf } from "./plugins-fixture.ts";
import { Raw, started, stationReplies, status } from "./station-fixture.ts";

holdLanguage();

const SEED = new Uint8Array(32).fill(7);
const KEY = `ed25519:${hex(ed25519.getPublicKey(SEED))}`;
const owned = (reg: PluginRegistry): PluginRegistry => signedHead(reg, KEY, SUB, hex(ed25519.sign(registryHeadPayload(reg), SEED)));

const PLUGIN = "dev.example.view";
const OTHER_WS = "ws-other";

/// A module of three pieces and a bit, `salt` making another.
const moduleOf = (salt = 0, size = 2 * MAX_CHUNK + 1000) => Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7 + salt) & 255);

/// The registry of workspace `ws` with `PLUGIN` installed as `wasm` (its hash and size), as `o` says.
function registryWith(wasm: Uint8Array, ws = WS, o: { enabled?: boolean; sha?: string } = {}): PluginRegistry {
  return registryOf([{ ...entryOf(1, { id: PLUGIN, enabled: o.enabled }), wasm_sha256: o.sha ?? hex(sha256(wasm)), wasm_size: wasm.length }], 3, ws);
}

type Station = {
  reg: PluginRegistry;
  /// What it serves under the module's hash.
  wasm: Uint8Array;
  states?: Record<string, [string, string]>;
  /// What it does wrong: a byte flipped, a piece longer than a piece, the size it says.
  flip?: number;
  pad?: number;
  total?: number;
  asked: string[];
};

const stationOf = (reg: PluginRegistry, wasm: Uint8Array): Station => ({ reg, wasm, asked: [] });
const pieces = (st: Station) => st.asked.filter((a) => a.startsWith("GET /plugins/module?")).length;

/// What the kept files' forks were given (`Inner.runner.fork`), all done once `flushed`.
const forked: Promise<unknown>[] = [];
const flushed = () => Promise.all(forked.splice(0));

/// An env over `st`, its kept files those of `host` (a FakeHost: its storage the files, `/kept/<key>` each).
function envOf(st: Station, host: FakeHost, o: { locked?: boolean; ws?: string; sub?: string; most?: number } = {}) {
  let gen = 1;
  let sub: string | null = o.sub ?? SUB;
  const held = new Map<string, PluginsRead>();
  const kept = o.most === undefined ? new DriveKept(host) : new DriveKept(host, { file: 0, played: 0, chat: 0, sent: 0, outbox: 0, plugin: o.most });
  const inner = { driveKept: kept, host, runner: { fork: (e: Effect.Effect<unknown>) => void forked.push(Effect.runPromise(e)) } } as unknown as Inner;
  const env: PluginsEnv = {
    sub: () => sub,
    gen: () => gen,
    head: () => (o.locked ? "h1" : null),
    viewer: () => ({ locked: o.locked ?? false, canSign: false, canWrite: false, manages: false }),
    owner: () => null,
    owners: () => [{ key_id: KEY, sub: SUB }],
    call: (_at, method, path, _body, guard) =>
      Effect.suspend(() => {
        if (!guard()) return Effect.fail(new CoreError("auth_stale", "guarded"));
        st.asked.push(`${method} ${path}`);
        if (method === "GET" && path === "/plugins") return Effect.succeed(answerOf(st.reg, { states: st.states }));
        return Effect.fail(new CoreError("http_404", "no route", 404));
      }),
    bytes: (_at, path, guard, most) =>
      Effect.suspend((): Effect.Effect<{ total: number | null; body: Uint8Array }, CoreError> => {
        if (!guard()) return Effect.fail(new CoreError("auth_stale", "guarded"));
        st.asked.push(`GET ${path}`);
        const m = /^\/plugins\/module\?sha256=([0-9a-f]{64})&offset=(\d+)$/.exec(path);
        if (m === null) return Effect.fail(new CoreError("http_404", "no route", 404));
        const offset = Number(m[2]);
        let piece = st.wasm.slice(offset, offset + pieceLength(st.wasm.length, offset));
        if (st.flip !== undefined && st.flip >= offset && st.flip < offset + piece.length) piece[st.flip - offset] ^= 1;
        if (st.pad !== undefined) piece = Uint8Array.from([...piece, ...new Uint8Array(st.pad)]);
        if (piece.length > most) return Effect.fail(new CoreError("too_large", "too large"));
        return Effect.succeed({ total: st.total ?? st.wasm.length, body: piece });
      }),
    ask: () => Effect.void,
    signer: () => Effect.succeed(null),
    changed: () => {},
    held: (address) => held.get(address) ?? null,
    hold: (address, read, g) => void (g === gen && held.set(address, read)),
    modules: modulesOf(inner),
  };
  return { env, kept, inner, held, bump: () => void gen++, signOut: () => void (sub = null) };
}

const callOf = (sha: string, o: { ws?: string; id?: string; bytes?: boolean } = {}) =>
  parsePlugin("plugin.module", { workspace: o.ws ?? WS, station: "st1", id: o.id ?? PLUGIN, sha256: sha, ...(o.bytes ? { bytes: true } : {}) })!;
const run = (env: PluginsEnv, sha: string, o: { ws?: string; id?: string } = {}) => Effect.runPromise(Effect.result(runPlugin(env, callOf(sha, o))));
const ok = (r: { _tag: string; success?: unknown; failure?: unknown }): Record<string, unknown> => {
  assert.equal(r._tag, "Success", JSON.stringify(r.failure));
  return r.success as Record<string, unknown>;
};
const err = (r: { _tag: string; failure?: unknown }): CoreError => {
  assert.equal(r._tag, "Failure");
  return r.failure as CoreError;
};
/// The host's files kept of modules (by their storage keys).
const files = (host: FakeHost) => [...host.storage.keys()].filter((k) => k.startsWith("drive-kept-"));
const fileHost = () => {
  const host = new FakeHost();
  host.storagePath = (key) => (host.storage.has(key) ? `/kept/${key}` : null);
  return host;
};

test("read a piece at a time and kept whole; asked again, answered from the device with nothing asked of the station", async () => {
  const wasm = moduleOf();
  const sha = hex(sha256(wasm));
  const st = stationOf(registryWith(wasm), wasm);
  const host = fileHost();
  const { env } = envOf(st, host);
  const first = ok(await run(env, sha));
  const [key] = files(host);
  assert.deepEqual(first, { path: `/kept/${key}`, sha256: sha, size: wasm.length, cached: false, manifest: st.reg.entries[0]!.manifest_json, granted: st.reg.entries[0]!.granted_caps });
  assert.equal(pieces(st), 3, st.asked.join(" | "));
  assert.deepEqual([...host.storage.get(key!)!], [...wasm], "kept as it was read");
  const asked = st.asked.length;
  const again = ok(await run(env, sha));
  assert.deepEqual(again, { ...first, cached: true });
  assert.equal(st.asked.length, asked, "nothing asked: the registry held, the module kept");
});

test("kept and changed on the device (or gone from under its row): let go, and read again whole", async () => {
  const wasm = moduleOf();
  const sha = hex(sha256(wasm));
  for (const how of ["flipped", "cut", "gone", "host-checked"] as const) {
    const st = stationOf(registryWith(wasm), wasm);
    const host = fileHost();
    if (how === "host-checked") {
      host.storageGetVerified = (key, want) =>
        Effect.sync(() => {
          const b = host.storage.get(key);
          return b === undefined ? null : hex(sha256(b)) === want ? { bytes: b.slice(), verified: true } : "damaged";
        });
    }
    const { env } = envOf(st, host);
    ok(await run(env, sha));
    const [key] = files(host);
    const b = host.storage.get(key!)!;
    if (how === "flipped" || how === "host-checked") b[MAX_CHUNK + 5] ^= 1;
    else if (how === "cut") host.storage.set(key!, b.slice(1));
    else host.storage.delete(key!);
    const again = ok(await run(env, sha));
    assert.equal(again.cached, false, how);
    assert.equal(pieces(st), 6, `read again whole: ${how}`);
    assert.equal(files(host).length, 1, `one file kept: ${how}`);
    assert.deepEqual([...host.storage.get(files(host)[0]!)!], [...wasm], `as it should be: ${how}`);
    assert.equal(ok(await run(env, sha)).cached, true, `then answered from here: ${how}`);
  }
});

test("a station sending anything but the module named is refused as tampered, and nothing of it is kept", async () => {
  const wasm = moduleOf();
  const sha = hex(sha256(wasm));
  const spoils: [string, (st: Station) => void][] = [
    ["a piece's byte flipped", (st) => void (st.flip = MAX_CHUNK + 77)],
    ["the last byte flipped", (st) => void (st.flip = wasm.length - 1)],
    ["a piece longer than 256 KiB", (st) => void (st.pad = 1)],
    ["its size said otherwise", (st) => void (st.total = wasm.length + 1)],
    ["another module whole", (st) => void (st.wasm = moduleOf(1))],
  ];
  for (const [name, spoil] of spoils) {
    const st = stationOf(registryWith(wasm), wasm);
    spoil(st);
    const host = fileHost();
    const { env, kept } = envOf(st, host);
    const e = err(await run(env, sha));
    assert.equal(e.code, "plugin_tampered", name);
    assert.match(e.message, /plugin list|插件列表/, `said as the module's: ${name}`);
    assert.deepEqual(files(host), [], `nothing kept: ${name}`);
    assert.equal(await Effect.runPromise(kept.has(pluginKeptId(SUB, WS, sha))), false, name);
  }
});

test("refused, nothing read nor kept, where the registry held does not let the module run", async () => {
  const wasm = moduleOf();
  const sha = hex(sha256(wasm));
  const cases: [string, Station, { locked?: boolean }, string, string?][] = [
    ["safe mode, a head no owner signed", stationOf(registryWith(wasm), wasm), { locked: true }, "plugin_head_untrusted"],
    ["turned off", stationOf(registryWith(wasm, WS, { enabled: false }), wasm), {}, "plugin_not_runnable"],
    ["quarantined", { ...stationOf(registryWith(wasm), wasm), states: { [PLUGIN]: ["quarantined", "trapped"] } }, {}, "plugin_not_runnable"],
    ["waiting to be approved again", { ...stationOf(registryWith(wasm), wasm), states: { [PLUGIN]: ["needs_reapproval", ""] } }, {}, "plugin_not_runnable"],
    ["another module named", stationOf(registryWith(wasm, WS, { sha: hex(sha256(moduleOf(2))) }), wasm), {}, "plugin_stale"],
    ["no such plugin", stationOf(registryOf([]), wasm), {}, "plugin_not_found"],
  ];
  for (const [name, st, o, code] of cases) {
    const host = fileHost();
    assert.equal(err(await run(envOf(st, host, o).env, sha)).code, code, name);
    assert.equal(pieces(st), 0, `nothing asked: ${name}`);
    assert.deepEqual(files(host), [], `nothing kept: ${name}`);
  }
  // (in safe mode an owner's head lets it run)
  const st = stationOf(owned(registryWith(wasm)), wasm);
  assert.equal(ok(await run(envOf(st, fileHost(), { locked: true }).env, sha)).cached, false);
  // (one kept is not answered once the registry held no longer lets it run)
  const host = fileHost();
  const fine = stationOf(registryWith(wasm), wasm);
  const e = envOf(fine, host);
  ok(await run(e.env, sha));
  e.held.set(`${WS}/st1`, readOf(answerOf(fine.reg, { states: { [PLUGIN]: ["disabled", ""] } }), WS)!);
  assert.equal(err(await run(e.env, sha)).code, "plugin_not_runnable");
});

test("one workspace's module is never another's, nor another account's; each let go with its own", async () => {
  const wasm = moduleOf();
  const sha = hex(sha256(wasm));
  const host = fileHost();
  const a = envOf(stationOf(registryWith(wasm), wasm), host);
  const bSt = stationOf(registryWith(wasm, OTHER_WS), wasm);
  const b = envOf(bSt, host);
  ok(await run(a.env, sha));
  // (the same bytes in another workspace: read of its station, kept apart)
  assert.equal(ok(await run(b.env, sha, { ws: OTHER_WS })).cached, false);
  assert.equal(pieces(bSt), 3);
  assert.equal(files(host).length, 2);
  const has = (sub: string, ws: string) => Effect.runPromise(a.kept.has(pluginKeptId(sub, ws, sha)));
  assert.equal(await has(SUB, WS), true);
  assert.equal(await has(SUB, OTHER_WS), true);
  // (another account of the device, the same workspace: its own)
  const c = envOf(stationOf(registryWith(wasm), wasm), host, { sub: "sub-kim" });
  assert.equal(ok(await run(c.env, sha)).cached, false);
  // the workspace left: its alone go
  forgetWorkspace(a.inner, SUB, WS);
  await flushed();
  assert.equal(await has(SUB, WS), false);
  assert.equal(await has(SUB, OTHER_WS), true);
  assert.equal(await has("sub-kim", WS), true);
  // signed out: all the account's go, another account's stay
  forgetAccount(a.inner, SUB);
  await flushed();
  assert.equal(await has(SUB, OTHER_WS), false);
  assert.equal(await has("sub-kim", WS), true);
  assert.equal(files(host).length, 1);
});

test("a registry read naming the module no longer lets it go; one it still names stays", async () => {
  const wasm = moduleOf();
  const next = moduleOf(3);
  const host = fileHost();
  const a = envOf(stationOf(registryWith(wasm), wasm), host);
  ok(await run(a.env, hex(sha256(wasm))));
  const b = envOf(stationOf(registryWith(next), next), host);
  ok(await run(b.env, hex(sha256(next))));
  assert.equal(files(host).length, 2);
  pruneWorkspace(a.inner, SUB, WS, new Set([hex(sha256(next))]));
  await flushed();
  assert.equal(await Effect.runPromise(a.kept.has(pluginKeptId(SUB, WS, hex(sha256(wasm))))), false, "the old one let go");
  assert.equal(await Effect.runPromise(a.kept.has(pluginKeptId(SUB, WS, hex(sha256(next))))), true, "the one named stays");
  pruneWorkspace(a.inner, SUB, WS, new Set());
  await flushed();
  assert.deepEqual(files(host), []);
});

test("a host that keeps no files has the bytes beside the answer; a call whose account moved keeps nothing", async () => {
  const wasm = moduleOf();
  const sha = hex(sha256(wasm));
  const host = new FakeHost();
  const reg = registryWith(wasm);
  const r = (await Effect.runPromise(Effect.result(runPlugin(envOf(stationOf(reg, wasm), host).env, callOf(sha))))) as { _tag: string; success?: unknown };
  assert.ok(r.success instanceof Beside);
  assert.deepEqual(r.success.value, { path: null, sha256: sha, size: wasm.length, cached: false, manifest: reg.entries[0]!.manifest_json, granted: reg.entries[0]!.granted_caps });
  assert.equal(r.success.bytes.length, wasm.length);
  // (the account's standing moved while the module was read: refused, nothing kept)
  const st = stationOf(registryWith(wasm), wasm);
  const fh = fileHost();
  const e = envOf(st, fh);
  const env: PluginsEnv = { ...e.env, bytes: (at, path, guard, most) => Effect.tap(e.env.bytes(at, path, guard, most), () => Effect.sync(() => path.endsWith(`offset=${2 * MAX_CHUNK}`) && e.bump())) };
  assert.equal(err(await run(env, sha)).code, "auth_stale");
  assert.deepEqual(files(fh), []);
});

test("its params are read strictly, and CallAuth takes it for a read of the workspace it names", () => {
  const sha = "a".repeat(64);
  assert.deepEqual(parsePlugin("plugin.module", { workspace: WS, station: "st1", id: PLUGIN, sha256: sha }), { kind: "module", workspace: WS, station: "st1", id: PLUGIN, sha256: sha, bytes: false });
  for (const bad of [{ sha256: "A".repeat(64) }, { sha256: "a".repeat(63) }, { id: "NotAnId" }, { id: "nodots" }, { station: "a/b" }, { station: "" }, { workspace: "" }]) {
    assert.throws(() => parsePlugin("plugin.module", { workspace: WS, station: "st1", id: PLUGIN, sha256: sha, ...bad }), JSON.stringify(bad));
  }
  const of = (name: string, params: Record<string, unknown>) => callAuthTarget(null as never, null as never, parseCall(name, { workspace: WS, station: "st1", ...params }), name);
  assert.deepEqual(of("plugin.module", { id: PLUGIN, sha256: sha }), { protectedWrite: false, workspace: WS });
});

test("through the core: kept as its account's, answered from the device, and let go once a registry read names it no longer", async () => {
  const wasm = moduleOf();
  const next = moduleOf(5);
  const sha = hex(sha256(wasm));
  const t = await started();
  t.host.storagePath = (key) => (t.host.storage.has(key) ? `/kept/${key}` : null);
  let reg = registryWith(wasm, "ws");
  let served = wasm;
  stationReplies(t.host, (req) => {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/plugins") && req.method === "GET") return status(200, answerOf(reg));
    if (!url.pathname.endsWith("/plugins/module")) return undefined;
    const offset = Number(url.searchParams.get("offset"));
    if (url.searchParams.get("sha256") !== hex(sha256(served))) return status(404, { error: "no such module", code: "plugin_not_found" });
    return new Raw({ status: 200, headers: [["content-type", "application/wasm"], ["stillfail-total", String(served.length)]], body: served.slice(offset, offset + pieceLength(served.length, offset)) });
  });
  const asked = () => t.host.requests.filter((r) => r.url.includes("/plugins")).length;
  const ui = t.core.connect();
  const moduleCall = async (id: number, s: string) => {
    call(t.core, ui, id, "plugin.module", { workspace: "ws", station: "st", id: PLUGIN, sha256: s });
    await t.host.settle();
    return answers(t.host.takeEmitted(), id) as { ok?: Record<string, unknown>; error?: { code: string } } | undefined;
  };
  const first = await moduleCall(1, sha);
  assert.equal(first?.ok?.cached, false, JSON.stringify(first));
  assert.match(String(first?.ok?.path), /^\/kept\/drive-kept-/);
  const n = asked();
  assert.equal(n, 4, "the registry, then three pieces");
  assert.equal((await moduleCall(2, sha))?.ok?.cached, true);
  assert.equal(asked(), n, "nothing asked again");
  // (the station's registry moves on to another module; the plugins page read: what it no longer names goes)
  reg = registryWith(next, "ws");
  served = next;
  subscribe(t.core, ui, 3, { topic: "plugins", workspace: "ws", station: "st" });
  await t.host.settle();
  assert.deepEqual(files(t.host), [], "the module no registry names let go");
  const stale = await moduleCall(4, sha);
  assert.equal(stale?.error?.code, "plugin_stale", JSON.stringify(stale));
  assert.equal((await moduleCall(5, hex(sha256(next))))?.ok?.cached, false);
  assert.equal(files(t.host).length, 1);
});

/// A host whose storage writes wait for `release` while `hold` (a module being written meanwhile).
function heldHost() {
  const host = fileHost();
  const set = host.storageSet.bind(host);
  let gate: Deferred.Deferred<void> | null = null;
  host.storageSet = (key, value) => (gate === null ? set(key, value) : Effect.andThen(Deferred.await(gate), set(key, value)));
  return {
    host,
    hold: () => void (gate = Deferred.makeUnsafe<void>()),
    release: () => {
      const g = gate;
      gate = null;
      if (g !== null) Deferred.doneUnsafe(g, Effect.void);
    },
  };
}

test("the least lately answered module goes first: one answered again is kept over one written after it", async () => {
  const [a, b, c] = [moduleOf(10), moduleOf(11), moduleOf(12)];
  const host = fileHost();
  const most = 2 * a.length;
  const envs = [a, b, c].map((m) => envOf(stationOf(registryWith(m), m), host, { most }));
  const has = (m: Uint8Array) => Effect.runPromise(envs[0]!.kept.has(pluginKeptId(SUB, WS, hex(sha256(m)))));
  const later = () => host.time.pass(61_000, 61_000);
  ok(await run(envs[0]!.env, hex(sha256(a))));
  await later();
  ok(await run(envs[1]!.env, hex(sha256(b))));
  await later();
  assert.equal(ok(await run(envs[0]!.env, hex(sha256(a)))).cached, true);
  await later();
  ok(await run(envs[2]!.env, hex(sha256(c))));
  assert.deepEqual([await has(a), await has(b), await has(c)], [true, false, true], "b, the least lately answered, let go");
});

test("a module being written is not taken as damaged by a call beside it: nothing of it is let go, the writer's path stands", async () => {
  const wasm = moduleOf();
  const sha = hex(sha256(wasm));
  const h = heldHost();
  // (the host checks what is kept off the core's thread: what it found comes back after whatever finished meanwhile)
  let reads: Deferred.Deferred<void> | null = Deferred.makeUnsafe<void>();
  h.host.storageGetVerified = (key, want) => {
    const found = h.host.storage.get(key)?.slice();
    const said = found === undefined ? null : hex(sha256(found)) === want ? { bytes: found, verified: true } : ("damaged" as const);
    return reads === null ? Effect.succeed(said) : Effect.as(Deferred.await(reads), said);
  };
  const e = envOf(stationOf(registryWith(wasm), wasm), h.host);
  h.hold();
  const first = Effect.runPromise(Effect.result(runPlugin(e.env, callOf(sha))));
  await new Promise((r) => setImmediate(r));
  const second = Effect.runPromise(Effect.result(runPlugin(e.env, callOf(sha))));
  await new Promise((r) => setImmediate(r));
  // (the first's bytes written and answered, then what the second's read found comes back)
  h.release();
  const a = ok(await first);
  assert.equal(a.cached, false);
  const g = reads;
  reads = null;
  Deferred.doneUnsafe(g, Effect.void);
  ok(await second);
  await flushed();
  const key = String(a.path).slice("/kept/".length);
  assert.deepEqual([...(h.host.storage.get(key) ?? [])], [...wasm], "the writer's file stands");
  assert.deepEqual(files(h.host), [key]);
  assert.deepEqual(ok(await run(e.env, sha)), { ...a, cached: true });
});

test("the account's standing moved while the module was being written: refused, and what was written let go", async () => {
  const wasm = moduleOf();
  const sha = hex(sha256(wasm));
  const h = heldHost();
  const e = envOf(stationOf(registryWith(wasm), wasm), h.host);
  h.hold();
  const first = Effect.runPromise(Effect.result(runPlugin(e.env, callOf(sha))));
  await new Promise((r) => setImmediate(r));
  e.bump();
  h.release();
  assert.equal(err(await first).code, "auth_stale");
  await flushed();
  assert.deepEqual(files(h.host), []);
  assert.equal(await Effect.runPromise(e.kept.has(pluginKeptId(SUB, WS, sha))), false);
});

/// A core whose station serves `wasm` as the plugin's module, with `call` asking `plugin.module` of it.
async function coreWith(wasm: Uint8Array) {
  const t = await started();
  t.host.storagePath = (key) => (t.host.storage.has(key) ? `/kept/${key}` : null);
  const reg = registryWith(wasm, "ws");
  stationReplies(t.host, (req) => {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/plugins") && req.method === "GET") return status(200, answerOf(reg));
    if (!url.pathname.endsWith("/plugins/module")) return undefined;
    const offset = Number(url.searchParams.get("offset"));
    return new Raw({ status: 200, headers: [["stillfail-total", String(wasm.length)]], body: wasm.slice(offset, offset + pieceLength(wasm.length, offset)) });
  });
  const ui = t.core.connect();
  const ask = async (id: number) => {
    call(t.core, ui, id, "plugin.module", { workspace: "ws", station: "st", id: PLUGIN, sha256: hex(sha256(wasm)) });
    await t.host.settle();
    return answers(t.host.takeEmitted(), id) as { ok?: Record<string, unknown> } | undefined;
  };
  return { t, ask };
}

test("through the core: the workspace left, its modules go", async () => {
  const { t, ask } = await coreWith(moduleOf());
  assert.equal((await ask(1))?.ok?.cached, false);
  assert.equal(files(t.host).length, 1);
  t.core.inner.data.dropWorkspace("ws");
  await t.host.settle();
  assert.deepEqual(files(t.host), []);
});

test("through the core: the account signed out, its modules go", async () => {
  const { t, ask } = await coreWith(moduleOf());
  assert.equal((await ask(1))?.ok?.cached, false);
  const sub = t.core.inner.workspaces.owner("ws");
  assert.ok(sub !== null);
  await Effect.runPromise(Effect.ignore(t.core.inner.accounts.signOut(sub)));
  await t.host.settle();
  assert.deepEqual(files(t.host), []);
});

test("asked `bytes: true`, a module kept as a file comes with its bytes beside the answer too, read or kept", async () => {
  const wasm = moduleOf();
  const sha = hex(sha256(wasm));
  const st = stationOf(registryWith(wasm), wasm);
  const host = fileHost();
  const { env } = envOf(st, host);
  const asked = (async () => (await Effect.runPromise(Effect.result(runPlugin(env, callOf(sha, { bytes: true }))))) as { _tag: string; success?: unknown });
  for (const cached of [false, true]) {
    const r = await asked();
    assert.ok(r.success instanceof Beside, `beside (cached ${cached})`);
    const [key] = files(host);
    assert.deepEqual(r.success.value, { path: `/kept/${key}`, sha256: sha, size: wasm.length, cached, manifest: st.reg.entries[0]!.manifest_json, granted: st.reg.entries[0]!.granted_caps });
    assert.deepEqual([...r.success.bytes], [...wasm]);
  }
  assert.equal(parsePlugin("plugin.module", { workspace: WS, station: "st1", id: PLUGIN, sha256: sha, bytes: "yes" })!.kind === "module" && (parsePlugin("plugin.module", { workspace: WS, station: "st1", id: PLUGIN, sha256: sha, bytes: "yes" }) as { bytes: boolean }).bytes, false, "only `true` asks it");
});
