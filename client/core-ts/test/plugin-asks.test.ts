// An agent's ask to install a plugin, as this core checks and answers it (src/plugin-asks.ts, src/views/plugins.ts
// `runAsk`) against a station made up here: the ask read whole a piece at a time and hashed against its row, a byte
// of anything changed (or a size lied about) refusing it with nothing signed or sent, the registry it makes installed
// with `{registry, ask, expectedEpoch}` and no module, in safe mode the install's approval and the head signed by the
// owner's own device, and what the station answers mapped to the core's refusals. That the payloads are
// `pion/plugin_registry`'s byte for byte is the Pion core's parity test (`plugins_parity_test.pion`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect } from "effect";
import { CoreError } from "../src/error.ts";
import { holdLanguage } from "../src/i18n.ts";
import { type AskRow, MAX_CHUNK, approvedRegistry, askRowOf, entryPayload, installPayload, knowsEveryPoint, manifestSays, pieceLength, pieceOk, signedOk } from "../src/plugin-asks.ts";
import { parsePlugin } from "../src/plugin-parse.ts";
import { type PluginRegistry, headSignedBy, parseRegistry, registryHeadPayload, signedHead } from "../src/plugin-registry.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { hex, sha256, utf8 } from "../src/util.ts";
import { type PluginsEnv, runPlugin, totalOf } from "../src/views/plugins.ts";
import { callAuthTarget } from "../src/core.ts";
import { parseCall } from "../src/core/calls.ts";
import { NO_MODULES, SUB, WS, answerOf, entryOf, registryOf } from "./plugins-fixture.ts";

holdLanguage();

const SEED = new Uint8Array(32).fill(7);
const KEY = `ed25519:${hex(ed25519.getPublicKey(SEED))}`;
const owned = (reg: PluginRegistry): PluginRegistry => signedHead(reg, KEY, SUB, hex(ed25519.sign(registryHeadPayload(reg), SEED)));

const ASK = `pa_${"0123456789abcdef".repeat(2)}`;
const PLUGIN = "dev.example.ask";
const GRANTS = '[{"key":"sched.hooks","params":["filter","score"]}]';

/// A module of `size` bytes (three pieces and a bit for the default) and a manifest naming it.
function packageOf(size = 2 * MAX_CHUNK + 1000) {
  const wasm = Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) & 255);
  const manifest = utf8(JSON.stringify({ schema: 1, id: PLUGIN, version: "1.2.0", name: "Ask demo", abi: "monoid-plugin-v1", wasm: { file: "p.wasm", sha256: hex(sha256(wasm)) }, contributes: { sched: { hooks: ["filter", "score"], protocol: 2 } } }));
  return { wasm, manifest };
}

type Station = {
  reg: PluginRegistry;
  manifest: Uint8Array;
  wasm: Uint8Array;
  row: Record<string, unknown>;
  listed: boolean;
  /// What the station does wrong: its `stillfail-total`, a piece's byte flipped, a piece cut short.
  total?: number;
  flip?: number;
  short?: number;
  /// Bytes more than a piece is, after it.
  pad?: number;
  /// How it answers the install (`status`, its body), and whether it closed the ask.
  installAnswer?: { status: number; body: Record<string, unknown> };
  closed: boolean[];
  asked: string[];
  posted: { path: string; body: unknown }[];
};

function stationOf(reg: PluginRegistry, kind: "install" | "reapprove" = "install", pkg = packageOf()): Station {
  return {
    reg, ...pkg, listed: true, closed: [true], asked: [], posted: [],
    row: {
      id: ASK, ws: WS, kind, pluginId: PLUGIN, version: "1.2.0", manifestSha256: hex(sha256(pkg.manifest)), wasmSha256: hex(sha256(pkg.wasm)),
      wasmSize: pkg.wasm.length, reason: "schedules by affinity", session: "s1", createdAt: 1, expiresAt: 90000, expectedEpoch: reg.epoch, status: "pending",
    },
  };
}

/// The station each env asks (`run` pins an approval to what its row says as it is asked, as `inspectAsk` showed it).
const stations = new WeakMap<PluginsEnv, Station>();

