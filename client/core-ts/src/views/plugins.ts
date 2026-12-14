// A workspace's plugins on one of its stations: the `plugins { workspace, station, page? }` and `plugin { workspace,
// station, id }` topics (SENSITIVE) and the `plugin.*` calls, 1:1 with the Pion core's `cc_plugins.pion`.
//
// What a station has is read whole (`GET /plugins`, its member door: pion/station-host host_sessions `plugins_door.pion`)
// only while a page shows it: as one is shown, as the station's stream opens or comes back while it is, after each
// change made here and after one refused as stale. Nothing else reads it, and no event tells of it. What each read said
// is kept in memory under the `authGen` of its workspace it was read in, shown only while that stands and the station
// is still the workspace's (plugins-view.ts makes the values of it); a station's refusal of the read (a 4xx: one from
// before plugins, a member no longer let in) is said, never waited on.
//
// A change is a whole registry made here (plugin-registry.ts) and taken by the station only at `expectedEpoch + 1` (or,
// signed again, at `expectedEpoch`): the registry is read afresh, and where its epoch is not the one the page showed
// the call is refused (`plugin_stale`) and never made again over the newer one. In safe mode only an owner's own
// trusted device changes it (`ownerSignerHere`, what the station takes a head signature from), and only a registry
// whose head an owner the lock here names signed (`ownerKeysHere`, `headSignedBy`): a station never gets an owner to
// sign what it made up by asking them to turn a plugin off. A head no owner signed is signed again only by
// `plugin.resignHead`, which says how many plugins it vouches for. The person is asked first (`askPerson`); after they
// answered, the account, the workspace's `authGen`, the lock's head, the owner's keys and the registry are all looked at
// again, and anything moved stops the call before anything is signed. The signature is the lock's signing key over
// `registryHeadPayload` alone, checked against that key before it goes: nothing else can be signed through here. A
// quarantine is this station's alone: lifting it changes no epoch and signs nothing (`POST /plugins/clear-quarantine`,
// an owner or admin). Every station request goes only while what the call was asked under stands (`guard`).
//
// An agent's ask to install a plugin (`plugin.inspectAsk`, `plugin.approveInstall`, `plugin.rejectInstall`; pion/station-host
// host_plugins `asks.pion`) is read whole here before anything is shown or signed: its row, its manifest and its
// module a piece at a time (`moduleOf`), each byte hashed against the row (plugin-asks.ts). The app works out what the
// plugin may do from the manifest's text this device read; an approval names the grants the person saw. The registry
// it makes is a change as any other (the epoch, safe mode's owner, the person asked, everything looked at again), the
// entry's install approval signed before its head, and sent as `{registry, ask, expectedEpoch}`: the module is never
// sent back.
//
// An installed plugin's module for the app to run (`plugin.module`) is plugin-module.ts's, on the registry held here.
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import { handlers } from "../core/execute.ts";
import type { Owner } from "../core/routing.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { Signer } from "../lock.ts";
import { type OwnerKey, type PluginRegistry, canonicalJson, headSignedBy, registryHeadPayload, signedHead, unsigned, withEnabled, without } from "../plugin-registry.ts";
import { type PluginsRead, type PluginsViewer, pluginValue, pluginsValue, readOf } from "../plugins-view.ts";
import type { Topic } from "../protocol.ts";
import { StationAddr } from "../station/addr.ts";
import { get, hex, isObject, parseJson, sha256 } from "../util.ts";

type AskCall = Extract<PluginCall, { kind: "inspectAsk" | "approveInstall" | "rejectInstall" }>;
import { type ModuleKeep, modulesOf, pruneWorkspace, runModule } from "./plugin-module.ts";
import { installStt, runSttOf } from "./plugin-stt.ts";
import { askPerson, held, ownerKeysHere, ownerSignerHere, signsAs } from "./lock.ts";
import { type PluginCall, missing } from "../plugin-parse.ts";
import { type AskRow, MAX_CHUNK, MAX_MANIFEST_BYTES, MAX_MODULE_BYTES, approvedRegistry, askRowOf, entryPayload, manifestIsAsked, pieceOk, signedOk, withApproval } from "../plugin-asks.ts";
import { headerOf, httpError } from "../station/requests.ts";

