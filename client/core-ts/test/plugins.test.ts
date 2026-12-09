// A workspace's plugins on a station (src/views/plugins.ts, src/plugins-view.ts, src/plugin-registry.ts): the registry
// read back only as its one text, the pages a station's answer makes, and the `plugin.*` calls against a station made
// up here: what each sends, what it refuses before anything is signed or sent, and the signature a station checks. That
// the text, the payload and the signature are `pion/plugin_registry`'s byte for byte is the Pion core's parity test
// (pion/client-core/packages/sync/src/plugins_parity_test.pion), run on what this core makes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect } from "effect";
import { CoreError } from "../src/error.ts";
import { holdLanguage } from "../src/i18n.ts";
import { parsePlugin } from "../src/plugin-parse.ts";
import { type PluginRegistry, bodySha256, canonicalJson, headSignedBy, isField, isPluginId, isSemver, parseRegistry, registryHeadPayload, signedHead, withEnabled, without } from "../src/plugin-registry.ts";
import { PAGE_SIZE, ROW_VIEWS, cut, pluginValue, pluginsValue, readOf } from "../src/plugins-view.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { type PluginsEnv, runPlugin } from "../src/views/plugins.ts";
import { hex } from "../src/util.ts";
import { NO_MODULES, SUB, WS, answerOf, entryOf, manifestOf, registryOf } from "./plugins-fixture.ts";

holdLanguage();

const VIEWER = { locked: false, canWrite: true, canSign: false };

test("a registry is read back only as its one text", () => {
  const reg = registryOf([entryOf(1), entryOf(2, { enabled: false, signed: true })]);
  const text = canonicalJson(reg);
  assert.deepEqual(parseRegistry(text), reg);
  // (another spelling of the same registry: spaces, fields in another order, an extra field, entries out of order)
  assert.equal(parseRegistry(JSON.stringify(JSON.parse(text), null, 1)), null);
  const o = JSON.parse(text);
  assert.equal(parseRegistry(JSON.stringify({ workspace: o.workspace, schema: o.schema, epoch: o.epoch, entries: o.entries, head_sig: null })), null);
  assert.equal(parseRegistry(text.replace('"head_sig":null', '"head_sig":null,"x":1')), null);
  const rev = JSON.parse(text);
  rev.entries.reverse();
  assert.equal(parseRegistry(JSON.stringify(rev)), null);
  // (a string with what is escaped and what is not)
  const odd = registryOf([entryOf(3, { manifest: 'x"\\\n\r\t\u0001\u007f é 𠮷' })]);
  const back = parseRegistry(canonicalJson(odd));
  assert.ok(back !== null);
  assert.ok(canonicalJson(odd).includes('"manifest_json":"x\\"\\\\\\n\\r\\t\\u0001\\u007f é 𠮷"'));
  assert.equal(back!.entries[0]!.manifest_json, odd.entries[0]!.manifest_json);
});

test("a change is a whole registry one epoch on, its head left to be signed", () => {
  const reg: PluginRegistry = { ...registryOf([entryOf(1), entryOf(2)], 7), head_sig: { key_id: `ed25519:${"a".repeat(64)}`, signer_sub: SUB, sig_hex: "b".repeat(128) } };
  const off = withEnabled(reg, "dev.example.p001", false)!;
  assert.equal(off.epoch, 8);
  assert.equal(off.head_sig, null);
  assert.equal(off.entries[0]!.enabled, false);
  assert.equal(off.entries[1], reg.entries[1]);
  assert.deepEqual(without(reg, "dev.example.p002")!.entries.map((e) => e.id), ["dev.example.p001"]);
  assert.equal(withEnabled(reg, "dev.example.nope", true), null);
  const payload = new TextDecoder().decode(registryHeadPayload(off));
  assert.equal(payload, `monoid.plugin.registry.v1\u0000${WS}\u00008\u0000${bodySha256(off)}`);
});

