// The station calls (the station's part): operations, a chat's pages and place, what is read,
// files, uploads and previews.
import { Deferred, Effect, Scope } from "effect";
import type { Inner, Progress } from "../core.ts";
import { handlers } from "../core/execute.ts";
import type { Call } from "../core/calls.ts";
import { CoreError, asCoreError } from "../error.ts";
import * as format from "../format.ts";
import { t } from "../i18n.ts";
import { base64, fromBase64 } from "../util.ts";
import { Beside } from "../protocol.ts";
import { PREVIEW_SMALL, chatKeptId, keptId, openKeptId, previewKeptId, sentKeptId } from "../drive-kept.ts";
import { folderOf } from "../ops.ts";
import * as looks from "../looks.ts";
import { buildFusion } from "../present.ts";
import { qr } from "../qr.ts";
import { machineMeta } from "../views/models.ts";
import { once, wholeFile } from "./whole-file.ts";
import { StationAddr } from "./addr.ts";
import { ofAddress } from "../workspace.ts";
import { readAll, replyHeader, takeFrames, encodeFrame, type Frame } from "./wire.ts";
import type { SpanContext } from "../trace.ts";
import { DOWNLOAD_PART } from "../views/downloads.ts";
import * as logins from "./machine-logins.ts";
import { filePeekKey, linkPreviewKey } from "./link.ts";
import { linkPicture, peekPicture, peekShown } from "../peek-pictures.ts";
import { CACHE_FIRST, CACHE_TITLES_STEP, type CacheChat } from "../db/kept-cache.ts";

const parse = (station: string) => Effect.try({ try: () => StationAddr.parse(station), catch: asCoreError });

/// A part read's answer: its bytes beside `said`, or none when they went as they came (`stream`).
function partAnswer(c: { stream: boolean }, said: Record<string, unknown>, bytes: Uint8Array): unknown {
  return c.stream ? said : new Beside(said, bytes);
}

/// What is kept small on the device (base64 there), its bytes beside `{ type, held }`: `held`, the device had it (what
/// shows it shows it as it is, as it would what was there already, not as what was waited for from the station).
function keptBeside(kept: { type: string; bytes: string }): Beside {
  return new Beside({ type: kept.type, held: true }, fromBase64(kept.bytes) ?? new Uint8Array());
}

/// Pieces one after another.
function joined(pieces: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of pieces) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/// What a part read says as it comes: with `stream`, each piece of its bytes beside `{ loaded }`; else with `progress`,
/// `{ loaded }` alone now and then.
function partProgress(c: { progress: boolean; stream: boolean }, progress: Progress): [((loaded: number) => void) | undefined, ((piece: Uint8Array) => void) | undefined] {
  if (c.stream) {
    let loaded = 0;
    return [undefined, (piece) => progress({ loaded: (loaded += piece.length) }, piece)];
  }
  return [c.progress ? (loaded) => progress({ loaded }) : undefined, undefined];
}

/// A part read with `keep` (`c`: from its offset, its length, of a file `size` long): each stretch of it kept here
/// (`look(at, length)`, as DriveKept.from has it: all of it, the first of it, or null) taken from here, and only each
/// stretch between them not kept (to `next(at, end)`: where the next kept begins, DriveKept.nextKept) asked of the
/// station (`read(at, length, before, take, said)`: `before` bytes of the part had already, its bytes to `take` as they
/// come, what the station says it is to `said` as its answer begins): what was kept, however sparse, is never asked
/// again. The part goes on in its order, kept and fetched alike, as the station's bytes would (to `sink`, else counted
/// to `heard`). What comes from the station is kept (`keep(head, at, bytes)`, where the station's head says it is the
/// file it was) as each read ends, and as it stops short (an error, or let go of: a player gone elsewhere, a view
/// closed): what came is not read again. The station saying the file is another than the one kept (`same` not so:
/// changed there since its folder was read), what was kept is not put beside what it brings: the part read again whole
/// from the station, or (bytes of it gone to `sink` already) not had. The part whole (none with `sink`), what it is,
/// and the station's last answer (null: all of it was kept).
const AUTO_STRIPE_MIN_BYTES = 256 * 1024;
const autoLanes = new WeakMap<Inner, Map<string, { active: number; next: number }>>();

/// Acquires a round-robin bulk lane for large non-streaming foreground part reads when multiple fast bulk ways are open.
/// Sequential reads reset to lane 0 once no striped read is active; concurrent reads spread across 0, 1, ...
function acquireAutoLane(inner: Inner, addr: StationAddr, explicit: number | undefined, quiet: boolean, stream: boolean, length: number): { lane: number | undefined; release: () => void } {
  const noop = () => {};
  if (explicit !== undefined || quiet || stream || length < AUTO_STRIPE_MIN_BYTES) return { lane: explicit, release: noop };
  if ((inner.stations.requests.wire.bulkLanes?.(addr) ?? 1) < 2) return { lane: undefined, release: noop };
  let byStation = autoLanes.get(inner);
  if (byStation === undefined) autoLanes.set(inner, (byStation = new Map()));
  const key = addr.toString();
  let entry = byStation.get(key);
  if (entry === undefined) byStation.set(key, (entry = { active: 0, next: 0 }));
  if (entry.active === 0) entry.next = 0;
  const lane = entry.next++;
  entry.active++;
  let released = false;
  return {
    lane,
    release: () => {
      if (released) return;
      released = true;
      entry.active = Math.max(0, entry.active - 1);
    },
  };
}

/// How much of a file a message names is asked at once as it is read whole (`file.open`): what a read broken off loses
/// at most.
const OPEN_PART = 1024 * 1024;
/// The most a station opens of such a file whole (station/src/api/routes/sessions.ts `OPEN_MAX`).
const OPEN_WHOLE_MAX = 16 * 1024 * 1024;

/// Stations found from before preview parts (`stillfail-preview` not said), by core: their previews read whole.
const previewWholeOf = new WeakMap<Inner, Set<string>>();
function previewWholeAt(inner: Inner): Set<string> {
  let at = previewWholeOf.get(inner);
  if (at === undefined) previewWholeOf.set(inner, (at = new Set()));
  return at;
}

