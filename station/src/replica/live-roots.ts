// Read all parts of a restore from one catalog. A retired generation stays hidden even if its old head still exists.
import { decodeLiveFile } from "./live-files.ts";
import { createHash, createHmac } from "node:crypto";
import { casKey } from "./cas.ts";
import type { Catalog } from "./catalog.ts";
import { parseEncryptionKey, sfb1Open, sfb1OpenStream } from "./crypto.ts";
import { asHead, BATCH, GEN, HASH, STATION, WORKSPACE, type Head } from "./format.ts";
import { loadTranscriptManifest, readStreamBounded } from "./manifest.ts";
import { S3HttpError, type S3Client } from "./s3.ts";

export function liveKey(cat: Catalog, kind: string, key: string): string {
  const prefix = cat.base + "/objects/" + kind + "/";
  if (!key.startsWith(prefix) || !/^[a-f0-9]{64}\.enc$/.test(key.slice(prefix.length))) throw new Error("Invalid S3 copy key");
  return key;
}

export type LiveHead = {
  head: Head;
  key: string;
  legacy: boolean;
  digest?: string;
  logs: Map<string, string>;
  chunks: Set<string>;
  manifests: Set<string>;
};

// Only the encrypted S3 head carries physical log names.
function readLogs(cat: Catalog, batches: string[], suffixes: unknown) {
  if (!Array.isArray(suffixes) || suffixes.length !== batches.length) throw new Error("Invalid S3 copy logs");
  const logs = new Map<string, string>();
  for (const [i, batch] of batches.entries()) {
    const suffix = suffixes[i];
    if (typeof suffix !== "string" || !HASH.test(suffix) || logs.has(batch)) throw new Error("Invalid S3 copy log");
    logs.set(batch, cat.base + "/objects/log/" + suffix + ".enc");
  }
  if (new Set(logs.values()).size !== logs.size) throw new Error("Duplicate S3 copy log");
  return logs;
}

export function liveObjectsOf(heads: Iterable<LiveHead>) {
  const keys = new Set<string>();
  for (const h of heads) {
    if (h.legacy) continue;
    if (keys.has(h.key)) throw new Error("Duplicate S3 copy head");
    keys.add(h.key);
    for (const path of h.logs.values()) {
      if (keys.has(path)) throw new Error("Duplicate S3 copy log");
      keys.add(path);
    }
  }
  return keys;
}

async function* single(bytes: Buffer) {
  yield bytes;
}

export class LiveView {
  readonly client: S3Client;
  readonly ws: string;
  readonly origin: string;
  readonly cat: Catalog;
  readonly key: Buffer;
  readonly base: string;
  readonly tag: string;

  constructor(client: S3Client, ws: string, origin: string, cat: Catalog) {
    if (!WORKSPACE.test(ws) || !STATION.test(origin)) throw new Error("Invalid S3 copy scope");
    this.client = client;
    this.ws = ws;
    this.origin = origin;
    this.cat = cat;
    this.key = parseEncryptionKey(client.target.encryptionKey);
    const prefix = client.target.prefix;
    this.tag = this.#tag("origin:" + origin).slice(0, 32);
    this.base = (prefix ? prefix + "/" : "") + this.#tag("ws:" + ws).slice(0, 32) + "/" + this.tag + "/";
  }

