// What the cloud archive's tests share (cloud-archive*.test.ts): an S3/R2 bucket in memory, whose failures a test
// turns on, and the target that points at it.
import type { ArchiveClient } from "../src/replica/cloud-archive.ts";
import { S3HttpError } from "../src/replica/s3.ts";

export const KEY = "11".repeat(32);

/// The backup config of one target `r2` at the bucket (`includeTranscripts` as said).
export const targetConfig = (o: { includeTranscripts?: boolean; bucket?: string; days?: number } = {}) => ({
  backup: {
    ...(o.days !== undefined ? { evictArchivedAfterDays: o.days } : {}),
    s3: [{
      id: "r2", name: "R2", endpoint: "https://s3.example.com", region: "auto", bucket: o.bucket ?? "kept", accessKeyId: "AK", secretAccessKey: "SK",
      encryptionKey: KEY, includeTranscripts: o.includeTranscripts ?? true,
    }],
  },
});

/// An S3/R2 bucket in memory, whose failures a test turns on.
export class Bucket {
  readonly objects = new Map<string, Buffer>();
  failPuts = false;
  head: "ok" | "missing" | "refused" | "offline" = "ok";
  /// Objects whose `HEAD` says they are not there (the manifest's answered as `head` says).
  missing = new Set<string>();
  failGets = false;
  puts = 0;
  /// Listings asked of it.
  lists = 0;

  client(): ArchiveClient {
    const self = this;
    const put = (key: string, bytes: Buffer) => {
      if (self.failPuts) throw new S3HttpError(503, "S3 PUT failed (503)");
      self.puts++;
      self.objects.set(key, bytes);
    };
    return {
      async headObject(key: string) {
        if (self.head === "offline") throw new Error("fetch failed");
        if (self.head === "refused") throw new S3HttpError(403, `S3 HEAD ${key} failed (403)`);
        const o = self.objects.get(key);
        return self.head === "missing" || o === undefined || self.missing.has(key) ? null : { size: o.length };
      },
      async putObject(key: string, bytes: Buffer) {
        put(key, bytes);
      },
      async putStream(key: string, stream: AsyncIterable<Buffer>) {
        const parts: Buffer[] = [];
        for await (const p of stream) parts.push(p);
        put(key, Buffer.concat(parts));
      },
      async getObject(key: string) {
        if (self.failGets) throw new Error("fetch failed");
        const o = self.objects.get(key);
        if (o === undefined) throw new S3HttpError(404, `S3 GET ${key} failed (404)`);
        return o;
      },
      async listPrefix(prefix: string) {
        self.lists++;
        if (self.failGets) throw new Error("fetch failed");
        return [...self.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      },
      async getObjectStream(key: string) {
        if (self.failGets) throw new Error("fetch failed");
        const o = self.objects.get(key);
        if (o === undefined) throw new S3HttpError(404, `S3 GET ${key} failed (404)`);
        return (async function* () {
          for (let i = 0; i < o.length; i += 1000) yield o.subarray(i, i + 1000);
        })();
      },
    } as ArchiveClient;
  }
}