export function keptFirst<H extends { type: string; total: number }, G extends H>(
  inner: Inner,
  c: { offset: number; length: number; quiet?: boolean },
  size: number,
  look: (at: number, length: number) => Effect.Effect<{ type: string; bytes: Uint8Array } | null>,
  next: (at: number, end: number) => Effect.Effect<number>,
  heard: ((loaded: number) => void) | undefined,
  sink: ((piece: Uint8Array) => void) | undefined,
  read: (at: number, length: number, before: number, take: (piece: Uint8Array) => void, said: (head: H) => void, attempt?: number) => Effect.Effect<G, CoreError>,
  keep: (head: H, at: number, bytes: Uint8Array) => Effect.Effect<void>,
  same: (head: H) => boolean,
): Effect.Effect<{ type: string; bytes: Uint8Array; got: G | null }, CoreError> {
  const end = Math.max(c.offset, Math.min(c.offset + c.length, size));
  // One stretch not kept, from `at` to `to`, from the station; what comes kept as it comes.
  const fetch = (at: number, to: number, out: Uint8Array[], attempt: number) => {
    const pieces: Uint8Array[] = [];
    let head: H | null = null;
    let sent = 0;
    // (the last stretch asked as the part asks, to its end: a station's file longer than said is read as it is)
    const length = to === end ? c.offset + c.length - at : to - at;
    return read(at, length, at - c.offset, (piece) => {
      sent += piece.length;
      pieces.push(piece);
      out.push(piece);
      // (what goes to the UI is the UI's, moved away on the web (its worker's toPage): a copy, this one kept here)
      sink?.(piece.slice());
    }, (h) => {
      head = h;
    }, attempt).pipe(
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          const came = joined(pieces);
          const said: H | null = exit._tag === "Success" ? exit.value : head;
          if (said === null || came.length === 0) return Effect.void;
          // (the core's own read, `quiet`, has it kept before it ends: what it looks at next is past it)
          if (c.quiet === true) return keep(said, at, came);
          inner.runner.fork(keep(said, at, came));
          return Effect.void;
        }),
      ),
      Effect.map((got) => [got, sent] as const),
      Effect.mapError((error) => ({ error, sent, head })),
    );
  };
  return Effect.gen(function* () {
    const out: Uint8Array[] = [];
    let type: string | null = null;
    let got: G | null = null;
    let fromHere = false;
    let at = c.offset;
    let retries = 0;
    while (at < end) {
      const here = yield* look(at, end - at);
      if (here !== null && here.bytes.length > 0) {
        fromHere = true;
        type ??= here.type;
        out.push(here.bytes);
        // The web sink transfers the buffer: its length is zero after it is handed on.
        at += here.bytes.length;
        if (sink) sink(here.bytes);
        heard?.(at - c.offset);
        continue;
      }
      const to = yield* next(at, end);
      const res = yield* Effect.result(fetch(at, Math.max(to, at + 1), out, retries));
      if (res._tag === "Failure") {
        const { error, sent, head } = res.failure;
        if ((error.code === "mesh" || error.code === "timeout") && (head === null || same(head)) && retries < 2) {
          retries++;
          if (head !== null) type ??= head.type;
          at += sent;
          continue;
        }
        return yield* Effect.fail(error);
      }
      const [answer, came] = res.success;
      got = answer;
      if (!same(answer)) {
        // another file than the one kept: none of what was kept goes with it
        if (fromHere && sink) return yield* Effect.fail(new CoreError("changed", t("station.core.fileUnreadable")));
        if (fromHere || at > c.offset) {
          const whole: Uint8Array[] = [];
          const again = yield* read(c.offset, c.length, 0, (piece) => whole.push(piece), () => {});
          return { type: again.type, bytes: joined(whole), got: again };
        }
        return { type: answer.type, bytes: sink ? new Uint8Array(0) : joined(out), got: answer };
      }
      type = answer.type;
      // (the station's file ends here: nothing past it to ask)
      if (came === 0 || at + came >= answer.total) break;
      at += came;
    }
    return { type: type ?? "", bytes: sink ? new Uint8Array(0) : joined(out), got };
  });
}

/// Preview sockets open, by client and the name its UI gave each: where `preview.socket.send` puts the page's messages.
const sockets = new Map<string, (frame: Frame) => void>();

