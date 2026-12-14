// A speech-to-text session a workspace plugin runs on one of its stations (pion/station-host host_plugins
// `stt_driver.pion`, its member door host_sessions `plugin_stt_door.pion`): the `plugin.stt.start`, `plugin.stt.audio`
// and `plugin.stt.end` calls, and the `sttSession { workspace, station, id }` topic (SENSITIVE), 1:1 with the Pion
// core's `cc_plugin_stt.pion`.
//
// What the session hears is pushed by the station on the member's own event stream, to the device that began it alone
// (`stt.transcript` `{sessionId, segment, text, final}`, then `stt.ended` `{sessionId, reason, code, message}` once):
// nothing here asks for it, polls or reads it again. Only a session this device began (a start the station answered)
// is held, in memory alone, under the `authGen` of its workspace it was begun in (never kept on disk, never in the
// account's database): its latest segments (`STT_SEGMENTS`, `STT_TOTAL_BYTES` of words together), each its latest words (a
// partial replaced by the next of its segment, then its final), cut to `STT_TEXT_BYTES`; `STT_HELD` sessions at most, the oldest ended let go first. A
// stream lost meanwhile loses what it said then: the station ends a session nobody feeds, and the topic says it ended
// only as the station says so.
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import type { Owner } from "../core/routing.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { type PluginCall, missing } from "../plugin-parse.ts";
import { costOf, cut } from "../plugins-view.ts";
import type { Topic } from "../protocol.ts";
import { StationAddr } from "../station/addr.ts";
import { get } from "../util.ts";

/// The segments a session's topic says at most (its latest), the bytes each segment's words keep at most (what one
/// transcript may say: `plugin_proto` `MAX_TRANSCRIPT_TEXT`), the bytes all its segments' words keep together (a topic
/// value is 32 KB at most: the oldest segments go first, the latest always kept), and the sessions held at once.
export const STT_SEGMENTS = 128;
export const STT_TEXT_BYTES = 16384;
export const STT_TOTAL_BYTES = 24576;
export const STT_HELD = 8;
const WHY_BYTES = 512;

type SttCall = Extract<PluginCall, { kind: "sttStart" | "sttAudio" | "sttEnd" }>;

/// A session held here: its segments by number (in the order first heard), how it ended, the `authGen` it was begun in.
export type SttHeld = {
  readonly ws: string;
  readonly station: string;
  readonly session: string;
  readonly gen: number;
  readonly segments: Map<number, { text: string; final: boolean }>;
  ended: { reason: string; code: string; message: string } | null;
  /// When it was begun or last heard of, in the order of this run (the oldest ended let go first).
  turn: number;
};

export type SttState = { held: Map<string, SttHeld>; turn: number };

export const sttState = (): SttState => ({ held: new Map(), turn: 0 });

const keyOf = (address: string, session: string): string => `${address}/${session}`;

/// Holds a session begun here (`gen` its workspace's `authGen`): the oldest ended, else the oldest, let go of past
/// `STT_HELD`.
export function sttBegun(s: SttState, ws: string, station: string, session: string, gen: number): void {
  const key = keyOf(`${ws}/${station}`, session);
  s.turn += 1;
  s.held.set(key, { ws, station, session, gen, segments: new Map(), ended: null, turn: s.turn });
  while (s.held.size > STT_HELD) {
    let gone: string | null = null;
    let goneTurn = Infinity;
    for (const [k, h] of s.held) {
      const rank = (h.ended === null ? 1e15 : 0) + h.turn;
      if (rank < goneTurn) {
        gone = k;
        goneTurn = rank;
      }
    }
    if (gone === null) break;
    s.held.delete(gone);
  }
}

/// A station's event `name` (`data` its body) on `address`'s stream: the key of the session it changed, null where it
/// is no session's held here (another's, one not begun here, an end already said) or not of the shape the station
/// writes.
export function sttHeard(s: SttState, address: string, name: string, data: unknown): string | null {
  if (name !== "stt.transcript" && name !== "stt.ended") return null;
  const session = get(data, "sessionId");
  if (typeof session !== "string" || session === "") return null;
  const key = keyOf(address, session);
  const h = s.held.get(key);
  if (h === undefined || h.ended !== null) return null;
  s.turn += 1;
  h.turn = s.turn;
  if (name === "stt.ended") {
    const str = (k: string) => (typeof get(data, k) === "string" ? (get(data, k) as string) : "");
    h.ended = { reason: cut(str("reason"), 32), code: cut(str("code"), 64), message: cut(str("message"), WHY_BYTES) };
    return key;
  }
  const segment = get(data, "segment");
  const text = get(data, "text");
  const final = get(data, "final");
  if (typeof segment !== "number" || !Number.isSafeInteger(segment) || segment < 0 || typeof text !== "string" || typeof final !== "boolean") return null;
  // (a final is never taken back by a partial of its segment come after it)
  const was = h.segments.get(segment);
  if (was !== undefined && was.final && !final) return null;
  h.segments.delete(segment);
  h.segments.set(segment, { text: cut(text, STT_TEXT_BYTES), final });
  let total = 0;
  for (const v of h.segments.values()) total += costOf(v.text);
  while (h.segments.size > 1 && (h.segments.size > STT_SEGMENTS || total > STT_TOTAL_BYTES)) {
    const oldest = h.segments.keys().next().value as number;
    total -= costOf(h.segments.get(oldest)!.text);
    h.segments.delete(oldest);
  }
  return key;
}

