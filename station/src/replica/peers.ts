// The other stations of a workspace as places for a station's copies (replica/AGENTS.md): which of them keep a
// station's (rendezvous over the workspace's stations, the same answer on every station, nobody choosing), the place
// one of them is over the station transport (`replica.*`), and what a station answers of those it keeps.
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { constants as zc, createZstdDecompress, zstdCompress } from "node:zlib";
import { openVerifiedFile } from "./verified-file.ts";
import { type Bytes, NoLink, Refused, bytesOf, withBytes } from "../mesh/bus.ts";
import { fileBytes, oneBytes, readBytes, stopBytes } from "../mesh/files.ts";
import { BATCH, GEN, HASH, STATION, WORKSPACE, asHead, isHex64 } from "./format.ts";
import { type FolderPlace, type Held, type Place, nothingHeld } from "./places.ts";
import { CHAT_MOST, type ChatReading, asChatCopy } from "./chat.ts";

type Json = any;

/// How many other stations keep a station's copies: two where there are, one where there is one other.
export const COPIES = 2;
/// A batch, a head or a listing at most, as a request's or an answer's bytes (a batch is folded long before).
export const MOST = 256 * 1024 * 1024;
/// Wire encodings understood for `replica.*` JSON payloads (`held`, `list`, `chat`, `put("head")`).
export const REPLICA_ENCODINGS = ["zstd"] as const;
const COMPRESS_MIN_BYTES = 1024;
const ZSTD_OPTIONS = { params: { [zc.ZSTD_c_compressionLevel]: 3, [zc.ZSTD_c_windowLog]: 20 } };
const ZSTD_DECODE_OPTIONS = { chunkSize: 64 * 1024, params: { [zc.ZSTD_d_windowLogMax]: 22 } };
const MAX_CONCURRENT_ZSTD_DECODES = 4;
const zstdCompressAsync = promisify(zstdCompress);
let activeZstdDecodes = 0;
const zstdDecodeWaiters: (() => void)[] = [];

async function withZstdDecodeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeZstdDecodes >= MAX_CONCURRENT_ZSTD_DECODES) {
    await new Promise<void>((resolve) => zstdDecodeWaiters.push(resolve));
  }
  activeZstdDecodes++;
  try {
    return await fn();
  } finally {
    activeZstdDecodes--;
    zstdDecodeWaiters.shift()?.();
  }
}

async function compressIfWorth(raw: Buffer): Promise<{ body: Buffer; encoding?: "zstd" }> {
  if (raw.length < COMPRESS_MIN_BYTES) return { body: raw };
  const comp = await zstdCompressAsync(raw, ZSTD_OPTIONS);
  return comp.length < raw.length ? { body: comp, encoding: "zstd" } : { body: raw };
}

function decompressZstdStreamBounded(bytes: Bytes, maxBytes: number): Promise<Buffer> {
  return withZstdDecodeSlot(() => new Promise<Buffer>((resolve, reject) => {
    const dec = createZstdDecompress(ZSTD_DECODE_OPTIONS);
    const chunks: Buffer[] = [];
    let totalIn = 0;
    let totalOut = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      dec.destroy();
      reject(err);
    };
    dec.on("data", (chunk: Buffer) => {
      totalOut += chunk.length;
      if (totalOut > maxBytes) {
        fail(new Error(`replica payload exceeds max decompressed size (${maxBytes} bytes)`));
        return;
      }
      chunks.push(chunk);
    });
    dec.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
    dec.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, totalOut));
    });
    void (async () => {
      try {
        for await (const rawPiece of bytes) {
          if (settled) return;
          const piece = Buffer.isBuffer(rawPiece) ? rawPiece : Buffer.from(rawPiece);
          totalIn += piece.length;
          if (totalIn > maxBytes) {
            fail(new Error(`replica payload exceeds max compressed size (${maxBytes} bytes)`));
            return;
          }
          if (!dec.write(piece)) {
            await new Promise<void>((r) => {
              const done = () => {
                dec.off("drain", done);
                dec.off("close", done);
                dec.off("error", done);
                r();
              };
              dec.once("drain", done);
              dec.once("close", done);
              dec.once("error", done);
            });
          }
        }
        if (!settled) dec.end();
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  }));
}

function isEncodingFallbackError(err: unknown): boolean {
  if (err instanceof NoLink) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === DISK_LOW_REFUSAL || msg === "not accepting copies") return false;
  return (
    msg.includes("unsupported replica encoding") ||
    msg.includes("not a head of this copy") ||
    err instanceof SyntaxError ||
    msg.includes("not valid JSON") ||
    msg.includes("Unexpected token")
  );
}

