import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readerBinary } from "../read/mb-reader.ts";
import type { FileMeta } from "./format.ts";
import { readStreamBounded } from "./manifest.ts";
import { openVerifiedFile } from "./verified-file.ts";

export const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function call(op: string, data: Buffer, meta?: FileMeta): Promise<{ kind: string; bytes: Buffer }> {
  // A 16 MiB input needs more than the reader’s 16 MiB line limit after base64 encoding.
  const encoded = data.toString("base64");
  const cut = 12 * 1024 * 1024;
  const args = ["--builder", "replica-attachment", "--op", op];
  if (encoded.length > cut) args.push("--lines", "2");
  if (meta) args.push("--codec", meta.codec, "--size", String(meta.origSize), "--orig", meta.origSha256, "--stored", meta.storedSha256);
  return new Promise((resolve, reject) => {
    const child = execFile(readerBinary(), args, { encoding: "buffer", maxBuffer: 40 * 1024 * 1024, windowsHide: true, timeout: 120_000 }, (error, out) => {
      if (error) return reject(error);
      const end = out.indexOf(10);
      if (end < 0 || end > 32) return reject(new Error("invalid attachment response"));
      resolve({ kind: out.toString("ascii", 0, end), bytes: out.subarray(end + 1) });
    });
    child.stdin?.on("error", reject);
    child.stdin?.end(encoded.length <= cut ? encoded + "\n" : encoded.slice(0, cut) + "\n" + encoded.slice(cut) + "\n");
  });
}

export async function compressChunk(data: Buffer): Promise<Buffer> {
  return (await call("chunk", data)).bytes;
}

export function attachmentMagic(data: Buffer): boolean {
  return (data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" || data.subarray(0, 3).toString("hex") === "ffd8ff" || data.subarray(0, 5).toString() === "%PDF-");
}

export async function readAttachmentInput(path: string, hash: string, size: number): Promise<Buffer> {
  const file = await openVerifiedFile(path, hash);
  try {
    const bytes = await readStreamBounded(file.stream(), size);
    if (bytes.length !== size) throw new Error("Invalid S3 attachment size");
    return bytes;
  } finally {
    await file.close();
  }
}

export function attachmentLoad(path: string, meta: FileMeta, kept: Buffer | undefined, check?: () => void) {
  return async () => {
    check?.();
    const input = await readAttachmentInput(path, meta.origSha256, meta.origSize);
    if (kept) return kept;
    return meta.codec === "raw" ? input : (await packAttachment(input)).bytes;
  };
}

export async function packAttachment(data: Buffer): Promise<{ bytes: Buffer; meta: FileMeta }> {
  const origSha256 = digest(data);
  const origSize = data.length;
  const raw = { bytes: data, meta: { codec: "raw" as const, origSize, origSha256, storedSha256: origSha256, storedSize: origSize } };
  if (origSize < 16384 || origSize > 16777216 ||
      !attachmentMagic(data)) return raw;
  const { bytes, kind } = await call("pack", data);
  if (kind === "raw") return raw;
  if (kind !== "zstd" && kind !== "precomp2+zstd") throw new Error("unknown attachment codec");
  return { bytes, meta: { codec: kind, origSize, origSha256, storedSize: bytes.length, storedSha256: digest(bytes) } };
}

export async function unpackAttachment(data: Buffer, meta: FileMeta, preview = false) {
  if (meta.storedSize !== data.length || digest(data) !== meta.storedSha256) throw new Error("stored attachment mismatch");
  if (meta.codec === "raw") {
    if (meta.origSha256 !== meta.storedSha256 || meta.origSize !== data.length) throw new Error("original attachment mismatch");
    return { bytes: data, kind: "" };
  }
  const result = await call(preview ? "preview" : "unpack", data, meta);
  if (preview && result.bytes.length === meta.origSize && digest(result.bytes) !== meta.origSha256) return call("unpack", data, meta);
  return result;
}