/// What a station said last (`read` null: an answer that was no registry, or a refusal of the read), in the `authGen`
/// it was read in.
type Held = { read: PluginsRead | null; gen: number };

type State = {
  held: Map<string, Held>;
  /// The reads under way, and those asked while one was (one after it).
  reading: Set<string>;
  again: Set<string>;
  /// Moved on by each change made here: a read begun before it is older than what the change made.
  turn: Map<string, number>;
};

const states = new WeakMap<Inner, State>();
const stateOf = (inner: Inner): State => {
  let s = states.get(inner);
  if (s === undefined) states.set(inner, (s = { held: new Map(), reading: new Set(), again: new Set(), turn: new Map() }));
  return s;
};

const authGen = (inner: Inner, ws: string): number => inner.store.authGen.workspaceAuthGen(ws);
const isPluginTopic = (topic: Topic): boolean => topic.topic === "plugins" || topic.topic === "plugin";
const addressOf = (topic: Topic): string | null => {
  const ws = topic.workspace;
  const st = topic.station;
  return typeof ws === "string" && typeof st === "string" && ws !== "" && st !== "" && !st.includes("/") ? `${ws}/${st}` : null;
};
const tell = (inner: Inner, address: string): void =>
  inner.store.invalidateAll((topic) => isPluginTopic(topic) && addressOf(topic) === address);

/// Whether station `id` is one of workspace `ws`'s as the workspace's view lists it now.
function listed(inner: Inner, ws: string, id: string): boolean {
  const view = inner.data.shared({ topic: "workspace", workspace: ws });
  return isObject(view) && Array.isArray(view.stations) && view.stations.some((s) => isObject(s) && s.id === id);
}

/// A station's plugins read whole: one read at a time, one asked meanwhile after it; an answer is taken only while the
/// workspace's `authGen` and the station's turn are what they were as it was asked. A 4xx is kept as a read that says
/// nothing (the topic says so); a station not reached keeps what it said before.
function read(inner: Inner, address: string): void {
  const s = stateOf(inner);
  if (s.reading.has(address)) {
    s.again.add(address);
    return;
  }
  let at: StationAddr;
  try {
    at = StationAddr.parse(address);
  } catch {
    return;
  }
  const gen = authGen(inner, at.workspace);
  const turn = s.turn.get(address) ?? 0;
  const stands = () => authGen(inner, at.workspace) === gen && (s.turn.get(address) ?? 0) === turn;
  s.reading.add(address);
  const take = (r: PluginsRead | null) =>
    Effect.sync(() => {
      if (!stands()) return;
      heldNow(inner, address, at.workspace, r, gen);
    });
  const asked = Effect.matchEffect(inner.stations.requests.call(at, "GET", "/plugins", null, { quiet: true, guard: stands }), {
    onSuccess: (answer) => take(readOf(answer, at.workspace)),
    onFailure: (e) => (e.status !== undefined && e.status >= 400 && e.status < 500 ? take(null) : Effect.void),
  });
  inner.runner.fork(
    Effect.ensuring(
      asked,
      Effect.sync(() => {
        s.reading.delete(address);
        if (s.again.delete(address)) read(inner, address);
      }),
    ),
  );
}

/// What station `address` said (`r`) held in `gen`, said to what shows it; a registry read lets go of the modules kept
/// here of its workspace that no registry held of it names any longer (plugin-module.ts).
function heldNow(inner: Inner, address: string, ws: string, r: PluginsRead | null, gen: number): void {
  const s = stateOf(inner);
  s.held.set(address, { read: r, gen });
  tell(inner, address);
  const sub = inner.workspaces.owner(ws);
  if (r === null || sub === null) return;
  const shas = new Set<string>();
  for (const [at, h] of s.held) {
    if (at.startsWith(`${ws}/`) && h.gen === gen && h.read !== null) for (const e of h.read.registry.entries) shas.add(e.wasm_sha256);
  }
  pruneWorkspace(inner, sub, ws, shas);
}