test("a station's plugins come a page at a time, a plugin whole on its own page", () => {
  const entries = Array.from({ length: 128 }, (_, i) => entryOf(i, { enabled: i % 3 !== 0 }));
  const reg = registryOf(entries);
  const read = readOf(answerOf(reg, { states: { "dev.example.p005": ["quarantined", "trapped 3 times"] }, quarantined: { "dev.example.p005": ["trapped 3 times", 3, 1_790_000_000_000] } }), WS)!;
  const first = pluginsValue("st1", read, VIEWER, 0);
  assert.equal(first.total, 128);
  assert.equal(first.plugins.length, PAGE_SIZE);
  assert.deepEqual(first.plugins[0], { id: "dev.example.p000", name: "Plugin dev.example.p000", version: "0.1.0", tier: "Tier2Networked", enabled: false, state: "disabled", views: [] });
  assert.equal(pluginsValue("st1", read, VIEWER, 1).plugins.length, 64);
  assert.equal(pluginsValue("st1", read, VIEWER, 2).plugins.length, 0);
  const one = pluginValue("st1", read, VIEWER, "dev.example.p005")!;
  assert.equal(one.state, "quarantined");
  assert.deepEqual(one.quarantine, { reason: "trapped 3 times", trapCount: 3, atMs: 1_790_000_000_000 });
  assert.deepEqual(one.permissions, [
    { key: "sched.hooks", params: ["filter", "score"], tier: "Tier1PureWorkspace" },
    { key: "net.http", params: ["https://api.example.com/"], tier: "Tier2Networked" },
  ]);
  assert.equal(pluginValue("st1", read, VIEWER, "dev.example.none"), null);
  // (the registry's or a manifest's text is never in either)
  assert.ok(!JSON.stringify(first).includes("manifest") && !JSON.stringify(one).includes("abi"));
  // (another workspace's answer, or a registry that is not its text, is none)
  assert.equal(readOf(answerOf(reg), "other"), null);
  assert.equal(readOf({ ...(answerOf(reg) as object), registry: " " + canonicalJson(reg) }, WS), null);
});

test("what a page shows is cut where it would not fit, never across a character", () => {
  assert.equal(cut("abc", 2), "ab");
  assert.equal(cut("a𠮷b", 4), "a");
  assert.equal(cut("a𠮷b", 5), "a𠮷");
  assert.equal(cut('a"b', 2), "a");
  assert.equal(cut("a\u0001", 6), "a");
  const long = registryOf([entryOf(1, { manifest: JSON.stringify({ name: "n".repeat(65), summary: "s\u0001" }) })]);
  const r = readOf(answerOf(long), WS)!;
  const v = pluginValue("st1", r, VIEWER, "dev.example.p001")!;
  assert.equal(v.name, "");
  assert.equal(v.summary, "");
});

// ---- the calls ----

type Station = { reg: PluginRegistry; posted: unknown[]; gets: number; onGet?: (n: number) => void; refuse?: number };

function stationOf(reg: PluginRegistry): Station {
  return { reg, posted: [], gets: 0 };
}

const SEED = new Uint8Array(32).fill(7);
const KEY = `ed25519:${hex(ed25519.getPublicKey(SEED))}`;

/// `reg` with its head signed by the owner of `KEY`.
const owned = (reg: PluginRegistry): PluginRegistry => signedHead(reg, KEY, SUB, hex(ed25519.sign(registryHeadPayload(reg), SEED)));

function envOf(st: Station, o: { locked?: boolean; manages?: boolean; owner?: boolean } = {}) {
  const asked: string[] = [];
  let gen = 1;
  let signed = 0;
  let changes = 0;
  const locked = o.locked ?? false;
  const owner = o.owner ?? false;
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
        if (method === "GET") {
          st.gets += 1;
          st.onGet?.(st.gets);
          return Effect.succeed(answerOf(st.reg));
        }
        st.posted.push({ path, body });
        if (st.refuse !== undefined) return Effect.fail(new CoreError(`http_${st.refuse}`, "refused", st.refuse));
        return Effect.succeed({ ok: true });
      }),
    bytes: () => Effect.fail(new CoreError("http_404", "no bytes here", 404)),
    ask: (reason) => Effect.sync(() => void asked.push(reason)),
    signer: () => Effect.succeed({ id: KEY, signBytes: (b: Uint8Array) => (signed++, hex(ed25519.sign(b, SEED))) }),
    changed: () => void changes++,
    ...NO_MODULES,
  };
  return { env, asked, bump: () => gen++, signedCount: () => signed, changes: () => changes };
}