export function install(): void {
  handlers.op = (inner, call, _progress, _at, ctx) => {
    const c = call as Extract<Call, { kind: "op" }>;
    const op = c.op;
    return Effect.andThen(
      parse((op.target as { station: string }).station),
      Effect.map(inner.stations.perform(op, ctx), (answer) => {
        // The machine's own sessions, each in a line.
        if (op.method === "GET" && op.path.startsWith("/machine-sessions") && answer !== null && typeof answer === "object") {
          const now = inner.host.nowMs();
          const offset = inner.host.utcOffsetMin(now);
          const a = answer as { sessions?: unknown; session?: unknown };
          if (Array.isArray(a.sessions)) a.sessions = a.sessions.map((s) => machineMeta(s, now, offset));
          if (a.session !== undefined) a.session = machineMeta(a.session, now, offset);
        }
        // What the clients show of it, put in here.
        const now = inner.host.nowMs();
        looks.answer(op.method, op.path, answer, now, inner.host.utcOffsetMin(now));
        if (op.method === "GET" && /^\/profiles\/[^/?]+\/fusion$/.test(op.path) && answer !== null && typeof answer === "object") {
          return { fusion: buildFusion((answer as { fusion?: unknown }).fusion) };
        }
        // A file's peek (`file.peek`) goes out as the `filePeek` topic's does: its picture by its token, not its bytes
        // (peek-pictures.ts), which `file.peek.picture` answers once the topic has read them.
        if (op.method === "GET" && /^\/sessions\/[^/?]+\/peek\?/.test(op.path)) return peekShown(answer);
        // A Telegram pairing code's link drawn as a QR code (a copy: the answer is shared). Twin: cc_calls_ops_shape.pion.
        if (op.method === "POST" && /^\/telegram\/connects\/[^/]+\/pairings$/.test(op.path) && answer !== null && typeof answer === "object") {
          const link = (answer as { link?: unknown }).link;
          if (typeof link === "string" && link !== "") {
            // (a link too long to draw leaves the field out, as the Pion core does)
            const code = qr(link);
            return code === null ? answer : { ...answer, qr: code };
          }
        }
        return answer;
      }),
    );
  };
  // What a visualization's widget kept: kept on the device too (as a thumbnail is: AccountDb.keptFile), so its page
  // is drawn with it at once; what its station says after kept for the next time, unless it was kept here meanwhile.
  handlers.widgetState = (inner, call, progress, at, ctx) => {
    const c = call as Extract<Call, { kind: "widgetState" }>;
    const station = (c.op.target as { station: string }).station;
    const kept = () => inner.data.keptFile(station, c.key, c.path, "widget")?.bytes ?? null;
    const keep = (state: unknown) => inner.data.keepFile(station, c.key, c.path, "widget", "application/json", JSON.stringify(state ?? null));
    const ask = handlers.op!(inner, { kind: "op", op: c.op }, progress, at, ctx);
    if (c.state !== undefined) {
      keep(c.state);
      return ask;
    }
    const was = kept();
    const read = Effect.tap(ask, (answer) =>
      Effect.sync(() => {
        if (kept() === was) keep((answer as { state?: unknown } | null)?.state);
      }),
    );
    if (was === null) return read;
    inner.runner.fork(Effect.ignore(read, { log: "Unhandled", message: "station read" }));
    return Effect.succeed({ state: JSON.parse(was) as unknown });
  };
  handlers.chatOlder = (inner, call) => {
    const c = call as Extract<Call, { kind: "chatOlder" }>;
    return Effect.andThen(parse(c.station), Effect.map(inner.stationTopics.older(c.station, c.thread, c.rows), (more) => ({ more })));
  };
  handlers.chatNewer = (inner, call) => {
    const c = call as Extract<Call, { kind: "chatNewer" }>;
    return Effect.andThen(parse(c.station), Effect.map(inner.stationTopics.newer(c.station, c.thread), (more) => ({ more })));
  };
  handlers.chatLatest = (inner, call) => {
    const c = call as Extract<Call, { kind: "chatLatest" }>;
    return Effect.andThen(parse(c.station), Effect.as(inner.stationTopics.latest(c.station, c.thread), null));
  };
  handlers.chatPlace = (inner, call) => {
    const c = call as Extract<Call, { kind: "chatPlace" }>;
    inner.stationTopics.place(c.station, c.thread, c.seq, c.offset);
    return Effect.succeed(null);
  };
  handlers.chatAround = (inner, call) => {
    const c = call as Extract<Call, { kind: "chatAround" }>;
    return Effect.andThen(parse(c.station), inner.stationTopics.around(c.station, c.thread, c.seq, c.ts));
  };
  handlers.chatFind = (inner, call) => {
    const c = call as Extract<Call, { kind: "chatFind" }>;
    return Effect.andThen(parse(c.station), inner.stationTopics.find(c.station, c.thread, c.query, c.bring));
  };
  handlers.chatBring = (inner, call) => {
    const c = call as Extract<Call, { kind: "chatBring" }>;
    return Effect.andThen(parse(c.station), inner.stationTopics.bring(c.station, c.thread));
  };
  handlers.chatOutlineFind = (inner, call) => {
    const c = call as Extract<Call, { kind: "chatOutlineFind" }>;
    return Effect.andThen(parse(c.station), Effect.map(inner.stationTopics.found(c.station, c.thread, c.query, c.bring), (f) => inner.views.outlineFound(c.station, c.thread, f)));
  };
  handlers.chatOutlineRows = (inner, call) => {
    const c = call as Extract<Call, { kind: "chatOutlineRows" }>;
    return Effect.andThen(parse(c.station), Effect.sync(() => inner.views.outlineRows(c.station, c.thread, c.seqs, c.keys)));
  };
  handlers.archiveFilters = (inner, call) => {
    const c = call as Extract<Call, { kind: "archiveFilters" }>;
    return Effect.sync(() => inner.views.archiveFilters(c.scope, c.q, c.limit, c.offset, c.version));
  };
  handlers.usageCsv = (inner, call) => {
    const c = call as Extract<Call, { kind: "usageCsv" }>;
    return Effect.try({
      try: () => inner.views.usageCsv(c.scope, c.days, c.day, c.only, c.autoToOwner),
      catch: asCoreError,
    });
  };
  handlers.chatSaidMine = (inner, call) => {
    const c = call as Extract<Call, { kind: "chatSaidMine" }>;
    // (what is older than the log holds whole read onto the device a page at a time, till some of the viewer's is found
    // or its first entry is reached; the station not reached, what is held said with `waiting`, never as the first)
    const said = Effect.gen(function* () {
      let ceiling = c.ceiling;
      for (;;) {
        const got = inner.views.saidMine(c.station, c.thread, c.before, ceiling);
        ceiling = got.ceiling;
        if (got.items.length > 0 || got.first) return { items: got.items, first: got.first, ceiling: got.ceiling };
        const more = yield* Effect.orElseSucceed(inner.stationTopics.bringPage(c.station, c.thread), () => false);
        if (!more) return { items: got.items, first: false, ceiling: got.ceiling, waiting: true };
      }
    });
    return Effect.andThen(parse(c.station), said);
  };
  handlers.historyOlder = (inner, call) => {
    const c = call as Extract<Call, { kind: "historyOlder" }>;
    return Effect.andThen(parse(c.station), Effect.map(inner.stationTopics.historyOlder(c.station, c.key), (more) => ({ more })));
  };
  handlers.historyDetail = (inner, call) => {
    const c = call as Extract<Call, { kind: "historyDetail" }>;
    return Effect.andThen(parse(c.station), Effect.as(inner.stationTopics.historyDetail(c.station, c.key, c.from, c.to), null));
  };
  handlers.chatRead = (inner, call, _p, _a, ctx) => {
    const c = call as Extract<Call, { kind: "chatRead" }>;
    return Effect.andThen(parse(c.station), Effect.as(inner.stations.read(c.station, c.thread, c.seq, ctx), null));
  };
  handlers.stationMeasure = (inner, call) => {
    const c = call as Extract<Call, { kind: "stationMeasure" }>;
    return Effect.flatMap(parse(c.station), (addr) => Effect.as(inner.stations.wire.measure ? inner.stations.wire.measure(addr) : Effect.fail(new CoreError("unsupported", t("station.core.oneWay"))), null));
  };
  handlers.stationUpload = (inner, call, _p, _a, ctx) => {
    const c = call as Extract<Call, { kind: "stationUpload" }>;
    return inner.stations.upload(c.station, c.name, c.bytes, ctx);
  };
  // `progress`: the bytes of the part gone so far, as they go (a part is megabytes: its end alone is too seldom to show).
  handlers.stationUploadPart = (inner, call, progress, _a, ctx) => {
    const c = call as Extract<Call, { kind: "stationUploadPart" }>;
    return Effect.flatMap(parse(c.station), (addr) => inner.stations.requests.uploadPart(addr, c, c.bytes, ctx, c.progress ? (sent) => progress({ sent }) : undefined));
  };
  handlers.stationFile = (inner, call, asked, at_, ctx) => {
    const c = call as Extract<Call, { kind: "stationFile" }>;
    // A thumbnail is kept on the device: a file sent never changes (AccountDb.keptFile).
    // Its bytes beside its answer `{ type }` (kept as base64, small).
    const kept = c.thumb ? inner.data.keptFile(c.station, c.key, c.name, "thumb") : null;
    if (kept !== null) return Effect.succeed(keptBeside(kept));
    // (each told how far it has come only if it asked so)
    const heard: Progress = (v, b) => {
      if (c.progress) asked(v, b);
    };
    return once(inner, JSON.stringify([c.station, c.key, c.name, c.thumb, c.keep, c.preview ?? false, c.previewOnly ?? false]), heard, (progress) => {
      const readAs = (thumb: boolean | "preview") => Effect.flatMap(parse(c.station), (addr) =>
        Effect.map(
          wholeFile(inner, addr, c.key, c.name, thumb, progress, ctx),
          ({ value, bytes }) => {
            const { type } = value as { type: string };
            if (c.thumb) inner.data.keepFile(c.station, c.key, c.name, "thumb", type, base64(bytes));
            return [type, bytes] as const;
          },
        ),
      );
      const read = readAs(c.thumb);
      const station = (asPreview = c.preview === true): Effect.Effect<Beside, CoreError> => {
        if (c.keep === null) return Effect.map(read, ([type, bytes]) => new Beside({ type }, bytes));
        if (asPreview && c.keep > PREVIEW_SMALL) return preview(c.keep);
        // With `keep`: what is kept of it answered whole without asking the station; else read a part at a time as its
        // parts are (`station.file.part` with `keep`), each kept with its chat as it comes (drive-kept.ts `chat`), one
        // stopped short too: let go of (a preview closed), what came is not read again, and the rest is brought all the
        // same (fill.ts). A station from before parts, or one saying it is another size than its message did: read whole,
        // kept once answered at that size.
        let size = c.keep;
        const id = chatKeptId(c.station, c.key, c.name);
        const whole = Effect.map(read, ([type, bytes]) => {
          // (a copy kept: the answer's bytes are the UI's, moved away on the web before the keeping writes them)
          if (c.keep === 0 || bytes.length === size) inner.runner.fork(inner.driveKept.keep(id, "chat", 0, bytes.length, type, 0, bytes.slice()));
          return new Beside({ type }, bytes);
        });
        return Effect.gen(function* () {
          if (!size) size = (yield* inner.driveKept.sizeOf(id)) ?? 0;
          const held = size ? yield* inner.driveKept.read(id, 0, size, 0, size) : null;
          if (held !== null) {
            progress({ loaded: size, total: size });
            return new Beside({ type: held.type }, held.bytes);
          }
          const pieces: Uint8Array[] = [];
          let type = "";
          for (let at = 0; !size || at < size;) {
            const from = at;
            let headTotal = size;
            const part: Extract<Call, { kind: "stationFilePart" }> = { kind: "stationFilePart", station: c.station, key: c.key, name: c.name, offset: at, length: size ? Math.min(DOWNLOAD_PART, size - at) : DOWNLOAD_PART, progress: true, stream: false, keep: size, ...(c.from !== undefined ? { from: c.from } : {}) };
            const got = yield* Effect.result(runChatPart(inner, part, (v) => {
              const t = headTotal > 0 ? headTotal : size > 0 ? size : null;
              progress({ loaded: from + ((v as { loaded: number }).loaded ?? 0), total: t });
            }, ctx, (h, before) => {
              if (h.total > 0) {
                const wasKnown = headTotal > 0;
                headTotal = h.total;
                if ((from === 0 && before === 0) || !wasKnown) progress({ loaded: from + before, total: headTotal });
              }
            }));
            if (got._tag === "Failure") {
              if (at === 0 && got.failure.code === "unsupported") return yield* whole;
              return yield* Effect.fail(got.failure);
            }
            const said = got.success as Beside;
            const head = said.value as { type: string; total: number };
            if (!size) size = head.total;
            if (!size && said.bytes.length === 0) return new Beside({ type: head.type }, said.bytes);
            if (head.total !== size) return yield* whole;
            if (said.bytes.length === 0) return yield* Effect.fail(new CoreError("io", t("station.core.fileUnreadable")));
            type = head.type;
            pieces.push(said.bytes);
            at += said.bytes.length;
            progress({ loaded: at, total: size });
          }
          return new Beside({ type }, joined(pieces));
        });
      };
      // `preview`: what the whole-window viewer shows before the image itself (thumb=2), answered `{ type, preview: true }`;
      // the image itself where it is kept whole, or where the station answered with it (one from before, or one that
      // made no preview: its bytes are the image's size), kept then as it is read whole. A preview is kept among the
      // files (drive-kept.ts `previewKeptId`), let go of as they are, the least lately read first.
      // The preview is read a part at a time (`requests.previewPart`), each kept as it comes, one stopped short too (its
      // version: the station's `stillfail-preview`): read again, it goes on from where it stopped, never from its start.
      // Where the station made none, its answer is the image's own part: kept as the chat's file, and the image read on
      // as any (`station(false)`). A station from before preview parts answers as one from before thumb=2 did: the
      // image whole (`previewWhole`), asked so from then on.
      // (`previewOnly`: no preview to be had, the image itself not read in its place)
      const noPreview = () => Effect.fail(new CoreError("no_preview", t("station.core.fileUnreadable")));
      const preview = (size: number) => {
        const id = chatKeptId(c.station, c.key, c.name);
        const pid = previewKeptId(c.station, c.key, c.name);
        return Effect.gen(function* () {
          const whole = yield* inner.driveKept.read(id, 0, size, 0, size);
          if (whole !== null) {
            progress({ loaded: size, total: size });
            return new Beside({ type: whole.type }, whole.bytes);
          }
          const held = yield* inner.driveKept.held(pid);
          if (held !== null) {
            progress({ loaded: held.size, total: held.size });
            return new Beside({ type: held.type, preview: true }, held.bytes);
          }
          if (previewWholeAt(inner).has(c.station)) return yield* (c.previewOnly ? noPreview() : previewWhole(size));
          const addr = yield* parse(c.station);
          // what came of it before, from its start on
          const was = yield* inner.driveKept.version(pid);
          let version = was?.mtime ?? -1;
          let total = was?.size ?? 0;
          let type = was?.type ?? "";
          const pieces: Uint8Array[] = [];
          const had = was === null ? null : yield* inner.driveKept.from(pid, was.mtime, was.size, 0, was.size);
          if (had !== null) pieces.push(had.bytes);
          let at = had?.bytes.length ?? 0;
          if (at > 0) progress({ loaded: at, total });
          let retries = 0;
          while (total === 0 || at < total) {
            const from = at;
            const came: Uint8Array[] = [];
            let cameBytes = 0;
            let head: { type: string; total: number; version: number | null } | null = null;
            const got = yield* Effect.result(inner.stations.requests.previewPart(addr, c.key, c.name, from, total > 0 ? Math.min(DOWNLOAD_PART, total - from) : DOWNLOAD_PART, ctx, (piece) => {
              came.push(piece);
              cameBytes += piece.length;
              const t = head?.total ?? total;
              progress({ loaded: from + cameBytes, total: t > 0 ? t : null });
            }, (h) => {
              head = h;
              if (h.total > 0 && (from === 0 || total === 0)) progress({ loaded: from, total: h.total });
            }));
            const said = got._tag === "Success" ? got.success : (head as { type: string; total: number; version: number | null } | null);
            const bytes = joined(came);
            if (said === null) {
              if (got._tag === "Failure" && got.failure.code === "unsupported") return yield* (c.previewOnly ? noPreview() : previewWhole(size));
              if (got._tag === "Failure" && (got.failure.code === "mesh" || got.failure.code === "timeout") && retries < 2) {
                retries++;
                continue;
              }
              return yield* Effect.fail(got._tag === "Failure" ? got.failure : new CoreError("io", t("station.core.fileUnreadable")));
            }
            // the image's own part (no preview made; or a station from before, which says nothing of it)
            if (said.version === null || said.version === 0) {
              if (bytes.length > 0 && said.total === size) yield* inner.driveKept.keep(id, "chat", 0, size, said.type, from, bytes);
              if (said.version === null) previewWholeAt(inner).add(c.station);
              if (c.previewOnly) return yield* noPreview();
              if (said.version === null) {
                // (all of it come so: the image itself, not asked again)
                const all = yield* inner.driveKept.read(id, 0, size, 0, size);
                if (all !== null) {
                  progress({ loaded: size, total: size });
                  return new Beside({ type: all.type }, all.bytes);
                }
                return yield* previewWhole(size);
              }
              return yield* station(false);
            }
            // made again since what came of it before: from its start
            if (said.version !== version || said.total !== total) {
              pieces.length = 0;
              version = said.version;
              total = said.total;
              if (from > 0) {
                if (retries++ >= 2) return yield* Effect.fail(new CoreError("changed", t("station.core.fileUnreadable")));
                at = 0;
                continue;
              }
            }
            type = said.type;
            if (bytes.length > 0) yield* inner.driveKept.keep(pid, "file", version, total, type, from, bytes);
            pieces.push(bytes);
            at += bytes.length;
            if (got._tag === "Failure") {
              if ((got.failure.code === "mesh" || got.failure.code === "timeout") && retries < 2) {
                retries++;
                continue;
              }
              return yield* Effect.fail(got.failure);
            }
            if (bytes.length === 0 && at < total) return yield* Effect.fail(new CoreError("io", t("station.core.fileUnreadable")));
          }
          progress({ loaded: total, total });
          return new Beside({ type, preview: true }, joined(pieces));
        });
      };
      // As a station from before preview parts answers it: the preview (or the image itself) whole, kept once it came.
      const previewWhole = (size: number) => {
        const id = chatKeptId(c.station, c.key, c.name);
        const pid = previewKeptId(c.station, c.key, c.name);
        return Effect.gen(function* () {
          const [type, bytes] = yield* readAs("preview");
          // (a copy kept: the answer's bytes are the UI's, moved away on the web before the keeping writes them)
          if (bytes.length === size) {
            inner.runner.fork(inner.driveKept.keep(id, "chat", 0, size, type, 0, bytes.slice()));
            return new Beside({ type }, bytes);
          }
          inner.runner.fork(inner.driveKept.keep(pid, "file", 0, bytes.length, type, 0, bytes.slice()));
          return new Beside({ type, preview: true }, bytes);
        });
      };
      // One sent up from here is answered as it went, for its thumbnail too (drive-kept.ts `sent`): not read back from the
      // station it went to.
      return Effect.flatMap(inner.driveKept.held(sentKeptId(c.station, c.name)), (sent) => {
        if (sent === null) return station();
        progress({ loaded: sent.size, total: sent.size });
        return Effect.succeed(new Beside({ type: sent.type }, sent.bytes));
      });
    });
  };
  // `progress`: the bytes of the part so far, as they come (a part is megabytes: its end alone is too seldom to show).
  // Its bytes beside its answer `{ type, total }`; with `stream`, beside values `{ loaded }` as they come instead (what
  // takes them writes each where it goes, and nothing waits for the whole part).
  // With `keep`: as `drive.read`'s, a chat's file kept by its size alone (a file sent never changes).
  // With `keep`, one a viewer opened (`from`: where) and let go of before all of it was kept is brought all the same
  // (fill.ts), unless `quiet` (that bringing itself).
  const runChatPart = (inner: Inner, c: Extract<Call, { kind: "stationFilePart" }>, progress: Progress, ctx: SpanContext, onHead?: (head: { type: string; total: number }, before: number) => void) => {
    // (where it was opened, written down beside what is kept of it)
    if (c.keep !== null && c.from !== undefined) inner.runner.fork(inner.driveKept.noteFrom(chatKeptId(c.station, c.key, c.name), c.from));
    return c.keep !== null && c.quiet !== true ? Effect.ensuring(chatPart(inner, c, progress, ctx, onHead), Effect.sync(() => inner.fill.poke())) : chatPart(inner, c, progress, ctx, onHead);
  };
  handlers.stationFilePart = (inner, call, progress, _a, ctx) => runChatPart(inner, call as Extract<Call, { kind: "stationFilePart" }>, progress, ctx);
  const chatPart = (inner: Inner, c: Extract<Call, { kind: "stationFilePart" }>, progress: Progress, ctx: SpanContext, onHead?: (head: { type: string; total: number }, before: number) => void) => {
    const quiet = c.quiet === true;
    const noHedge = c.noHedge === true;
    const [heard, sink] = partProgress(c, progress);
    // What is kept here of it, answered as the station would.
    const here = (got: { type: string; bytes: Uint8Array }, total: number) => {
      if (sink) sink(got.bytes);
      else heard?.(got.bytes.length);
      return partAnswer(c, { type: got.type, total }, got.bytes);
    };
    const station = () => {
      if (c.keep === null) {
        return Effect.flatMap(parse(c.station), (addr) => {
          const acquired = acquireAutoLane(inner, addr, c.lane, quiet, c.stream, c.length);
          return Effect.map(
            inner.stations.requests.filePart(addr, c.key, c.name, c.offset, c.length, ctx, heard, sink, onHead ? (h) => onHead(h, 0) : undefined, quiet, noHedge, acquired.lane),
            (got) => partAnswer(c, { type: got.type, total: got.total }, got.bytes),
          ).pipe(Effect.ensuring(Effect.sync(acquired.release)));
        });
      }
      // With `keep`: what is kept of it from here, only what is not from the station (keptFirst), kept as it comes.
      const id = chatKeptId(c.station, c.key, c.name);
      const listed = c.keep;
      let acquired: { lane: number | undefined; release: () => void } | null = null;
      return Effect.gen(function* () {
        // An old message may have no size. The first range discovers it; keep its bytes under the real size.
        const size = listed || (yield* inner.driveKept.sizeOf(id)) || 0;
        const limit = size || c.offset + c.length;
        const part = yield* keptFirst<{ type: string; total: number }, { type: string; total: number; bytes: Uint8Array }>(
          inner,
          c,
          limit,
          (at, length) => size ? inner.driveKept.from(id, 0, size, at, length) : Effect.succeed(null),
          (at, end) => size ? inner.driveKept.nextKept(id, 0, size, at, end) : Effect.succeed(end),
          heard,
          sink,
          (at, length, before, take, said, attempt) =>
            Effect.flatMap(parse(c.station), (addr) => {
              if (acquired === null) acquired = acquireAutoLane(inner, addr, c.lane, quiet, c.stream, c.length);
              const lane = acquired.lane !== undefined ? acquired.lane + (attempt ?? 0) : (attempt ?? 0) > 0 ? attempt : undefined;
              const onPartHead = onHead ? (h: { type: string; total: number }) => { said(h); onHead(h, before); } : said;
              return inner.stations.requests.filePart(addr, c.key, c.name, at, length, ctx, heard && ((loaded) => heard(before + loaded)), take, onPartHead, quiet, noHedge, lane);
            }),
          (head, at, bytes) => ((!size || head.total === size) && at + bytes.length <= head.total ? inner.driveKept.keep(id, "chat", 0, head.total, head.type, at, bytes) : Effect.void),
          (head) => head.total === size,
        );
        return partAnswer(c, { type: part.type, total: part.got?.total ?? size }, part.bytes);
      }).pipe(Effect.ensuring(Effect.sync(() => acquired?.release())));
    };
    // One sent up from here: as `station.file`'s.
    return Effect.flatMap(inner.driveKept.held(sentKeptId(c.station, c.name), c.offset, c.length), (sent) => (sent === null ? station() : Effect.succeed(here(sent, sent.size))));
  };
  handlers.stationPoster = (inner, call, _p, _a, ctx) => {
    const c = call as Extract<Call, { kind: "stationPoster" }>;
    // Kept on the device as a thumbnail is.
    const kept = c.refresh ? null : inner.data.keptFile(c.station, c.key, c.name, "poster");
    if (kept !== null) return Effect.succeed(keptBeside(kept));
    return Effect.flatMap(parse(c.station), (addr) => {
      if (c.refresh) inner.data.dropKeptFile(c.station, c.key, c.name, "poster");
      return Effect.map(inner.stations.requests.poster(addr, c.key, c.name, ctx), (bytes) => {
        if (bytes === null) return null;
        inner.data.keepFile(c.station, c.key, c.name, "poster", "image/jpeg", base64(bytes));
        return new Beside({ type: "image/jpeg" }, bytes);
      });
    });
  };
  // A link's card's picture and a file's peek's, out of what their topic's read brought (the link's memory): no request
  // made; none there (not read yet, read with none), the error that says so.
  handlers.linkPicture = (inner, call) => {
    const c = call as Extract<Call, { kind: "linkPicture" }>;
    return Effect.try({
      try: () => {
        const got = linkPicture(inner.stations.link(c.station)?.memory.get(linkPreviewKey(c.url)), c.which);
        return new Beside({ type: got.type }, got.bytes);
      },
      catch: asCoreError,
    });
  };
  handlers.peekPicture = (inner, call) => {
    const c = call as Extract<Call, { kind: "peekPicture" }>;
    return Effect.try({
      try: () => {
        const got = peekPicture(inner.stations.link(c.station)?.memory.get(filePeekKey(c.key, c.path, c.line)));
        return new Beside({ type: got.type }, got.bytes);
      },
      catch: asCoreError,
    });
  };
  // A file a message names: kept on this device as it is read (drive-kept.ts `openKeptId`), by the version the station
  // says, and asked again by that version each time (it may have changed since): not changed, what is kept is answered
  // (`same`), with none of its bytes from the station; the station not reached, what is kept all the same (`stale`).
  // With `kept`, what is kept alone, no station asked; with `played`, kept as a video's or song's parts are. What is
  // kept is answered by the path as named (the station's own name for it is not kept).
  handlers.fileOpen = (inner, call, _p, _a, ctx) => {
    const c = call as Extract<Call, { kind: "fileOpen" }>;
    const id = openKeptId(c.station, c.key, c.path);
    const named = c.path.split(/[\\/]/).filter((s) => s !== "").pop() ?? c.path;
    const kind = c.played ? "played" : "file";
    const openParts = (addr: StationAddr) =>
      Effect.gen(function* () {
        const was = yield* inner.driveKept.version(id);
        const had = was === null ? null : yield* inner.driveKept.from(id, was.mtime, was.size, 0, was.size);
        const pieces: Uint8Array[] = had === null ? [] : [had.bytes];
        let at = had?.bytes.length ?? 0;
        let as: { mtime: number; size: number } | null = had === null ? null : was;
        let tries = 0;
        for (;;) {
          const got = yield* Effect.result(inner.stations.requests.fileOpen(addr, c.key, c.path, { offset: at, length: OPEN_PART }, ctx));
          if (got._tag === "Failure") {
            if ((got.failure.code === "mesh" || got.failure.code === "timeout") && tries++ < 2) continue;
            return yield* Effect.fail(got.failure);
          }
          const said = got.success;
          // more than a station opens whole (OPEN_WHOLE_MAX): asked whole all the same, so it says so as before
          if (said.all === undefined && said.size > OPEN_WHOLE_MAX) {
            const whole = yield* inner.stations.requests.fileOpen(addr, c.key, c.path, null, ctx);
            return new Beside({ name: whole.name, path: whole.path, type: whole.type, size: whole.size }, whole.bytes);
          }
          // a station from before parts by path: the whole, kept as before
          if (said.all !== undefined) {
            if (said.mtime !== null && said.all.length > 0) inner.runner.fork(inner.driveKept.keep(id, kind, said.mtime, said.all.length, said.type, 0, said.all.slice()));
            return new Beside({ name: said.name, path: said.path, type: said.type, size: said.all.length }, said.all);
          }
          // changed since what came of it before: from its start
          if (at > 0 && (as === null || said.mtime !== as.mtime || said.size !== as.size)) {
            if (tries++ >= 2) return yield* Effect.fail(new CoreError("changed", t("station.core.fileUnreadable")));
            pieces.length = 0;
            at = 0;
            as = null;
            continue;
          }
          as = said.mtime === null ? null : { mtime: said.mtime, size: said.size };
          // (a copy kept: the answer's bytes are the UI's, moved away on the web before the keeping writes them)
          if (said.mtime !== null && said.bytes.length > 0) yield* inner.driveKept.keep(id, kind, said.mtime, said.size, said.type, at, said.bytes.slice());
          pieces.push(said.bytes);
          at += said.bytes.length;
          if (at >= said.size) return new Beside({ name: said.name, path: said.path, type: said.type, size: said.size }, joined(pieces));
          if (said.bytes.length === 0) return yield* Effect.fail(new CoreError("io", t("station.core.fileUnreadable")));
        }
      });
    return Effect.gen(function* () {
      const addr = yield* parse(c.station);
      const version = yield* inner.driveKept.version(id);
      const at = c.range?.offset ?? 0;
      const kept = version === null ? null : yield* inner.driveKept.read(id, version.mtime, version.size, at, c.range?.length ?? version.size);
      const fromKept = (more: Record<string, boolean>) => new Beside({ name: named, path: c.path, type: kept!.type, size: version!.size, ...more }, kept!.bytes);
      if (c.kept) {
        if (kept === null) return yield* Effect.fail(new CoreError("not_kept", t("station.core.fileUnreadable")));
        // (a video or song played from what is kept: asked again by its version as its start is read, so what was kept
        // of it goes once it changed, its new start kept in its place)
        if (c.played && at === 0) {
          inner.runner.fork(Effect.ignore(Effect.flatMap(inner.stations.requests.fileOpen(addr, c.key, c.path, c.range, ctx, `${version!.mtime}:${version!.size}`), (said) =>
            said.same || said.mtime === null || said.bytes.length === 0 ? Effect.void : inner.driveKept.keep(id, "played", said.mtime, said.size, said.type, 0, said.bytes.slice()))));
        }
        return fromKept({});
      }
      // Read whole and none of it kept whole: a part at a time, each kept as it comes, so a read broken off goes on from
      // what came of it (as it was then), never from its start.
      if (c.range === null && kept === null) return yield* openParts(addr);
      const have = kept === null ? undefined : `${version!.mtime}:${version!.size}`;
      const got = yield* Effect.result(inner.stations.requests.fileOpen(addr, c.key, c.path, c.range, ctx, have));
      if (got._tag === "Failure") {
        if (kept !== null && (got.failure.code === "offline" || got.failure.code === "timeout" || got.failure.code === "mesh")) return fromKept({ stale: true });
        return yield* Effect.fail(got.failure);
      }
      const said = got.success;
      if (said.same && kept !== null) return fromKept({ same: true });
      // (a copy kept: the answer's bytes are the UI's, moved away on the web before the keeping writes them)
      if (said.mtime !== null && !said.same && said.bytes.length > 0) inner.runner.fork(inner.driveKept.keep(id, c.played ? "played" : "file", said.mtime, said.size, said.type, at, said.bytes.slice()));
      return new Beside({ name: said.name, path: said.path, type: said.type, size: said.size }, said.bytes);
    });
  };
  // With `keep`: what is kept of the file as its folder said it is answered as the station would (a stream's bytes in
  // one piece), not asked of it again, and only what is not kept from the part's offset on asked of the station; what
  // comes is kept as it comes, a read stopped short too (keptFirst). Read as other than that (changed on the station
  // since its folder was read), what was kept of it goes and nothing is kept.
  // A video's or song's (`played`) let go of before all of it was kept is brought all the same, as a chat's file is.
  handlers.driveRead = (inner, call, progress, _a, ctx) => {
    const c = call as Extract<Call, { kind: "driveRead" }>;
    if (c.keep === "played" && c.from !== undefined) inner.runner.fork(inner.driveKept.noteFrom(keptId(c.station, c.root, c.path), c.from));
    return c.keep === "played" && c.quiet !== true ? Effect.ensuring(drivePart(inner, c, progress, ctx), Effect.sync(() => inner.fill.poke())) : drivePart(inner, c, progress, ctx);
  };
  const drivePart = (inner: Inner, c: Extract<Call, { kind: "driveRead" }>, progress: Progress, ctx: SpanContext) => {
    const quiet = c.quiet === true;
    const noHedge = c.noHedge === true;
    const [heard, sink] = partProgress(c, progress);
    const id = keptId(c.station, c.root, c.path);
    if (c.keep === null || c.mtime === null || c.size === null) {
      return Effect.flatMap(parse(c.station), (addr) => {
        const acquired = acquireAutoLane(inner, addr, c.lane, quiet, c.stream, c.length);
        return Effect.map(
          inner.stations.requests.driveRead(addr, c.root, c.path, c.offset, c.length, ctx, heard, sink, undefined, quiet, undefined, noHedge, acquired.lane),
          (got) => partAnswer(c, { type: got.type, total: got.total, mtime: got.mtime }, got.bytes),
        ).pipe(Effect.ensuring(Effect.sync(acquired.release)));
      });
    }
    const [keep, mtime, size] = [c.keep, c.mtime, c.size];
    let acquired: { lane: number | undefined; release: () => void } | null = null;
    return Effect.gen(function* () {
      const part = yield* keptFirst<{ type: string; total: number; mtime: number | null }, { type: string; total: number; mtime: number | null; bytes: Uint8Array }>(
        inner,
        c,
        size,
        (at, length) => inner.driveKept.from(id, mtime, size, at, length),
        (at, end) => inner.driveKept.nextKept(id, mtime, size, at, end),
        heard,
        sink,
        (at, length, before, take, said, attempt) =>
          Effect.flatMap(parse(c.station), (addr) => {
            if (acquired === null) acquired = acquireAutoLane(inner, addr, c.lane, quiet, c.stream, c.length);
            const lane = acquired.lane !== undefined ? acquired.lane + (attempt ?? 0) : (attempt ?? 0) > 0 ? attempt : undefined;
            return inner.stations.requests.driveRead(addr, c.root, c.path, at, length, ctx, heard && ((loaded) => heard(before + loaded)), take, said, quiet, [mtime, size], noHedge, lane);
          }),
        // (kept as the folder said it is; the station's says it changed: what was kept of it goes)
        (head, at, bytes) => (head.total === size && head.mtime === mtime ? inner.driveKept.keep(id, keep, mtime, size, head.type, at, bytes) : inner.driveKept.forget(id)),
        (head) => head.total === size && head.mtime === mtime,
      );
      return partAnswer(c, { type: part.type, total: part.got?.total ?? size, mtime: part.got === null ? mtime : part.got.mtime }, part.bytes);
    }).pipe(Effect.ensuring(Effect.sync(() => acquired?.release())));
  };
  handlers.driveKeptClear = (inner) => Effect.as(inner.driveKept.clear(), null);
  handlers.cacheFileClear = (inner, call) => {
    const c = call as Extract<Call, { kind: "cacheFileClear" }>;
    return Effect.as(inner.driveKept.forget(chatKeptId(c.station, c.key, c.name)), null);
  };
  handlers.driveUploadPart = (inner, call, _p, _a, ctx) => {
    const c = call as Extract<Call, { kind: "driveUploadPart" }>;
    const readGen = inner.store.authGen.workspaceAuthGen(ofAddress(c.station));
    // (a part of a file the app's host holds: read of it there first, `length` from `offset`, as a composer's is)
    const b = c.bytes;
    const part: Effect.Effect<Uint8Array, CoreError> = b instanceof Uint8Array ? Effect.succeed(b)
      : Effect.tryPromise({
        try: () => b.from.slice(c.offset, c.offset + b.length).arrayBuffer().then((x) => new Uint8Array(x)),
        catch: () => new CoreError("upload_failed", t("core-misc.composer.upload_failed")),
      });
    return Effect.flatMap(parse(c.station), (addr) =>
      Effect.flatMap(part, (bytes) =>
        Effect.tap(inner.stations.requests.driveUploadPart(addr, c, bytes, ctx), (got) =>
          // Whole: the folder it went into, as it is now, before the call answers.
          got.entry !== null ? inner.stations.afterWrite(c.station, { kind: "drive", root: c.root, paths: [folderOf(c.path)] }, got, readGen) : Effect.void,
        ),
      ),
    );
  };
  // A file the app's host holds let go of there (its upload's parts all read, or the upload let go of).
  handlers.driveUploadRelease = (_inner, call) => {
    const c = call as Extract<Call, { kind: "driveUploadRelease" }>;
    return Effect.sync(() => {
      c.held?.close();
      return null;
    });
  };
  handlers.driveRefresh = (inner, call) => {
    const c = call as Extract<Call, { kind: "driveRefresh" }>;
    return Effect.andThen(parse(c.station), Effect.as(inner.stations.driveRefresh(c.station, c.root, c.path), null));
  };
  // A login's page to open: its device code's page, the page to open, or a loopback login's,
  // whose callback this device listens for first (on a host that can: the desktop app), unless the station is this
  // machine. Answers what to open; fails (the port taken here) before anything is.
  handlers.machineLoginOpen = (inner, call) => {
    const c = call as Extract<Call, { kind: "machineLoginOpen" }>;
    return Effect.gen(function* () {
      yield* parse(c.station);
      const login = logins.held(inner.stations.link(c.station)).logins.find((l) => l.id === c.id);
      if (login === undefined) return yield* Effect.fail(new CoreError("http_404", t("core-logic.machineLogin.gone"), 404));
      const url = logins.devicePage(login.codeUrl) ?? logins.devicePage(login.url);
      if (url === null) return yield* Effect.fail(CoreError.invalid(t("core-logic.machineLogin.noPage")));
      const expect = logins.expectOf(login);
      if (login.step === "loopback" && expect !== null && !c.here && typeof login.endedAt !== "number") yield* inner.stations.relays.start(c.station, c.id, expect);
      return { url };
    });
  };
  handlers.drivePlace = (inner, call) => {
    const c = call as Extract<Call, { kind: "drivePlace" }>;
    return Effect.sync(() => {
      // Whole ms (DrivePlace.changed is an integer): a host's clock can have a fraction (Android's does).
      inner.data.set({ topic: "drivePlace", station: c.station, root: c.root, path: c.path }, { at: c.at, of: c.of, changed: Math.floor(inner.host.nowMs()) }, false);
      return null;
    });
  };
  // Each chat, called as the chats' list calls it, with the files of its sessions kept (`files`, the most lately read
  // first), the one keeping most first, the first `first` of them (`CACHE_FIRST` where none is said: the few the page
  // of what is kept shows till all are asked for; how many there are in `count`, what all their messages and files take
  // in `messages` and `opened`); those of no chat known apart (`loose`: its sessions' chats let go, or never held here).
  // The settings' first screen and the page of what is kept ask it as it is (what all of it takes, the first few), the
  // page again for all of them as they are asked for (`first: count`).
  // It changes nothing and no page waits on it: asked with the page that shows it, it lets what came with it be taken
  // (the JS loop's turn: a call's fiber runs as it is forked, ahead of the messages after it) and their first values go
  // first (store.ts `turn`, `answered`), then counts what is not counted yet a station at a time, then reads the counts
  // and the titles of the chats it answers a page at a time (kept-cache.ts `CacheUsageRead`, `cacheTitles`), the JS
  // loop's turn between each (what comes in meanwhile is taken, the pages' values sent: `turn`), so no turn of it takes
  // longer however many chats a database keeps. A call that changes something never waits so: it takes effect in the
  // core at once (rule 5), whatever pages wait.
  handlers.cacheUsage = (inner, call) => {
    const c = call as Extract<Call, { kind: "cacheUsage" }>;
    return Effect.gen(function* () {
      yield* inner.store.turn();
      yield* inner.data.logsCounted();
      const drive = yield* inner.driveKept.usage();
      const kept = yield* inner.driveKept.chatFiles();
      const chats: { chat: CacheChat; titles: (chats: readonly CacheChat[], from: number, most: number) => void; files: { key: string; name: string; size: number; bytes: number; opened: number }[] }[] = [];
      for (const { read, titles } of inner.data.cacheUsageReads()) {
        while (!read.step()) yield* inner.store.turn();
        for (const chat of read.chats()) chats.push({ chat, titles, files: [] });
      }
      // (each session to the first chat of its station listing it, as the chats come: by its key, not a walk of them)
      const bySession = new Map<string, (typeof chats)[number]>();
      for (const x of chats) for (const session of x.chat.sessions) if (!bySession.has(`${x.chat.station}\0${session}`)) bySession.set(`${x.chat.station}\0${session}`, x);
      const loose: unknown[] = [];
      for (const f of kept) {
        const shown = { key: f.key, name: f.name, size: f.size, bytes: f.bytes, opened: f.used };
        const x = bySession.get(`${f.station}\0${f.key}`);
        if (x !== undefined) x.files.push(shown);
        else loose.push({ station: f.station, ...shown });
      }
      const files = (x: (typeof chats)[number]) => x.files.reduce((n, f) => n + f.bytes, 0);
      chats.sort((a, b) => files(b) + b.chat.bytes - (files(a) + a.chat.bytes));
      const first = Math.min(c.first ?? CACHE_FIRST, chats.length);
      // (the titles of those answered alone, a page a turn, each of its database)
      for (let at = 0; at < first; at += CACHE_TITLES_STEP) {
        yield* inner.store.turn();
        const of = new Map<(typeof chats)[number]["titles"], CacheChat[]>();
        for (const x of chats.slice(at, Math.min(first, at + CACHE_TITLES_STEP))) of.set(x.titles, [...(of.get(x.titles) ?? []), x.chat]);
        for (const [titles, some] of of) titles(some, 0, some.length);
      }
      const answered = chats.slice(0, first).map(({ chat: { station, thread, sessions, bytes, view }, files }) => ({ station, thread, sessions, bytes, title: view === null ? null : format.chatTitle(view), files }));
      const messages = chats.reduce((n, x) => n + x.chat.bytes, 0);
      const opened = chats.reduce((n, x) => n + files(x), 0);
      return { chats: answered, count: chats.length, messages, opened, drive, loose };
    });
  };
  // A chat's files kept go with what is kept of its messages; its page, open, read again from its station.
  handlers.cacheClear = (inner, call) => {
    const c = call as Extract<Call, { kind: "cacheClear" }>;
    return Effect.gen(function* () {
      // (its sessions by its key: what it keeps is not counted for it)
      const sessions = inner.data.threadSessions(c.station, c.thread);
      inner.data.forgetChat(c.station, c.thread);
      inner.stationTopics.forgotten((at) => at === c.station, c.thread, sessions);
      yield* inner.driveKept.forgetChat(c.station, sessions);
      return null;
    });
  };
  // What every chat keeps let go of at once (the page of what is kept's 全部清除), of every station of each account
  // signed in (`Data.clearAllKept`: each database whole, in a transaction of its own, or nothing of it and
  // `storage_error`); the pages of chats open read again from their stations; once any is let go of (or none failed),
  // every chat's files kept and those asked to load let go of, then the drives' (`drive.kept.clear`), but what is being
  // written, and only then a failure answered. Only of an account signed in.
  handlers.cacheClearAll = (inner) =>
    Effect.gen(function* () {
      if (inner.accounts.list().length === 0) return yield* Effect.fail(new CoreError("unauthenticated", "account not signed in"));
      const { failed, any, cleared } = inner.data.clearAllKept();
      // (the pages of a database let go of alone: one rolled back keeps what it showed)
      if (any) inner.stationTopics.forgotten(cleared, null);
      if (failed === null || any) {
        yield* inner.fill.stopChats();
        yield* inner.driveKept.clearChats();
        yield* inner.driveKept.clear();
      }
      if (failed !== null) return yield* Effect.fail(new CoreError("storage_error", failed.message));
      return null;
    });
  handlers.stationPreview = (inner, call, progress, _a, ctx) => {
    const c = call as Extract<Call, { kind: "stationPreview" }>;
    return Effect.flatMap(parse(c.station), (addr) => {
      if (!c.stream) return Effect.map(inner.stations.requests.preview(addr, c.port, c.method, c.path, c.headers, c.body, ctx), (r) => new Beside({ status: r.status, headers: r.headers }, r.body));
      // As it comes: its head, then each piece of its body (`{ chunk: true }`, the piece beside it); null at its end.
      // Cancelling the call stops it.
      return Effect.scoped(
        Effect.gen(function* () {
          const reply = yield* inner.stations.requests.previewStream(addr, c.port, c.method, c.path, c.headers, c.body, ctx);
          progress({ head: { status: reply.status, headers: reply.headers } });
          for (;;) {
            const chunk = yield* Effect.mapError(reply.body.take, asCoreError);
            if (chunk === null) return null;
            progress({ chunk: true }, chunk);
          }
        }),
      );
    });
  };
  handlers.previewSocket = (inner, call, progress, at, ctx) => {
    const c = call as Extract<Call, { kind: "previewSocket" }>;
    const name = `${at[0]}\u0000${c.socket}`;
    if (sockets.has(name)) return Effect.fail(CoreError.invalid(t("core-misc.call.socket_open")));
    return Effect.scoped(
      Effect.gen(function* () {
        // Named before it opens: what the page sends meanwhile waits, and goes once it is open.
        const held: Frame[] = [];
        let send: ((frame: Frame) => void) | null = null;
        let closing: [number, string] | null = null;
        // The page's close before it opened: the open is let go (an older station takes the socket for a request and
        // never answers).
        const closedFirst = Deferred.makeUnsafe<[number, string]>();
        sockets.set(name, (frame) => {
          if (send) return send(frame);
          if ("close" in frame) Deferred.doneUnsafe(closedFirst, Effect.succeed(frame.close));
          else held.push(frame);
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => sockets.delete(name)));
        const addr = yield* parse(c.station);
        const opened = yield* Effect.raceFirst(
          Effect.map(inner.stations.requests.previewSocket(addr, c.port, c.path, c.headers, ctx), (socket) => ({ socket }) as const),
          Effect.map(Deferred.await(closedFirst), (close) => ({ close }) as const),
        );
        if ("close" in opened) return { code: opened.close[0], reason: opened.close[1] };
        const socket = opened.socket;
        progress({ open: { protocol: replyHeader(socket.reply, "sec-websocket-protocol") ?? "" } });
        const out = socket.send;
        send = (frame) => {
          if ("close" in frame) closing = frame.close;
          inner.runner.fork(Effect.ignore(out.write(encodeFrame(frame)), { log: "Unhandled", message: "frame sent" }));
        };
        for (const f of held.splice(0)) send(f);
        let buf: Uint8Array = new Uint8Array();
        for (;;) {
          const chunk = yield* Effect.result(Effect.mapError(socket.reply.body.take, asCoreError));
          if (chunk._tag === "Failure" || chunk.success === null) {
            const [code, reason] = closing ?? [1006, ""];
            return { code, reason };
          }
          const joined = new Uint8Array(buf.length + chunk.success.length);
          joined.set(buf);
          joined.set(chunk.success, buf.length);
          const [frames, rest] = takeFrames(joined);
          buf = rest;
          for (const frame of frames) {
            if ("text" in frame) progress({ text: frame.text });
            else if ("binary" in frame) progress({ binary: true }, frame.binary);
            else return { code: frame.close[0], reason: frame.close[1] };
          }
        }
      }),
    );
  };
  handlers.previewSocketSend = (_inner, call, _p, at) => {
    const c = call as Extract<Call, { kind: "previewSocketSend" }>;
    const send = sockets.get(`${at[0]}\u0000${c.socket}`);
    if (!send) return Effect.fail(new CoreError("not_found", t("core-misc.call.socket_closed")));
    send(c.frame as Frame);
    return Effect.succeed(null);
  };
}

export { readAll, Scope };
export type { Inner };