  #tag(value: string) {
    return createHmac("sha256", this.key).update(value).digest("hex");
  }

  oldFile(hash: string) {
    return this.base + "files/" + this.#tag("file:" + hash) + ".enc";
  }

  oldCas(hash: string) {
    return casKey(this.client.target.prefix, this.key, this.ws, this.origin, hash);
  }

  async generations(): Promise<Map<string, string>> {
    const heads = new Map<string, string>();
    const prefix = this.base + "head/";
    for (const key of await this.client.listPrefix(prefix)) {
      const gen = key.slice(prefix.length, -4);
      if (!GEN.test(gen) || key !== prefix + gen + ".enc") throw new Error("Unknown S3 copy head");
      heads.set(gen, key);
    }
    for (const [id, key] of await this.cat.entries("h:")) {
      const gen = id.slice(2);
      if (!GEN.test(gen)) throw new Error("Unknown S3 copy generation");
      if (key === "-") heads.delete(gen);
      else heads.set(gen, liveKey(this.cat, "head", key));
    }
    return heads;
  }

  async head(gen: string, key: string): Promise<LiveHead> {
    const { ws, origin } = this;
    const plain = sfb1Open(this.key, { ws, origin: this.tag, logicalPath: "head/" + gen }, await this.client.getObject(key, 256 << 20));
    const wire = JSON.parse(plain.toString("utf8"));
    const head = asHead(wire);
    if (!head || head.v !== 1 || head.workspace !== ws || head.origin !== origin || head.gen !== gen) throw new Error("Invalid S3 copy head");
    const legacy = key === this.base + "head/" + gen + ".enc";
    if (legacy && Object.hasOwn(wire, "s3Logs")) throw new Error("Unexpected v1 S3 copy logs");
    const logs = legacy ? new Map<string, string>() : readLogs(this.cat, head.batches, wire.s3Logs);
    delete wire.s3Logs;
    const chunks = new Set(Object.keys(head.transcriptFiles ?? {}));
    const manifests = new Set<string>();
    if (head.transcriptManifest !== undefined) {
      const resolved = await loadTranscriptManifest(head.transcriptManifest, async (hash, max) => {
        manifests.add(hash);
        return readStreamBounded(await this.stream(this.oldFile(hash), "files/" + hash), max);
      });
      for (const hash in resolved.files) chunks.add(hash);
    }
    return { head, key, legacy, logs, chunks, manifests, digest: createHash("sha256").update(plain).digest("hex") };
  }

  async all(verified?: LiveHead): Promise<Map<string, LiveHead>> {
    const result = new Map<string, LiveHead>();
    for (const [gen, key] of await this.generations()) {
      result.set(gen, verified?.key === key && verified.head.gen === gen ? verified : await this.head(gen, key));
    }
    liveObjectsOf(result.values());
    return result;
  }

  async stream(key: string, logicalPath: string) {
    return sfb1OpenStream(this.key, { ws: this.ws, origin: this.origin, logicalPath }, await this.client.getObjectStream(key));
  }

  async stored(hash: string): Promise<AsyncIterable<Buffer>> {
    const key = await this.cat.get("c:" + hash);
    if (!key || !(await this.cat.get("f:" + hash))) throw new Error("Missing S3 copy reference");
    if (key === "b:s:" + hash) return single(await this.cat.readSmall(key));
    return this.stream(liveKey(this.cat, "cas", key), "cas/" + hash);
  }

  async read(h: LiveHead, gen: string | null, name: string): Promise<AsyncIterable<Buffer>> {
    if (gen !== null) {
      if (gen !== h.head.gen || !BATCH.test(name)) throw new Error("Invalid S3 copy batch");
      const id = gen + "/" + name;
      const path = "log/" + id;
      const key = h.legacy ? this.base + path + ".enc" : h.logs.get(name);
      if (!key) throw new Error("Missing S3 copy batch");
      return this.stream(key, path);
    }
    if (!HASH.test(name)) throw new Error("Invalid S3 copy hash");
    const meta = h.head.fileMeta?.[name];
    if (meta) {
      const stored = h.legacy ? await this.stream(this.oldCas(meta.storedSha256), "cas/" + meta.storedSha256) : await this.stored(meta.storedSha256);
      return decodeLiveFile(stored, meta);
    }
    if (!h.legacy && !h.chunks.has(name)) throw new S3HttpError(404, "Missing S3 attachment");
    if (!h.manifests.has(name) && h.chunks.has(name)) {
      if (!h.legacy) return this.stored(name);
      // Released v1 stations stored transcript chunks under files/. Only
      // a missing object can select the alternate legacy location.
      try {
        return await this.stream(this.oldFile(name), "files/" + name);
      } catch (e) {
        if (!(e instanceof S3HttpError && e.status === 404)) throw e;
        return this.stream(this.oldCas(name), "cas/" + name);
      }
    }
    return this.stream(this.oldFile(name), "files/" + name);
  }
}

export function collectLiveRefs(view: LiveView, heads: Iterable<LiveHead>) {
  const legacy = new Set<string>();
  const stored = new Set<string>();
  for (const h of heads) {
    for (const hash of h.manifests) legacy.add(view.oldFile(hash));
    for (const hash in h.head.files) {
      const meta = h.head.fileMeta?.[hash];
      if (!meta) {
        if (h.legacy) legacy.add(view.oldFile(hash));
      }
      else if (h.legacy) legacy.add(view.oldCas(meta.storedSha256));
      else stored.add(meta.storedSha256);
    }
    for (const hash of h.chunks) {
      if (h.legacy) {
        legacy.add(view.oldCas(hash));
        legacy.add(view.oldFile(hash));
      } else if (!h.head.fileMeta?.[hash]) stored.add(hash);
    }
    if (h.legacy) {
      legacy.add(h.key);
      for (const batch of h.head.batches) legacy.add(view.base + "log/" + h.head.gen + "/" + batch + ".enc");
    }
  }
  return { legacy, stored };
}

export async function liveRoots(client: S3Client, ws: string, origin: string, cat: Catalog,
    visit?: (head: LiveHead) => void): Promise<Set<string>> {
  const view = new LiveView(client, ws, origin, cat);
  const heads = await view.all();
  const { legacy, stored } = collectLiveRefs(view, heads.values());
  for (const hash of stored) {
    if (!await cat.get("f:" + hash) || !await cat.get("c:" + hash)) throw new Error("Incomplete S3 copy index");
  }
  if (visit) for (const h of heads.values()) if (!h.legacy) visit(h);
  return legacy;
}