/// What this device may do with workspace `ws`'s plugins.
export function viewerOf(inner: Inner, ws: string): PluginsViewer & { manages: boolean } {
  const locked = signsAs(inner, ws).locked;
  const role = get(inner.data.shared({ topic: "workspace", workspace: ws }), "role");
  const manages = role === "owner" || role === "admin";
  const canSign = locked && ownerSignerHere(inner, ws) !== null;
  return { locked, canSign, canWrite: locked ? canSign : manages, manages };
}

function owner(inner: Inner): Owner {
  const shown = (topic: Topic) => {
    const address = addressOf(topic);
    if (address !== null && inner.stations.reachable(address)) read(inner, address);
  };
  return {
    owns: isPluginTopic,
    start: shown,
    resume: shown,
    compute: (topic) => {
      const address = addressOf(topic);
      if (address === null) return { err: missing("station") };
      const ws = String(topic.workspace);
      const station = String(topic.station);
      const s = stateOf(inner);
      // (a station no longer the workspace's says nothing more of its plugins: what it said is let go of)
      if (!listed(inner, ws, station)) {
        s.held.delete(address);
        return undefined;
      }
      const h = s.held.get(address);
      if (h === undefined || h.gen !== authGen(inner, ws)) return undefined;
      if (h.read === null) return { err: unreadable() };
      const viewer = viewerOf(inner, ws);
      const v = { locked: viewer.locked, canWrite: viewer.canWrite, canSign: viewer.canSign };
      if (topic.topic === "plugins") return { ok: pluginsValue(station, h.read, v, typeof topic.page === "number" ? topic.page : 0) };
      return { ok: pluginValue(station, h.read, v, String(topic.id)) };
    },
  };
}

// ---- the calls ----

/// What a call reads and does, as `install` gives it of the core (tests give their own).
export type PluginsEnv = {
  /// The account `ws` is signed in as here; its `authGen`; the head of its lock held here.
  sub(ws: string): string | null;
  gen(ws: string): number;
  head(ws: string): string | null;
  viewer(ws: string): PluginsViewer & { manages: boolean };
  /// The owner this device signs for in `ws` now (`ownerSignerHere`), and every owner's key that approves there
  /// (`ownerKeysHere`).
  owner(ws: string): { sub: string; key: string } | null;
  owners(ws: string): OwnerKey[];
  /// A request to the station, sent only while `guard` says what it was asked under stands.
  call(at: StationAddr, method: string, path: string, body: unknown, guard: () => boolean): Effect.Effect<unknown, CoreError>;
  /// A station's bytes asked (`GET`, sent only while `guard` stands), `most` of them at most (more: `too_large`, the
  /// read stopped there): a 200's body and its `stillfail-total` (`totalOf`); another 2xx `bad_response`; any other
  /// answer its refusal (`httpError`).
  bytes(at: StationAddr, path: string, guard: () => boolean, most: number): Effect.Effect<{ total: number | null; body: Uint8Array }, CoreError>;
  /// The person asked (`askPerson`).
  ask(reason: string): Effect.Effect<void, CoreError>;
  /// The lock's signing key of this device: its id and how it signs bytes.
  signer(): Effect.Effect<{ id: string; signBytes(bytes: Uint8Array): string } | null, CoreError>;
  /// What the station has is to be read again (a change was made, or one was refused as stale).
  changed(address: string): void;
  /// What station `address` said as the topics hold it, in the workspace's `authGen` now and of a station still the
  /// workspace's (null: nothing held); a read made for a call held so, while `gen` stands.
  held(address: string): PluginsRead | null;
  hold(address: string, read: PluginsRead, gen: number): void;
  /// What this device keeps of plugins' modules (`plugin.module`).
  modules: ModuleKeep;
  /// A speech-to-text session's call (views/plugin-stt.ts; tests of the rest give none).
  stt?: (c: Extract<PluginCall, { kind: "sttStart" | "sttAudio" | "sttEnd" }>) => Effect.Effect<unknown, CoreError>;
};

