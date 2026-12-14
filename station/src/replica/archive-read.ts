// Hold the catalog snapshot for the entire read, including the current decoded frame.
import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { createZstdDecompress } from "node:zlib";
import { unpackAttachment } from "./attachment.ts";
import { catalogRead } from "./catalog-access.ts";
import { Catalog } from "./catalog.ts";
import { archiveManifest, archiveRefs } from "./catalog-bundles.ts";
import type { Attachment, Manifest, TranscriptFile } from "./cloud-archive.ts";
import type { FileMeta } from "./format.ts";
import { sfb1Open, sfb1OpenStream } from "./crypto.ts";
import { verifyLegacy } from "./archive-legacy.ts";
import { verifyDirect } from "./object-proof.ts";
import { S3HttpError } from "./s3.ts";

type Source = Catalog | Pick<Catalog, "client" | "key" | "ws" | "origin">;

const hmac = (key: Buffer, s: string) => createHmac("sha256", key).update(s).digest("hex");

export function archiveBase(prefix: string, key: Buffer, ws: string, origin: string) {
  return (prefix ? prefix + "/" : "") + "archive/" + hmac(key, "ws:" + ws).slice(0, 32) + "/" + hmac(key, "origin:" + origin).slice(0, 32);
}

// A rewritten manifest can still own original v1 chunks and attachments.
export function checkLegacyPaths(m: Manifest, key: Buffer, base: string, refs?: ReadonlySet<string>) {
  const legacy = (path: string) => !refs || refs.has(path);
  if ((legacy(m.chatBlob.key) && m.chatBlob.key !== base + "/conv/" + m.archiveId + "/chat.jsonl.zst.enc") ||
      m.attachments.some(a => legacy(a.key) && a.key !== base + "/blobs/" + hmac(key, "archive-blob:" + a.sha256) + ".enc") ||
      m.transcripts.some(t => t.chunks.some(c => legacy(c.key) && c.key !== base + "/chunks/" +
        hmac(key, (c.raw ? "archive-chunk-raw:" : "archive-chunk:") + c.sha256) + ".enc"))) {
    throw new Error("Invalid legacy archive paths");
  }
}

export class ArchiveRead {
  readonly manifest: Manifest;
  #cat: Source;
  #reopened = false;

  readonly rewrittenOwners: readonly string[];

  constructor(cat: Source, manifest: Manifest, rewrittenOwners: readonly string[] = [], replay = false) {
    this.#reopened = replay;
    this.#cat = cat;
    this.manifest = manifest;
    this.rewrittenOwners = rewrittenOwners;
  }

  check() {
    if (this.#cat instanceof Catalog) this.#cat.read?.check();
  }

  get previewPin() {
    const cat = this.#cat;
    if (!(cat instanceof Catalog)) return null;
    const pin = cat.read?.pin;
    return pin && pin.hash === cat.revisionHash ? pin : null;
  }

  // A compaction can retire a page or a bundle between two GETs. Reauthorize
  // the original manifest once. A rewritten chat requires a new restore.
  async #retry<T>(work: (cat: Catalog) => Promise<T>): Promise<T> {
    const old = this.#cat;
    if (!(old instanceof Catalog)) throw new Error("Missing archive catalog");
    try {
      return await work(old);
    } catch (e) {
      if (!old.read || this.#reopened || !(e instanceof S3HttpError && e.status === 404)) throw e;
      this.#reopened = true;
      const read = catalogRead(old.read.store, old.client.target, old.ws, old.origin);
      const next = await Catalog.open(old.client, old.ws, old.origin, null, read);
      if (next.revision <= old.revision) throw e;
      const key = "a:" + this.manifest.archiveId;
      const m = archiveManifest(next, key, await next.get(key) ?? "");
      if (!read.allowed(m.members) || JSON.stringify(m) !== JSON.stringify(this.manifest)) throw e;
      this.#cat = next;
      return work(next);
    }
  }

  async #resolve(key: string) {
    if (!/^(c:[0-9a-f]{64}|q:[0-9a-f]{32})$/.test(key)) return key;
    const path = await this.#retry(cat => cat.get(key));
    if (!path) throw new Error("Missing archive object mapping");
    return path;
  }