/// The `sttSession` topic's value (`SttSessionView`) of a session held.
export function sttValue(h: SttHeld) {
  const segments = [...h.segments.entries()].sort((a, b) => a[0] - b[0]).map(([segment, s]) => ({ segment, text: s.text, final: s.final }));
  const out: Record<string, unknown> = { sessionId: h.session, segments };
  if (h.ended !== null) out.ended = h.ended;
  return out;
}

const states = new WeakMap<Inner, SttState>();
const stateOf = (inner: Inner): SttState => {
  let s = states.get(inner);
  if (s === undefined) states.set(inner, (s = sttState()));
  return s;
};

const isSttTopic = (topic: Topic): boolean => topic.topic === "sttSession";
const topicKey = (topic: Topic): string | null => {
  const ws = topic.workspace;
  const st = topic.station;
  const session = topic.id;
  return typeof ws === "string" && typeof st === "string" && typeof session === "string" && ws !== "" && st !== "" && !st.includes("/") ? keyOf(`${ws}/${st}`, session) : null;
};

/// What a call reads and does, as `install` gives it of the core (tests give their own).
export type SttEnv = {
  sub(ws: string): string | null;
  gen(ws: string): number;
  call(at: StationAddr, method: string, path: string, body: unknown, guard: () => boolean): Effect.Effect<unknown, CoreError>;
  begun(ws: string, station: string, session: string, gen: number): void;
};

/// A `plugin.stt.*` call: the station's door asked while the workspace's account and `authGen` stand; a start that
/// answers holds its session for the topic.
export function runStt(env: SttEnv, c: SttCall): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const ws = c.workspace;
    let at: StationAddr;
    try {
      at = StationAddr.parse(`${ws}/${c.station}`);
    } catch {
      return yield* Effect.fail(missing("station"));
    }
    const sub = env.sub(ws);
    const gen = env.gen(ws);
    if (sub === null) return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
    const stands = () => env.sub(ws) === sub && env.gen(ws) === gen;
    if (c.kind === "sttStart") {
      const body: Record<string, unknown> = { plugin: c.id, encoding: c.encoding, sampleRate: c.sampleRate, channels: c.channels, locale: c.locale, hints: c.hints };
      const said = yield* env.call(at, "POST", "/plugins/stt/start", body, stands);
      const session = get(said, "sessionId");
      const mode = get(said, "mode");
      if (typeof session !== "string" || session.length === 0 || (mode !== "stream" && mode !== "batch") || !stands()) return yield* Effect.fail(new CoreError("bad_response", t("station.core.invalidReply")));
      env.begun(ws, c.station, session, gen);
      return { sessionId: session, mode };
    }
    if (c.kind === "sttAudio") {
      yield* env.call(at, "POST", "/plugins/stt/audio", { sessionId: c.session, seq: c.seq, audioBase64: c.audioBase64, durationMs: c.durationMs }, stands);
      return { ok: true };
    }
    const body: Record<string, unknown> = { sessionId: c.session, reason: c.reason };
    if (c.mimeType !== "") body.mimeType = c.mimeType;
    yield* env.call(at, "POST", "/plugins/stt/end", body, stands);
    return { ok: true };
  });
}

function sttEnvOf(inner: Inner): SttEnv {
  return {
    sub: (ws) => inner.workspaces.owner(ws),
    gen: (ws) => inner.store.authGen.workspaceAuthGen(ws),
    call: (at, method, path, body, guard) => inner.stations.requests.call(at, method, path, body, { guard }),
    begun: (ws, station, session, gen) => {
      const s = stateOf(inner);
      sttBegun(s, ws, station, session, gen);
      inner.store.invalidateAll((topic) => isSttTopic(topic) && topicKey(topic) === keyOf(`${ws}/${station}`, session));
    },
  };
}

function owner(inner: Inner): Owner {
  return {
    owns: isSttTopic,
    compute: (topic) => {
      const key = topicKey(topic);
      if (key === null) return { err: missing("id") };
      const h = stateOf(inner).held.get(key);
      // (one begun under another authorization says nothing: let go of)
      if (h === undefined) return undefined;
      if (h.gen !== inner.store.authGen.workspaceAuthGen(h.ws)) {
        stateOf(inner).held.delete(key);
        return undefined;
      }
      return { ok: sttValue(h) };
    },
  };
}

/// `plugin.stt.*` as `views/plugins.ts`'s handler hands them on.
export const runSttOf = (inner: Inner, c: SttCall): Effect.Effect<unknown, CoreError> => runStt(sttEnvOf(inner), c);

export function installStt(inner: Inner): void {
  inner.stations.also.push({
    read: () => Effect.void,
    event: (address, name, data) => {
      const key = sttHeard(stateOf(inner), address, name, data);
      if (key !== null) inner.store.invalidateAll((topic) => isSttTopic(topic) && topicKey(topic) === key);
    },
  });
  inner.router.owners.push(owner(inner));
}