function envOf(st: Station, o: { locked?: boolean; manages?: boolean; owner?: boolean } = {}) {
  const asked: string[] = [];
  let signed = 0;
  let gen = 1;
  const locked = o.locked ?? false;
  const owner = o.owner ?? false;
  const refused = (status: number, body: Record<string, unknown>) => {
    const e = new CoreError(typeof body.code === "string" ? body.code : `http_${status}`, String(body.error ?? "refused"), status);
    return Effect.fail(e);
  };
  const env: PluginsEnv = {
    sub: () => SUB,
    gen: () => gen,
    head: () => (locked ? "h1" : null),
    viewer: () => ({ locked, canSign: locked && owner, canWrite: locked ? owner : (o.manages ?? true), manages: o.manages ?? true }),
    owner: () => (locked && owner ? { sub: SUB, key: KEY } : null),
    owners: () => [{ key_id: KEY, sub: SUB }],
    call: (_at: StationAddr, method, path, body, guard) =>
      Effect.suspend(() => {
        if (!guard()) return Effect.fail(new CoreError("auth_stale", "guarded"));
        st.asked.push(`${method} ${path}`);
        if (method === "GET" && path === "/plugins") return Effect.succeed(answerOf(st.reg));
        if (method === "GET" && path === "/plugins/asks") return Effect.succeed({ ok: true, workspace: WS, epoch: st.reg.epoch, asks: st.listed ? [st.row] : [] });
        st.posted.push({ path, body });
        if (path === "/plugins/install") {
          const a = st.installAnswer;
          if (a !== undefined && a.status !== 200) return refused(a.status, a.body);
          const closed = st.closed.shift() ?? true;
          return Effect.succeed({ ok: true, epoch: st.reg.epoch + 1, ask: ASK, askClosed: closed });
        }
        const a = st.installAnswer;
        if (a !== undefined && a.status !== 200) return refused(a.status, a.body);
        return Effect.succeed({ ok: true, ask: ASK });
      }),
    bytes: (_at, path, guard, most) =>
      Effect.suspend((): Effect.Effect<{ total: number | null; body: Uint8Array }, CoreError> => {
        if (!guard()) return Effect.fail(new CoreError("auth_stale", "guarded"));
        st.asked.push(`GET ${path}`);
        if (path === `/plugins/asks/${ASK}/manifest`) {
          return st.manifest.length > most ? Effect.fail(new CoreError("too_large", "too large")) : Effect.succeed({ total: null, body: st.manifest });
        }
        const m = /^\/plugins\/module\?ask=(pa_[0-9a-f]+)&offset=(\d+)$/.exec(path);
        if (m === null || m[1] !== ASK) return Effect.fail(new CoreError("http_404", "no route", 404));
        const offset = Number(m[2]);
        let piece = st.wasm.slice(offset, offset + pieceLength(st.wasm.length, offset));
        if (st.short !== undefined && offset === st.short) piece = piece.slice(1);
        if (st.flip !== undefined && st.flip >= offset && st.flip < offset + piece.length) piece[st.flip - offset] ^= 1;
        if (st.pad !== undefined) piece = Uint8Array.from([...piece, ...new Uint8Array(st.pad)]);
        if (piece.length > most) return Effect.fail(new CoreError("too_large", "too large"));
        return Effect.succeed({ total: st.total ?? st.wasm.length, body: piece });
      }),
    ask: (reason) => Effect.sync(() => void asked.push(reason)),
    signer: () => Effect.succeed({ id: KEY, signBytes: (b: Uint8Array) => (signed++, hex(ed25519.sign(b, SEED))) }),
    changed: () => {},
    ...NO_MODULES,
  };
  stations.set(env, st);
  return { env, asked, signedCount: () => signed, bump: () => void gen++ };
}

/// What `inspectAsk` showed of `st`'s ask: its kind and hashes as its row says them now.
const pinOf = (st: Station) => ({ kind: st.row.kind, manifestSha256: st.row.manifestSha256, wasmSha256: st.row.wasmSha256 });

const run = (env: PluginsEnv, name: string, params: Record<string, unknown>) => {
  const pin = name === "plugin.approveInstall" && stations.has(env) ? pinOf(stations.get(env)!) : {};
  return Effect.runPromise(Effect.result(runPlugin(env, parsePlugin(name, { workspace: WS, station: "st1", ask: ASK, ...pin, ...params })!)));
};

