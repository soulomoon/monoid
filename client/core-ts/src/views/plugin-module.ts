// An installed workspace plugin's module on this device: the `plugin.module { workspace, station, id, sha256 }` call,
// 1:1 with the Pion core's `cc_plugin_module.pion`, for the app to load it (pion/app's plugin view host asks its bytes
// beside the answer, `bytes: true`, and hashes them again before it runs it; no module goes through a call's JSON).
//
// Nothing is answered but the module the station's registry names for that plugin now, as this device holds it: the
// registry as the `plugins` topics read it (`held`, else read afresh and held so), in safe mode only one whose head an
// owner the lock here names signed; the entry there, turned on and `ready` on the station, naming exactly `sha256`.
// Then it is kept as the account's, under its workspace (`pluginKeptId`: one account's or workspace's never another's,
// the same bytes or not), in the device's kept files (drive-kept.ts, kind `plugin`, PLUGINS_MAX for all of them, the
// least lately read let go first), its bytes a value of the host's storage (written whole and renamed over by the
// shell, `storage.set`). Kept, it is read back and hashed again before it is answered (by the host off the core's
// thread where it can, `storageGetVerified`), and written down as read now; anything else of it is let go and it is
// read again of the station (one whose bytes are still being written is not taken as kept: never let go). Not
// kept, it is read a piece at a time (`moduleOf`: each piece as long as it is there, the station saying the size, 16
// at most, all of it hashing to `sha256`), and only then kept: a module refused is never kept. Answered `{ path,
// sha256, size, cached, manifest, granted }` (the entry's manifest text and its grants' (`granted_caps`): the app audits
// the module against the one cut to the other, `plugin_proto` `effective_manifest`); a host that keeps no files (a web page, a database that would not open) has `path` null and the bytes beside the
// answer, as `fonts.file` gives them, and so does a call asking `bytes: true` (an app that reads no file by its path).
//
// What is kept goes with what it was kept for: an account signed out (`forgetAccount`), a workspace left
// (`forgetWorkspace`), and a module no registry of the workspace held here names any longer, as a station's registry is
// read (`pruneWorkspace`).
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import { pluginKeptFrom, pluginKeptId } from "../drive-kept.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { type PluginCall, missing } from "../plugin-parse.ts";
import { type InstalledPlugin, headSignedBy } from "../plugin-registry.ts";
import { type PluginsRead, readOf } from "../plugins-view.ts";
import { Beside } from "../protocol.ts";
import { StationAddr } from "../station/addr.ts";
import { hex, sha256 } from "../util.ts";
import { type PluginsEnv, moduleOf } from "./plugins.ts";

export type ModuleCall = Extract<PluginCall, { kind: "module" }>;

/// What this device keeps of plugins' modules (`modulesOf` of the core's kept files; tests give their own).
export type ModuleKeep = {
  /// The module kept as `id`, whole at `size` bytes, read back: its bytes, whether the host already found them to hash
  /// to `sha`, and where it is as a file (null: not one); "damaged" where anything of it is not so; null where none is.
  get(id: string, size: number, sha: string): Effect.Effect<{ bytes: Uint8Array; verified: boolean; path: string | null } | "damaged" | null>;
  /// `bytes` kept as `id`: whether they were, and where as a file (null: not one).
  put(id: string, bytes: Uint8Array): Effect.Effect<{ kept: boolean; path: string | null }>;
  forget(id: string): Effect.Effect<void>;
  /// `id` written down as read now (its place in PLUGINS_MAX's least lately read).
  touch(id: string): Effect.Effect<void>;
};

const notRunnable = () => new CoreError("plugin_not_runnable", t("core-misc.plugin.notRunnable"), 409);
const tamperedModule = () => new CoreError("plugin_tampered", t("core-misc.plugin.moduleTampered"), 409);

/// The entry of `read` the call may be given the module of; why not where none.
export function usableEntry(read: PluginsRead, c: ModuleCall, locked: boolean, owners: Parameters<typeof headSignedBy>[1]): InstalledPlugin | CoreError {
  // (in safe mode only what an owner signed: never a module a station's registry of its own names)
  if (locked && !headSignedBy(read.registry, owners)) return new CoreError("plugin_head_untrusted", t("core-misc.plugin.headUntrusted"), 403);
  const e = read.registry.entries.find((x) => x.id === c.id);
  if (e === undefined) return new CoreError("plugin_not_found", t("core-misc.plugin.notFound"), 404);
  if (e.wasm_sha256 !== c.sha256) return new CoreError("plugin_stale", t("core-misc.plugin.stale"), 409);
  if (!e.enabled || read.states.get(e.id)?.state !== "ready") return notRunnable();
  return e;
}

