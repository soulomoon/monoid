// A writer stages one group of conversations. It publishes all manifests with one fence update.
import { createHash, randomBytes } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { basename, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { createZstdCompress } from "node:zlib";
import { yieldLoop } from "../ops/walk.ts";
import { cloudRows, type CloudConversation, type CloudReceipt } from "../store/cloud-archive.ts";
import type { Store } from "../store/store.ts";
import { attachmentMagic, compressChunk, digest, packAttachment } from "./attachment.ts";
import { bundleEligible } from "./bundle.ts";
import { cloudTier } from "./catalog-access.ts";
import { type Catalog } from "./catalog.ts";
import type { Attachment, Manifest, TranscriptFile } from "./cloud-archive.ts";
import { sfb1Seal, sfb1SealStream } from "./crypto.ts";
import type { FileMeta } from "./format.ts";
import { S3HttpError } from "./s3.ts";

type Check = () => void;

async function readPiece(file: string, offset: number, size: number) {
  const fd = await open(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(size);
    let pos = 0;
    while (pos < size) {
      const { bytesRead } = await fd.read(buffer, pos, size - pos, offset + pos);
      if (!bytesRead) throw new Error("Archive input changed");
      pos += bytesRead;
    }
    return buffer;
  } finally {
    await fd.close();
  }
}

async function* checkedFile(file: string, hash: string, check: Check) {
  const fd = await open(file, "r");
  const actual = createHash("sha256");
  try {
    for await (const data of fd.createReadStream({ highWaterMark: 1 << 20 })) {
      check();
      actual.update(data);
      yield data as Buffer;
    }
    if (actual.digest("hex") !== hash) throw new Error("Archive input changed");
  } finally {
    await fd.close();
  }
}

export class ArchiveWriter {
  readonly cat: Catalog;
  readonly #store: Store;
  readonly #check: Check;
  readonly #verified = new Set<string>();
  bytes = 0;

  constructor(cat: Catalog, store: Store, check: Check) {
    this.cat = cat;
    this.#store = store;
    this.#check = check;
  }

  async #known(id: string) {
    if (this.#verified.has(id)) return true;
    const cat = this.cat;
    const path = id.startsWith("b:") ? id : await cat.get(id);
    if (!path || !await cat.get(id)) return false;
    if (/^b:[sr]:[0-9a-f]{64}$/.test(path)) {
      try {
        await cat.verifySmall([path]);
      } catch (e) {
        if (!(e instanceof S3HttpError && e.status === 404)) throw e;
        if (id.startsWith("c:")) await cat.forgetSmall(id.slice(2));
        else await cat.bundles.forgetItem(id);
        return false;
      }
    } else if (!await cat.client.headObject(path)) {
      await cat.retire(path);
      await cat.set(id, null);
      return false;
    }
    this.#verified.add(id);
    return true;
  }

  async #storeItem(session: string, hash: string, rawSize: number, stored: boolean, load: () => Promise<Buffer>,
      large?: () => AsyncIterable<Buffer>) {
    const cat = this.cat;
    const id = (stored ? "c:" : "b:r:") + hash;
    if (await this.#known(id)) return id;
    if (bundleEligible(rawSize)) {
      const [tier, expiry] = cloudTier(this.#store, session);
      const read = async () => { this.#check(); return load(); };
      if (stored) await cat.stageSmall(hash, rawSize, session, read, tier, expiry);
      else await cat.bundles.stage({ session, hash, rawSize, tier, expiry, stored, load: read });
    } else {
      const path = cat.allocate("cas");
      const ctx = { ws: cat.ws, origin: cat.origin, logicalPath: "cas/" + hash };
      await cat.uploaded(path, large
        ? await cat.client.putStreamTracked(path, sfb1SealStream(cat.key, ctx, large()))
        : await cat.client.putTracked(path, sfb1Seal(cat.key, ctx, await load())));
      await cat.set(id, path);
    }
    this.#verified.add(id);
    return id;
  }

  async transcript(root: string, session: string, file: string): Promise<TranscriptFile> {
    const size = (await stat(file)).size;
    this.bytes += size;
    const whole = createHash("sha256");
    const chunks: TranscriptFile["chunks"] = [];
    for (let offset = 0; offset < size;) {
      this.#check();
      const start = offset;
      const rawSize = Math.min(4 << 20, size - start);
      const read = () => readPiece(file, start, rawSize);
      const raw = await read();
      whole.update(raw);
      const solid = bundleEligible(rawSize) && !file.endsWith(".zst");
      const direct = solid || file.endsWith(".zst");
      const payload = direct ? raw : await compressChunk(raw);
      const storedSha256 = digest(payload);
      const key = await this.#storeItem(session, storedSha256, rawSize, !solid, bundleEligible(rawSize) ? read : async () => payload);
      chunks.push({ key, rawSize, sha256: digest(raw), storedSha256, compSize: payload.length, ...(direct ? { raw: true } : {}) });
      offset += rawSize;
    }
    return { session, path: relative(root, file).split(sep).join("/"), size, chunks, sha256: whole.digest("hex") };
  }

  async attachment(session: string, file: string, fileHash: (f: string) => Promise<string>): Promise<Attachment> {
    this.#check();
    const size = (await stat(file)).size;
    this.bytes += size;
    const hash = await fileHash(file);
    const candidate = size >= 16384 && size <= 16 << 20 && attachmentMagic(await readPiece(file, 0, 32));
    const pack = async () => packAttachment(await readPiece(file, 0, size));
    const packed = candidate ? await pack() : null;
    const meta: FileMeta = packed?.meta ?? { origSha256: hash, origSize: size, storedSha256: hash, storedSize: size, codec: "raw" };
    if (meta.origSha256 !== hash || meta.origSize !== size) throw new Error("Archive attachment changed");
    let key = "c:" + meta.storedSha256;
    if (bundleEligible(size)) {
      if (!await this.#known(key)) {
        const [tier, expiry] = cloudTier(this.#store, session);
        const load = this.cat.bundles.attachmentLoader(file, meta, packed?.bytes, this.#check);
        await this.cat.stageSmall(meta.storedSha256, size, session, load, tier, expiry);
        this.#verified.add(key);
      }
    } else {
      key = await this.#storeItem(session, meta.storedSha256, size, true,
        async () => packed!.bytes, meta.codec === "raw" ? () => checkedFile(file, hash, this.#check) : undefined);
    }
    return { session, name: basename(file), size, sha256: meta.origSha256, key, ...meta };
  }

  async chat(anchor: string, archiveId: string, lines: () => AsyncIterable<Buffer>): Promise<Manifest["chatBlob"]> {
    const cat = this.cat;
    const hash = createHash("sha256");
    let rawSize = 0;
    let compSize = 0;
    let rows = 0;
    const check = this.#check;
    async function* counted() {
      for await (const chunk of lines()) {
        check();
        hash.update(chunk);
        rawSize += chunk.length;
        for (const b of chunk) if (b === 10) rows++;
        yield chunk;
      }
    }
    const it = counted();
    const first: Buffer[] = [];
    while (bundleEligible(rawSize)) {
      const part = await it.next();
      if (part.done) {
        const sha256 = hash.digest("hex");
        const key = await this.#storeItem(anchor, sha256, rawSize, false, async () => Buffer.concat(first));
        this.bytes += rawSize;
        return { key, rows, rawSize, compSize: rawSize, sha256 };
      }
      first.push(part.value);
    }
    async function* all() { yield* first; yield* it; }
    async function* compressed() {
      for await (const chunk of Readable.from(all()).compose(createZstdCompress()) as AsyncIterable<Buffer>) {
        compSize += chunk.length;
        yield chunk;
      }
    }
    const key = "q:" + randomBytes(16).toString("hex");
    const path = cat.allocate("chat");
    const ctx = { ws: cat.ws, origin: cat.origin, logicalPath: "archive/conv/" + archiveId + "/chat" };
    await cat.uploaded(path, await cat.client.putStreamTracked(path, sfb1SealStream(cat.key, ctx, compressed())));
    await cat.set(key, path);
    this.bytes += rawSize;
    return { key, rows, rawSize, compSize, sha256: hash.digest("hex") };
  }

  async stage(conv: CloudConversation, transcripts: TranscriptFile[], attachments: Attachment[], now: number) {
    const cat = this.cat;
    const archiveId = randomBytes(16).toString("hex");
    const db = this.#store.db;
    const chatBlob = await this.chat(conv.anchor, archiveId, async function* () {
      for (const page of cloudRows(db, conv)) {
        yield Buffer.from(page.map((row) => JSON.stringify(row) + "\n").join(""));
        await yieldLoop();
      }
    });
    const m: Manifest = {
      v: 1, ws: cat.ws, origin: cat.origin, archiveId, conversationKey: conv.anchor,
      sealedAt: now, maxArchivedAt: conv.maxArchivedAt, maxEntryNByThread: conv.maxN,
      members: conv.members.map((member) => member.key), threads: conv.threads,
      chatBlob, attachments, transcripts, transcriptsComplete: true,
    };
    const text = JSON.stringify(m);
    if (Buffer.byteLength(text) > 32 << 20) throw new Error("Cloud manifest too large");
    const receipt: CloudReceipt = {
      conversationKey: conv.anchor, targetId: cat.client.target.id, ws: cat.ws, origin: cat.origin, archiveId,
      manifestKey: "a:" + archiveId, manifestSha256: digest(Buffer.from(text)), uploadedAt: now,
      maxArchivedAt: conv.maxArchivedAt, maxN: conv.maxN, evictedAt: null, touchedAt: null,
      hasChat: true, hasTranscripts: true, bytesChat: chatBlob.rawSize,
      bytesTranscripts: transcripts.reduce((n, t) => n + t.size, 0), bytesUploads: attachments.reduce((n, a) => n + a.size, 0),
    };
    await cat.set(receipt.manifestKey, text);
    await cat.set("m:" + archiveId, conv.members.map((s) => cat.fence.sessionTag(s.key, s.createdAt)).join(" "));
    return receipt;
  }
}