async function decodeReplicaBytes(got: Json, bytes: Bytes, maxBytes: number): Promise<Buffer> {
  const enc = got?.encoding;
  if (enc === undefined) return await readBytes(bytes, maxBytes);
  if (enc === "zstd") return await decompressZstdStreamBounded(bytes, maxBytes);
  throw new Error(`unsupported replica encoding: ${String(enc)}`);
}

/// The stations that keep `origin`'s copies in `ws`, of `stations` (the workspace's, as its roster says): the
/// min(COPIES, others) whose hash with it is highest. A station added or gone moves few others' copies.
export function keepers(ws: string, origin: string, stations: readonly string[]): string[] {
  return ranked(ws, origin, stations).slice(0, COPIES);
}

/// Every station of `stations` but `origin`, in the order they keep `origin`'s copies: the first COPIES do; while one
/// of them is not reached, the next after them does too (copies.ts `#targets`).
export function ranked(ws: string, origin: string, stations: readonly string[]): string[] {
  const others = [...new Set(stations)].filter((s) => s !== origin);
  const score = (s: string) => createHash("sha256").update(`${ws}\n${origin}\n${s}`).digest("hex");
  return others.map((s) => [score(s), s] as const).sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0)).map(([, s]) => s);
}

export type Ask = (station: string, request: Json) => Promise<Json>;

/// Another station of the workspace as a place for copies.
export class PeerPlace implements Place {
  readonly station: string;
  readonly ask: Ask;
  #peerZstd: boolean;
  readonly #onZstd?: (supported: boolean) => void;
  constructor(station: string, ask: Ask, opts?: { zstd?: boolean; onZstd?: (supported: boolean) => void }) {
    this.station = station;
    this.ask = ask;
    this.#peerZstd = opts?.zstd === true;
    this.#onZstd = opts?.onZstd;
  }

  #noteEncodings(got: Json, authoritative = false): void {
    const supported =
      got?.encoding === "zstd" ||
      (Array.isArray(got?.encodings) && got.encodings.includes("zstd"));
    if (authoritative || supported) {
      this.#peerZstd = supported;
      this.#onZstd?.(supported);
    }
  }

  async held(ws: string, origin: string): Promise<Held> {
    const got = await this.ask(this.station, { method: "replica.held", workspace: ws, origin, whole: true, acceptEncoding: "zstd" });
    this.#noteEncodings(got, true);
    const bytes = bytesOf(got);
    if (bytes === null) return nothingHeld();
    const held = JSON.parse((await decodeReplicaBytes(got, bytes, MOST)).toString("utf8")) as Held;
    const gens: Held["gens"] = [];
    for (const g of Array.isArray(held?.gens) ? held.gens : []) {
      if (g === null || typeof g !== "object" || typeof g.gen !== "string" || !GEN.test(g.gen)) continue;
      const batches = Array.isArray(g.batches) ? g.batches.filter((b): b is string => typeof b === "string" && BATCH.test(b)) : [];
      const rawHead = asHead(g.head);
      const head = rawHead !== null && rawHead.workspace === ws && rawHead.origin === origin && rawHead.gen === g.gen ? rawHead : null;
      gens.push({ gen: g.gen, batches, head });
    }
    const files = Array.isArray(held?.files) ? held.files.filter((f): f is string => typeof f === "string" && isHex64(f)) : [];
    return {
      gens,
      files,
      ...(held?.hasUnverifiedHead === true ? { hasUnverifiedHead: true } : {}),
      ...(Array.isArray(held?.unverifiedGens) ? { unverifiedGens: held.unverifiedGens.filter((g): g is string => typeof g === "string" && GEN.test(g)) } : {}),
    };
  }

  async put(ws: string, origin: string, gen: string, kind: "batch" | "head", name: string, bytes: Buffer): Promise<void> {
    if (kind === "head" && this.#peerZstd && bytes.length >= COMPRESS_MIN_BYTES) {
      const { body, encoding } = await compressIfWorth(bytes);
      if (encoding !== undefined) {
        try {
          await this.ask(
            this.station,
            withBytes({ method: "replica.put", workspace: ws, origin, gen, kind, name, encoding }, oneBytes(body)),
          );
          return;
        } catch (err) {
          if (!isEncodingFallbackError(err)) throw err;
          // Peer rolled back or no longer accepts compressed heads: invalidate cached zstd capability and retry raw once.
          this.#peerZstd = false;
          this.#onZstd?.(false);
        }
      }
    }
    await this.ask(this.station, withBytes({ method: "replica.put", workspace: ws, origin, gen, kind, name }, oneBytes(bytes)));
  }

  async putFile(ws: string, origin: string, hash: string, source: string | Buffer): Promise<void> {
    if (Buffer.isBuffer(source)) {
      await this.ask(this.station, withBytes({ method: "replica.put", workspace: ws, origin, kind: "file", name: hash }, oneBytes(source)));
      return;
    }
    const vf = await openVerifiedFile(source, hash);
    try {
      await this.ask(this.station, withBytes({ method: "replica.put", workspace: ws, origin, kind: "file", name: hash }, vf.stream()));
    } finally {
      await vf.close();
    }
  }

  async drop(ws: string, origin: string, gen: string, batches: string[], files: string[], opts?: { allowCurrentGenTranscripts?: boolean }): Promise<void> {
    await this.ask(this.station, {
      method: "replica.drop", workspace: ws, origin, gen, batches, files,
      ...(opts?.allowCurrentGenTranscripts === true ? { allowCurrentGenTranscripts: true } : {}),
    });
  }

  /// The stations whose copies it keeps in `ws`, each generation's head.
  async origins(ws: string): Promise<{ origin: string; heads: Json[] }[]> {
    const got = await this.ask(this.station, { method: "replica.list", workspace: ws, whole: true, acceptEncoding: "zstd" });
    this.#noteEncodings(got);
    const bytes = bytesOf(got);
    if (bytes === null) return [];
    const list = JSON.parse((await decodeReplicaBytes(got, bytes, MOST)).toString("utf8"));
    return Array.isArray(list) ? list : [];
  }

  /// The chat `thread` of `origin`'s copy it keeps in `ws`, read from that copy's newest generation (chat.ts): "none"
  /// where it keeps no copy of `origin`, "newer" where that copy is of a format newer than it reads. Anything else that
  /// goes wrong is thrown: the station is not taken for one that keeps nothing.
  async chat(ws: string, origin: string, thread: number): Promise<ChatReading> {
    const got = await this.ask(this.station, { method: "replica.chat", workspace: ws, origin, thread, whole: true, acceptEncoding: "zstd" });
    this.#noteEncodings(got);
    if (got?.kept === false) return got?.newer === true ? "newer" : "none";
    const bytes = bytesOf(got);
    if (bytes === null) throw new Error(`${this.station} sent nothing of the chat`);
    const chat = asChatCopy(JSON.parse((await decodeReplicaBytes(got, bytes, CHAT_MOST)).toString("utf8")));
    if (chat === null || chat.origin !== origin) throw new Error(`${this.station} sent no chat of that copy`);
    return chat;
  }

  /// A batch, a head (`gen` its generation) or a file (`gen` null) it keeps, whole.
  async read(ws: string, origin: string, gen: string | null, name: string): Promise<Bytes> {
    const got = await this.ask(this.station, { method: "replica.get", workspace: ws, origin, gen, name, whole: true });
    const bytes = bytesOf(got);
    if (bytes === null) throw new Error(`${this.station} sent nothing of ${name}`);
    return bytes;
  }
}