const stale = () => new CoreError("plugin_stale", t("core-misc.plugin.stale"), 409);
const notSigner = () => new CoreError("plugin_not_signer", t("core-misc.plugin.notSigner"), 403);
const notManager = () => new CoreError("plugin_forbidden", t("core-misc.plugin.notManager"), 403);
const untrusted = () => new CoreError("plugin_head_untrusted", t("core-misc.plugin.headUntrusted"), 403);
const unreadable = () => new CoreError("plugins_unreadable", t("core-misc.plugin.unreadable"));
const refusedAs = (e: CoreError): CoreError => (e.status === 409 ? stale() : e);

/// The change `c` makes of `reg`; why not where it makes none.
function changed(c: Exclude<PluginCall, { kind: "clearQuarantine" | "module" | "sttStart" | "sttAudio" | "sttEnd" } | AskCall>, reg: PluginRegistry): PluginRegistry | CoreError {
  if (c.kind === "resignHead") return unsigned(reg);
  const out = c.kind === "setEnabled" ? withEnabled(reg, c.id, c.enabled) : without(reg, c.id);
  if (out !== null) return out;
  return reg.entries.some((e) => e.id === c.id) ? stale() : new CoreError("plugin_not_found", t("core-misc.plugin.notFound"), 404);
}

/// A `plugin.*` call run: `{ epoch }` of the registry the station took, `{ id }` of a quarantine lifted; an ask's as
/// `runAsk` says; a module's as `runModule` (plugin-module.ts) says.
export function runPlugin(env: PluginsEnv, c: PluginCall): Effect.Effect<unknown, CoreError> {
  // (a speech-to-text session's calls are plugin-stt.ts's)
  if (c.kind === "sttStart" || c.kind === "sttAudio" || c.kind === "sttEnd") {
    return env.stt === undefined ? Effect.fail(new CoreError("unknown_call", t("core-misc.params.missing", { field: "stt" }))) : env.stt(c);
  }
  const address = `${c.workspace}/${c.station}`;
  const ran = c.kind === "module" ? runModule(env, c) : c.kind === "inspectAsk" || c.kind === "approveInstall" || c.kind === "rejectInstall" ? runAsk(env, c) : run(env, c);
  // (one refused as stale: what the station has now is read, so the page shows it)
  return Effect.tapError(ran, (e) => Effect.sync(() => e.code === "plugin_stale" && env.changed(address)));
}