/// `plugin.module`: where the module is kept here (`{ path, sha256, size, cached, manifest, granted }`), read of the station first where
/// it is not kept whole and as it should be.
export function runModule(env: PluginsEnv, c: ModuleCall): Effect.Effect<unknown, CoreError> {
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
    yield* standing;
    let read = env.held(address);
    if (read === null) {
      const answer = yield* env.call(at, "GET", "/plugins", null, stands);
      yield* standing;
      read = readOf(answer, ws);
      if (read === null) return yield* Effect.fail(new CoreError("plugins_unreadable", t("core-misc.plugin.unreadable")));
      env.hold(address, read, gen);
    }
    const entry = usableEntry(read, c, env.viewer(ws).locked, env.owners(ws));
    if (entry instanceof CoreError) return yield* Effect.fail(entry);
    const size = entry.wasm_size;
    const id = pluginKeptId(sub!, ws, c.sha256);
    // (the manifest and grants the registry holds for it: what the app audits the module against before it runs it)
    const about = { manifest: entry.manifest_json, granted: entry.granted_caps };
    const said = (path: string | null, bytes: Uint8Array, cached: boolean) =>
      path !== null && !c.bytes ? { path, sha256: c.sha256, size, cached, ...about } : new Beside({ path, sha256: c.sha256, size, cached, ...about }, bytes);
    const kept = yield* env.modules.get(id, size, c.sha256);
    yield* standing;
    if (kept !== null && kept !== "damaged" && (kept.verified || hex(sha256(kept.bytes)) === c.sha256)) {
      yield* env.modules.touch(id);
      return said(kept.path, kept.bytes, true);
    }
    // (changed on the device, cut short or gone from under its row: let go, and read again)
    if (kept !== null) yield* env.modules.forget(id);
    const bytes = yield* Effect.mapError(moduleOf(env, at, `sha256=${c.sha256}`, size, c.sha256, stands), (e) => (e.code === "plugin_tampered" ? tamperedModule() : e));
    yield* standing;
    const put = yield* env.modules.put(id, bytes);
    // (the account or its standing moved while it was written: nothing of it is kept for another)
    if (!stands()) {
      yield* env.modules.forget(id);
      return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
    }
    return said(put.kept ? put.path : null, bytes, false);
  });
}

/// The core's kept files as a `ModuleKeep`: each module one part, whole, at 0.
export function modulesOf(inner: Inner): ModuleKeep {
  const kept = inner.driveKept;
  const host = inner.host;
  return {
    get: (id, size, sha) =>
      Effect.gen(function* () {
        const key = yield* kept.partKey(id, size);
        if (key === null) return null;
        const path = host.storagePath?.(key) ?? null;
        if (host.storageGetVerified !== undefined) {
          const got = yield* Effect.orElseSucceed(host.storageGetVerified(key, sha), () => "damaged" as const);
          if (got === null || got === "damaged" || got.bytes.length !== size) return "damaged" as const;
          return { bytes: got.bytes, verified: got.verified, path };
        }
        const bytes = yield* Effect.orElseSucceed(host.storageGet(key), () => null);
        return bytes === null || bytes.length !== size ? ("damaged" as const) : { bytes, verified: false, path };
      }),
    put: (id, bytes) =>
      Effect.gen(function* () {
        yield* kept.keep(id, "plugin", 0, bytes.length, "application/wasm", 0, bytes);
        const key = yield* kept.partKey(id, bytes.length);
        return { kept: key !== null, path: key === null ? null : (host.storagePath?.(key) ?? null) };
      }),
    forget: (id) => kept.forget(id),
    touch: (id) => kept.touch(id),
  };
}

/// What is kept of account `sub`'s workspace `ws` let go, but the modules `shas` (those its registries held here name).
export function pruneWorkspace(inner: Inner, sub: string, ws: string, shas: ReadonlySet<string>): void {
  const from = pluginKeptFrom(sub, ws);
  inner.runner.fork(inner.driveKept.forgetFrom(from, (id) => shas.has(id.slice(from.length))));
}

/// What is kept of account `sub`'s workspace `ws` let go (the account left it, or it is gone).
export function forgetWorkspace(inner: Inner, sub: string, ws: string): void {
  inner.runner.fork(inner.driveKept.forgetFrom(pluginKeptFrom(sub, ws)));
}

/// What is kept of account `sub` let go (signed out).
export function forgetAccount(inner: Inner, sub: string): void {
  inner.runner.fork(inner.driveKept.forgetFrom(pluginKeptFrom(sub)));
}
