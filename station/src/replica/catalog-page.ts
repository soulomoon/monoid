// Inside SFB1, keep C1/P1 verbatim or use ZC1 LF, u32be original size and one zstd frame.
import { promisify } from "node:util";
import { constants, zstdCompress, zstdDecompress } from "node:zlib";

const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);
const marker = Buffer.from("ZC1\n");
const LEAF = 4 << 20;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid backup catalog page");
}

// Count the bytes of the JSON strings before building a potentially very large parent.
// Each row also has a newline, brackets, four quotes and a comma.
export function catalogLeafFits(rows: Map<string, string>, max: number) {
  let left = (rows.size === 1 ? max : LEAF) - 2;
  for (const pair of rows) {
    left -= 8;
    for (const s of pair) {
      check(s.isWellFormed());
      left -= Buffer.byteLength(s);
      if (left < 0) return false;
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c === 34 || c === 92) left--;
        else if (c < 32) left -= (c >= 8 && c <= 13 && c !== 11) ? 1 : 5;
      }
      if (left < 0) return false;
    }
  }
  return true;
}

export async function packCatalogPage(plain: Buffer, max: number) {
  check(plain.length <= max);
  const frame = await compress(plain, {
    params: { [constants.ZSTD_c_compressionLevel]: 3, [constants.ZSTD_c_windowLog]: 20 },
  });
  if (frame.length + 8 >= plain.length) return plain;
  const header = Buffer.alloc(8);
  marker.copy(header);
  header.writeUInt32BE(plain.length, 4);
  return Buffer.concat([header, frame]);
}

// A decoder may accept concatenated frames or a partial final block. Walk the RFC 8878
// block headers first. No dictionaries, skippable frames or trailing bytes.
function checkFrame(frame: Buffer, length: number) {
  check(frame.length >= 8 && frame.readUInt32LE() === 0xfd2fb528);
  const flags = frame[4]!;
  check(!(flags & 0x1b));
  const single = !!(flags & 32);
  check(single ? length <= 1 << 20 : frame[5]! <= 80);
  const code = flags >>> 6;
  let at = (single ? 5 : 6) + (code ? 1 << code : Number(single));
  for (;;) {
    check(at + 3 <= frame.length);
    const block = frame.readUIntLE(at, 3);
    const kind = (block >>> 1) & 3;
    const size = block >>> 3;
    check(kind !== 3 && size <= 131072);
    at += 3 + (kind === 1 ? 1 : size);
    if (block & 1) break;
  }
  check(at + (flags & 4) === frame.length);
}

export async function unpackCatalogPage(magic: string, wire: Buffer, max: number, page: number) {
  check(wire.length <= max);
  let plain = wire;
  if (wire.subarray(0, 4).equals(marker)) {
    check(wire.length >= 8);
    const length = wire.readUInt32BE(4);
    check(wire.length < length && length <= max);
    const frame = wire.subarray(8);
    checkFrame(frame, length);
    plain = await decompress(frame, {
      maxOutputLength: length, params: { [constants.ZSTD_d_windowLogMax]: 20 },
    });
    check(plain.length === length);
  }
  check(plain.subarray(0, 2).equals(Buffer.from(magic)) && (plain.length === 2 || plain[2] === 10));
  if (magic === "P1" && (wire.length > page || plain.length > LEAF)) check(!plain.includes(10, 3));
  return plain;
}