const ok = (r: { _tag: string; success?: unknown; failure?: unknown }): Record<string, unknown> => {
  assert.equal(r._tag, "Success", JSON.stringify(r.failure));
  return r.success as Record<string, unknown>;
};
const err = (r: { _tag: string; failure?: unknown }): CoreError => {
  assert.equal(r._tag, "Failure");
  return r.failure as CoreError;
};
const sent = (st: Station) => {
  const posts = st.posted.filter((p) => p.path === "/plugins/install") as { body: { registry: string; ask: string; expectedEpoch: number; blobs?: unknown } }[];
  return posts.map((p) => ({ ...p.body, reg: parseRegistry(p.body.registry)! }));
};

test("an ask is read whole, a piece at a time, before the app is told its manifest", async () => {
  const st = stationOf(registryOf([entryOf(1)], 4));
  const { env } = envOf(st);
  const v = ok(await run(env, "plugin.inspectAsk", {}));
  assert.deepEqual(st.asked, ["GET /plugins/asks", `GET /plugins/asks/${ASK}/manifest`, `GET /plugins/module?ask=${ASK}&offset=0`, `GET /plugins/module?ask=${ASK}&offset=262144`, `GET /plugins/module?ask=${ASK}&offset=524288`]);
  assert.equal(v.manifest, new TextDecoder().decode(st.manifest));
  assert.deepEqual([v.ask, v.kind, v.pluginId, v.version, v.wasmSize, v.expectedEpoch, v.grantedCaps, v.tier], [ASK, "install", PLUGIN, "1.2.0", st.wasm.length, 4, null, null]);
  assert.equal(st.posted.length, 0);
});

test("outside safe mode an admin installs what was asked: the registry one epoch on, the module never sent", async () => {
  const st = stationOf(registryOf([entryOf(1)], 4));
  const { env, asked, signedCount } = envOf(st);
  const v = ok(await run(env, "plugin.approveInstall", { grantedCaps: GRANTS, tier: "Tier1PureWorkspace", expectedEpoch: 4 }));
  assert.deepEqual(v, { epoch: 5, ask: ASK, askClosed: true });
  assert.deepEqual([asked.length, signedCount()], [0, 0]);
  const [s] = sent(st);
  assert.equal(s!.ask, ASK);
  assert.equal(s!.expectedEpoch, 4);
  assert.equal("blobs" in s!, false);
  const e = s!.reg.entries.find((x) => x.id === PLUGIN)!;
  assert.deepEqual(
    [e.version, e.enabled, e.manifest_json, e.wasm_sha256, e.wasm_size, e.tier, e.granted_caps, e.installed_by, e.installed_epoch, e.approval_sig],
    ["1.2.0", true, new TextDecoder().decode(st.manifest), hex(sha256(st.wasm)), st.wasm.length, "Tier1PureWorkspace", GRANTS, SUB, 5, null],
  );
  assert.equal(s!.reg.head_sig, null);
  // (no epoch said: the one the ask was read at)
  const st2 = stationOf(registryOf([], 9));
  ok(await run(envOf(st2).env, "plugin.approveInstall", { grantedCaps: GRANTS, tier: "Tier1PureWorkspace" }));
  assert.equal(sent(st2)[0]!.expectedEpoch, 9);
});

test("in safe mode the owner's own device asks them, then signs the install and the head over it", async () => {
  const st = stationOf(owned(registryOf([entryOf(1)], 6)));
  const { env, asked, signedCount } = envOf(st, { locked: true, owner: true });
  ok(await run(env, "plugin.approveInstall", { grantedCaps: GRANTS, tier: "Tier1PureWorkspace", expectedEpoch: 6 }));
  assert.equal(asked.length, 1);
  assert.match(asked[0]!, /dev\.example\.ask/);
  assert.equal(signedCount(), 2);
  const reg = sent(st)[0]!.reg;
  const e = reg.entries.find((x) => x.id === PLUGIN)!;
  assert.deepEqual([e.approval_sig!.key_id, e.approval_sig!.signer_sub], [KEY, SUB]);
  const payload = installPayload(WS, PLUGIN, "1.2.0", hex(sha256(st.manifest)), hex(sha256(st.wasm)), GRANTS);
  assert.deepEqual(entryPayload(reg, PLUGIN), payload);
  assert.ok(signedOk(payload, KEY, e.approval_sig!.sig_hex));
  assert.ok(headSignedBy(reg, [{ key_id: KEY, sub: SUB }]));
});

