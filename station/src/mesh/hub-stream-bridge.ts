import {
  decodeHubStream, EMPTY_HUB_BODY, encodeHubStream, FLAG_FIN, FLAG_SSE_PRIO, FLAG_ZSTD, HUB_RESET, hubStreamAddress,
  HUB_CONNECTOR_STREAM_START, HUB_STREAM_CHUNK_MAX, HUB_STREAM_TARGETS_MAX, HUB_STREAM_WINDOW,
  type HubResetCode, type HubStreamFrame,
} from "../../../shared/hub-stream-frame.ts";
import { hubAdminPath, hubIrohOnlyPath } from "../../../shared/hub-stream-routes.ts";
import { type Answer, error, langOfCore } from "../api/request.ts";
import { BUILD_HEADER, coreTooOld, stationBuild } from "../api/oldest.ts";
import type { Cloud } from "../cloud/state.ts";
import { type Accepted, STILLFAIL } from "../cloud/provider.ts";
import { wall } from "../ops/fibers.ts";
import { tr } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { type Admitted, revoked, verifyMember } from "./credential.ts";
import { compressHubBody, decompressHubBody } from "./hub-compress.ts";
import type { HubClient } from "./hub-client.ts";
import { answerGiven, type Members, movedTooOld, readsOf, sawBuild } from "./serve.ts";
import { MAX_BODY } from "./wire.ts";

type Open = Extract<HubStreamFrame, { kind: "OPEN" }>;
type BodyFrame = Extract<HubStreamFrame, { kind: "OPEN" | "DATA" }>;
type Stream = {
  open: Open;
  member: Admitted;
  priority: number;
  abort: AbortController;
  inbound: Promise<void>;
  chunks: Buffer[];
  size: number;
  queued: number;
  queuedFrames: number;
  receivedFin: boolean;
  receiveCredit: number;
  consumed: number;
  sendCredit: number;
  wake: (() => void) | null;
  output: AsyncIterator<Buffer> | null;
  stopExpiry: (() => void) | null;
};

const MAX_STREAMS = 2048;
const MAX_PENDING_EVENTS = 8 * 1024 * 1024;

/// Dispatches each Hub request under the member credential in its own OPEN. Events batches contain only streams the
/// normal Events filters selected. All SSE writes share one queue so asynchronous compression preserves FIFO.
export class HubStreamBridge {
  readonly #hub: HubClient;
  readonly #members: Pick<Members, "cloud" | "admin" | "up">;
  readonly #workspaces: () => string[];
  readonly #accepted: () => Accepted;
  readonly #streams = new Map<number, Stream>();
  #offs: (() => void)[] = [];
  #events: Promise<void> = Promise.resolve();
  #eventBytes = 0;

  constructor(hub: HubClient, deps: Pick<Members, "cloud" | "admin"> & { up?: () => boolean; workspaces: () => string[]; accepted?: () => Accepted }) {
    this.#hub = hub;
    this.#members = { cloud: deps.cloud, admin: deps.admin, up: deps.up ?? (() => true) };
    this.#workspaces = deps.workspaces;
    this.#accepted = deps.accepted ?? (() => STILLFAIL.credential);
  }

  start(): void {
    if (this.#offs.length !== 0) return;
    this.#offs = [
      this.#hub.onBinaryFrame((bytes) => this.#frame(bytes)),
      this.#hub.onDisconnected(() => this.#closeAll()),
      this.#members.cloud.listen(() => this.#recheck()),
    ];
  }

  stop(): void {
    for (const off of this.#offs.splice(0)) off();
    this.#closeAll();
  }

  #closeAll(): void {
    for (const stream of this.#streams.values()) this.#close(stream);
  }

  #active(stream: Stream): boolean {
    return this.#streams.get(stream.open.id) === stream;
  }

