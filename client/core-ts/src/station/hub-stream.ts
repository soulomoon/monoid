import { Cause, Deferred, Effect, Queue, type Semaphore } from "effect";
import { Decompress } from "fzstd";
import {
  EMPTY_HUB_BODY, FLAG_FIN, FLAG_SSE_PRIO, FLAG_ZSTD, HUB_RESET, HUB_STREAM_CHUNK_MAX,
  HUB_STREAM_DECOMPRESSED_MAX, HUB_STREAM_WINDOW,
  type HubOpenMeta, type HubResetCode, type HubResMeta, type HubStreamFrame,
} from "../../../../shared/hub-stream-frame.ts";
import { hubZstdBlocks } from "../../../../shared/hub-stream-zstd.ts";
import { CoreError, type HostError } from "../error.ts";
import type { Host } from "../host.ts";
import { SseParser } from "../sse.ts";
import { concat, type WireReply } from "./wire.ts";

export type HubInbound = { frame: HubStreamFrame; grantedAtArrival: number; wireBytes: number } | { eof: CoreError };
type Send = (frame: HubStreamFrame) => Effect.Effect<void, CoreError>;
const SSE_BYTES = 8 * 1024 * 1024;
const SSE_FRAMES = 1024;
const WIN_STEP = HUB_STREAM_WINDOW / 2;
const HUB_WIN_ACK_TIMEOUT_MS = 60_000;

const resetCodes = [
  "cancelled", "station_offline", "client_gone", "auth_revoked", "workspace_locked",
  "forbidden", "unsupported", "hub_protocol", "hub_overflow", "hub_error",
];

export class HubTransfer {
  readonly id: number;
  readonly priority: number;
  readonly #send: Send;
  readonly #fork: (effect: Effect.Effect<void>) => void;
  readonly head = Deferred.makeUnsafe<HubResMeta, CoreError>();
  readonly #body: Queue.Queue<Uint8Array | null, CoreError>;
  readonly #inbound: Queue.Queue<HubInbound>;
  #inboundBytes = 0;
  #inboundFrames = 0;
  readonly #failed = Deferred.makeUnsafe<never, CoreError>();
  #wakeWriter = Deferred.makeUnsafe<void>();
  #sendCredit = HUB_STREAM_WINDOW;
  #receiveCredit = HUB_STREAM_WINDOW;
  #received = 0;
  #consumed = 0;
  #winFlushing = false;
  #queued = 0;
  #frames = 0;
  #gotHead = false;
  #sentFin = false;
  #gotFin = false;
  #remoteEnded = false;
  #error: CoreError | null = null;
  #made: SseParser | null;
  readonly ready = Deferred.makeUnsafe<void>();

  constructor(id: number, sse: boolean, cold: boolean, send: Send, body: Queue.Queue<Uint8Array | null, CoreError>, inbound: Queue.Queue<HubInbound>, fork: (effect: Effect.Effect<void>) => void) {
    this.id = id;
    this.priority = sse ? FLAG_SSE_PRIO : 0;
    this.#send = send;
    this.#fork = fork;
    this.#body = body;
    this.#inbound = inbound;
    this.#made = cold ? new SseParser() : null;
  }

  finished(): boolean {
    return this.#error !== null || (this.#gotFin && (this.#sentFin || this.#remoteEnded));
  }

