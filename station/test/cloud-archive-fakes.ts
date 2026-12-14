// What the cloud archive's tests share (cloud-archive*.test.ts): an S3/R2 bucket in memory, whose failures a test
// turns on, and the target that points at it.
import { createHash } from "node:crypto";
import { readBackupConfig, type NormalizedS3Target } from "../src/replica/backup-config.ts";
import type { ArchiveClient } from "../src/replica/cloud-archive.ts";
import { S3Client, S3HttpError } from "../src/replica/s3.ts";

export const KEY = "11".repeat(32);
export const ORIGIN = "a1".repeat(32);
export const SUCCESSOR = "b2".repeat(32);

/// The backup config of one target `r2` at the bucket (`includeTranscripts` as said).
export const targetConfig = (o: { includeTranscripts?: boolean; bucket?: string; days?: number; prefix?: string } = {}) => ({
  backup: {
    ...(o.days !== undefined ? { evictArchivedAfterDays: o.days } : {}),
    s3: [{
      id: "r2", name: "R2", endpoint: "https://s3.example.com", region: "auto", bucket: o.bucket ?? "kept", accessKeyId: "AK", secretAccessKey: "SK",
      prefix: o.prefix, encryptionKey: KEY, includeTranscripts: o.includeTranscripts ?? true,
    }],
  },
});

const etagOf = (bytes: Buffer) => '"' + createHash("sha256").update(bytes).digest("hex") + '"';

class BucketS3Client extends S3Client {
  override signRequest(): never {
    throw new Error("Unexpected network request from the in-memory S3 bucket");
  }
}

/// An S3/R2 bucket in memory, whose failures a test turns on.
export class Bucket {
  readonly objects = new Map<string, Buffer>();
  readonly writes = new Map<string, number>();
  readonly #buckets = new Map([["kept", this.objects]]);
  failPuts = false;
  head: "ok" | "missing" | "refused" | "offline" = "ok";
  /// Objects whose `HEAD` says they are not there (the manifest's answered as `head` says).
  missing = new Set<string>();
  failGets = false;
  failDeletes = false;
  rejectFenceUpdate = false;
  rejectedFenceUpdates = 0;
  heads = 0;
  puts = 0;
  readonly gets = new Map<string, number>();
  deletes = 0;
  /// Listings asked of it.
  lists = 0;
  pageSize = 2;
  failListPage: number | null = null;
  requireRangeKey: string | null = null;
  beforeRange?: (key: string, etag: string | undefined) => void;
  beforePut?: (key: string) => Promise<void>;
  readonly ranges: { key: string; offset: number; length: number; etag?: string }[] = [];

  objectsFor(bucket: string): Map<string, Buffer> {
    let objects = this.#buckets.get(bucket);
    if (!objects) {
      objects = new Map();
      this.#buckets.set(bucket, objects);
    }
    return objects;
  }

  s3Client(target: NormalizedS3Target, now = () => 0): S3Client {
    return Object.assign(new BucketS3Client(target, { now }), this.client(target));
  }