  #close(stream: Stream): void {
    if (!this.#active(stream)) return;
    this.#streams.delete(stream.open.id);
    stream.stopExpiry?.();
    stream.abort.abort();
    stream.chunks.length = 0;
    stream.wake?.();
    const output = stream.output;
    stream.output = null;
    void output?.return?.().catch(() => {});
  }

  #send(frame: HubStreamFrame): boolean {
    return this.#hub.sendBinary(encodeHubStream(frame));
  }

  #rst(id: number, flags: number, code: HubResetCode, reason: string): void {
    this.#send({ kind: "RST", id, flags: flags & FLAG_SSE_PRIO, code, reason });
  }

  #reset(stream: Stream, code: HubResetCode, reason: string): void {
    if (!this.#active(stream)) return;
    this.#close(stream);
    this.#rst(stream.open.id, stream.priority, code, reason);
  }

  #locked(cloud: Cloud, workspace: string): boolean {
    return cloud.locked(workspace === cloud.home() ? null : workspace) !== null;
  }

  #recheck(): void {
    const { cloud } = this.#members;
    const enabled = new Set(this.#workspaces());
    for (const stream of this.#streams.values()) {
      const ws = stream.open.workspace;
      const membership = cloud.membership(ws);
      if (this.#locked(cloud, ws)) this.#reset(stream, HUB_RESET.WORKSPACE_LOCKED, "workspace lock active");
      else if (stream.member.exp * 1000 <= wall.now()) {
        this.#reset(stream, HUB_RESET.AUTH_REVOKED, "member credential expired");
      } else if (membership === null || !enabled.has(ws) || revoked(stream.member, membership.revocations)) {
        this.#reset(stream, HUB_RESET.AUTH_REVOKED, "member authorization withdrawn");
      }
    }
  }

  #frame(bytes: Uint8Array): void {
    const address = hubStreamAddress(bytes);
    if (address !== null && address.id >= HUB_CONNECTOR_STREAM_START) return;
    const frame = decodeHubStream(bytes);
    if (frame === null) {
      if (address && address.id !== 0) {
        const stream = this.#streams.get(address.id);
        if (stream) this.#reset(stream, HUB_RESET.PROTOCOL_ERROR, "invalid stream frame");
        else if (bytes[1] === 1) this.#rst(address.id, address.flags, HUB_RESET.PROTOCOL_ERROR, "invalid OPEN");
      }
      return;
    }
    const stream = this.#streams.get(frame.id);
    if (frame.kind === "OPEN" && stream === undefined) {
      this.#open(frame);
      return;
    }
    if (stream === undefined) return;
    if ((frame.flags & FLAG_SSE_PRIO) !== stream.priority) {
      this.#reset(stream, HUB_RESET.PROTOCOL_ERROR, "stream priority changed");
      return;
    }
    if (frame.kind === "RST") {
      this.#close(stream);
    } else if (frame.kind === "WIN" && frame.flags === 0 && frame.credit > 0 && stream.sendCredit + frame.credit <= HUB_STREAM_WINDOW) {
      stream.sendCredit += frame.credit;
      stream.wake?.();
    } else if (frame.kind === "DATA" && !stream.receivedFin) {
      this.#receive(stream, frame);
    } else {
      this.#reset(stream, HUB_RESET.PROTOCOL_ERROR, "unexpected stream frame");
    }
  }

  #open(open: Open): void {
    const { cloud } = this.#members;
    const { id, flags, workspace, meta } = open;
    const refused = (code: HubResetCode, reason: string) => this.#rst(id, flags, code, reason);
    if (this.#locked(cloud, workspace)) return refused(HUB_RESET.WORKSPACE_LOCKED, "workspace lock active");
    const membership = cloud.membership(workspace);
    if (open.station !== this.#hub.station || membership === null || cloud.rigIn(workspace) !== null || !this.#workspaces().includes(workspace)) {
      return refused(HUB_RESET.FORBIDDEN, "workspace is not served on this Hub");
    }
    if (!this.#members.up()) return refused(HUB_RESET.STATION_OFFLINE, "station is starting");
    const path = hubAdminPath(meta.path);
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("..") || hubIrohOnlyPath(path)) {
      return refused(HUB_RESET.UNSUPPORTED, "route requires direct iroh");
    }
    const events = meta.method.toUpperCase() === "GET" && path.split("?", 1)[0] === "/events";
    const priority = flags & FLAG_SSE_PRIO;
    if (meta.sse !== events || Boolean(priority) !== events || (events && !(flags & FLAG_FIN))) {
      return refused(HUB_RESET.PROTOCOL_ERROR, "inconsistent event stream OPEN");
    }
    const headers = Object.fromEntries(meta.headers.map(([name, value]) => [name.toLowerCase(), value]));
    let member: Admitted;
    try {
      const credential = meta.credential ?? "";
      const payload = JSON.parse(Buffer.from(credential.split(".")[1] ?? "", "base64url").toString("utf8"));
      const device = typeof payload?.device === "string" ? payload.device : "";
      member = verifyMember(credential, cloud.grantKeys(workspace === cloud.home() ? null : workspace), workspace, device, membership.revocations, this.#accepted());
      if (!member.viewer.sub || !member.viewer.device) throw new Error("member identity missing");
    } catch (e) {
      if (e instanceof Error && (e.message === "credential is for another workspace" || e.message === "credential revoked")) {
        return refused(HUB_RESET.FORBIDDEN, "credential is not permitted in this workspace");
      }
      return this.#refuseHttp(open, error(401, "member credential expired or invalid"));
    }
    member.viewer.home = workspace === cloud.home();
    const lang = langOfCore(headers);
    if (coreTooOld(headers) || movedTooOld(cloud, member.viewer, sawBuild(cloud, member.viewer, headers))) {
      const update = error(426, tr(lang, "station.admin.updateApp"));
      update.body = Buffer.from(JSON.stringify({ error: tr(lang, "station.admin.updateApp"), update: true }));
      return this.#refuseHttp(open, update);
    }
    if (this.#streams.size >= MAX_STREAMS) return refused(HUB_RESET.OVERFLOW, "too many open streams");

    const stream: Stream = {
      open, member, priority, abort: new AbortController(), inbound: Promise.resolve(),
      chunks: [], size: 0, queued: 0, queuedFrames: 0, receivedFin: false,
      receiveCredit: HUB_STREAM_WINDOW, consumed: 0, sendCredit: HUB_STREAM_WINDOW, wake: null, output: null, stopExpiry: null,
    };
    this.#streams.set(id, stream);
    this.#watchExpiry(stream);
    this.#receive(stream, open);
  }

  #watchExpiry(stream: Stream): void {
    const remaining = stream.member.exp * 1000 - wall.now();
    if (remaining <= 0) {
      this.#reset(stream, HUB_RESET.AUTH_REVOKED, "member credential expired");
    } else {
      // timer: the member credential expires even while the stream and cloud are idle.
      stream.stopExpiry = wall.after(remaining, () => this.#watchExpiry(stream));
    }
  }

  #refuseHttp(open: Open, answer: Answer): void {
    this.#send({
      kind: "RES", id: open.id, flags: (open.flags & FLAG_SSE_PRIO) | FLAG_FIN,
      meta: { status: answer.status, headers: Object.entries({ ...answer.headers, [BUILD_HEADER]: stationBuild() }) },
      body: answer.body as Buffer,
    });
  }

  #receive(stream: Stream, frame: BodyFrame): void {
    if (stream.queuedFrames >= 64 || stream.queued + frame.body.length > HUB_STREAM_WINDOW || (stream.priority !== 0 && frame.body.length !== 0)) {
      this.#reset(stream, HUB_RESET.PROTOCOL_ERROR, "request exceeds receive credit");
      return;
    }
    const grantedAtArrival = stream.size + stream.receiveCredit;
    stream.queued += frame.body.length;
    stream.queuedFrames++;
    const fin = (frame.flags & FLAG_FIN) !== 0;
    if (fin) stream.receivedFin = true;
    stream.inbound = stream.inbound.then(async () => {
      if (!this.#active(stream)) return;
      let bytes: Buffer;
      try {
        bytes = frame.flags & FLAG_ZSTD ? await decompressHubBody(frame.body) : Buffer.from(frame.body);
      } catch {
        return this.#reset(stream, HUB_RESET.PROTOCOL_ERROR, "invalid or oversized zstd frame");
      }
      stream.queued -= frame.body.length;
      stream.queuedFrames--;
      if (!this.#active(stream)) return;
      if (stream.size + bytes.length > grantedAtArrival) {
        return this.#reset(stream, HUB_RESET.PROTOCOL_ERROR, "request exceeds receive credit");
      }
      stream.receiveCredit -= bytes.length;
      stream.size += bytes.length;
      if (stream.size > MAX_BODY) return this.#reset(stream, HUB_RESET.OVERFLOW, "request body too large");
      if (bytes.length !== 0) stream.chunks.push(bytes);
      stream.consumed += bytes.length;
      if (fin) {
        const body = Buffer.concat(stream.chunks, stream.size);
        stream.chunks.length = 0;
        await this.#answer(stream, body);
      } else if (stream.consumed >= HUB_STREAM_WINDOW / 2) {
        const credit = stream.consumed;
        stream.consumed = 0;
        stream.receiveCredit += credit;
        this.#send({ kind: "WIN", id: stream.open.id, flags: 0, credit });
      }
    }).catch((e) => {
      log.warn("hub", "stream request failed", { error: String(e) });
      this.#reset(stream, HUB_RESET.INTERNAL_ERROR, "station stream failed");
    });
  }

  async #answer(stream: Stream, body: Buffer): Promise<void> {
    const { id, meta } = stream.open;
    const { priority } = stream;
    const path = `/admin/api${hubAdminPath(meta.path)}`;
    const method = meta.method.toUpperCase();
    const headers = Object.fromEntries(meta.headers.map(([name, value]) => [name.toLowerCase(), value]));
    const signal = readsOf(method, path) ? stream.abort.signal : undefined;
    const answer = await answerGiven(this.#members, stream.member.viewer, { method, path, headers }, body, signal, meta.sse ? { id, send: this.#broadcast } : undefined);
    // A whole uncompressed body says its length, as direct mesh `wire.ts` `send` does: a chat's picture shows how far
    // it has come by it (`requests.ts` `file`), and without it thumbnails under 64 KB stay at `0 B` until done.
    const responseHeaders =
      Buffer.isBuffer(answer.body) && !Object.keys(answer.headers).some((k) => ["content-length", "content-encoding"].includes(k.toLowerCase()))
        ? { ...answer.headers, "content-length": String(answer.body.length) }
        : answer.headers;
    const response = { status: answer.status, headers: Object.entries(responseHeaders) };
    if (Buffer.isBuffer(answer.body)) {
      if (!this.#active(stream)) return;
      if (answer.body.length <= HUB_STREAM_CHUNK_MAX) {
        const piece = await compressHubBody(answer.body);
        if (!this.#active(stream)) return;
        this.#send({ kind: "RES", id, flags: priority | FLAG_FIN | piece.flags, meta: response, body: piece.body });
      } else {
        this.#send({ kind: "RES", id, flags: priority, meta: response, body: EMPTY_HUB_BODY });
        await this.#writeBody(stream, answer.body);
        if (this.#active(stream)) this.#sendFin(stream);
      }
      this.#close(stream);
      return;
    }

    const output = answer.body[Symbol.asyncIterator]();
    if (!this.#active(stream)) {
      await output.return?.();
      return;
    }
    stream.output = output;
    this.#send({ kind: "RES", id, flags: priority, meta: response, body: EMPTY_HUB_BODY });
    const relay = (answer.body as { relay?: (send: (text: string) => void, ended: () => void) => void }).relay;
    if (priority !== 0 && relay !== undefined) {
      if (this.#active(stream)) relay((text) => this.#broadcast([id], text), () => {
        if (this.#active(stream)) this.#enqueueEvents([stream], EMPTY_HUB_BODY, true);
      });
      return;
    }
    while (this.#active(stream)) {
      if (!await this.#canWrite(stream)) break;
      const part = await output.next();
      if (part.done) {
        if (this.#active(stream)) this.#sendFin(stream);
        break;
      }
      await this.#writeBody(stream, part.value);
    }
    this.#close(stream);
  }

  async #canWrite(stream: Stream): Promise<boolean> {
    while (this.#active(stream) && !stream.priority && stream.sendCredit === 0) {
      await new Promise<void>((wake) => { stream.wake = wake; });
      stream.wake = null;
    }
    return this.#active(stream);
  }

  async #writeBody(stream: Stream, bytes: Uint8Array): Promise<void> {
    for (let at = 0; at < bytes.length && await this.#canWrite(stream);) {
      const size = Math.min(bytes.length - at, HUB_STREAM_CHUNK_MAX, stream.priority ? Infinity : stream.sendCredit);
      if (!stream.priority) stream.sendCredit -= size;
      const piece = await compressHubBody(bytes.subarray(at, at + size));
      if (!this.#active(stream)) return;
      this.#send({ kind: "DATA", id: stream.open.id, flags: stream.priority | piece.flags, body: piece.body });
      at += size;
    }
  }

  #sendFin(stream: Stream): void {
    this.#send({ kind: "DATA", id: stream.open.id, flags: stream.priority | FLAG_FIN, body: EMPTY_HUB_BODY });
  }

  readonly #broadcast = (ids: number[], text: string): void => {
    const streams = ids.flatMap((id) => {
      const stream = this.#streams.get(id);
      return stream?.priority === FLAG_SSE_PRIO ? [stream] : [];
    });
    if (streams.length !== 0) this.#enqueueEvents(streams, Buffer.from(text), false);
  };

  #enqueueEvents(streams: Stream[], bytes: Uint8Array, fin: boolean): void {
    if (this.#eventBytes + bytes.length > MAX_PENDING_EVENTS) {
      for (const stream of streams) this.#reset(stream, HUB_RESET.OVERFLOW, "station event queue full");
      return;
    }
    this.#eventBytes += bytes.length;
    this.#events = this.#events.then(async () => {
      if (fin) {
        const stream = streams[0]!;
        if (this.#active(stream)) {
          this.#sendFin(stream);
          this.#close(stream);
        }
        return;
      }
      for (let at = 0; at < bytes.length; at += HUB_STREAM_CHUNK_MAX) {
        if (!streams.some((stream) => this.#active(stream))) break;
        const piece = await compressHubBody(bytes.subarray(at, at + HUB_STREAM_CHUNK_MAX));
        const ids = streams.filter((stream) => this.#active(stream)).map((stream) => stream.open.id);
        const flags = FLAG_SSE_PRIO | piece.flags;
        for (let i = 0; i < ids.length; i += HUB_STREAM_TARGETS_MAX) {
          const targets = ids.slice(i, i + HUB_STREAM_TARGETS_MAX);
          const frame: HubStreamFrame = targets.length === 1
            ? { kind: "DATA", id: targets[0]!, flags, body: piece.body }
            : { kind: "MDATA", id: 0, flags, targets, body: piece.body };
          if (!this.#send(frame)) break;
        }
      }
    }).catch(() => {
      for (const stream of streams) this.#reset(stream, HUB_RESET.INTERNAL_ERROR, "station event delivery failed");
    }).finally(() => { this.#eventBytes -= bytes.length; });
  }
}