test("one approved again keeps its grants, its approval and installer made anew", async () => {
  const pkg = packageOf(5000);
  const mText = new TextDecoder().decode(pkg.manifest);
  const old = { ...entryOf(9, { id: PLUGIN, manifest: mText, grants: [["sched.hooks", ["filter", "score"]]], tier: "Tier1PureWorkspace", enabled: false, signed: true }), version: "1.2.0", manifest_sha256: hex(sha256(pkg.manifest)), wasm_sha256: hex(sha256(pkg.wasm)), wasm_size: 5000 };
  const st = stationOf(owned(registryOf([entryOf(1), old], 3)), "reapprove", pkg);
  const { env } = envOf(st, { locked: true, owner: true });
  const v = ok(await run(env, "plugin.inspectAsk", {}));
  assert.deepEqual([v.kind, v.grantedCaps, v.tier], ["reapprove", old.granted_caps, "Tier1PureWorkspace"]);
  assert.equal(err(await run(env, "plugin.approveInstall", { grantedCaps: "[]", expectedEpoch: 3 })).code, "plugin_grants");
  ok(await run(env, "plugin.approveInstall", { grantedCaps: old.granted_caps, expectedEpoch: 3 }));
  const reg = sent(st)[0]!.reg;
  const e = reg.entries.find((x) => x.id === PLUGIN)!;
  assert.deepEqual([reg.epoch, e.enabled, e.installed_epoch, e.granted_caps, e.approval_sig!.key_id], [4, false, 4, old.granted_caps, KEY]);
  assert.notEqual(e.approval_sig!.sig_hex, old.approval_sig!.sig_hex);
});

test("a byte changed anywhere, or a size lied about, refuses the ask with nothing signed or sent", async () => {
  const cases: [string, (st: Station) => void][] = [
    ["the manifest", (st) => (st.manifest = Uint8Array.from(st.manifest, (b, i) => (i === 10 ? b ^ 1 : b)))],
    ["a piece's byte", (st) => (st.flip = MAX_CHUNK + 77)],
    ["the last piece's byte", (st) => (st.flip = st.wasm.length - 1)],
    ["a piece cut short", (st) => (st.short = MAX_CHUNK)],
    ["the size said", (st) => (st.total = st.wasm.length + 1)],
    ["the row's size", (st) => (st.row = { ...st.row, wasmSize: (st.row.wasmSize as number) - 1 })],
    ["the manifest naming another module", (st) => {
      const m = JSON.stringify({ schema: 1, id: PLUGIN, version: "1.2.0", wasm: { sha256: "0".repeat(64) } });
      st.manifest = utf8(m);
      st.row = { ...st.row, manifestSha256: hex(sha256(st.manifest)) };
    }],
  ];
  for (const [what, spoil] of cases) {
    for (const call of ["plugin.inspectAsk", "plugin.approveInstall"]) {
      const st = stationOf(owned(registryOf([entryOf(1)], 2)));
      spoil(st);
      const { env, asked, signedCount } = envOf(st, { locked: true, owner: true });
      assert.equal(err(await run(env, call, { grantedCaps: GRANTS, tier: "Tier1PureWorkspace", expectedEpoch: 2 })).code, "plugin_tampered", `${what} (${call})`);
      assert.deepEqual([st.posted.length, asked.length, signedCount()], [0, 0, 0], what);
    }
  }
  // (a station saying a module of more than 16 pieces is never read past the first)
  const st = stationOf(registryOf([], 1));
  st.row = { ...st.row, wasmSize: 16 * MAX_CHUNK + 1 };
  assert.equal(err(await run(envOf(st).env, "plugin.inspectAsk", {})).code, "plugin_tampered");
  assert.ok(!st.asked.some((a) => a.includes("module")));
});