function run(env: PluginsEnv, c: Exclude<PluginCall, AskCall | { kind: "module" | "sttStart" | "sttAudio" | "sttEnd" }>): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const ws = c.workspace;
    const address = `${ws}/${c.station}`;
    let at: StationAddr;
    try {
      at = StationAddr.parse(address);
    } catch {
      return yield* Effect.fail(missing("station"));
    }
    const sub = env.sub(ws);
    const gen = env.gen(ws);
    const head = env.head(ws);
    // (what the call was asked under: the account, the workspace's authGen and its lock's head, unmoved)
    const stands = () => sub !== null && env.sub(ws) === sub && env.gen(ws) === gen && env.head(ws) === head;
    const standing = Effect.suspend(() => (stands() ? Effect.void : Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")))));
    const fresh = Effect.flatMap(env.call(at, "GET", "/plugins", null, stands), (answer) => {
      const r = readOf(answer, ws);
      return r === null ? Effect.fail(unreadable()) : Effect.succeed(r);
    });
    yield* standing;
    const viewer = env.viewer(ws);
    if (c.kind === "clearQuarantine") {
      if (!viewer.manages) return yield* Effect.fail(notManager());
      yield* Effect.mapError(env.call(at, "POST", "/plugins/clear-quarantine", { workspace: ws, id: c.id }, stands), refusedAs);
      env.changed(address);
      return { id: c.id };
    }
    if (!viewer.canWrite) return yield* Effect.fail(viewer.locked ? notSigner() : notManager());
    if (c.kind === "resignHead" && !viewer.locked) return yield* Effect.fail(new CoreError("plugin_not_locked", t("core-misc.plugin.notLocked")));
    const first = yield* fresh;
    yield* standing;
    // (the page showed another epoch: what it asked is never made again over the newer one)
    if (first.registry.epoch !== c.expectedEpoch) return yield* Effect.fail(stale());
    // (a change in safe mode only of what an owner signed: anything else is signed again only as such)
    const vouched = (r: PluginRegistry) => c.kind === "resignHead" || headSignedBy(r, env.owners(ws));
    if (viewer.locked && !vouched(first.registry)) return yield* Effect.fail(untrusted());
    const made = changed(c, first.registry);
    if (made instanceof CoreError) return yield* Effect.fail(made);
    let registry = made;
    if (viewer.locked) {
      const n = String(first.registry.entries.length);
      yield* env.ask(c.kind === "resignHead" ? t("core-misc.plugin.reason.resign", { count: n }) : t("core-misc.plugin.reason.change", { name: c.id }));
      // (everything looked at again once they answered: anything moved signs nothing)
      yield* standing;
      const by = env.owner(ws);
      if (!env.viewer(ws).locked || by === null) return yield* Effect.fail(notSigner());
      const again = yield* fresh;
      yield* standing;
      if (canonicalJson(again.registry) !== canonicalJson(first.registry)) return yield* Effect.fail(stale());
      if (!vouched(again.registry)) return yield* Effect.fail(untrusted());
      const signer = yield* env.signer();
      yield* standing;
      if (signer === null || signer.id !== by.key || env.owner(ws)?.key !== signer.id) return yield* Effect.fail(notSigner());
      registry = signedHead(made, signer.id, by.sub, signer.signBytes(registryHeadPayload(made)));
      // (what the key answered is checked against it before it goes: a signer that signed with another key signs nothing)
      if (!headSignedBy(registry, [{ key_id: signer.id, sub: by.sub }])) return yield* Effect.fail(notSigner());
    }
    yield* standing;
    yield* Effect.mapError(env.call(at, "POST", "/plugins/install", { registry: canonicalJson(registry), blobs: {}, expectedEpoch: c.expectedEpoch }, stands), refusedAs);
    env.changed(address);
    return { epoch: registry.epoch };
  });
}

// ---- an agent's asks ----

const askGone = () => new CoreError("plugin_ask_gone", t("core-misc.plugin.askGone"), 410);
const askChanged = () => new CoreError("plugin_ask_hash", t("core-misc.plugin.askHash"), 409);
const tampered = () => new CoreError("plugin_tampered", t("core-misc.plugin.tampered"), 409);
const notGrants = () => new CoreError("plugin_grants", t("core-misc.plugin.grants"), 400);
/// A station's refusal of what an ask asks of it: gone (410), its bytes changed there, a stale epoch (any other 409).
const askRefusedAs = (e: CoreError): CoreError =>
  e.code === "too_large" ? tampered() : e.code === "plugin_ask_gone" || e.status === 410 ? askGone() : e.code === "plugin_ask_hash" ? askChanged() : refusedAs(e);

/// What a station's `stillfail-total` says (`header_int`): 1 to 16 decimal digits, spaces around, else nothing.
export function totalOf(h: string | undefined): number | null {
  const v = h?.trim();
  return v !== undefined && /^[0-9]{1,16}$/.test(v) ? Number(v) : null;
}

