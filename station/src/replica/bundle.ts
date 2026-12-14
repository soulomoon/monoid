// A bundle is one SFB1 stream and a 28-byte pointer. The last frame holds the directory.
// Integers are u32 BE except for the one-byte flags and label lengths.
// Pointer: SBT1 | sealed directory size | last frame number | copy of the SFB1 salt.
// Directory: tier length | expiry length | tier | expiry | frames in physical order.
// Frame: stored flag | sealed size | entry count | (SHA-256, length) per entry.
// Offsets are prefix sums. The index pins the directory ciphertext by SHA-256.
// SFB1 authenticates the salt and frame number, so a range read can omit the header.
import { createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { constants, zstdCompress, zstdDecompress } from "node:zlib";
import {
  FLAG_FINAL, FLAG_MORE, openFrame, sealFrame, SFB1_FRAME_HEADER_LEN, SFB1_HEADER_LEN, SFB1_MAGIC,
  SFB1_SALT_LEN, SFB1_TAG_LEN, type Sfb1Context,
} from "./crypto.ts";

const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);
const ITEM = 512 * 1024;
const FRAME = ITEM + 32 * 1024; // Space for zstd on incompressible inputs.
const COUNT = 4096;
const TARGET = 7 * 1024 * 1024;
const LIMIT = 16 * 1024 * 1024;
const PLAIN = 64 * 1024 * 1024;
const TOC = 192 * 1024;
const POINTER = 28;
const OVERHEAD = SFB1_FRAME_HEADER_LEN + SFB1_TAG_LEN;
const MAGIC = Buffer.from("SBT1");

export type BundleRef = { id: string; size: number; tocBytes?: number };
export type BundleRange = (offset: number, length: number) => Promise<Buffer>;
export type BundleEntry = { hash: string; stored: boolean; frame: number; offset: number; length: number };
export type BundleFrame = { start: number; size: number; plain: number; stored: boolean; entries: BundleEntry[] };
export type BundleDirectory = Required<BundleRef> & {
  tier: string; expiry: string; salt: Buffer; frames: BundleFrame[]; entries: BundleEntry[];
};
// Hash the bytes from load. For attachments, load returns the CAS bytes and rawSize precedes compression.
export type BundleItem = {
  tier: string; expiry: string; session: string; hash: string; stored: boolean; rawSize: number;
  load: () => Promise<Buffer>;
};
export type PackedBundle = BundleDirectory & { bytes: Buffer };

export function bundleEligible(rawSize: number): boolean {
  return Number.isInteger(rawSize) && rawSize >= 0 && rawSize < ITEM;
}

function check(valid: boolean): asserts valid {
  if (!valid) throw new Error("Invalid backup bundle");
}

