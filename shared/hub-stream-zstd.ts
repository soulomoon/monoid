import { HUB_STREAM_DECOMPRESSED_MAX } from "./hub-stream-frame.ts";

/// A streams-v1 payload is one RFC 8878 frame. Bound its advertised window before giving it to either decoder, then
/// hand over one block (at most 128 KiB decoded) at a time so the Host cannot allocate an unbounded output in one push.
export function hubZstdBlocks(bytes: Uint8Array): Uint8Array[] {
  const fields = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const invalid = () => new Error("invalid or oversized zstd frame");
  if (fields.getUint32(0, true) !== 0xfd2fb528) throw invalid();
  const descriptor = fields.getUint8(4);
  if (descriptor & 8) throw invalid();
  const single = (descriptor & 32) !== 0;
  const checksum = (descriptor & 4) !== 0;
  const contentCode = descriptor >>> 6;
  let at = 5;
  if (!single) {
    const window = fields.getUint8(at++);
    const base = 2 ** (10 + (window >>> 3));
    if (base + (base / 8) * (window & 7) > HUB_STREAM_DECOMPRESSED_MAX) throw invalid();
  }
  at += [0, 1, 2, 4][descriptor & 3]!;
  const sizeBytes = contentCode === 0 ? Number(single) : (1 << contentCode);
  if (sizeBytes > 0) {
    let size = 0;
    for (let i = sizeBytes - 1; i >= 0; --i) size = size * 256 + fields.getUint8(at + i);
    if (sizeBytes === 2) size += 256;
    if (size > HUB_STREAM_DECOMPRESSED_MAX) throw invalid();
    at += sizeBytes;
  }
  const blocks: Uint8Array[] = [];
  let start = 0;
  for (;;) {
    const header = fields.getUint8(at) | (fields.getUint8(at + 1) << 8) | (fields.getUint8(at + 2) << 16);
    const kind = (header >> 1) & 3;
    const size = header >> 3;
    if (kind === 3 || size > 131_072) throw invalid();
    const last = (header & 1) !== 0;
    const end = at + 3 + (kind === 1 ? 1 : size) + (last && checksum ? 4 : 0);
    if (end > bytes.length || (last && end !== bytes.length)) throw invalid();
    blocks.push(bytes.subarray(start, end));
    if (last) return blocks;
    start = at = end;
  }
}