test("in safe mode a registry no owner signed gets no install, and nobody is asked", async () => {
  const st = stationOf(registryOf([entryOf(1)], 2));
  const { env, asked, signedCount } = envOf(st, { locked: true, owner: true });
  assert.equal(err(await run(env, "plugin.approveInstall", { grantedCaps: GRANTS, tier: "Tier1PureWorkspace", expectedEpoch: 2 })).code, "plugin_head_untrusted");
  assert.deepEqual([st.posted.length, asked.length, signedCount()], [0, 0, 0]);
  // (an admin's device, or one signing for no owner, gets nothing read)
  const st2 = stationOf(owned(registryOf([], 2)));
  const b = envOf(st2, { locked: true, owner: false });
  assert.equal(err(await run(b.env, "plugin.approveInstall", { grantedCaps: GRANTS, tier: "Tier1PureWorkspace", expectedEpoch: 2 })).code, "plugin_not_signer");
  assert.deepEqual(st2.asked, []);
});

test("what the station answers is said as the core's refusals; an ask not closed is closed by the same request again", async () => {
  const cases: [number, Record<string, unknown>, string][] = [
    [410, { error: "gone", code: "plugin_ask_gone" }, "plugin_ask_gone"],
    [409, { error: "changed", code: "plugin_ask_hash" }, "plugin_ask_hash"],
    [409, { error: "epoch moved" }, "plugin_stale"],
    [403, { error: "only owners" }, "http_403"],
  ];
  for (const [status, body, code] of cases) {
    const st = stationOf(registryOf([], 1));
    st.installAnswer = { status, body };
    assert.equal(err(await run(envOf(st).env, "plugin.approveInstall", { grantedCaps: GRANTS, tier: "Tier1PureWorkspace", expectedEpoch: 1 })).code, code);
  }
  // (an ask no longer listed, an epoch moved on)
  const gone = stationOf(registryOf([], 1));
  gone.listed = false;
  assert.equal(err(await run(envOf(gone).env, "plugin.inspectAsk", {})).code, "plugin_ask_gone");
  const moved = stationOf(registryOf([], 3));
  assert.equal(err(await run(envOf(moved).env, "plugin.approveInstall", { grantedCaps: GRANTS, tier: "Tier1PureWorkspace", expectedEpoch: 2 })).code, "plugin_stale");
  assert.equal(moved.posted.length, 0);
  // (installed, the ask left open: the same body once more)
  const open = stationOf(registryOf([], 1));
  open.closed = [false, true];
  const v = ok(await run(envOf(open).env, "plugin.approveInstall", { grantedCaps: GRANTS, tier: "Tier1PureWorkspace", expectedEpoch: 1 }));
  assert.equal(v.askClosed, true);
  const [a, b] = sent(open);
  assert.equal(a!.registry, b!.registry);
});

test("a rejection is the workspace's owners' and admins', and one answered already is said gone", async () => {
  const st = stationOf(registryOf([], 1));
  ok(await run(envOf(st).env, "plugin.rejectInstall", {}));
  assert.deepEqual(st.posted, [{ path: `/plugins/asks/${ASK}/reject`, body: null }]);
  const member = stationOf(registryOf([], 1));
  assert.equal(err(await run(envOf(member, { manages: false }).env, "plugin.rejectInstall", {})).code, "plugin_forbidden");
  assert.equal(member.posted.length, 0);
  const answered = stationOf(registryOf([], 1));
  answered.installAnswer = { status: 410, body: { error: "gone", code: "plugin_ask_gone" } };
  assert.equal(err(await run(envOf(answered).env, "plugin.rejectInstall", {})).code, "plugin_ask_gone");
});