function digest(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function numberBytes(n: number): Buffer {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32BE(n);
  return b;
}

function labels(tier: string, expiry: string): Buffer {
  check(/^[!-~]{1,127}$/.test(tier) && /^[!-~]{0,127}$/.test(expiry));
  return Buffer.concat([Buffer.from([tier.length, expiry.length]), Buffer.from(tier + expiry)]);
}

function directory(ref: Required<BundleRef>, salt: Buffer, count: number, toc: Buffer): BundleDirectory {
  check(toc.length >= 2);
  const a = 2 + toc[0];
  const b = a + toc[1];
  check(b <= toc.length);
  const tier = toc.toString("latin1", 2, a);
  const expiry = toc.toString("latin1", a, b);
  labels(tier, expiry);
  const frames: BundleFrame[] = [];
  const entries: BundleEntry[] = [];
  const seen = new Set<string>();
  let start = SFB1_HEADER_LEN;
  let pos = b;
  let total = 0;
  for (let frame = 0; frame < count; frame++) {
    check(pos + 9 <= toc.length && toc[pos] <= 1);
    const stored = toc[pos] === 1;
    const size = toc.readUInt32BE(pos + 1);
    const n = toc.readUInt32BE(pos + 5);
    pos += 9;
    check(size >= OVERHEAD && size <= FRAME + OVERHEAD && n > 0 && n <= COUNT - entries.length);
    check(pos + n * 36 <= toc.length && (!stored || n === 1));
    const items: BundleEntry[] = [];
    let plain = 0;
    for (let i = 0; i < n; i++) {
      const hash = toc.toString("hex", pos, pos + 32);
      const length = toc.readUInt32BE(pos + 32);
      pos += 36;
      const key = stored + hash;
      check(!seen.has(key) && (stored ? length <= FRAME : bundleEligible(length) && plain + length <= ITEM));
      seen.add(key);
      const entry = { hash, stored, frame, offset: plain, length };
      items.push(entry);
      entries.push(entry);
      plain += length;
    }
    if (stored) check(plain + OVERHEAD === size);
    frames.push({ start, size, plain, stored, entries: items });
    start += size;
    total += plain;
  }
  check(total <= PLAIN && pos === toc.length && start + ref.tocBytes === ref.size);
  return { ...ref, salt, tier, expiry, frames, entries };
}

function unseal(key: Buffer, ctx: Sfb1Context, salt: Buffer, frame: number, bytes: Buffer, last: boolean): Buffer {
  check(bytes.length >= OVERHEAD && bytes.readUInt32BE() === bytes.length - OVERHEAD);
  check(bytes[4] === (last ? FLAG_FINAL : FLAG_MORE));
  return openFrame(key, salt, ctx, frame, bytes.subarray(SFB1_FRAME_HEADER_LEN), last);
}

export function validBundleTail(size: number, n: number): boolean {
  return Number.isInteger(n) && n >= POINTER + OVERHEAD && n <= TOC && n <= size - SFB1_HEADER_LEN - OVERHEAD;
}

export async function openBundle(key: Buffer, ctx: Sfb1Context, ref: BundleRef, range: BundleRange): Promise<BundleDirectory> {
  const { id, size, tocBytes } = ref;
  check(key.length === 32 && Number.isInteger(size) && size < LIMIT && size >= SFB1_HEADER_LEN + 2 * OVERHEAD + POINTER);
  check(tocBytes === undefined || validBundleTail(size, tocBytes));
  const n = tocBytes ?? POINTER;
  const tail = await range(size - n, n);
  check(tail.length === n);
  const ptr = tail.subarray(n - POINTER);
  check(ptr.subarray(0, 4).equals(MAGIC));
  const length = ptr.readUInt32BE(4);
  const count = ptr.readUInt32BE(8);
  const salt = Buffer.from(ptr.subarray(12));
  check(validBundleTail(size, length + POINTER) && count > 0 && count <= COUNT);
  check(tocBytes === undefined || length + POINTER === tocBytes);
  const sealed = tocBytes === undefined ? await range(size - POINTER - length, length) : tail.subarray(0, length);
  check(sealed.length === length && digest(sealed) === id);
  return directory({ id, size, tocBytes: length + POINTER }, salt, count, unseal(key, ctx, salt, count, sealed, true));
}

// Compaction can copy all live entries from one frame before it releases the plaintext.
export async function readBundleFrame(
  key: Buffer, ctx: Sfb1Context, dir: BundleDirectory, range: BundleRange, frame: number,
): Promise<Buffer> {
  const f = dir.frames[frame];
  check(Number.isInteger(frame) && !!f);
  const header = frame === 0 ? SFB1_HEADER_LEN : 0;
  const bytes = await range(f.start - header, f.size + header);
  check(bytes.length === f.size + header);
  if (header) check(bytes.subarray(0, header).equals(Buffer.concat([SFB1_MAGIC, dir.salt])));
  const body = unseal(key, ctx, dir.salt, frame, bytes.subarray(header), false);
  const plain = f.stored ? body : await decompress(body, {
    maxOutputLength: Math.max(f.plain, 1), params: { [constants.ZSTD_d_windowLogMax]: 20 },
  });
  check(plain.length === f.plain);
  for (const e of f.entries) check(digest(plain.subarray(e.offset, e.offset + e.length)) === e.hash);
  return plain;
}

export async function readBundleEntry(
  key: Buffer, ctx: Sfb1Context, dir: BundleDirectory, range: BundleRange, hash: string, stored: boolean,
): Promise<Buffer> {
  const e = dir.entries.find(item => item.hash === hash && item.stored === stored);
  if (!e) throw new Error("Missing backup bundle entry");
  const frame = await readBundleFrame(key, ctx, dir, range, e.frame);
  return Buffer.from(frame.subarray(e.offset, e.offset + e.length));
}

// Use a fresh random salt per bundle. Only the input descriptors span a batch.
// Load one frame at a time and wait for each upload.
export async function packBundles(
  key: Buffer, ctx: Sfb1Context, items: readonly BundleItem[], emit: (bundle: PackedBundle) => Promise<void>,
  newSalt: () => Buffer = () => randomBytes(SFB1_SALT_LEN),
): Promise<void> {
  check(key.length === 32);
  const groups = new Map<string, BundleItem[]>();
  for (const item of items) {
    labels(item.tier, item.expiry);
    check(bundleEligible(item.rawSize) && /^[0-9a-f]{64}$/.test(item.hash));
    const name = item.tier + "\n" + item.expiry;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(item);
  }
  for (const name of [...groups.keys()].sort()) {
    const group = groups.get(name)!;
    const { tier, expiry } = group[0];
    const seen = new Set<string>();
    let salt: Buffer = Buffer.alloc(0);
    let frames: Buffer[] = [];
    let records: Buffer[] = [];
    let size = SFB1_HEADER_LEN;
    let total = 0;
    let count = 0;
    async function flush() {
      if (!frames.length) return;
      const plain = Buffer.concat([labels(tier, expiry), ...records]);
      const toc = sealFrame(key, salt, ctx, frames.length, plain, true);
      const pointer = Buffer.concat([MAGIC, numberBytes(toc.length), numberBytes(frames.length), salt]);
      const ref = { id: digest(toc), size: size + toc.length + POINTER, tocBytes: toc.length + POINTER };
      check(ref.size < LIMIT && ref.tocBytes <= TOC);
      const bytes = Buffer.concat([SFB1_MAGIC, salt, ...frames, toc, pointer]);
      const dir = directory(ref, salt, frames.length, plain);
      frames = [];
      records = [];
      size = SFB1_HEADER_LEN;
      total = count = 0;
      await emit({ ...dir, bytes });
    }
    async function append(batch: BundleItem[]) {
      if (!batch.length) return;
      if (size >= TARGET || count + batch.length > COUNT || total + FRAME > PLAIN) await flush();
      if (!frames.length) {
        salt = newSalt();
        check(salt.length === SFB1_SALT_LEN);
      }
      const stored = batch[0].stored;
      const parts: Buffer[] = [];
      const rows: Buffer[] = [];
      for (const item of batch) {
        const data = await item.load();
        check(stored ? data.length <= FRAME : data.length === item.rawSize);
        if (digest(data) !== item.hash) throw new Error("Backup item changed before packing");
        parts.push(data);
        rows.push(Buffer.from(item.hash, "hex"), numberBytes(data.length));
        total += data.length;
      }
      const body = stored ? parts[0] : await compress(Buffer.concat(parts), {
        params: { [constants.ZSTD_c_windowLog]: 20, [constants.ZSTD_c_compressionLevel]: 3 },
      });
      check(body.length <= FRAME);
      const sealed = sealFrame(key, salt, ctx, frames.length, body, false);
      records.push(Buffer.concat([Buffer.from([+stored]), numberBytes(sealed.length), numberBytes(batch.length), ...rows]));
      frames.push(sealed);
      size += sealed.length;
      count += batch.length;
    }

    let batch: BundleItem[] = [];
    let pending = 0;
    for (const item of group.sort((a, b) => a.session < b.session ? -1 : a.session > b.session ? 1 : 0)) {
      const logical = item.stored + item.hash;
      if (seen.has(logical)) continue;
      seen.add(logical);
      if (item.stored) {
        await append([item]);
        continue;
      }
      if (pending + item.rawSize > ITEM || pending >= ITEM / 2 || batch.length === COUNT) {
        await append(batch);
        batch = [];
        pending = 0;
      }
      batch.push(item);
      pending += item.rawSize;
    }
    await append(batch);
    await flush();
  }
}