  fail(error: CoreError): void {
    if (this.finished()) return;
    this.#error = error;
    Deferred.doneUnsafe(this.head, Effect.fail(error));
    Deferred.doneUnsafe(this.#failed, Effect.fail(error));
    Queue.failCauseUnsafe(this.#body, Cause.fail(error));
    Queue.shutdownUnsafe(this.#body);
    Queue.shutdownUnsafe(this.#inbound);
    this.#releaseCold();
  }

  eof(error: CoreError): void {
    this.#remoteEnded = true;
    Queue.offerUnsafe(this.#inbound, { eof: error });
    this.#wroteMore();
  }

  /// Synchronously close this stream and return a best-effort `RST` send effect (used by non-blocking `drop()`).
  beginReset(code: HubResetCode, reason: string): Effect.Effect<void> {
    if (this.finished()) return Effect.void;
    this.fail(new CoreError(resetCodes[code]!, reason || resetCodes[code]!));
    return Effect.ignore(this.#send({ kind: "RST", id: this.id, flags: this.priority, code, reason }));
  }

  reset(code: HubResetCode, reason: string): Effect.Effect<void> {
    return Effect.suspend(() => this.beginReset(code, reason));
  }

  abort(error: CoreError): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.finished()) return Effect.void;
      this.fail(error);
      return Effect.ignore(this.#send({ kind: "RST", id: this.id, flags: this.priority, code: HUB_RESET.CANCEL, reason: "" }));
    });
  }

  #releaseCold(): void {
    this.#made = null;
    Deferred.doneUnsafe(this.ready, Effect.void);
  }

  open(workspace: string, station: string, meta: HubOpenMeta, empty: boolean, guard?: () => boolean): Effect.Effect<void, CoreError> {
    return Effect.suspend(() => {
      if (guard && !guard()) return Effect.fail(new CoreError("auth_stale", "member authorization changed"));
      this.#sentFin = empty;
      return this.#send({ kind: "OPEN", id: this.id, flags: this.priority | (empty ? FLAG_FIN : 0), workspace, station, meta, body: EMPTY_HUB_BODY });
    });
  }

  write(body: Uint8Array, wrote?: (sent: number) => void, guard?: () => boolean): Effect.Effect<void, CoreError> {
    const self = this;
    const send = (frame: HubStreamFrame) => Effect.suspend(() => {
      if (guard && !guard()) return Effect.fail(new CoreError("auth_stale", "member authorization changed"));
      if (self.#error !== null) return Effect.fail(self.#error);
      return self.#send(frame);
    });
    return Effect.gen(function* () {
      let at = 0;
      while (at < body.length && !self.#remoteEnded) {
        if (self.#sendCredit === 0) {
          yield* Effect.raceFirst(Deferred.await(self.#wakeWriter), Deferred.await(self.#failed));
          continue;
        }
        const size = Math.min(HUB_STREAM_CHUNK_MAX, self.#sendCredit, body.length - at);
        const end = at + size;
        self.#sendCredit -= size;
        const final = end === body.length;
        yield* send({
          kind: "DATA", id: self.id, flags: self.priority | (final ? FLAG_FIN : 0), body: body.subarray(at, end),
        });
        self.#sentFin = final;
        if (self.#sentFin && self.#gotFin) Queue.shutdownUnsafe(self.#inbound);
        at = end;
        wrote?.(at);
      }
    }).pipe(Effect.catchIf(() => self.#remoteEnded, () => Effect.void));
  }

  enqueueFrame(frame: HubStreamFrame): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.finished()) return Effect.void;
      const wireBytes = "body" in frame ? frame.body.length : 0;
      const capacity = this.priority === 0 ? HUB_STREAM_WINDOW : SSE_BYTES;
      if (this.#inboundBytes + wireBytes > capacity || this.#inboundFrames >= SSE_FRAMES) {
        return this.reset(HUB_RESET.OVERFLOW, "client frame queue full");
      }
      this.#inboundBytes += wireBytes;
      this.#inboundFrames++;
      Queue.offerUnsafe(this.#inbound, { frame, wireBytes, grantedAtArrival: this.#received + this.#receiveCredit });
      return Effect.void;
    });
  }

  receiveFrames(host: Host, decoder: Semaphore.Semaphore): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      for (;;) {
        const next = yield* Queue.take(self.#inbound);
        if ("eof" in next) {
          self.fail(next.eof);
          return;
        }
        self.#inboundFrames--;
        self.#inboundBytes -= next.wireBytes;
        yield* self.#takeFrame(next.frame, next.grantedAtArrival, host, decoder);
      }
    }).pipe(Effect.ensuring(Effect.sync(() => Queue.shutdownUnsafe(self.#inbound))));
  }

  #takeFrame(frame: HubStreamFrame, grantedAtArrival: number, host: Host, decoder: Semaphore.Semaphore): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      if (self.finished()) return;
      if ((frame.flags & FLAG_SSE_PRIO) !== self.priority) {
        return yield* self.reset(HUB_RESET.PROTOCOL_ERROR, "stream priority changed");
      }
      if (frame.kind === "RST") {
        self.fail(new CoreError(resetCodes[frame.code]!, frame.reason || resetCodes[frame.code]!));
        return;
      }
      if (frame.kind === "WIN" && frame.flags === 0 && frame.credit > 0 && self.#sendCredit + frame.credit <= HUB_STREAM_WINDOW) {
        self.#sendCredit += frame.credit;
        self.#wroteMore();
        return;
      }
      if (self.#gotFin || (frame.kind !== "RES" && frame.kind !== "DATA") || (frame.kind === "RES") === self.#gotHead) {
        return yield* self.reset(HUB_RESET.PROTOCOL_ERROR, "unexpected response frame");
      }

      let bytes = frame.body;
      if (frame.flags & FLAG_ZSTD) {
        const decoded = yield* Effect.result(decoder.withPermit(unpackHubBody(host, bytes)));
        if (decoded._tag === "Failure") return yield* self.reset(HUB_RESET.PROTOCOL_ERROR, "invalid or oversized zstd frame");
        if (self.finished()) return;
        bytes = decoded.success;
      }
      if (self.priority === 0) {
        if (self.#received + bytes.length > grantedAtArrival) {
          return yield* self.reset(HUB_RESET.PROTOCOL_ERROR, "response exceeds receive credit");
        }
        self.#received += bytes.length;
        self.#receiveCredit -= bytes.length;
      } else if (self.#queued + bytes.length > SSE_BYTES || self.#frames >= SSE_FRAMES) {
        return yield* self.reset(HUB_RESET.OVERFLOW, "client event queue full");
      }

      if (frame.kind === "RES") {
        self.#gotHead = true;
        Deferred.doneUnsafe(self.head, Effect.succeed(frame.meta));
        if (frame.meta.status !== 200) self.#releaseCold();
      }
      if (bytes.length !== 0) {
        if (self.#made?.feed(bytes).some(([name]) => name === "made")) self.#releaseCold();
        self.#queued += bytes.length;
        self.#frames++;
        Queue.offerUnsafe(self.#body, bytes);
      }
      if (frame.flags & FLAG_FIN) {
        self.#gotFin = true;
        self.#releaseCold();
        self.#wroteMore();
        Queue.offerUnsafe(self.#body, null);
        if (self.finished()) Queue.shutdownUnsafe(self.#inbound);
      }
    });
  }

  #wroteMore(): void {
    const wake = this.#wakeWriter;
    this.#wakeWriter = Deferred.makeUnsafe<void>();
    Deferred.doneUnsafe(wake, Effect.void);
  }

  #flushWin(): void {
    if (this.#winFlushing || this.#consumed <= 0 || this.priority !== 0 || this.#gotFin || this.#remoteEnded || this.#error !== null) return;
    this.#winFlushing = true;
    const self = this;
    this.#fork(Effect.gen(function* () {
      let shouldContinue = false;
      try {
        if (self.priority !== 0 || self.#gotFin || self.#remoteEnded || self.#error !== null || self.#consumed <= 0) return;
        const credit = self.#consumed;
        self.#consumed = 0;
        self.#receiveCredit += credit;
        const settled = yield* Effect.result(
          self.#send({ kind: "WIN", id: self.id, flags: 0, credit }).pipe(
            Effect.timeoutOption(HUB_WIN_ACK_TIMEOUT_MS), // timer: bound background WIN write ack
          ),
        );
        if (settled._tag === "Failure") {
          if (!self.#gotFin && !self.#remoteEnded && self.#error === null) {
            self.fail(settled.failure);
          }
          return;
        }
        shouldContinue = true;
      } finally {
        self.#winFlushing = false;
      }
      if (shouldContinue && self.#consumed > 0 && !self.#gotFin && !self.#remoteEnded && self.#error === null) {
        self.#flushWin();
      }
    }));
  }

  reply(meta: HubResMeta): WireReply {
    const self = this;
    const take: Effect.Effect<Uint8Array | null, HostError> = Effect.suspend<Uint8Array | null, CoreError, never>(() => {
      if (self.#error !== null) return Effect.fail(self.#error);
      if (self.#gotFin && self.#frames === 0) return Effect.succeed(null);
      return Effect.raceFirst(Queue.take(self.#body), Deferred.await(self.#failed)).pipe(
        Effect.tap((bytes) => Effect.sync(() => {
          if (bytes === null) return;
          self.#queued -= bytes.length;
          self.#frames--;
          if (self.priority !== 0 || self.#gotFin || self.#remoteEnded) return;
          self.#consumed += bytes.length;
          if (self.#consumed < WIN_STEP) return;
          self.#flushWin();
        })),
      );
    });
    return { ...meta, via: "hub", relay: null, body: { take } };
  }
}

function unpackHubBody(host: Host, bytes: Uint8Array): Effect.Effect<Uint8Array, Error> {
  return Effect.scoped(Effect.gen(function* () {
    const frame = yield* Effect.try({ try: () => hubZstdBlocks(bytes), catch: () => new Error("invalid zstd frame") });
    const chunks: Uint8Array[] = [];
    let total = 0;
    const take = (chunk: Uint8Array) => {
      total += chunk.length;
      if (total > HUB_STREAM_DECOMPRESSED_MAX) throw new Error("zstd output too large");
      if (chunk.length !== 0) chunks.push(chunk);
    };
    if (host.unzstd !== undefined) {
      const z = yield* host.unzstd();
      for (let i = 0; i < frame.length; i++) {
        const made = yield* z.push(frame[i]!);
        if (made.whole !== (i === frame.length - 1)) return yield* Effect.fail(new Error("invalid zstd frame boundary"));
        yield* Effect.try({ try: () => take(made.bytes), catch: () => new Error("zstd output too large") });
      }
    } else {
      yield* Effect.try({
        try: () => {
          const z = new Decompress(take);
          for (let i = 0; i < frame.length; i++) z.push(frame[i]!, i === frame.length - 1);
        },
        catch: () => new Error("invalid or oversized zstd frame"),
      });
    }
    return chunks.length === 1 ? chunks[0]! : concat(chunks);
  }));
}
