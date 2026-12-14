// Streaming and one-shot Zstandard decompression for the browser Pion shell.
// Tracks RFC 8878 frame and block boundaries so `whole` matches libzstd (`client/shell/src/zstd_ops.rs`)
// for both finite responses (requiring a finished frame at EOF) and live SSE streams (flushed mid-frame blocks).
import { Decompress } from "fzstd";
import type { ShellZstd } from "./pion-shell.ts";

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC_MASK = 0xfffffff0;
const SKIPPABLE_MAGIC_BASE = 0x184d2a50;
const MAX_BLOCK_SIZE = 131_072;
const MAX_WINDOW_SIZE = 128 * 1024 * 1024;
const DICT_ID_SIZES = [0, 1, 2, 4] as const;

type FrameState =
  | { kind: "magic" }
  | { kind: "skip"; remaining: number }
  | { kind: "header"; headerLen: number; checksum: boolean }
  | { kind: "block"; checksum: boolean; decoder: Decompress };

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array<ArrayBuffer> {
  if (total === 0) return new Uint8Array(0);
  if (chunks.length === 1 && chunks[0]!.byteOffset === 0 && chunks[0]!.byteLength === chunks[0]!.buffer.byteLength && chunks[0]!.buffer instanceof ArrayBuffer) {
    return chunks[0] as Uint8Array<ArrayBuffer>;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

export class ZstdStream {
  #state: FrameState = { kind: "magic" };
  #pending = new Uint8Array(0);
  #pos = 0;
  #whole = true;
  #failed = false;
  #onData: ((chunk: Uint8Array) => void) | undefined;

  get whole(): boolean {
    return this.#whole;
  }

  #available(): number {
    return this.#pending.byteLength - this.#pos;
  }

  #append(input: Uint8Array): void {
    if (input.byteLength === 0) return;
    const avail = this.#available();
    if (avail === 0) {
      this.#pending = input.slice();
      this.#pos = 0;
      return;
    }
    const merged = new Uint8Array(avail + input.byteLength);
    merged.set(this.#pending.subarray(this.#pos), 0);
    merged.set(input, avail);
    this.#pending = merged;
    this.#pos = 0;
  }

  #compact(): void {
    if (this.#pos === 0) return;
    if (this.#pos >= this.#pending.byteLength) {
      this.#pending = new Uint8Array(0);
      this.#pos = 0;
    } else if (this.#pos >= 4096) {
      this.#pending = this.#pending.slice(this.#pos);
      this.#pos = 0;
    }
  }

  push(input: Uint8Array, most: number): { bytes: Uint8Array<ArrayBuffer>; whole: boolean } {
    if (this.#failed) throw new Error("zstd stream failed");
    if (!Number.isSafeInteger(most) || most < 0) throw new Error("invalid zstd output limit");
    this.#append(input);
    const out: Uint8Array[] = [];
    let outLen = 0;
    this.#onData = (chunk: Uint8Array) => {
      if (chunk.byteLength === 0) return;
      outLen += chunk.byteLength;
      if (outLen > most) throw new Error(`more than ${most} bytes unpacked`);
      out.push(chunk.slice());
    };

    try {
      while (this.#available() > 0) {
        if (this.#state.kind === "magic") {
          if (this.#available() < 4) {
            this.#whole = false;
            break;
          }
          const dv = new DataView(this.#pending.buffer, this.#pending.byteOffset + this.#pos, 4);
          const magic = dv.getUint32(0, true);
          if (magic === ZSTD_MAGIC) {
            if (this.#available() < 5) {
              this.#whole = false;
              break;
            }
            const fhd = this.#pending[this.#pos + 4]!;
            if ((fhd & 8) !== 0) throw new Error("invalid zstd frame header");
            const single = (fhd & 32) !== 0;
            const checksum = (fhd & 4) !== 0;
            const dictIdLen = DICT_ID_SIZES[fhd & 3]!;
            const fcsCode = (fhd >>> 6) & 3;
            const fcsLen = fcsCode === 0 ? (single ? 1 : 0) : (1 << fcsCode);
            const headerLen = 5 + (single ? 0 : 1) + dictIdLen + fcsLen;
            this.#whole = false;
            this.#state = { kind: "header", headerLen, checksum };
          } else if ((magic & SKIPPABLE_MAGIC_MASK) === SKIPPABLE_MAGIC_BASE) {
            if (this.#available() < 8) {
              this.#whole = false;
              break;
            }
            const skipLen = new DataView(this.#pending.buffer, this.#pending.byteOffset + this.#pos + 4, 4).getUint32(0, true);
            this.#pos += 8;
            if (skipLen === 0) {
              this.#whole = true;
            } else {
              this.#whole = false;
              this.#state = { kind: "skip", remaining: skipLen };
            }
          } else {
            throw new Error("invalid zstd magic");
          }
        } else if (this.#state.kind === "skip") {
          const take = Math.min(this.#available(), this.#state.remaining);
          this.#pos += take;
          this.#state.remaining -= take;
          if (this.#state.remaining === 0) {
            this.#state = { kind: "magic" };
            this.#whole = true;
          } else {
            this.#whole = false;
          }
        } else if (this.#state.kind === "header") {
          if (this.#available() < this.#state.headerLen) {
            this.#whole = false;
            break;
          }
          const fhd = this.#pending[this.#pos + 4]!;
          const single = (fhd & 32) !== 0;
          if (!single) {
            const wd = this.#pending[this.#pos + 5]!;
            const base = 2 ** (10 + (wd >>> 3));
            const windowSize = base + (base / 8) * (wd & 7);
            if (windowSize > MAX_WINDOW_SIZE) throw new Error("zstd window too large");
          }
          const headerBytes = this.#pending.subarray(this.#pos, this.#pos + this.#state.headerLen);
          this.#pos += this.#state.headerLen;
          const decoder = new Decompress((chunk) => this.#onData?.(chunk));
          decoder.push(headerBytes, false);
          this.#state = { kind: "block", checksum: this.#state.checksum, decoder };
          this.#whole = false;
        } else {
          if (this.#available() < 3) {
            this.#whole = false;
            break;
          }
          const p = this.#pos;
          const bh = this.#pending[p]! | (this.#pending[p + 1]! << 8) | (this.#pending[p + 2]! << 16);
          const last = (bh & 1) !== 0;
          const blockType = (bh >> 1) & 3;
          const blockSize = bh >> 3;
          if (blockType === 3 || blockSize > MAX_BLOCK_SIZE) throw new Error("invalid zstd block header");
          const payloadLen = blockType === 1 ? 1 : blockSize;
          const totalLen = 3 + payloadLen + (last && this.#state.checksum ? 4 : 0);
          if (this.#available() < totalLen) {
            this.#whole = false;
            break;
          }
          const slice = this.#pending.subarray(p, p + totalLen);
          this.#pos += totalLen;
          this.#state.decoder.push(slice, last);
          if (last) {
            this.#state = { kind: "magic" };
            this.#whole = true;
          } else {
            this.#whole = false;
          }
        }
      }
      this.#compact();
      return { bytes: concatBytes(out, outLen), whole: this.#whole };
    } catch (error) {
      this.#failed = true;
      throw error;
    } finally {
      this.#onData = undefined;
    }
  }
}

export function unpackZstd(input: Uint8Array, most: number): Uint8Array<ArrayBuffer> {
  if (!Number.isSafeInteger(most) || most < 0) throw new Error("most is required");
  if (input.byteLength === 0) return new Uint8Array(0);
  const stream = new ZstdStream();
  const { bytes, whole } = stream.push(input, most);
  if (!whole) throw new Error("truncated zstd frame");
  return bytes;
}

export const pionZstd: ShellZstd = {
  unpack: unpackZstd,
  open: () => new ZstdStream(),
};