/// What a station answers of the copies it keeps, as `place` (<data>/replicas) holds them. `inWorkspace`: whether
/// `peer` and this station are of `ws` now (the transport said so as it took the request; asked again as an answer's
/// bytes go). `heard`: another station said what it once was (`formerly`); `hello`: another station is up and asks
/// for what it keeps of this one; `chat`: one chat of a copy it keeps, read for a handoff (null: no copy of that station
/// kept here).
export const DISK_LOW_REFUSAL = "disk is low; not accepting copies";

export type Serving = {
  place: FolderPlace;
  inWorkspace: (peer: string, ws: string) => boolean;
  hello: (peer: string, ws: string, formerly: string[], acceptCopies: boolean, encodings?: string[]) => string[];
  acceptOthers?: () => boolean;
  diskLow?: () => boolean;
  guardWrite?: <T>(ws: string, origin: string, fn: () => Promise<T>) => Promise<T>;
  chat?: (ws: string, origin: string, thread: number) => Promise<ChatReading>;
};

export function serve(s: Serving) {
  return async (peer: string, request: Json, workspace?: string): Promise<Json> => {
    const ws = typeof request?.workspace === "string" ? request.workspace : "";
    if (!WORKSPACE.test(ws) || (workspace !== undefined && workspace !== ws) || !s.inWorkspace(peer, ws)) throw new Refused("not a station of this workspace");
    const origin = typeof request?.origin === "string" ? request.origin : "";
    const bytes = bytesOf(request);
    const runWrite = <T>(fn: () => Promise<T>): Promise<T> => (s.guardWrite !== undefined ? s.guardWrite(ws, origin, fn) : fn());
    try {
      switch (request?.method) {
        case "replica.hello": {
          const acceptCopies = request.acceptCopies !== false;
          const encodings = Array.isArray(request.encodings)
            ? request.encodings.filter((e: unknown): e is string => typeof e === "string")
            : [];
          const formerly = s.hello(
            peer,
            ws,
            Array.isArray(request.formerly) ? request.formerly.filter((f: unknown) => typeof f === "string" && STATION.test(f)) : [],
            acceptCopies,
            encodings,
          );
          const accepting = (s.acceptOthers ? s.acceptOthers() : true) && !(s.diskLow ? s.diskLow() : false);
          return { formerly, acceptCopies: accepting, encodings: [...REPLICA_ENCODINGS] };
        }
        case "replica.list": {
          const text = Buffer.from(JSON.stringify(await s.place.origins(ws)));
          const { body, encoding } = request.acceptEncoding === "zstd" ? await compressIfWorth(text) : { body: text, encoding: undefined };
          return withBytes({ size: body.length, ...(encoding !== undefined ? { encoding } : {}) }, oneBytes(body));
        }
        case "replica.held": {
          if (!STATION.test(origin)) throw new Refused("not a station");
          const text = Buffer.from(JSON.stringify(await s.place.held(ws, origin)));
          const { body, encoding } = request.acceptEncoding === "zstd" ? await compressIfWorth(text) : { body: text, encoding: undefined };
          return withBytes(
            { size: body.length, encodings: [...REPLICA_ENCODINGS], ...(encoding !== undefined ? { encoding } : {}) },
            oneBytes(body),
          );
        }
        case "replica.get": {
          const gen = request.gen === null ? null : String(request.gen ?? "");
          const name = String(request.name ?? "");
          if (!STATION.test(origin) || (gen !== null && !GEN.test(gen))) throw new Refused("not a copy's name");
          const path = await s.place.pathOf(ws, origin, gen, name);
          if (path === null) throw new Refused(`${name} is not kept here`);
          const size = (await stat(path)).size;
          return withBytes({ size }, fileBytes(path, 0, size));
        }
        case "replica.chat": {
          // (any station of the workspace may ask, as it may for the batches themselves: every member reads every chat)
          if (!STATION.test(origin)) throw new Refused("not a station");
          const thread = request.thread;
          if (!Number.isSafeInteger(thread) || thread <= 0) throw new Refused("not a chat's id");
          if (s.chat === undefined) throw new Refused("no such replica request");
          const chat = await s.chat(ws, origin, thread);
          if (chat === "none") return { kept: false };
          if (chat === "newer") return { kept: false, newer: true };
          const text = Buffer.from(JSON.stringify(chat));
          const { body, encoding } = request.acceptEncoding === "zstd" ? await compressIfWorth(text) : { body: text, encoding: undefined };
          return withBytes({ kept: true, size: body.length, ...(encoding !== undefined ? { encoding } : {}) }, oneBytes(body));
        }
        case "replica.put": {
          if (s.acceptOthers !== undefined && !s.acceptOthers()) throw new Refused("not accepting copies");
          if (s.diskLow !== undefined && s.diskLow()) throw new Refused(DISK_LOW_REFUSAL);
          if (bytes === null) throw new Refused("nothing sent");
          const encoding = request.encoding;
          if (encoding !== undefined && encoding !== "zstd") throw new Refused("unsupported replica encoding");
          const name = String(request.name ?? "");
          if (request.kind === "file") {
            if (encoding !== undefined) throw new Refused("unsupported replica encoding");
            if (!HASH.test(name)) throw new Refused("not a file's hash");
            await runWrite(() => s.place.putFileFrom(ws, origin, name, bytes));
            return { ok: true };
          }
          const gen = String(request.gen ?? "");
          if (request.kind === "batch" && !BATCH.test(name)) throw new Refused("not a batch's name");
          if (request.kind !== "batch" && request.kind !== "head") throw new Refused("not a kind of copy");
          if (encoding !== undefined && request.kind !== "head") throw new Refused("unsupported replica encoding");
          await runWrite(async () => {
            let payload: Buffer;
            if (encoding === "zstd") {
              try {
                payload = await decompressZstdStreamBounded(bytes, MOST);
              } catch (e) {
                throw new Refused(`invalid compressed payload: ${(e as Error).message}`);
              }
            } else {
              payload = await readBytes(bytes, MOST);
            }
            return s.place.put(ws, origin, gen, request.kind, name, payload);
          });
          return { ok: true };
        }
        case "replica.drop": {
          // Only the station a copy is of says what of it goes; the rest only add to it.
          if (peer !== origin) throw new Refused("only the station a copy is of folds it");
          const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
          const opts = request.allowCurrentGenTranscripts === true ? { allowCurrentGenTranscripts: true } : undefined;
          await runWrite(() => s.place.drop(ws, origin, String(request.gen ?? ""), list(request.batches), list(request.files), opts));
          return { ok: true };
        }
      }
      throw new Refused("no such replica request");
    } finally {
      if (bytes !== null) await stopBytes(bytes).catch(() => {});
    }
  };
}