/// A module read a piece at a time (`GET /plugins/module?<key>&offset=`, `key` `ask=<id>` or `sha256=<hex>`) and taken
/// only as `size` bytes hashing to `sha`: each piece exactly as long as it is there, its station saying the size
/// asked, 16 at most; anything else refused (`plugin_tampered`) before it is used.
export function moduleOf(env: PluginsEnv, at: StationAddr, key: string, size: number, sha: string, guard: () => boolean): Effect.Effect<Uint8Array, CoreError> {
  return Effect.gen(function* () {
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_MODULE_BYTES) return yield* Effect.fail(tampered());
    const out = new Uint8Array(size);
    for (let offset = 0; offset < size; offset += MAX_CHUNK) {
      const piece = yield* Effect.mapError(env.bytes(at, `/plugins/module?${key}&offset=${offset}`, guard, MAX_CHUNK), askRefusedAs);
      if (!pieceOk(size, offset, piece.total, piece.body.length)) return yield* Effect.fail(tampered());
      out.set(piece.body, offset);
    }
    if (hex(sha256(out)) !== sha) return yield* Effect.fail(tampered());
    return out;
  });
}

/// Pending ask `id` read whole and checked here: its row, its manifest's text and its module, each byte hashed against
/// the row and the manifest naming the plugin, version and module the row does. `shown`: what `inspectAsk` showed the
/// person, which the row must still name before anything more is read (`plugin_ask_hash`: the station put another
/// package under the same ask).
function askRead(env: PluginsEnv, at: StationAddr, id: string, guard: () => boolean, shown: { kind: string; manifestSha256: string; wasmSha256: string } | null): Effect.Effect<{ row: AskRow; manifest: string }, CoreError> {
  return Effect.gen(function* () {
    const listed = yield* Effect.mapError(env.call(at, "GET", "/plugins/asks", null, guard), askRefusedAs);
    const row = askRowOf(listed, at.workspace, id);
    if (row === null) return yield* Effect.fail(askGone());
    if (row === "bad") return yield* Effect.fail(tampered());
    if (shown !== null && (row.kind !== shown.kind || row.manifestSha256 !== shown.manifestSha256 || row.wasmSha256 !== shown.wasmSha256)) return yield* Effect.fail(askChanged());
    const m = yield* Effect.mapError(env.bytes(at, `/plugins/asks/${id}/manifest`, guard, MAX_MANIFEST_BYTES), askRefusedAs);
    const manifest = manifestIsAsked(row, m.body);
    if (manifest === null) return yield* Effect.fail(tampered());
    yield* moduleOf(env, at, `ask=${id}`, row.wasmSize, row.wasmSha256, guard);
    return { row, manifest };
  });
}