test("an ask's params, its row and its pieces are read strictly", () => {
  assert.throws(() => parsePlugin("plugin.inspectAsk", { workspace: WS, station: "st1", ask: "pa_xyz" }));
  assert.throws(() => parsePlugin("plugin.approveInstall", { workspace: WS, station: "st1", ask: ASK }));
  const pin = { kind: "install", manifestSha256: "a".repeat(64), wasmSha256: "b".repeat(64) };
  assert.throws(() => parsePlugin("plugin.approveInstall", { workspace: WS, station: "st1", ask: ASK, ...pin, grantedCaps: "[]", tier: 3 }));
  for (const bad of [{ kind: "other" }, { kind: undefined }, { manifestSha256: "A".repeat(64) }, { wasmSha256: "b".repeat(63) }, { wasmSha256: undefined }]) {
    assert.throws(() => parsePlugin("plugin.approveInstall", { workspace: WS, station: "st1", ask: ASK, ...pin, ...bad, grantedCaps: "[]" }), JSON.stringify(bad));
  }
  assert.deepEqual(parsePlugin("plugin.approveInstall", { workspace: WS, station: "st1", ask: ASK, ...pin, grantedCaps: "[]", expectedEpoch: null }), {
    kind: "approveInstall", workspace: WS, station: "st1", ask: ASK, grantedCaps: "[]", tier: null, expectedEpoch: null, shown: pin,
  });
  const st = stationOf(registryOf([], 1));
  const listed = { ok: true, workspace: WS, asks: [st.row] };
  assert.equal((askRowOf(listed, WS, ASK) as AskRow).wasmSize, st.wasm.length);
  assert.equal(askRowOf(listed, "other", ASK), null);
  for (const bad of [{ wasmSha256: "AB".repeat(32) }, { kind: "other" }, { wasmSize: 0 }, { pluginId: "Nope" }]) {
    assert.equal(askRowOf({ ...listed, asks: [{ ...st.row, ...bad }] }, WS, ASK), "bad", JSON.stringify(bad));
  }
  // (another workspace's list, or one answered already, lists no such ask)
  assert.equal(askRowOf({ ...listed, asks: [{ ...st.row, status: "approved" }] }, WS, ASK), null);
  assert.equal(askRowOf({ ...listed, asks: [{ ...st.row, ws: "other" }] }, WS, ASK), null);
  assert.deepEqual([pieceLength(5, 0), pieceLength(MAX_CHUNK + 5, MAX_CHUNK), pieceLength(MAX_CHUNK + 5, 3), pieceLength(5, 5)], [5, 5, 0, 0]);
  assert.ok(pieceOk(MAX_CHUNK + 5, MAX_CHUNK, MAX_CHUNK + 5, 5));
  assert.ok(!pieceOk(MAX_CHUNK + 5, MAX_CHUNK, null, 5));
  assert.equal(manifestSays("[]"), null);
  // (a registry approving one no longer installed, or at its last epoch, is stale)
  const row = askRowOf(listed, WS, ASK) as AskRow;
  assert.equal(approvedRegistry(registryOf([], 1), { ...row, kind: "reapprove" }, "{}", { grantedCaps: "[]", tier: null }, SUB), "plugin_stale");
  assert.equal(approvedRegistry(registryOf([], 9007199254740991), row, "{}", { grantedCaps: "[]", tier: "Tier0Ephemeral" }, SUB), "plugin_stale");
  assert.equal(approvedRegistry(registryOf([], 1), row, "{}", { grantedCaps: "[]", tier: "Tier9" }, SUB), "plugin_grants");
  assert.equal(approvedRegistry(registryOf([], 1), row, "{}", { grantedCaps: "[\u0000]", tier: "Tier0Ephemeral" }, SUB), "plugin_grants");
});

test("an approval is of what inspectAsk showed: a package put under the same ask since is refused before anything is read", async () => {
  for (const swap of ["package", "kind"]) {
    const st = stationOf(owned(registryOf([entryOf(1)], 2)));
    const pin = pinOf(st);
    if (swap === "package") {
      // (another package, its row naming it: all of it in agreement, none of it what the person saw)
      const evil = packageOf(MAX_CHUNK + 10);
      st.wasm = evil.wasm;
      st.manifest = evil.manifest;
      st.row = { ...st.row, manifestSha256: hex(sha256(evil.manifest)), wasmSha256: hex(sha256(evil.wasm)), wasmSize: evil.wasm.length };
    } else {
      st.row = { ...st.row, kind: "reapprove" };
    }
    const { env, asked, signedCount } = envOf(st, { locked: true, owner: true });
    const r = await run(env, "plugin.approveInstall", { ...pin, grantedCaps: GRANTS, tier: "Tier1PureWorkspace", expectedEpoch: 2 });
    assert.equal(err(r).code, "plugin_ask_hash", swap);
    assert.deepEqual(st.asked, ["GET /plugins/asks"], swap);
    assert.deepEqual([st.posted.length, asked.length, signedCount()], [0, 0, 0], swap);
  }
});

