// The `plugin.*` calls' params (views/plugins.ts runs them), apart so the calls' table reads them without the views.
import { CoreError } from "./error.ts";
import { t } from "./i18n.ts";
import { get } from "./util.ts";
import { isAskId } from "./plugin-asks.ts";
import { isPluginId } from "./plugin-registry.ts";

/// A `plugin.<name>` call, its params read (`parsePlugin`).
export type PluginCall =
  | { kind: "setEnabled"; workspace: string; station: string; id: string; enabled: boolean; expectedEpoch: number }
  | { kind: "uninstall"; workspace: string; station: string; id: string; expectedEpoch: number }
  | { kind: "resignHead"; workspace: string; station: string; expectedEpoch: number }
  | { kind: "clearQuarantine"; workspace: string; station: string; id: string }
  /// An agent's pending ask (its id, `pa_…`): read and checked here (`inspectAsk`), approved with the grants the person
  /// saw (and an install's tier; `expectedEpoch` the registry's epoch it was read at, else the ask's) and the kind and
  /// hashes `inspectAsk` showed them, which the ask read again must still name, or rejected.
  | { kind: "inspectAsk"; workspace: string; station: string; ask: string }
  | {
    kind: "approveInstall"; workspace: string; station: string; ask: string; grantedCaps: string; tier: string | null; expectedEpoch: number | null;
    shown: { kind: "install" | "reapprove"; manifestSha256: string; wasmSha256: string };
  }
  | { kind: "rejectInstall"; workspace: string; station: string; ask: string }
  /// An installed plugin's module (`id`, its SHA-256 as the registry names it): where it is kept on this device, read
  /// of the station where it is not (views/plugin-module.ts); `bytes`: its bytes beside the answer even where it is a
  /// file (an app that reads no files by their path: pion/app's plugin view host).
  | { kind: "module"; workspace: string; station: string; id: string; sha256: string; bytes: boolean }
  /// A speech-to-text session of plugin `id` on the station (views/plugin-stt.ts): begun (`stt.start`, the audio it
  /// will be sent and what the person speaks), fed a piece of audio (`stt.audio`, its bytes in base64), ended
  /// (`stt.end`, `commit` or `cancel`, a batch recording's MIME type).
  | { kind: "sttStart"; workspace: string; station: string; id: string; encoding: string; sampleRate: number; channels: number; locale: string; hints: string[] }
  | { kind: "sttAudio"; workspace: string; station: string; session: string; seq: number; audioBase64: string; durationMs: number }
  | { kind: "sttEnd"; workspace: string; station: string; session: string; reason: "commit" | "cancel"; mimeType: string };

export const PLUGIN_CALLS = ["setEnabled", "uninstall", "resignHead", "clearQuarantine", "inspectAsk", "approveInstall", "rejectInstall", "module", "stt.start", "stt.audio", "stt.end"];

/// A speech-to-text session's id as the station spells it (host_plugins `is_stt_session`).
const STT_SESSION = /^stt-[0-9a-f]{24}$/;

export const missing = (field: string) => CoreError.invalid(t("core-misc.params.missing", { field }));