  client(target: NormalizedS3Target = readBackupConfig(targetConfig()).s3[0]!) {
    const self = this;
    const objects = self.objectsFor(target.bucket);
    const checkRead = (key: string) => {
      if (self.head === "offline") throw new Error("fetch failed");
      if (self.head === "refused") throw new S3HttpError(403, `S3 read ${key} failed (403)`);
      return self.head !== "missing";
    };
    const get = (key: string) => {
      if (self.failGets) throw new Error("fetch failed");
      self.gets.set(key, (self.gets.get(key) ?? 0) + 1);
      const o = objects.get(key);
      if (o === undefined || self.missing.has(key)) throw new S3HttpError(404, `S3 GET ${key} failed (404)`);
      return o;
    };
    const whole = (key: string) => {
      if (key === self.requireRangeKey) throw new Error("Unexpected whole-object bundle GET");
      return get(key);
    };
    const put = (key: string, bytes: Buffer) => {
      if (self.failPuts) throw new S3HttpError(503, "S3 PUT failed (503)");
      self.puts++;
      self.writes.set(key, (self.writes.get(key) ?? 0) + 1);
      objects.set(key, Buffer.from(bytes));
    };
    const listPrefixPages = async (prefix: string, take: (keys: string[]) => boolean | Promise<boolean>, startAfter = "") => {
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > startAfter && !self.missing.has(k)).sort();
      for (let offset = 0; offset < Math.max(keys.length, 1); offset += self.pageSize) {
        const page = offset / self.pageSize;
        self.lists++;
        if (self.failGets || page === self.failListPage) throw new Error("S3 list failed");
        if (!await take(keys.slice(offset, offset + self.pageSize))) return false;
      }
      return true;
    };
    const client = {
      target,
      async headObject(key: string) {
        self.heads++;
        if (!checkRead(key)) return null;
        const o = objects.get(key);
        return o === undefined || self.missing.has(key) ? null : { size: o.length };
      },
      async putObject(key: string, bytes: Buffer) {
        await self.beforePut?.(key);
        put(key, bytes);
      },
      async putStream(key: string, stream: AsyncIterable<Buffer>) {
        const parts: Buffer[] = [];
        for await (const p of stream) parts.push(p);
        put(key, Buffer.concat(parts));
      },
      async getObject(key: string, maxBytes = Infinity) {
        const body = whole(key);
        if (body.length > maxBytes) throw new Error("S3 response exceeds the byte limit");
        return body;
      },
      async getVersioned(key: string, maxBytes: number) {
        const body = whole(key);
        if (body.length > maxBytes) throw new Error("S3 response exceeds the byte limit");
        return { body, etag: etagOf(body) };
      },
      async putConditional(key: string, body: Buffer, etag: string | null) {
        const previous = objects.get(key);
        if (etag === null ? previous !== undefined : previous === undefined || etagOf(previous) !== etag) {
          throw new S3HttpError(412, `S3 conditional PUT ${key} failed (412)`);
        }
        if (self.rejectFenceUpdate && etag !== null && key.endsWith("/fence.enc")) {
          self.rejectedFenceUpdates++;
          throw new S3HttpError(412, "S3 fence update lost its precondition (412)");
        }
        put(key, body);
        return etagOf(body);
      },
      async getRange(key: string, offset: number | null, length: number, etag?: string) {
        self.beforeRange?.(key, etag);
        if (!checkRead(key)) throw new S3HttpError(404, `S3 range ${key} failed (404)`);
        const bytes = get(key);
        const tag = etagOf(bytes);
        if (etag !== undefined && etag !== tag) throw new S3HttpError(412, "S3 range ETag changed (412)");
        const start = offset ?? Math.max(0, bytes.length - length);
        const end = offset === null ? bytes.length : start + length;
        if (length <= 0 || start < 0 || start >= end || end > bytes.length) throw new S3HttpError(416, "S3 range failed (416)");
        self.ranges.push({ key, offset: start, length: end - start, etag });
        return { body: bytes.subarray(start, end), etag: tag, total: bytes.length };
      },
      async listPrefix(prefix: string) {
        const keys: string[] = [];
        await listPrefixPages(prefix, (page) => { keys.push(...page); return true; });
        return keys;
      },
      listPrefixPages,
      async getObjectStream(key: string) {
        const o = whole(key);
        return (async function* () {
          for (let i = 0; i < o.length; i += 1000) yield o.subarray(i, i + 1000);
        })();
      },
      async deleteObject(key: string) {
        if (self.failDeletes) throw new S3HttpError(503, `S3 DELETE ${key} failed (503)`);
        self.deletes++;
        objects.delete(key);
      },
      async deleteObjects(keys: string[]) {
        if (self.failDeletes) throw new S3HttpError(503, "S3 DeleteObjects failed (503)");
        const deleted: string[] = [];
        for (const k of keys) {
          self.deletes++;
          objects.delete(k);
          deleted.push(k);
        }
        return { deleted, errors: [] };
      },
    };
    return client satisfies ArchiveClient;
  }
}

