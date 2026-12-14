// Only after the catalog has authenticated these physical v1 keys. Never
// materialize an upload or restore a row just to decide whether to evict.
import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { constants, createZstdDecompress, zstdDecompress } from "node:zlib";
import type { ArchiveRead } from "./archive-read.ts";

const params = { [constants.ZSTD_d_windowLogMax]: 22 };
const decompress = promisify(zstdDecompress);

function requireValid(ok: boolean) {
  if (!ok) throw new Error("The legacy archive does not match its manifest");
}

function counter(size: number, digest: string) {
  requireValid(Number.isSafeInteger(size) && size >= 0);
  const hash = createHash("sha256");
  let remaining = size;
  return {
    take(piece: Buffer) {
      requireValid(piece.length <= remaining);
      remaining -= piece.length;
      hash.update(piece);
    },
    finish() {
      requireValid(remaining === 0 && hash.digest("hex") === digest);
    },
  };
}

export async function verifyLegacy(read: ArchiveRead, refs: ReadonlySet<string>): Promise<void> {
  const { chatBlob: chat, attachments, transcripts } = read.manifest;
  const pending = new Set(refs);
  read.check();
  if (refs.has(chat.key)) {
    const whole = counter(chat.rawSize, chat.sha256);
    let left = chat.compSize;
    requireValid(Number.isSafeInteger(left) && left > 0);
    async function* compressed() {
      for await (const piece of read.chatCompressed(chat.key)) {
        read.check();
        requireValid(piece.length <= left);
        left -= piece.length;
        yield piece;
      }
      requireValid(left === 0);
    }
    await pipeline(compressed(), createZstdDecompress({ params }), new Writable({
      write(piece: Buffer, _encoding, done) {
        try { whole.take(piece); } catch (e) { done(e as Error); return; }
        done();
      },
    }));
    whole.finish();
    pending.delete(chat.key);
  }
  for (const a of attachments) {
    if (!refs.has(a.key)) continue;
    requireValid(a.storedSha256 === undefined);
    const whole = counter(a.size, a.sha256);
    for await (const piece of read.blob(a)) whole.take(piece);
    whole.finish();
    pending.delete(a.key);
  }
  for (const t of transcripts) {
    if (!t.chunks.some(c => refs.has(c.key))) continue;
    const whole = counter(t.size, t.sha256);
    for (const c of t.chunks) {
      read.check();
      requireValid(Number.isSafeInteger(c.rawSize) && c.rawSize > 0 && c.rawSize <= 4 << 20);
      if (refs.has(c.key)) requireValid(c.storedSha256 === undefined);
      const opened = await read.chunk(c);
      requireValid(opened.length === c.compSize);
      const piece = c.raw === true ? opened : await decompress(opened, { params, maxOutputLength: c.rawSize });
      requireValid(piece.length === c.rawSize && createHash("sha256").update(piece).digest("hex") === c.sha256);
      whole.take(piece);
      pending.delete(c.key);
    }
    whole.finish();
  }
  requireValid(pending.size === 0);
  read.check();
}
