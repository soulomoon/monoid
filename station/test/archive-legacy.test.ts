import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { verifyLegacy } from "../src/replica/archive-legacy.ts";
import { ArchiveRead } from "../src/replica/archive-read.ts";
import { archiveRefs } from "../src/replica/catalog-bundles.ts";
import type { Manifest } from "../src/replica/cloud-archive.ts";
import { sfb1Open, sfb1Seal } from "../src/replica/crypto.ts";
import { Bucket } from "./cloud-archive-fakes.ts";

function fixture(engine: string) {
  const f = JSON.parse(readFileSync(new URL("./fixtures/cloud-archive-" + engine + ".json", import.meta.url), "utf8"));
  const bucket = new Bucket();
  for (const [k, b] of Object.entries<string>(f.objects)) bucket.objects.set(k, Buffer.from(b, "base64"));
  const { ws, origin, archive_id, manifest_key } = f.receipt ?? f.tables.cloud_archives[0];
  const key = Buffer.from(f.key, "hex");
  const ctx = { ws, origin, logicalPath: "archive/conv/" + archive_id + "/manifest" };
  const m: Manifest = JSON.parse(sfb1Open(key, ctx, bucket.objects.get(manifest_key)!).toString());
  const client = bucket.s3Client(bucket.client().target);
  const read = new ArchiveRead({ client, key, ws, origin }, m);
  return { m, bucket, key, read, verify: () => verifyLegacy(read, new Set(archiveRefs(m))) };
}

for (const engine of ["node", "pion"]) {
  test("legacy eviction reads every untagged v1 object from " + engine, async () => {
    const { m, bucket, verify } = fixture(engine);
    await verify();
    for (const k of archiveRefs(m)) {
      const b = bucket.objects.get(k)!;
      bucket.objects.delete(k);
      await assert.rejects(verify);
      bucket.objects.set(k, b.subarray(0, -1));
      await assert.rejects(verify);
      bucket.objects.set(k, b);
    }
    assert.equal(bucket.puts + bucket.deletes + bucket.heads, 0);
  });
}

test("legacy eviction checks the zstd end after all chat bytes and the complete upload", async () => {
  const { m, bucket, key, verify } = fixture("pion");
  const { ws, origin, chatBlob: chat } = m;
  const ctx = { ws, origin, logicalPath: "archive/conv/" + m.archiveId + "/chat" };
  const plain = zstdDecompressSync(sfb1Open(key, ctx, bucket.objects.get(chat.key)!));
  const frame = zstdCompressSync(plain, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
  chat.compSize = frame.length - 1;
  bucket.objects.set(chat.key, sfb1Seal(key, ctx, frame.subarray(0, -1)));
  await assert.rejects(verify);
  bucket.objects.set(chat.key, sfb1Seal(key, ctx, frame));
  chat.compSize++;
  await verify();
  chat.rawSize--;
  await assert.rejects(verify);
  chat.rawSize++;
  const a = m.attachments[0]!;
  a.size++;
  await assert.rejects(verify);
  a.size--;
  bucket.objects.set(a.key, sfb1Seal(key, { ws, origin, logicalPath: "archive/blobs/" + a.sha256 }, Buffer.alloc(a.size)));
  await assert.rejects(verify);
});

test("legacy chunks with a new chat still bind the raw bytes, order and file digest", async () => {
  const { m, bucket, key, read } = fixture("node");
  m.chatBlob.key = "q:" + "1".repeat(32);
  const t = m.transcripts[0]!;
  const c = t.chunks[0]!;
  const raw = Buffer.from("raw");
  const sha256 = createHash("sha256").update(raw).digest("hex");
  c.raw = true;
  c.key = "archive/chunks-raw/" + sha256;
  c.sha256 = sha256;
  c.compSize = c.rawSize = raw.length;
  bucket.objects.set(c.key, sfb1Seal(key, { ws: m.ws, origin: m.origin, logicalPath: c.key }, raw));
  const other = zstdDecompressSync(await read.chunk(t.chunks[1]!));
  t.size = raw.length + other.length;
  t.sha256 = createHash("sha256").update(raw).update(other).digest("hex");
  const verify = () => verifyLegacy(read, new Set([c.key]));
  await verify();
  t.chunks.reverse();
  await assert.rejects(verify);
  t.chunks.reverse();
  t.size--;
  await assert.rejects(verify);
  t.size++;
  c.rawSize = (4 << 20) + 1;
  await assert.rejects(verify);
  await assert.rejects(verifyLegacy(read, new Set(["missing"])));
});
