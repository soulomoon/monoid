// Single-fd verified file reader shared by FolderPlace, S3Place, and PeerPlace:
// opens ONCE with O_RDONLY | O_NOFOLLOW | O_NONBLOCK, verifies regular file via fstat,
// snapshots into an immutable buffer (<= 16 MiB) or private 0600 unlinked temp fd (> 16 MiB)
// while computing SHA-256, rejects before yielding 1 byte on mismatch, and streams strictly
// from the verified immutable snapshot so in-place source mutations can never leak unverified bytes.
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { platform } from "../platform/index.ts";

const PIECE = 1 << 20;
const SMALL_LIMIT = 16 << 20;

async function writeAll(fh: FileHandle, buf: Buffer, pos: number): Promise<number> {
  let off = 0;
  while (off < buf.length) {
    const { bytesWritten } = await fh.write(buf, off, buf.length - off, pos + off);
    if (bytesWritten <= 0) throw new Error("short write (0 bytes) while snapshotting verified file");
    off += bytesWritten;
  }
  return pos + off;
}

export class FileDigestMismatchError extends Error {
  readonly path: string;
  readonly expected: string;
  readonly actual: string;
  constructor(path: string, expected: string, actual: string) {
    super(`refusing to send file whose sha256 changed (${expected} != ${actual}): ${path}`);
    this.name = "FileDigestMismatchError";
    this.path = path;
    this.expected = expected;
    this.actual = actual;
  }
}

export function isSkippableSendFileError(e: unknown): boolean {
  if (e instanceof FileDigestMismatchError) return true;
  const code = (e as { code?: unknown } | null)?.code;
  if (code === "ENOENT" || code === "ELOOP") return true;
  if (e instanceof Error && (e.message.startsWith("ENOENT:") || e.message.startsWith("ELOOP:") || e.message.startsWith("refusing to send non-regular file:"))) {
    return true;
  }
  return false;
}

export type VerifiedFile = {
  stream(): AsyncIterable<Buffer>;
  close(): Promise<void>;
};

export async function openVerifiedFile(path: string, expectedHash: string, smallLimit = SMALL_LIMIT): Promise<VerifiedFile> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const src: FileHandle = await open(path, flags);
  let snapFd: FileHandle | null = null;
  let snapPath: string | null = null;
  let memBuf: Buffer | null = null;

  const cleanupSnap = async () => {
    const fd = snapFd;
    snapFd = null;
    if (fd !== null) await fd.close().catch(() => {});
    const sp = snapPath;
    snapPath = null;
    if (sp !== null) await unlink(sp).catch(() => {});
  };

  try {
    const st = await src.stat();
    if (!st.isFile()) throw new Error(`refusing to send non-regular file: ${path}`);
    const h = createHash("sha256");
    if (st.size <= smallLimit) {
      const chunks: Buffer[] = [];
      let total = 0;
      for (let pos = 0; ; ) {
        const piece = Buffer.allocUnsafe(PIECE);
        const { bytesRead } = await src.read(piece, 0, PIECE, pos);
        if (bytesRead === 0) break;
        const slice = piece.subarray(0, bytesRead);
        h.update(slice);
        total += bytesRead;
        if (total > smallLimit) {
          // File grew past smallLimit mid-read: spill accumulated chunks to private unlinked temp fd.
          const tmp = join(tmpdir(), `sf-vf-${randomBytes(8).toString("hex")}`);
          snapFd = await open(tmp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR, 0o600);
          snapPath = tmp;
          if (platform.os !== "windows") {
            await unlink(tmp);
            snapPath = null;
          }
          let wpos = 0;
          for (const prev of chunks) {
            wpos = await writeAll(snapFd, prev, wpos);
          }
          chunks.length = 0;
          wpos = await writeAll(snapFd, slice, wpos);
          pos += bytesRead;
          for (;;) {
            const p2 = Buffer.allocUnsafe(PIECE);
            const r2 = await src.read(p2, 0, PIECE, pos);
            if (r2.bytesRead === 0) break;
            const s2 = p2.subarray(0, r2.bytesRead);
            h.update(s2);
            wpos = await writeAll(snapFd, s2, wpos);
            pos += r2.bytesRead;
          }
          break;
        }
        chunks.push(slice);
        pos += bytesRead;
      }
      if (snapFd === null) memBuf = Buffer.concat(chunks, total);
    } else {
      const tmp = join(tmpdir(), `sf-vf-${randomBytes(8).toString("hex")}`);
      snapFd = await open(tmp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR, 0o600);
      snapPath = tmp;
      if (platform.os !== "windows") {
        await unlink(tmp);
        snapPath = null;
      }
      let wpos = 0;
      for (let pos = 0; ; ) {
        const piece = Buffer.allocUnsafe(PIECE);
        const { bytesRead } = await src.read(piece, 0, PIECE, pos);
        if (bytesRead === 0) break;
        const slice = piece.subarray(0, bytesRead);
        h.update(slice);
        wpos = await writeAll(snapFd, slice, wpos);
        pos += bytesRead;
      }
    }
    const actual = h.digest("hex");
    if (actual !== expectedHash) throw new FileDigestMismatchError(path, expectedHash, actual);
  } catch (e) {
    await cleanupSnap();
    throw e;
  } finally {
    await src.close().catch(() => {});
  }

  let closed = false;
  const closeOnce = async () => {
    if (closed) return;
    closed = true;
    memBuf = null;
    await cleanupSnap();
  };

  return {
    async *stream() {
      try {
        if (memBuf !== null) {
          const buf = memBuf;
          for (let off = 0; off < buf.length; off += PIECE) {
            yield buf.subarray(off, Math.min(off + PIECE, buf.length));
          }
        } else if (snapFd !== null) {
          const fd = snapFd;
          for (let pos = 0; ; ) {
            const piece = Buffer.allocUnsafe(PIECE);
            const { bytesRead } = await fd.read(piece, 0, PIECE, pos);
            if (bytesRead === 0) break;
            yield piece.subarray(0, bytesRead);
            pos += bytesRead;
          }
        }
      } finally {
        await closeOnce();
      }
    },
    close: closeOnce,
  };
}
