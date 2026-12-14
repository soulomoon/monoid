import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, zstdCompressSync } from "node:zlib";
import { packAttachment, unpackAttachment } from "../src/replica/attachment.ts";
import { pionBinary } from "../src/read/mb-reader.ts";

import { png4k } from "./cas-png.ts";

test("a 4K PNG round-trips through the Pion reader and supplies a WebP preview", {skip:!pionBinary()},async t => {
  const png = png4k();
  const packed = await packAttachment(png);
  const baseline = Math.min(png.length,zstdCompressSync(png).length);
  t.diagnostic(`original=${png.length} baseline=${baseline} stored=${packed.bytes.length} codec=${packed.meta.codec}`);
  assert.equal(packed.meta.codec,"precomp2+zstd");
  assert.ok(packed.bytes.length*10 <= baseline*9);
  assert.deepEqual((await unpackAttachment(packed.bytes,packed.meta)).bytes,png);
  const display = await unpackAttachment(packed.bytes,packed.meta,true);
  assert.equal(display.kind,"image/webp");
  assert.equal(display.bytes.toString("ascii",8,12),"WEBP");
  const corrupt = Buffer.from(packed.bytes);
  corrupt[0] = corrupt[0]! ^ 1;
  await assert.rejects(unpackAttachment(corrupt,packed.meta),/stored/);
  await assert.rejects(unpackAttachment(packed.bytes,{...packed.meta,origSha256:"0".repeat(64)}));
});

test("the reader accepts exactly 16 MiB of PNG or PDF over bounded lines", { skip: !pionBinary() }, async t => {
  const size = 16 * 1024 * 1024;
  const png = png4k();
  const chunk = Buffer.alloc(size - png.length);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write("paDd", 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const pdf = Buffer.alloc(size, 32);
  pdf.write("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n");
  pdf.write("\n%%EOF\n", size - 7);
  for (const original of [Buffer.concat([png.subarray(0,-12), chunk, png.subarray(-12)]), pdf]) {
    assert.equal(original.length, size);
    const packed = await packAttachment(original);
    t.diagnostic([original.subarray(1,4).toString(), original.length, packed.meta.codec, packed.bytes.length].join(" "));
    assert.deepEqual((await unpackAttachment(packed.bytes, packed.meta)).bytes, original);
  }
});