const run = (env: PluginsEnv, name: string, params: Record<string, unknown>) =>
  Effect.runPromise(Effect.result(runPlugin(env, parsePlugin(name, { workspace: WS, station: "st1", ...params })!)));

const err = (r: { _tag: string; failure?: unknown }): CoreError => {
  assert.equal(r._tag, "Failure");
  return r.failure as CoreError;
};

test("outside safe mode an admin turns a plugin off: the registry one epoch on, unsigned", async () => {
  const st = stationOf(registryOf([entryOf(1), entryOf(2)], 4));
  const { env, asked } = envOf(st);
  const r = await run(env, "plugin.setEnabled", { id: "dev.example.p001", enabled: false, expectedEpoch: 4 });
  assert.equal(r._tag, "Success");
  assert.deepEqual(asked, []);
  const [post] = st.posted as { path: string; body: { registry: string; blobs: object; expectedEpoch: number } }[];
  assert.equal(post!.path, "/plugins/install");
  assert.deepEqual(post!.body.blobs, {});
  assert.equal(post!.body.expectedEpoch, 4);
  const sent = parseRegistry(post!.body.registry)!;
  assert.equal(sent.epoch, 5);
  assert.equal(sent.head_sig, null);
  assert.equal(sent.entries[0]!.enabled, false);
});

test("a page showing another epoch changes nothing: refused, never made again over the newer", async () => {
  const st = stationOf(owned(registryOf([entryOf(1)], 6)));
  const { env } = envOf(st, { locked: true, owner: true });
  const e = err(await run(env, "plugin.uninstall", { id: "dev.example.p001", expectedEpoch: 5 }));
  assert.equal(e.code, "plugin_stale");
  assert.equal(st.posted.length, 0);
  // (the station answering 409 to what was sent says the same)
  const st2 = stationOf(registryOf([entryOf(1)], 6));
  st2.refuse = 409;
  const { env: env2 } = envOf(st2);
  assert.equal(err(await run(env2, "plugin.uninstall", { id: "dev.example.p001", expectedEpoch: 6 })).code, "plugin_stale");
});

test("in safe mode an admin, or a device signing for no owner, changes nothing and signs nothing", async () => {
  const st = stationOf(registryOf([entryOf(1)], 2));
  const { env, asked, signedCount } = envOf(st, { locked: true, owner: false, manages: true });
  assert.equal(err(await run(env, "plugin.setEnabled", { id: "dev.example.p001", enabled: false, expectedEpoch: 2 })).code, "plugin_not_signer");
  assert.equal(err(await run(env, "plugin.resignHead", { expectedEpoch: 2 })).code, "plugin_not_signer");
  assert.deepEqual([st.gets, st.posted.length, asked.length, signedCount()], [0, 0, 0, 0]);
  // (outside safe mode a member who manages nothing neither)
  const { env: member } = envOf(st, { manages: false });
  assert.equal(err(await run(member, "plugin.setEnabled", { id: "dev.example.p001", enabled: false, expectedEpoch: 2 })).code, "plugin_forbidden");
});

test("in safe mode an owner's own device asks them, then signs the head a station takes", async () => {
  const st = stationOf(owned(registryOf([entryOf(1), entryOf(2)], 9)));
  const { env, asked } = envOf(st, { locked: true, owner: true });
  const r = await run(env, "plugin.setEnabled", { id: "dev.example.p002", enabled: false, expectedEpoch: 9 });
  assert.equal(r._tag, "Success");
  assert.equal(asked.length, 1);
  const sent = parseRegistry((st.posted[0] as { body: { registry: string } }).body.registry)!;
  assert.equal(sent.epoch, 10);
  assert.equal(sent.head_sig!.key_id, KEY);
  assert.equal(sent.head_sig!.signer_sub, SUB);
  assert.match(sent.head_sig!.sig_hex, /^[0-9a-f]{128}$/);
  assert.ok(ed25519.verify(Buffer.from(sent.head_sig!.sig_hex, "hex"), registryHeadPayload(sent), ed25519.getPublicKey(SEED)));
  // (the same body signed again, at the same epoch)
  const st2 = stationOf(owned(registryOf([entryOf(1)], 3)));
  const { env: env2 } = envOf(st2, { locked: true, owner: true });
  assert.equal((await run(env2, "plugin.resignHead", { expectedEpoch: 3 }))._tag, "Success");
  const again = parseRegistry((st2.posted[0] as { body: { registry: string } }).body.registry)!;
  assert.equal(again.epoch, 3);
  assert.equal(bodySha256(again), bodySha256(st2.reg));
  // (outside safe mode there is no head to sign again)
  const { env: open } = envOf(st2);
  assert.equal(err(await run(open, "plugin.resignHead", { expectedEpoch: 3 })).code, "plugin_not_locked");
});