/// `plugin.inspectAsk`, `plugin.approveInstall`, `plugin.rejectInstall`: what an ask is, read and checked here (its
/// row, the manifest's text for the app to work out what it may do, and for one approved again the grants it has); the
/// registry it makes installed (`{ epoch, ask, askClosed }`); or it rejected (`{ ask }`).
function runAsk(env: PluginsEnv, c: AskCall): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const ws = c.workspace;
    const address = `${ws}/${c.station}`;
    let at: StationAddr;
    try {
      at = StationAddr.parse(address);
    } catch {
      return yield* Effect.fail(missing("station"));
    }
    const sub = env.sub(ws);
    const gen = env.gen(ws);
    const head = env.head(ws);
    const stands = () => sub !== null && env.sub(ws) === sub && env.gen(ws) === gen && env.head(ws) === head;
    const standing = Effect.suspend(() => (stands() ? Effect.void : Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")))));
    const fresh = Effect.flatMap(env.call(at, "GET", "/plugins", null, stands), (answer) => {
      const r = readOf(answer, ws);
      return r === null ? Effect.fail(unreadable()) : Effect.succeed(r);
    });
    yield* standing;
    const viewer = env.viewer(ws);
    if (c.kind === "rejectInstall") {
      if (!viewer.manages) return yield* Effect.fail(notManager());
      yield* Effect.mapError(env.call(at, "POST", `/plugins/asks/${c.ask}/reject`, null, stands), askRefusedAs);
      return { ask: c.ask };
    }
    if (c.kind === "approveInstall" && !viewer.canWrite) return yield* Effect.fail(viewer.locked ? notSigner() : notManager());
    const { row, manifest } = yield* askRead(env, at, c.ask, stands, c.kind === "approveInstall" ? c.shown : null);
    yield* standing;
    if (c.kind === "inspectAsk") {
      let granted: { grantedCaps: string; tier: string } | null = null;
      if (row.kind === "reapprove") {
        const read = yield* fresh;
        yield* standing;
        // (in safe mode only grants an owner signed are shown: never those of a registry a station made up)
        if (viewer.locked && !headSignedBy(read.registry, env.owners(ws))) return yield* Effect.fail(untrusted());
        const e = read.registry.entries.find((x) => x.id === row.pluginId);
        if (e === undefined || e.manifest_sha256 !== row.manifestSha256 || e.wasm_sha256 !== row.wasmSha256 || e.version !== row.version || e.wasm_size !== row.wasmSize) return yield* Effect.fail(stale());
        granted = { grantedCaps: e.granted_caps, tier: e.tier };
      }
      return {
        ask: row.id, kind: row.kind, pluginId: row.pluginId, version: row.version, reason: row.reason, wasmSize: row.wasmSize,
        manifestSha256: row.manifestSha256, wasmSha256: row.wasmSha256, expectedEpoch: row.expectedEpoch, expiresAt: row.expiresAt, manifest,
        grantedCaps: granted?.grantedCaps ?? null, tier: granted?.tier ?? null,
      };
    }
    const expected = c.expectedEpoch ?? row.expectedEpoch;
    const first = yield* fresh;
    yield* standing;
    if (first.registry.epoch !== expected) return yield* Effect.fail(stale());
    if (viewer.locked && !headSignedBy(first.registry, env.owners(ws))) return yield* Effect.fail(untrusted());
    const by = viewer.locked ? env.owner(ws) : null;
    const installer = by?.sub ?? sub;
    if (installer === null || (viewer.locked && by === null)) return yield* Effect.fail(notSigner());
    const made = approvedRegistry(first.registry, row, manifest, { grantedCaps: c.grantedCaps, tier: c.tier }, installer);
    if (made === "plugin_stale") return yield* Effect.fail(stale());
    if (made === "plugin_grants") return yield* Effect.fail(notGrants());
    let registry = made;
    if (viewer.locked) {
      yield* env.ask(t(row.kind === "reapprove" ? "core-misc.plugin.reason.reapprove" : "core-misc.plugin.reason.install", { name: row.pluginId, version: row.version }));
      // (everything looked at again once they answered: anything moved signs nothing)
      yield* standing;
      const now = env.owner(ws);
      if (!env.viewer(ws).locked || now === null || now.sub !== installer || now.key !== by!.key) return yield* Effect.fail(notSigner());
      const again = yield* fresh;
      yield* standing;
      if (canonicalJson(again.registry) !== canonicalJson(first.registry)) return yield* Effect.fail(stale());
      if (!headSignedBy(again.registry, env.owners(ws))) return yield* Effect.fail(untrusted());
      const signer = yield* env.signer();
      yield* standing;
      if (signer === null || signer.id !== now.key || env.owner(ws)?.key !== signer.id) return yield* Effect.fail(notSigner());
      // (the install, then the head over it: each checked against the key before it goes)
      const payload = entryPayload(made, row.pluginId)!;
      const approval = signer.signBytes(payload);
      if (!signedOk(payload, signer.id, approval)) return yield* Effect.fail(notSigner());
      const approved = withApproval(made, row.pluginId, signer.id, now.sub, approval);
      registry = signedHead(approved, signer.id, now.sub, signer.signBytes(registryHeadPayload(approved)));
      if (!headSignedBy(registry, [{ key_id: signer.id, sub: now.sub }])) return yield* Effect.fail(notSigner());
    }
    yield* standing;
    const body = { registry: canonicalJson(registry), ask: row.id, expectedEpoch: expected };
    const said = yield* Effect.mapError(env.call(at, "POST", "/plugins/install", body, stands), askRefusedAs);
    env.changed(address);
    // (installed, the ask not closed there: the same request again finds the registry there and only closes it)
    let askClosed = get(said, "askClosed") !== false;
    if (!askClosed) {
      askClosed = yield* Effect.orElseSucceed(Effect.map(env.call(at, "POST", "/plugins/install", body, stands), (again) => get(again, "askClosed") !== false), () => false);
    }
    return { epoch: registry.epoch, ask: row.id, askClosed };
  });
}