  #read(id: string) {
    return this.#retry(cat => cat.readSmall(id));
  }

  async verify() {
    // Do not mix mappings from different fences while verifying a single receipt.
    this.#reopened = true;
    const cat = this.#cat;
    const legacy = new Set<string>();
    const small: string[] = [];
    const direct = new Set<string>();
    for (const ref of new Set(archiveRefs(this.manifest))) {
      if (!(cat instanceof Catalog) || cat.isArchivePath(ref)) {
        legacy.add(ref);
        continue;
      }
      if (/^b:r:[0-9a-f]{64}$/.test(ref)) { small.push(ref); continue; }
      const path = await cat.get(ref);
      if (ref.startsWith("c:") && path === "b:s:" + ref.slice(2)) { small.push(path); continue; }
      const prefix = cat.base + "/objects/" + (ref.startsWith("c:") ? "cas/" : "chat/");
      if (!path?.startsWith(prefix) || !/^[a-f0-9]{64}\.enc$/.test(path.slice(prefix.length))) {
        throw new Error("Invalid archive object mapping");
      }
      direct.add(path);
    }
    if (legacy.size) {
      checkLegacyPaths(this.manifest, cat.key, cat instanceof Catalog ? cat.base :
        archiveBase(cat.client.target.prefix, cat.key, cat.ws, cat.origin), legacy);
      await verifyLegacy(this, legacy);
    }
    if (cat instanceof Catalog) {
      await cat.bundles.verify(small, true);
      for (const path of direct) {
        this.check();
        await verifyDirect(cat, path);
      }
      if (!cat.revisionHash && !direct.size && !small.length) return this.check();
      const fence = await cat.client.getVersioned(cat.base + "/fence.enc", 4096);
      if (createHash("sha256").update(fence.body).digest("hex") !== cat.revisionHash) {
        throw new Error("Archive changed during verification");
      }
    }
    this.check();
  }

  async *chat(): AsyncIterable<Buffer> {
    const m = this.manifest;
    const path = await this.#resolve(m.chatBlob.key);
    if (/^b:[sr]:[0-9a-f]{64}$/.test(path)) {
      yield await this.#read(path);
      return;
    }
    yield* Readable.from(this.chatCompressed(path)).compose(createZstdDecompress()) as AsyncIterable<Buffer>;
  }

  async *chatCompressed(path: string): AsyncIterable<Buffer> {
    const m = this.manifest;
    const cat = this.#cat;
    const body = await cat.client.getObjectStream(path);
    const ctx = { ws: cat.ws, origin: cat.origin, logicalPath: "archive/conv/" + m.archiveId + "/chat" };
    yield* sfb1OpenStream(cat.key, ctx, body);
  }

  async chunk(c: TranscriptFile["chunks"][number]) {
    const path = await this.#resolve(c.key);
    const cat = this.#cat;
    const logicalPath = c.storedSha256 ? "cas/" + c.storedSha256 :
      (c.raw ? "archive/chunks-raw/" : "archive/chunks/") + c.sha256;
    const opened = /^b:[sr]:[0-9a-f]{64}$/.test(path) ? await this.#read(path) :
      sfb1Open(cat.key, { ws: cat.ws, origin: cat.origin, logicalPath }, await cat.client.getObject(path, c.rawSize + (2 << 20)));
    if (c.storedSha256 && (opened.length !== c.compSize || createHash("sha256").update(opened).digest("hex") !== c.storedSha256)) throw new Error("Archive chunk changed");
    return opened;
  }

  async decode(a: Attachment, preview: boolean) {
    if (!a.storedSha256 || a.origSize !== a.size || a.origSha256 !== a.sha256 || a.size > 16 << 20) throw new Error("Invalid attachment");
    const path = await this.#resolve(a.key);
    const cat = this.#cat;
    const opened = /^b:[sr]:[0-9a-f]{64}$/.test(path) ? await this.#read(path) :
      sfb1Open(cat.key, { ws: cat.ws, origin: cat.origin, logicalPath: "cas/" + a.storedSha256 }, await cat.client.getObject(path, 18 << 20));
    const result = await unpackAttachment(opened, a as FileMeta, preview);
    this.check();
    return result;
  }

  async *blob(a: Attachment): AsyncIterable<Buffer> {
    if (a.storedSha256 && (a.codec !== "raw" || a.size < 512 << 10)) {
      yield (await this.decode(a, false)).bytes;
      return;
    }
    if (a.storedSha256 && (a.storedSha256 !== a.sha256 || a.origSha256 !== a.sha256 || a.storedSize !== a.size || a.origSize !== a.size)) {
      throw new Error("Invalid raw attachment");
    }
    const cat = this.#cat;
    const logicalPath = a.storedSha256 ? "cas/" + a.storedSha256 : "archive/blobs/" + a.sha256;
    const body = await cat.client.getObjectStream(await this.#resolve(a.key));
    for await (const piece of sfb1OpenStream(cat.key, { ws: cat.ws, origin: cat.origin, logicalPath }, body)) {
      this.check();
      yield piece;
    }
  }
}