test("what moved while the person was asked signs nothing", async () => {
  // (the workspace's authGen)
  const st = stationOf(owned(registryOf([entryOf(1)], 2)));
  const a = envOf(st, { locked: true, owner: true });
  a.env.ask = () => Effect.sync(() => a.bump());
  assert.equal(err(await run(a.env, "plugin.uninstall", { id: "dev.example.p001", expectedEpoch: 2 })).code, "auth_stale");
  assert.deepEqual([st.posted.length, a.signedCount()], [0, 0]);
  // (the registry, read again after they answered)
  const st2 = stationOf(owned(registryOf([entryOf(1)], 2)));
  st2.onGet = (n) => {
    if (n === 2) st2.reg = registryOf([entryOf(1, { enabled: false })], 3);
  };
  const b = envOf(st2, { locked: true, owner: true });
  assert.equal(err(await run(b.env, "plugin.uninstall", { id: "dev.example.p001", expectedEpoch: 2 })).code, "plugin_stale");
  assert.deepEqual([st2.posted.length, b.signedCount()], [0, 0]);
  // (the device no longer signing for an owner)
  const st3 = stationOf(owned(registryOf([entryOf(1)], 2)));
  const c = envOf(st3, { locked: true, owner: true });
  c.env.ask = () => Effect.sync(() => void (c.env.owner = () => null));
  assert.equal(err(await run(c.env, "plugin.uninstall", { id: "dev.example.p001", expectedEpoch: 2 })).code, "plugin_not_signer");
  assert.deepEqual([st3.posted.length, c.signedCount()], [0, 0]);
});

test("a quarantine is lifted on its station alone: no epoch, nothing signed, an admin in safe mode too", async () => {
  const st = stationOf(registryOf([entryOf(1)], 2));
  const { env, asked, signedCount } = envOf(st, { locked: true, owner: false, manages: true });
  const r = await run(env, "plugin.clearQuarantine", { id: "dev.example.p001" });
  assert.equal(r._tag, "Success");
  assert.deepEqual(st.posted, [{ path: "/plugins/clear-quarantine", body: { workspace: WS, id: "dev.example.p001" } }]);
  assert.deepEqual([st.gets, asked.length, signedCount()], [0, 0, 0]);
  const { env: member } = envOf(st, { manages: false });
  assert.equal(err(await run(member, "plugin.clearQuarantine", { id: "dev.example.p001" })).code, "plugin_forbidden");
});

test("a plugin no longer there is said so; params missing are refused", async () => {
  const st = stationOf(registryOf([entryOf(1)], 2));
  const { env } = envOf(st);
  assert.equal(err(await run(env, "plugin.setEnabled", { id: "dev.example.gone", enabled: true, expectedEpoch: 2 })).code, "plugin_not_found");
  assert.throws(() => parsePlugin("plugin.setEnabled", { workspace: WS, station: "st1", id: "x", expectedEpoch: 1 }));
  assert.throws(() => parsePlugin("plugin.uninstall", { workspace: WS, station: "ws/st1", id: "x", expectedEpoch: 1 }));
  assert.equal(parsePlugin("plugin.sign", { workspace: WS, station: "st1" }), null);
});