function envOf(inner: Inner): PluginsEnv {
  return {
    sub: (ws) => inner.workspaces.owner(ws),
    gen: (ws) => authGen(inner, ws),
    head: (ws) => held(inner, ws)?.head?.hash ?? null,
    viewer: (ws) => viewerOf(inner, ws),
    owner: (ws) => ownerSignerHere(inner, ws),
    owners: (ws) => ownerKeysHere(inner, ws),
    call: (at, method, path, body, guard) => inner.stations.requests.call(at, method, path, body, { guard }),
    bytes: (at, path, guard, most) =>
      Effect.flatMap(inner.stations.requests.exchange(at, "GET", path, [], new Uint8Array(0), false, null, undefined, undefined, undefined, undefined, false, false, guard, most), (r) => {
        if (r.status >= 200 && r.status < 300 && r.status !== 200) return Effect.fail(new CoreError("bad_response", t("station.core.invalidReply")));
        if (r.status !== 200) {
          const data = parseJson(r.body);
          return Effect.fail(httpError(r.status, data === undefined ? {} : data));
        }
        return Effect.succeed({ total: totalOf(headerOf(r.headers, "stillfail-total")), body: r.body });
      }),
    // (`askPerson`, as every write the person signs here asks: a host with no lock screen to ask by (`no_device_lock`)
    // asks nobody, as passwords and rigs do; one that asks and is refused, cancelled or answers nothing signs nothing)
    ask: (reason) => askPerson(inner, reason, "plugin_refused"),
    signer: () => Signer.load(inner.host),
    changed: (address) => {
      const s = stateOf(inner);
      s.turn.set(address, (s.turn.get(address) ?? 0) + 1);
      read(inner, address);
    },
    held: (address) => {
      const at = address.indexOf("/");
      const ws = address.slice(0, at);
      const h = stateOf(inner).held.get(address);
      return h !== undefined && h.read !== null && h.gen === authGen(inner, ws) && listed(inner, ws, address.slice(at + 1)) ? h.read : null;
    },
    hold: (address, r, gen) => {
      const ws = address.slice(0, address.indexOf("/"));
      if (authGen(inner, ws) === gen) heldNow(inner, address, ws, r, gen);
    },
    modules: modulesOf(inner),
    stt: (c) => runSttOf(inner, c),
  };
}

export function install(inner: Inner): void {
  // (the core the call came to, never one closed over here: a process may run more than one)
  handlers.plugin = (core, call) => runPlugin(envOf(core), (call as { kind: "plugin"; call: PluginCall }).call);
  installStt(inner);
  inner.stations.also.push({
    // (a stream opening, or coming back, while a page shows the station's plugins: what changed while it was away)
    read: (address) =>
      Effect.sync(() => {
        if (inner.store.liveTopics().some((topic) => isPluginTopic(topic) && addressOf(topic) === address && inner.store.inUse(topic))) read(inner, address);
      }),
    event: () => {},
    resume: true,
  });
  inner.router.owners.push(owner(inner));
}
