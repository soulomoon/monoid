import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  bundleEligible, openBundle, packBundles, readBundleEntry, readBundleFrame,
  type BundleItem, type PackedBundle,
} from "../src/replica/bundle.ts";
import { openFrame, sealFrame, sfb1Open } from "../src/replica/crypto.ts";

const ctx = { ws: "ws", origin: "s", logicalPath: "bundles/v1" };
const key = Buffer.alloc(32, 7);
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const item = (data: Buffer, stored = false, session = "s"): BundleItem => ({
  tier: "a", expiry: "1", session, stored, hash: sha(data), rawSize: data.length, load: async () => data,
});

async function pack(items: BundleItem[]) {
  const out: PackedBundle[] = [];
  await packBundles(key, ctx, items, async b => { out.push(b); }, () => Buffer.alloc(16, 3 + out.length));
  return out;
}

function source(bytes: Buffer) {
  const reads: number[][] = [];
  async function range(start: number, n: number) {
    assert(start >= 0 && n > 0);
    reads.push([start, n]);
    return bytes.subarray(start, start + n);
  }
  return { range, reads };
}

test("bundle groups sessions, keeps attachment bytes and reads one solid frame", async () => {
  const a = item(Buffer.alloc(140000, 1), false, "b");
  const b = item(Buffer.alloc(140000, 2), false, "a");
  const c = item(Buffer.alloc(260000, 3), false, "b");
  const d = item(Buffer.alloc(300000, 4), true, "a");
  const [bundle] = await pack([a, b, c, d, { ...b, session: "z", load: async () => assert.fail("duplicate load") }]);
  const { id, size, bytes, tocBytes } = bundle;
  assert.equal(size, bytes.length);
  assert.equal(bundle.frames.length, 3);
  assert.deepEqual(bundle.frames[1].entries.map(e => e.hash), [b.hash, a.hash]);
  assert.equal(bundle.frames[0].size, d.rawSize + 21);
  assert(sfb1Open(key, ctx, bytes.subarray(0, -28)).subarray(0, d.rawSize).equals(await d.load()));
  const { reads, range } = source(bytes);
  const dir = await openBundle(key, ctx, { id, size, tocBytes }, range);
  const f = dir.frames[1];
  assert.deepEqual(await readBundleEntry(key, ctx, dir, range, a.hash, false), await a.load());
  assert.deepEqual(reads, [[size - tocBytes, tocBytes], [f.start, f.size]]);
  assert.deepEqual(await readBundleFrame(key, ctx, dir, range, 0), await d.load());
  assert.equal(reads.length, 3);
  await assert.rejects(readBundleEntry(key, ctx, dir, range, a.hash, true));
  assert.equal(reads.length, 3);
  const rescue = source(bytes);
  assert.deepEqual(await openBundle(key, ctx, { id, size }, rescue.range), dir);
  assert.deepEqual(rescue.reads, [[size - 28, 28], [size - tocBytes, tocBytes - 28]]);
});

test("bundle scopes deduplication by retention and codec and checks sizes before load", async () => {
  const x = item(Buffer.from("abc"));
  const y = item(Buffer.alloc(0));
  const packs = await pack([x, y, x, { ...x, stored: true }, { ...x, tier: "b" }, { ...x, expiry: "2" }]);
  assert.deepEqual(packs.map(b => [b.tier, b.expiry, b.entries.length]), [["a", "1", 3], ["a", "2", 1], ["b", "1", 1]]);
  assert.equal(bundleEligible(524287), true);
  assert.equal(bundleEligible(524288), false);
  await assert.rejects(pack([{ ...x, stored: true, rawSize: 524288, load: async () => assert.fail() }]), /Invalid/);
  await assert.rejects(pack([{ ...x, hash: y.hash }]));
  const [empty] = await pack([y]);
  assert.deepEqual(await readBundleEntry(key, ctx, empty, source(empty.bytes).range, y.hash, false), Buffer.alloc(0));
});

test("bundle refuses short reads, swapped objects, wrong context, and damaged pointers and frames", async () => {
  const x = item(Buffer.from("abc"));
  const [b] = await pack([x]);
  const { bytes, id, size, tocBytes } = b;
  const { range } = source(bytes);
  for (const offset of [size - 1, size - 20, size - 24, size - 28, size - tocBytes + 6]) {
    const bad = Buffer.from(bytes);
    bad[offset] ^= 1;
    await assert.rejects(openBundle(key, ctx, b, source(bad).range));
  }
  await assert.rejects(openBundle(key, ctx, b, source(bytes.subarray(0, -1)).range));
  await assert.rejects(openBundle(key, ctx, { id, size: size - 1 }, range));
  await assert.rejects(openBundle(key, { ...ctx, origin: "other" }, b, range));
  await assert.rejects(openBundle(key, ctx, { ...b, id: x.hash }, range));
  await assert.rejects(openBundle(key, ctx, { ...b, tocBytes: tocBytes + 1 }, range));
  await assert.rejects(openBundle(key, ctx, { ...b, size: 1 << 24 }, async () => assert.fail()), /Invalid/);
  await assert.rejects(openBundle(key, ctx, { ...b, tocBytes: 200000 }, async () => assert.fail()), /Invalid/);
  const dir = await openBundle(key, ctx, b, range);
  for (const offset of [0, 4, 20, 24, 25]) {
    const bad = Buffer.from(bytes);
    bad[offset] ^= 1;
    await assert.rejects(readBundleEntry(key, ctx, dir, source(bad).range, x.hash, false));
  }
});