test("in safe mode a registry no owner signed is changed only by signing it again whole", async () => {
  const forged = (reg: PluginRegistry): PluginRegistry => signedHead(reg, KEY, "sub-someone", hex(ed25519.sign(registryHeadPayload(reg), SEED)));
  const tampered = (reg: PluginRegistry): PluginRegistry => ({ ...owned(reg), epoch: reg.epoch });
  const bad = [
    registryOf([entryOf(1), entryOf(2)], 5),
    forged(registryOf([entryOf(1), entryOf(2)], 5)),
    { ...owned(registryOf([entryOf(1), entryOf(2)], 4)), epoch: 5 },
    tampered(registryOf([entryOf(1), entryOf(2, { enabled: false })], 5)),
  ];
  bad[3] = { ...bad[3]!, entries: registryOf([entryOf(1), entryOf(2)], 5).entries };
  for (const reg of bad) {
    assert.equal(headSignedBy(reg, [{ key_id: KEY, sub: SUB }]), false);
    const st = stationOf(reg);
    const { env, asked, signedCount } = envOf(st, { locked: true, owner: true });
    assert.equal(err(await run(env, "plugin.setEnabled", { id: "dev.example.p001", enabled: false, expectedEpoch: 5 })).code, "plugin_head_untrusted");
    assert.equal(err(await run(env, "plugin.uninstall", { id: "dev.example.p002", expectedEpoch: 5 })).code, "plugin_head_untrusted");
    assert.deepEqual([st.posted.length, asked.length, signedCount()], [0, 0, 0]);
    // (signing it again whole is the way out, and says how many plugins it vouches for)
    assert.equal((await run(env, "plugin.resignHead", { expectedEpoch: 5 }))._tag, "Success");
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /2/);
    const sent = parseRegistry((st.posted[0] as { body: { registry: string } }).body.registry)!;
    assert.ok(headSignedBy(sent, [{ key_id: KEY, sub: SUB }]));
  }
});

test("a signature the key did not make signs nothing", async () => {
  const st = stationOf(owned(registryOf([entryOf(1)], 2)));
  const { env } = envOf(st, { locked: true, owner: true });
  const other = new Uint8Array(32).fill(9);
  env.signer = () => Effect.succeed({ id: KEY, signBytes: (b: Uint8Array) => hex(ed25519.sign(b, other)) });
  assert.equal(err(await run(env, "plugin.uninstall", { id: "dev.example.p001", expectedEpoch: 2 })).code, "plugin_not_signer");
  assert.equal(st.posted.length, 0);
});

test("one refused as stale reads the station again; a request whose call no longer stands is not sent", async () => {
  const st = stationOf(registryOf([entryOf(1)], 6));
  const a = envOf(st);
  assert.equal(err(await run(a.env, "plugin.uninstall", { id: "dev.example.p001", expectedEpoch: 5 })).code, "plugin_stale");
  assert.equal(a.changes(), 1);
  const b = envOf(st);
  st.onGet = () => b.bump();
  assert.equal(err(await run(b.env, "plugin.uninstall", { id: "dev.example.p001", expectedEpoch: 6 })).code, "auth_stale");
  assert.equal(st.posted.length, 0);
});

test("a registry is read only as plugin_registry reads it: ids, versions and members as it takes them", () => {
  for (const id of ["dev.example.p001", "a.b", "a_b.c-d"]) assert.ok(isPluginId(id), id);
  for (const id of ["a", "nodot", "-a.b", "a-.b", "a..b", "a.b.", "A.b", "a.b!", `a.${"b".repeat(62)}`, "é.b"]) assert.ok(!isPluginId(id), id);
  for (const v of ["0.1.0", "1.2.3-rc.1", "1.2.3+build.05", "10.20.30-alpha-1"]) assert.ok(isSemver(v), v);
  for (const v of ["1.2", "01.2.3", "1.2.3-01", "1.2.3-", "1.2.3+", "1.2.3-a..b", "1.2.3-é", `1.2.3-${"a".repeat(60)}`]) assert.ok(!isSemver(v), v);
  for (const f of ["sub-lin", "名字", "a".repeat(256)]) assert.ok(isField(f), f);
  for (const f of ["", "a\u0001", "a".repeat(257), "\ud800x"]) assert.ok(!isField(f), f);
  const reg = registryOf([entryOf(1)]);
  for (const e of [{ id: "x".repeat(200) }, { version: "1.2" }, { installed_by: "" }, { approval_sig: { key_id: `ed25519:${"a".repeat(64)}`, signer_sub: "", sig_hex: "b".repeat(128) } }]) {
    assert.equal(parseRegistry(canonicalJson({ ...reg, entries: [{ ...reg.entries[0]!, ...e }] })), null, JSON.stringify(e));
  }
  // (sixty-four ids of 2 KB each, which no station serves, make no page of 141 KB: none at all)
  const long = registryOf(Array.from({ length: 64 }, (_, i) => entryOf(i, { id: `dev.example.${"x".repeat(2000)}${String(i).padStart(3, "0")}` })));
  assert.equal(readOf(answerOf(long), WS), null);
});

