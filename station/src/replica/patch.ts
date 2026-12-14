// A head sent as a patch of the head a keeper already holds (replica/AGENTS.md): only the bytes that changed, so a pass
// costs what it changed and not the whole head (a busy station's head is half a megabyte and changes by a few hundred
// bytes a pass). It reproduces the exact bytes the sender would have put whole; the keeper checks them by their hash and
// then puts them as any whole head. The Pion station reads and writes the same bytes
// (pion/station-main/packages/station_replica/src/patch.pion, `station/test/replica-patch-golden.json`).
//
//   "SFP1"                                      magic
//   then, to the end:  0x01 varint(offset) varint(length)   copy that many bytes of the base from offset
//                      0x02 varint(length) bytes            these bytes
//
// `offset` and `length` are unsigned LEB128 in their shortest form, at most 5 bytes, below 2^32; `offset` is zero-based
// into the base's raw bytes, `length` above 0. Ops are applied in order; the body is read exactly to its end and the
// result is exactly `size` bytes. Base, body and result are each at most HEAD_PATCH_MOST (a head over it goes whole).

const MAGIC = Buffer.from("SFP1", "latin1");
const COPY = 0x01;
const LITERAL = 0x02;
/// Bytes of the base indexed as one block; a match is at least this long.
export const PATCH_BLOCK = 64;
/// The most a patched head, its base or a patch may be, the same in both engines (Pion's whole-head limit).
export const HEAD_PATCH_MOST = 16 * 1024 * 1024;

function pushVarint(out: number[], n: number): void {
  let v = n >>> 0;
  if (v !== n) throw new Error("patch value out of range");
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

/// The ops that make `target` out of `base`: base blocks found in the target by a rolling hash (checked byte for byte
/// and extended both ways), the rest as literals.
export function makePatch(base: Buffer, target: Buffer): Buffer {
  const B = PATCH_BLOCK;
  const out: number[] = [...MAGIC];
  const literal = (from: number, to: number) => {
    if (to <= from) return;
    out.push(LITERAL);
    pushVarint(out, to - from);
    for (let i = from; i < to; i++) out.push(target[i]!);
  };
  if (base.length < B || target.length < B) {
    literal(0, target.length);
    return Buffer.from(out);
  }
  // (weak hash of each aligned base block -> its offsets)
  const index = new Map<number, number[]>();
  for (let off = 0; off + B <= base.length; off += B) {
    const h = weak(base, off, B);
    const list = index.get(h);
    if (list === undefined) index.set(h, [off]);
    else if (list.length < 8) list.push(off);
  }
  let emitted = 0;
  let i = 0;
  let a = 0;
  let b = 0;
  // (Adler-style rolling sums over target[i, i+B))
  const reset = (at: number) => {
    a = 0;
    b = 0;
    for (let k = 0; k < B; k++) {
      a = (a + target[at + k]!) & 0xffff;
      b = (b + a) & 0xffff;
    }
  };
  reset(0);
  while (i + B <= target.length) {
    const h = ((b << 16) | a) >>> 0;
    const offs = index.get(h);
    let matched = false;
    if (offs !== undefined) {
      for (const off of offs) {
        if (base.compare(target, i, i + B, off, off + B) !== 0) continue;
        // extend backwards over what is not emitted yet, then forwards
        let s = i;
        let bo = off;
        while (s > emitted && bo > 0 && target[s - 1] === base[bo - 1]) {
          s--;
          bo--;
        }
        let e = i + B;
        let be = off + B;
        while (e < target.length && be < base.length && target[e] === base[be]) {
          e++;
          be++;
        }
        literal(emitted, s);
        out.push(COPY);
        pushVarint(out, bo);
        pushVarint(out, e - s);
        emitted = e;
        i = e;
        matched = true;
        break;
      }
    }
    if (matched) {
      if (i + B <= target.length) reset(i);
      continue;
    }
    if (i + B >= target.length) break;
    // roll one byte
    const outB = target[i]!;
    const inB = target[i + B]!;
    a = (a - outB + inB) & 0xffff;
    b = (b - B * outB + a) & 0xffff;
    i++;
  }
  literal(emitted, target.length);
  return Buffer.from(out);
}

function weak(buf: Buffer, at: number, len: number): number {
  let a = 0;
  let b = 0;
  for (let k = 0; k < len; k++) {
    a = (a + buf[at + k]!) & 0xffff;
    b = (b + a) & 0xffff;
  }
  return ((b << 16) | a) >>> 0;
}

/// The bytes `patch` makes of `base`, at most `size` of them: throws where the patch is not one (bad magic or op, a
/// copy outside the base, a varint too long, anything after the last op, or a result not exactly `size` bytes long).
export function applyPatch(base: Buffer, patch: Buffer, size: number): Buffer {
  const refuse = (why: string): never => {
    throw new Error(`head patch does not apply: ${why}`);
  };
  if (!Number.isSafeInteger(size) || size < 0 || size > HEAD_PATCH_MOST) refuse("size");
  if (base.length > HEAD_PATCH_MOST || patch.length > HEAD_PATCH_MOST) refuse("too large");
  if (patch.length < MAGIC.length || patch.compare(MAGIC, 0, MAGIC.length, 0, MAGIC.length) !== 0) refuse("not a patch");
  const out = Buffer.allocUnsafe(size);
  let o = 0;
  let p = MAGIC.length;
  const varint = (): number => {
    let v = 0;
    for (let k = 0; k < 5; k++) {
      if (p >= patch.length) refuse("truncated");
      const c = patch[p++]!;
      v += (c & 0x7f) * 2 ** (7 * k);
      if ((c & 0x80) === 0) {
        // (shortest form only: a last group of 0 after the first is a longer spelling of a smaller number)
        if ((k > 0 && c === 0) || v > 0xffffffff) refuse("varint");
        return v;
      }
    }
    return refuse("varint");
  };
  while (p < patch.length) {
    const op = patch[p++]!;
    if (op === COPY) {
      const off = varint();
      const len = varint();
      if (len === 0 || off + len > base.length || len > size - o) refuse("copy out of range");
      base.copy(out, o, off, off + len);
      o += len;
    } else if (op === LITERAL) {
      const len = varint();
      if (len === 0 || len > patch.length - p || len > size - o) refuse("literal out of range");
      patch.copy(out, o, p, p + len);
      p += len;
      o += len;
    } else {
      refuse("op");
    }
  }
  if (o !== size) refuse("size");
  return out;
}