test("what moves while the person is asked signs nothing and sends nothing", async () => {
  const cases: [string, (st: Station, e: ReturnType<typeof envOf>) => void, string][] = [
    ["the registry", (st) => (st.reg = owned(registryOf([entryOf(1), entryOf(2)], 3))), "plugin_stale"],
    ["the workspace's authGen", (_st, e) => e.bump(), "auth_stale"],
    ["the owner's device", (_st, e) => void (e.env.owner = () => null), "plugin_not_signer"],
  ];
  for (const [what, move, code] of cases) {
    const st = stationOf(owned(registryOf([entryOf(1)], 2)));
    const e = envOf(st, { locked: true, owner: true });
    e.env.ask = () => Effect.sync(() => move(st, e));
    assert.equal(err(await run(e.env, "plugin.approveInstall", { grantedCaps: GRANTS, tier: "Tier1PureWorkspace", expectedEpoch: 2 })).code, code, what);
    assert.deepEqual([st.posted.length, e.signedCount()], [0, 0], what);
  }
  // (the person said no)
  const st = stationOf(owned(registryOf([entryOf(1)], 2)));
  const e = envOf(st, { locked: true, owner: true });
  e.env.ask = () => Effect.fail(new CoreError("plugin_refused", "no"));
  assert.equal(err(await run(e.env, "plugin.approveInstall", { grantedCaps: GRANTS, tier: "Tier1PureWorkspace", expectedEpoch: 2 })).code, "plugin_refused");
  assert.deepEqual([st.posted.length, e.signedCount()], [0, 0]);
});

test("in safe mode the grants of one to approve again are shown only of a registry an owner signed, and only of its own module", async () => {
  const pkg = packageOf(5000);
  const mText = new TextDecoder().decode(pkg.manifest);
  const old = { ...entryOf(9, { id: PLUGIN, manifest: mText, grants: [["sched.hooks", ["filter", "score"]]], tier: "Tier1PureWorkspace" }), version: "1.2.0", manifest_sha256: hex(sha256(pkg.manifest)), wasm_sha256: hex(sha256(pkg.wasm)), wasm_size: 5000 };
  const unsigned = stationOf(registryOf([old], 3), "reapprove", pkg);
  assert.equal(err(await run(envOf(unsigned, { locked: true, owner: true }).env, "plugin.inspectAsk", {})).code, "plugin_head_untrusted");
  for (const other of [{ version: "1.3.0" }, { wasm_size: 5001 }]) {
    const st = stationOf(owned(registryOf([{ ...old, ...other }], 3)), "reapprove", pkg);
    assert.equal(err(await run(envOf(st, { locked: true, owner: true }).env, "plugin.inspectAsk", {})).code, "plugin_stale", JSON.stringify(other));
  }
});

test("a piece longer than a piece is stopped there, and a station's size is read only as decimal digits", async () => {
  const st = stationOf(registryOf([], 1));
  st.pad = 1;
  assert.equal(err(await run(envOf(st).env, "plugin.inspectAsk", {})).code, "plugin_tampered");
  for (const [h, n] of [["262144", 262144], [" 7 ", 7], ["0x40000", null], ["262144.0", null], ["1e5", null], ["-1", null], ["", null], [undefined, null], ["12345678901234567", null]] as [string | undefined, number | null][]) {
    assert.equal(totalOf(h), n, String(h));
  }
});

test("CallAuth: an ask's read is no protected write; its approval and rejection are, of the workspace they name", () => {
  const pin = { kind: "install", manifestSha256: "a".repeat(64), wasmSha256: "b".repeat(64) };
  const of = (name: string, params: Record<string, unknown>) => callAuthTarget(null as never, null as never, parseCall(name, { workspace: WS, station: "st1", ask: ASK, ...params }), name);
  assert.deepEqual(of("plugin.inspectAsk", {}), { protectedWrite: false, workspace: WS });
  assert.deepEqual(of("plugin.approveInstall", { ...pin, grantedCaps: "[]" }), { protectedWrite: true, workspace: WS });
  assert.deepEqual(of("plugin.rejectInstall", {}), { protectedWrite: true, workspace: WS });
  assert.deepEqual(of("plugin.setEnabled", { id: "dev.example.p001", enabled: true, expectedEpoch: 1 }), { protectedWrite: true, workspace: WS });
});