test("what a station says beside its registry is kept bounded: its plugins alone, its words cut", () => {
  const reg = registryOf([entryOf(1)]);
  const a = answerOf(reg, { states: { "dev.example.p001": ["invalid", "w".repeat(5000)] }, quarantined: { "dev.example.p001": ["r".repeat(256), 1, 2], "dev.example.other": ["x", 1, 2] } }) as { plugins: unknown[] };
  a.plugins.push(...Array.from({ length: 300 }, (_, i) => ({ id: `dev.example.n${i}`, state: "ready", why: "x".repeat(1000) })));
  const read = readOf(a, WS)!;
  assert.deepEqual([...read.states.keys()], ["dev.example.p001"]);
  assert.equal(read.states.get("dev.example.p001")!.why.length, 1024);
  assert.deepEqual([...read.quarantines.keys()], ["dev.example.p001"]);
  // (a page asked past the last there can be is said as that last one)
  assert.equal(pluginsValue("st1", read, VIEWER, 4294967295).page, 2);
  assert.equal(pluginsValue("st1", read, VIEWER, 4294967295).plugins.length, 0);
});

test("a row names the sidebar applets it was granted alone, ROW_VIEWS at most, none of two that share a title", () => {
  const applet = (id: string, title?: string) => ({ slot: "sidebar_applet", id, ...(title === undefined ? {} : { title }) });
  const views = [{ slot: "message_card", id: "card", mime: "text/x", title: "Card" }, applet("counter", "Counter"), applet("Bad-Id", "Bad"), { slot: "settings_panel", id: "panel", title: "Panel" }, applet("second", "Second"), applet("third", "Third")];
  const give = (...titles: string[]): [string, string[]][] => titles.map((t) => ["ui.view", ["sidebar_applet", t]]);
  const rows: [unknown[], [string, string[]][], string[]][] = [
    [views, give("Counter", "Bad", "Second", "Third"), ["counter", "second"]],
    // (granted in part, or nothing at all: what was not granted is named nowhere)
    [views, give("Third"), ["third"]],
    [views, [], []],
    // (another slot's grant of that title, and a grant of another shape, give no applet)
    [views, [["ui.view", ["message_card", "Counter"]], ["ui.view", ["sidebar_applet"]], ["ui.view", ["sidebar_applet", "Counter", "x"]], ["tool", ["sidebar_applet", "Counter"]]], []],
    // (two of one title cannot be told apart by a grant: neither)
    [[applet("a", "Same"), applet("b", "Same"), applet("c", "Other")], give("Same", "Other"), ["c"]],
    // (no title is the empty one)
    [[applet("a")], give(""), ["a"]],
  ];
  const reg = registryOf(rows.map(([v, grants], i) => entryOf(i, { manifest: manifestOf(`dev.example.p00${i}`, { views: v }), grants })));
  const read = readOf(answerOf(reg), WS)!;
  assert.equal(ROW_VIEWS, 2);
  assert.deepEqual(pluginsValue("st1", read, VIEWER, 0).plugins.map((p) => p.views), rows.map((r) => r[2]));
  assert.deepEqual(pluginValue("st1", read, VIEWER, "dev.example.p000")!.views, ["counter", "second"]);
  assert.deepEqual(pluginValue("st1", read, VIEWER, "dev.example.p002")!.views, []);
});