/// A `plugin.<name>` call's params; null where `name` is no such call. Throws what is missing or wrong.
export function parsePlugin(name: string, params: unknown): PluginCall | null {
  if (!name.startsWith("plugin.") || !PLUGIN_CALLS.includes(name.slice(7))) return null;
  const text = (field: string) => {
    const v = get(params, field);
    if (typeof v !== "string" || v === "") throw missing(field);
    return v;
  };
  const epoch = () => {
    const v = get(params, "expectedEpoch");
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw missing("expectedEpoch");
    return v;
  };
  const askId = () => {
    const id = text("ask");
    if (!isAskId(id)) throw missing("ask");
    return id;
  };
  const sha = (field: string) => {
    const v = text(field);
    if (!/^[0-9a-f]{64}$/.test(v)) throw missing(field);
    return v;
  };
  const workspace = text("workspace");
  const station = text("station");
  if (station.includes("/")) throw missing("station");
  if (name === "plugin.stt.start") {
    const id = text("id");
    if (!isPluginId(id)) throw missing("id");
    const int = (field: string, dflt: number, lo: number, hi: number) => {
      const v = get(params, field);
      if (v === undefined || v === null) return dflt;
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < lo || v > hi) throw missing(field);
      return v;
    };
    const locale = get(params, "locale");
    if (locale !== undefined && locale !== null && (typeof locale !== "string" || locale.length > 35)) throw missing("locale");
    const hints = get(params, "hints");
    if (hints !== undefined && hints !== null && (!Array.isArray(hints) || hints.length > 64 || hints.some((h) => typeof h !== "string" || h.length > 128))) throw missing("hints");
    return { kind: "sttStart", workspace, station, id, encoding: text("encoding"), sampleRate: int("sampleRate", 16000, 8000, 48000), channels: int("channels", 1, 1, 2), locale: typeof locale === "string" ? locale : "", hints: Array.isArray(hints) ? (hints as string[]) : [] };
  }
  if (name === "plugin.stt.audio") {
    const session = text("sessionId");
    if (!STT_SESSION.test(session)) throw missing("sessionId");
    const seq = get(params, "seq");
    const ms = get(params, "durationMs");
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) throw missing("seq");
    if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 0 || ms > 600000) throw missing("durationMs");
    return { kind: "sttAudio", workspace, station, session, seq, audioBase64: text("audioBase64"), durationMs: ms };
  }
  if (name === "plugin.stt.end") {
    const session = text("sessionId");
    if (!STT_SESSION.test(session)) throw missing("sessionId");
    const reason = text("reason");
    if (reason !== "commit" && reason !== "cancel") throw missing("reason");
    const mime = get(params, "mimeType");
    if (mime !== undefined && mime !== null && typeof mime !== "string") throw missing("mimeType");
    return { kind: "sttEnd", workspace, station, session, reason, mimeType: typeof mime === "string" ? mime : "" };
  }
  switch (name.slice(7)) {
    case "setEnabled": {
      const id = text("id");
      const enabled = get(params, "enabled");
      if (typeof enabled !== "boolean") throw missing("enabled");
      return { kind: "setEnabled", workspace, station, id, enabled, expectedEpoch: epoch() };
    }
    case "uninstall": {
      const id = text("id");
      return { kind: "uninstall", workspace, station, id, expectedEpoch: epoch() };
    }
    case "resignHead":
      return { kind: "resignHead", workspace, station, expectedEpoch: epoch() };
    case "inspectAsk":
      return { kind: "inspectAsk", workspace, station, ask: askId() };
    case "rejectInstall":
      return { kind: "rejectInstall", workspace, station, ask: askId() };
    case "module": {
      const id = text("id");
      if (!isPluginId(id)) throw missing("id");
      return { kind: "module", workspace, station, id, sha256: sha("sha256"), bytes: get(params, "bytes") === true };
    }
    case "approveInstall": {
      const ask = askId();
      const shownKind = text("kind");
      if (shownKind !== "install" && shownKind !== "reapprove") throw missing("kind");
      const shown = { kind: shownKind, manifestSha256: sha("manifestSha256"), wasmSha256: sha("wasmSha256") } as const;
      const grantedCaps = text("grantedCaps");
      const tier = get(params, "tier");
      if (tier !== undefined && tier !== null && typeof tier !== "string") throw missing("tier");
      return { kind: "approveInstall", workspace, station, ask, grantedCaps, tier: typeof tier === "string" ? tier : null, expectedEpoch: get(params, "expectedEpoch") === undefined || get(params, "expectedEpoch") === null ? null : epoch(), shown };
    }
    default:
      return { kind: "clearQuarantine", workspace, station, id: text("id") };
  }
}