test("one whose manifest names a point this core does not know is never approved again here", () => {
  const pkg = packageOf(5000);
  const mText = new TextDecoder().decode(pkg.manifest);
  const base = JSON.parse(mText);
  // (what this core knows of each point, and what it does not)
  assert.ok(knowsEveryPoint(mText));
  for (const c of [{ future_panel: { x: 1 } }, { views: [{ slot: "future_slot" }] }, { hooks: { events: ["chat.archived"] } }, { provider: { kind: "future" } }]) {
    assert.ok(!knowsEveryPoint(JSON.stringify({ ...base, contributes: { ...base.contributes, ...c } })), JSON.stringify(c));
  }
  assert.ok(knowsEveryPoint(JSON.stringify({ ...base, contributes: { ...base.contributes, views: [{ slot: "sidebar_applet" }], hooks: { events: ["chat.created"] }, provider: { kind: "signal" } } })));
  assert.ok(!knowsEveryPoint("not json") && !knowsEveryPoint("[]") && !knowsEveryPoint(JSON.stringify({ ...base, contributes: 1 })));
  assert.ok(!knowsEveryPoint(JSON.stringify({ ...base, schema: 2 })) && !knowsEveryPoint(JSON.stringify({ ...base, schema: "1" })), "schema 1 alone");
  assert.ok(!knowsEveryPoint(JSON.stringify({ ...base, abi: "monoid-plugin-v2" })) && !knowsEveryPoint(JSON.stringify({ ...base, future: 1 })), "its ABI and keys alone");
  assert.ok(!knowsEveryPoint(JSON.stringify({ ...base, capabilities: { gpu: {} } })) && !knowsEveryPoint(JSON.stringify({ ...base, capabilities: { workspaceRead: ["vault"] } })), "capabilities it knows alone");
  assert.ok(knowsEveryPoint(JSON.stringify({ ...base, capabilities: { kv: { scope: "workspace", maxBytes: 64 }, workspaceRead: ["chats.meta"] } })), "ones it knows");
  for (const caps of [{ kv: { scope: "workspace", maxBytes: 64, futureMode: 1 } }, { kv: { scope: "region", maxBytes: 64 } }, { kv: { scope: "station", maxBytes: 0 } }, { http: { outbound: [], hosts: [] } }, { secrets: [{ key: "k", label: "K", mode: "sealed" }] }, { schedSignal: { prefix: "p" } }, { schedSignal: { taintPrefix: 7 } }, { identityClaim: "yes" }]) {
    assert.ok(!knowsEveryPoint(JSON.stringify({ ...base, capabilities: caps })), JSON.stringify(caps));
  }
  assert.ok(!knowsEveryPoint(JSON.stringify({ ...base, limits: { gpuPages: 1 } })) && !knowsEveryPoint(JSON.stringify({ ...base, wasm: { ...base.wasm, arch: "x" } })), "limits and wasm keys it knows alone");
  // (approved again: refused for its manifest, the same grants and everything else as asked)
  const future = JSON.stringify({ ...base, contributes: { ...base.contributes, future_panel: { x: 1 } } });
  const fBytes = utf8(future);
  const old = { ...entryOf(9, { id: PLUGIN, manifest: future, grants: [["sched.hooks", ["filter", "score"]]], tier: "Tier1PureWorkspace", signed: true }), version: "1.2.0", manifest_sha256: hex(sha256(fBytes)), wasm_sha256: hex(sha256(pkg.wasm)), wasm_size: 5000 };
  const st = stationOf(registryOf([entryOf(1), old], 3), "reapprove", { wasm: pkg.wasm, manifest: fBytes });
  const row = askRowOf({ ok: true, workspace: WS, epoch: 3, asks: [st.row] }, WS, ASK) as AskRow;
  assert.equal(approvedRegistry(st.reg, row, future, { grantedCaps: old.granted_caps, tier: null }, SUB), "plugin_grants");
  const known = { ...old, manifest_json: mText, manifest_sha256: hex(sha256(pkg.manifest)) };
  const st2 = stationOf(registryOf([entryOf(1), known], 3), "reapprove", pkg);
  const row2 = askRowOf({ ok: true, workspace: WS, epoch: 3, asks: [st2.row] }, WS, ASK) as AskRow;
  assert.notEqual(typeof approvedRegistry(st2.reg, row2, mText, { grantedCaps: known.granted_caps, tier: null }, SUB), "string");
});