test("bundle seals a full batch before it loads the rest", async () => {
  let loads = 0;
  const items = Array.from({ length: 24 }, (_, i) => {
    const data = () => Buffer.alloc(400000, i);
    return { ...item(data(), true), load: async () => { loads++; return data(); } };
  });
  const sizes: number[] = [];
  await packBundles(key, ctx, items, async b => {
    if (!sizes.length) assert.equal(loads, 19);
    sizes.push(b.size);
  }, () => Buffer.alloc(16, sizes.length));
  assert.equal(sizes.length, 2);
  assert(sizes[0] >= 4 * 1024 * 1024 && sizes[0] <= 8 * 1024 * 1024);
});

test("Node and Pion write and read the same bundle", async () => {
  const vector = "U0ZCMQMDAwMDAwMDAwMDAwMDAwMAAAADAFeHwWc20NYp0DtWu1ZhTNzdf1QAAAAPAN9UD+xvsu46hhJjpkJ/w75KeoxmAPMUrmulfQJxNEAAAACCAewsuEs3S39iY+ioTuJVFLl9PBWTZCuozUA4zpvB11N8JEATXEaps3ZwiednPcLhb2jgx1w6h/6L7dhAzsXCl14/DK0ArE08C8wOPHFyIg8iLQNVTVtE15npFBYW4woV9l6ZJlekGCVKtASbhwt1C4v7f7mdL2H80pngLLUcOGpFbMu2pGKyWlRf4B+RNGq1/bK9U0JUMQAAAJcAAAACAwMDAwMDAwMDAwMDAwMDAw==";
  const bytes = Buffer.from(vector, "base64");
  const a = item(Buffer.from("abc"));
  const b = item(Buffer.from("def"));
  const [bundle] = await pack([a, b, { ...a, stored: true }]);
  assert.deepEqual(bundle.bytes, bytes);
  const { range } = source(bytes);
  const dir = await openBundle(key, ctx, bundle, range);
  assert.deepEqual(await readBundleEntry(key, ctx, dir, range, b.hash, false), await b.load());
  assert.deepEqual(await readBundleEntry(key, ctx, dir, range, a.hash, true), await a.load());
});

test("bundle checks the shape and item hashes even when the directory tag is valid", async () => {
  const a = item(Buffer.from("abc"));
  const b = item(Buffer.from("def"));
  const [bundle] = await pack([a, b]);
  const { bytes, salt, tocBytes, size } = bundle;
  const toc = openFrame(key, salt, ctx, 1, bytes.subarray(size - tocBytes + 5, -28), true);
  function changed(plain: Buffer) {
    const sealed = sealFrame(key, salt, ctx, 1, plain, true);
    const { range } = source(Buffer.concat([bytes.subarray(0, -tocBytes), sealed, bytes.subarray(-28)]));
    return { range, dir: openBundle(key, ctx, { id: sha(sealed), size, tocBytes }, range) };
  }
  const duplicate = Buffer.from(toc);
  duplicate.copy(duplicate, toc.length - 36, toc.length - 72, toc.length - 40);
  await assert.rejects(changed(duplicate).dir);
  for (const offset of [5, 9, toc.length - 4]) {
    const invalid = Buffer.from(toc);
    invalid.writeUInt32BE(0xffffffff, offset);
    await assert.rejects(changed(invalid).dir);
  }
  const wrong = Buffer.from(toc);
  wrong[toc.length - 36] ^= 1;
  const { range, dir } = changed(wrong);
  await assert.rejects(readBundleEntry(key, ctx, await dir, range, a.hash, false));
});

test("bundle seals the directory at 4096 entries even when the data fits in one frame", async () => {
  const items = Array.from({ length: 4097 }, (_, i) => item(Buffer.from(String(i))));
  const packs = await pack(items);
  assert.deepEqual(packs.map(b => b.entries.length), [4096, 1]);
  assert(packs.every(b => b.tocBytes <= 192 * 1024 && b.frames.length === 1));
});
