// One immutable directory per fence revision. A page splits by SHA-256 prefix only when full.
// A failed CAS discards all allocations. No later writer may adopt an unpublished key.
import { createHash, randomBytes } from "node:crypto";
import { parseEncryptionKey, sfb1Open, sfb1Seal, type Sfb1Context } from "./crypto.ts";
import { validBundleTail } from "./bundle.ts";
import { BATCH, GEN, HASH } from "./format.ts";
import { S3HttpError, type S3Client, type S3Write } from "./s3.ts";
import { S3Fence, type FenceState, type S3Tombstone } from "./s3-fence.ts";
import type { CatalogAccess, CatalogRead } from "./catalog-access.ts";
import { catalogLeafFits, packCatalogPage, unpackCatalogPage } from "./catalog-page.ts";
import { liveRoots } from "./live-roots.ts";
import { decodeProof, encodeProof } from "./object-proof.ts";
import { CatalogBundles } from "./catalog-bundles.ts";

const digest = (s: Buffer | string) => createHash("sha256").update(s).digest("hex");
const MAX_PAGE = 72 << 20;
const PAGE = 512 << 10;
const DAY = 86_400_000;
const hex = (s: string) => HASH.test(s);
type Rows = Map<string, string>;

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid backup catalog");
}

function encode(magic: string, rows: Rows): Buffer {
  return Buffer.from([magic, ...Array.from(rows, (row) => JSON.stringify(row))].join("\n"));
}

function decode(magic: string, data: Buffer): Rows {
  const [first, ...lines] = new TextDecoder("utf8", { fatal: true }).decode(data).split("\n");
  check(first === magic);
  const rows: Rows = new Map();
  for (const line of lines) {
    const row = JSON.parse(line);
    check(Array.isArray(row) && row.length === 2 && row.every((x) => typeof x === "string") && !rows.has(row[0]));
    rows.set(row[0], row[1]);
  }
  return rows;
}

// Keep small catalogs together. Split by family once, then by hash.
// Manifests and tags share eight hash digits before they can split.
function family(k: string) {
  return k.startsWith("a:") || k.startsWith("m:") ? "A" : "B";
}

function route(k: string) {
  const group = family(k);
  // Keep a stored chunk, its live reference and its bundle entry together until a deeper split.
  const stored = /^(?:f:|b:s:)([0-9a-f]{64})$/.exec(k);
  if (stored) return group + digest("c:" + stored[1]).slice(0, 8) + digest(k).slice(8);
  if (group !== "A") return group + digest(k);
  const hash = digest("a:" + k.slice(2));
  return "A" + hash.slice(0, 8) + (k[0] === "a" ? "0" : "1") + hash.slice(8);
}

// An idle check only needs the pending compactions and live generations.
const rootKey = (k: string) => k === "v:pending" || k.startsWith("d:") || k.startsWith("h:") || k.startsWith("g:");

export class Catalog {
  readonly base: string;
  readonly client: S3Client;
  readonly key: Buffer;
  readonly fence: S3Fence;
  readonly ws: string;
  readonly origin: string;
  readonly owner: string;
  readonly present: boolean;
  readonly replayed: boolean;
  readonly bundles: CatalogBundles;
  readonly read?: CatalogRead;
  readonly #access: CatalogAccess | null;
  readonly #state: FenceState | null;
  readonly #rootRows: Rows = new Map();
  #rootDirty = false;
  readonly #pages = new Map<string, string>();
  readonly #loaded = new Map<string, Rows>();
  readonly #dirty = new Set<string>();
  readonly #previous = new Set<string>();
  readonly #retired = new Set<string>();
  readonly #released = new Set<string>();
  readonly #allocated = new Set<string>();
  #unpublished: Set<string> | undefined;
  #closed = false;
  #committedHash: string | null = null;
  get committedHash() { return this.#committedHash; }

  private constructor(client: S3Client, ws: string, origin: string, fence: S3Fence,
      access: CatalogAccess | null, state: FenceState | null, replayed: boolean, read?: CatalogRead) {
    this.read = read;
    this.base = fence.base;
    this.client = client;
    this.key = parseEncryptionKey(client.target.encryptionKey);
    this.fence = fence;
    this.ws = ws;
    this.origin = origin;
    this.#access = access;
    this.#state = state;
    this.owner = state?.pin.owner ?? "";
    this.present = !!state;
    this.replayed = replayed;
    this.bundles = new CatalogBundles(this);
  }

  static async open(client: S3Client, ws: string, origin: string, access: CatalogAccess | null, read?: CatalogRead): Promise<Catalog> {
    const fence = new S3Fence(client, ws, origin);
    check(!access || !read);
    const pin = access?.pin ?? read?.pin ?? null;
    let state: FenceState | null;
    if (access) {
      const batch = access.replay(client.target, ws, origin);
      state = await fence.read(pin, batch.observe);
      access.check();
      if (state && state.pin.owner !== access.owner && (!access.formerly || state.pin.owner !== origin)) {
        throw new Error("Backup owner changed");
      }
      // Only a complete chain to the local pin can authorize a deletion.
      batch.submit();
    } else {
      state = await fence.read(pin, read?.observer(client, ws, origin) ?? (async () => {})).catch(error => {
        // A missing fence or ledger is not a retired bundle. Do not retry as v1.
        if (read && error instanceof S3HttpError && error.status === 404) throw new Error("Missing backup fence or deletion log");
        throw error;
      });
    }
    const replayed = !!state && state.pin.hash !== pin?.hash;
    if (access) {
      if (!state || state.pin.owner !== access.owner) {
        // Only an explicit restore can supply formerly. A listing grants no ownership.
        state = access.owner !== origin && access.formerly
          ? await fence.claimFormerly(state, access.owner, origin)
          : await fence.claim(access.owner);
      }
      if (state.pin.hash !== pin?.hash) await access.save(state.pin, true);
    }
    const cat = new Catalog(client, ws, origin, fence, access, state, replayed, read);
    if (state?.root) {
      for (const [k, v] of await cat.#load("C1", state.root)) {
        if (k.startsWith("-")) {
          check(v === "" && cat.#valid(k.slice(1)));
          cat.#previous.add(k.slice(1));
        } else if (rootKey(k)) {
          cat.#checkRootRow(k, v);
          cat.#rootRows.set(k, v);
        } else {
          check((!k || /^(?:B[0-9a-f]{0,64}|A[0-9a-f]{0,8}|A[0-9a-f]{8}[01][0-9a-f]{0,56})$/.test(k)) && hex(v));
          cat.#pages.set(k, v);
        }
      }
      for (const k of cat.#pages.keys()) {
        for (let i = 0; i < k.length; i++) check(!cat.#pages.has(k.slice(0, i)));
      }
    }
    if (state) access?.syncUpkeep?.(state.pin, cat.#pending());
    read?.check();
    return cat;
  }

  #ctx(magic: string): Sfb1Context {
    return { ws: this.ws, origin: this.origin, logicalPath: "catalog/" + magic };
  }

  #path(hash: string) { return this.base + "/idx/" + hash + ".enc"; }

  async #load(magic: string, hash: string): Promise<Rows> {
    const bytes = await this.client.getObject(this.#path(hash), MAX_PAGE + 1024);
    check(digest(bytes) === hash);
    const wire = sfb1Open(this.key, this.#ctx(magic), bytes);
    return decode(magic, await unpackCatalogPage(magic, wire, MAX_PAGE, PAGE));
  }

  async #write(magic: string, data: Buffer) {
    // A leaf already passed the split test with these exact bytes.
    const wire = magic === "P1" ? data : await packCatalogPage(data, MAX_PAGE);
    const bytes = sfb1Seal(this.key, this.#ctx(magic), wire);
    const id = digest(bytes);
    const path = this.#path(id);
    this.#unpublished?.add(path);
    await this.client.putObject(path, bytes);
    return id;
  }

  #checkRootRow(k: string, v: string | null) {
    if (k === "v:pending") { check(v === null || v === "1"); return; }
    const id = k.slice(2);
    if (!k.startsWith("d:")) {
      check(GEN.test(id));
      if (v !== null) check(k.startsWith("g:") ? hex(v) :
        v === "-" || (v.startsWith(this.base + "/objects/head/") && this.#valid(v, "new")));
      return;
    }
    check(hex(id));
    if (v === null) return;
    const fields = v.split(" ");
    const [time, half, physical, toc, bytes, size] = fields;
    check(fields.length === 6 && /^(0|[1-9][0-9]*)$/.test(time) && Number.isSafeInteger(Number(time)) &&
      (half === "0" || half === "1") && hex(physical) && toc === id &&
      /^[1-9][0-9]*$/.test(bytes) && Number(bytes) < (1 << 24) &&
      /^[1-9][0-9]*$/.test(size) && validBundleTail(Number(bytes), Number(size)));
  }

  #bucket(k: string): string {
    if (!this.#pages.size || this.#pages.has("")) return "";
    const hash = route(k);
    for (let i = 1; i <= hash.length; i++) {
      const p = hash.slice(0, i);
      if (this.#pages.has(p)) return p;
      if (![...this.#pages.keys()].some((s) => s.startsWith(p))) return p;
    }
    throw new Error("Invalid backup shard");
  }

  readonly #loading = new Map<string, Promise<Rows>>();
  async #page(prefix: string): Promise<Rows> {
    const held = this.#loading.get(prefix);
    if (held) return held;
    const request = this.#loadPage(prefix);
    this.#loading.set(prefix, request);
    try { return await request; } finally { this.#loading.delete(prefix); }
  }

  async #loadPage(prefix: string): Promise<Rows> {
    let page = this.#loaded.get(prefix);
    if (page) return page;
    const id = this.#pages.get(prefix);
    page = id ? await this.#load("P1", id) : new Map();
    for (const [key, value] of page) {
      check(!rootKey(key) && route(key).startsWith(prefix));
      if (key.startsWith("w:")) check(this.sharedLegacy(key.slice(2)) && value === "1");
    }
    if (this.#loaded.size >= 8) {
      for (const p of this.#loaded.keys()) {
        if (!this.#dirty.has(p)) { this.#loaded.delete(p); break; }
      }
    }
    this.#loaded.set(prefix, page);
    return page;
  }

  async get(k: string) {
    const rows = rootKey(k) ? this.#rootRows : await this.#page(this.#bucket(k));
    return rows.get(k) ?? null;
  }

  // A working set can span more leaves than the page cache holds.
  *byPage(prefix: string, hashes: Iterable<string>) {
    const groups = new Map<string, string[]>();
    for (const hash of hashes) {
      const page = this.#bucket(prefix + hash);
      if (!groups.has(page)) groups.set(page, []);
      groups.get(page)!.push(hash);
    }
    for (const group of groups.values()) yield* group;
  }

  // One verified directory has at most 4096 entries. Route each key once and
  // read each leaf once, even if the bundle spans more leaves than the cache.
  async bundleMatches(keys: string[], locator: string) {
    const groups = new Map<string, number[]>();
    for (const [i, key] of keys.entries()) {
      const prefix = this.#bucket(key);
      if (!groups.has(prefix)) groups.set(prefix, []);
      groups.get(prefix)!.push(i);
    }
    const live = new Uint8Array(keys.length);
    for (const prefix of [...groups.keys()].sort()) {
      const rows = await this.#page(prefix);
      for (const i of groups.get(prefix)!) live[i] = Number(rows.get(keys[i]) === locator);
    }
    return live;
  }

  #pending() {
    const legacy = this.#rootRows.has("v:pending");
    for (const k of this.#rootRows.keys()) if (k.startsWith("d:")) return { legacy, compaction: true };
    return { legacy, compaction: false };
  }

  get archivePagesHash(): string {
    return digest(JSON.stringify([...this.#pages].filter(([p]) => !p || p.startsWith("A")).sort()));
  }

  async *scan(prefix: string, after?: string): AsyncGenerator<[string, string]> {
    if (prefix.length < 2 || rootKey(prefix)) {
      for (const row of this.#rootRows) if (row[0].startsWith(prefix)) yield row;
      if (rootKey(prefix)) return;
    }
    const pages = new Set([...this.#pages.keys(), ...this.#dirty]);
    const start = after ? this.#bucket(after) : "";
    for (const p of after === undefined ? pages : [...pages].sort()) {
      if (p < start) continue;
      if (p && prefix.length >= 2 && p[0] !== family(prefix)) continue;
      const rows = await this.#page(p);
      if (after === undefined) {
        for (const row of rows) if (row[0].startsWith(prefix)) yield row;
      } else {
        for (const key of [...rows.keys()].sort()) {
          if (key.startsWith(prefix) && (p !== start || key > after)) yield [key, rows.get(key)!];
        }
      }
    }
  }

  async entries(prefix: string): Promise<[string, string][]> {
    const out: [string, string][] = [];
    for await (const row of this.scan(prefix)) out.push(row);
    return out;
  }

  async set(k: string, value: string | null) {
    check(!this.#closed && this.#access);
    const root = rootKey(k);
    if (root) this.#checkRootRow(k, value);
    if (k.startsWith("w:")) check(this.sharedLegacy(k.slice(2)) && (value === null || value === "1"));
    const p = root ? "" : this.#bucket(k);
    const rows = root ? this.#rootRows : await this.#page(p);
    if ((rows.get(k) ?? null) === value) return;
    if (value === null) rows.delete(k);
    else rows.set(k, value);
    if (root) { this.#rootDirty = true; return; }
    this.#loaded.set(p, rows);
    this.#dirty.add(p);
  }

  allocate(kind: string): string {
    check(this.#access && !this.#closed && /^(head|log|cas|bundle|chat)$/.test(kind));
    const path = this.base + "/objects/" + kind + "/" + randomBytes(32).toString("hex") + ".enc";
    this.#allocated.add(path);
    this.#unpublished?.add(path);
    return path;
  }

  async uploaded(path: string, write: S3Write) {
    check(this.#allocated.has(path));
    await this.set("p:" + path, encodeProof(write));
    this.#allocated.delete(path);
  }

  sharedLegacy(key: string) {
    return this.isArchivePath(key) && !key.startsWith(this.base + "/conv/");
  }

  async *visibleLegacy(ids: Iterable<string>) {
    for (const id of this.byPage("x:", ids)) {
      const hidden = await this.get("x:" + id);
      if (hidden === null) yield id;
      else check(hex(hidden));
    }
  }

  isArchivePath(key: string) {
    if (!key.startsWith(this.base + "/")) return false;
    return /^(?:conv\/[0-9a-f]{32}\/(?:manifest\.json|chat\.jsonl\.zst)|(?:blobs|chunks)\/[0-9a-f]{64})\.enc$/.test(key.slice(this.base.length + 1));
  }

  #valid(key: string, mode: "any" | "new" | "legacy" = "any") {
    if (mode !== "new" && this.isArchivePath(key)) return true;
    if (mode !== "legacy" && key.startsWith(this.base + "/")) {
      return /^(objects\/(head|log|cas|bundle|chat)|idx)\/[0-9a-f]{64}\.enc$/.test(key.slice(this.base.length + 1));
    }
    const prefix = this.client.target.prefix;
    const old = (prefix ? prefix + "/" : "") + this.base.slice((prefix ? prefix.length + 1 : 0) + 8) + "/";
    if (mode === "new" || !key.startsWith(old) || !key.endsWith(".enc")) return false;
    const parts = key.slice(old.length, -4).split("/");
    return (parts.length === 2 && (parts[0] === "head" && GEN.test(parts[1]) || parts[0] === "files" && hex(parts[1]))) ||
      (parts.length === 3 && parts[0] === "log" && GEN.test(parts[1]) && BATCH.test(parts[2]));
  }

  // The catalog owns each head. The head owns its logs.
  #liveObject(key: string) {
    return key.startsWith(this.base + "/objects/head/") || key.startsWith(this.base + "/objects/log/");
  }

  async retire(key: string) {
    check(this.#valid(key, "new") && key.startsWith(this.base + "/objects/"));
    this.#allocated.delete(key);
    if (!this.#liveObject(key)) await this.set("p:" + key, null);
    this.#retired.add(key);
  }

  async retireLegacy(key: string) {
    check(this.#valid(key, "legacy"));
    this.#retired.add(key);
  }

  async releaseCas(hash: string) {
    check(hex(hash));
    this.#released.add("c:" + hash);
  }

  async release(id: string) { this.#released.add(id); }

  stageSmall(hash: string, rawSize: number, session: string, load: () => Promise<Buffer>, tier = "T1", expiry = "") {
    return this.bundles.stageSmall(hash, rawSize, session, load, tier, expiry);
  }

  readSmall(id: string) { return this.bundles.read(id); }
  verifySmall(ids: string[]) { return this.bundles.verify(ids); }
  forgetSmall(hash: string) { return this.bundles.forget(hash); }

  async #split(p: string, rows: Rows, oversized = false) {
    // The transaction is closed. Release each dirty map as we publish its children.
    this.#loaded.delete(p);
    if (!rows.size) return;
    if (!oversized && catalogLeafFits(rows, MAX_PAGE)) {
      const wire = await packCatalogPage(encode("P1", rows), MAX_PAGE);
      if (wire.length <= PAGE || rows.size === 1) {
        this.#pages.set(p, await this.#write("P1", wire));
        return;
      }
    }
    check(rows.size > 1 && p.length < (p.startsWith("A") ? 66 : 65));
    const buckets = new Map<string, Rows>();
    for (const [k, v] of rows) {
      const child = p ? route(k).slice(0, p.length + 1) : family(k);
      if (!buckets.has(child)) buckets.set(child, new Map());
      buckets.get(child)!.set(k, v);
    }
    rows.clear();
    const unchanged = buckets.size === 1;
    for (const [child, page] of buckets) {
      buckets.delete(child);
      await this.#split(child, page, unchanged);
    }
  }

  // A list can overlap any upload. Mark once, wait a day, then exclude the current
  // root again. Only the CAS that excludes that upload can authorize a delete.
  async sweep(now: number) {
    const held = new Set([...this.#pages.values()].map((id) => this.#path(id)));
    if (this.#state?.root) held.add(this.#path(this.#state.root));
    const live = new Set<string>();
    const legacy = await liveRoots(this.client, this.ws, this.origin, this, (h) => {
      live.add(h.key);
      for (const path of h.logs.values()) live.add(path);
    });
    for (const key of live) held.add(key);
    for await (const [id, value] of this.scan("p:")) {
      const path = id.slice(2);
      decodeProof(value);
      check(this.#valid(path, "new") && path.startsWith(this.base + "/objects/") && !this.#liveObject(path));
      held.add(path);
    }
    for (const key of this.#previous) check(!held.has(key));
    for (const key of this.#retired) check(!live.has(key));
    const seen = new Set<string>();
    for (const dir of ["idx", "objects"]) {
      for (const key of await this.client.listPrefix(this.base + "/" + dir + "/")) {
        check(this.#valid(key, "new"));
        live.delete(key);
        if (held.has(key)) continue;
        const mark = "z:" + key;
        const first = await this.get(mark);
        if (first === null) await this.set(mark, String(now));
        else if (now - Number(first) >= DAY) {
          this.#retired.add(key);
          await this.set(mark, null);
        }
        seen.add(mark);
      }
    }
    check(!live.size);
    for (const [mark] of await this.entries("z:")) if (!seen.has(mark)) await this.set(mark, null);
    return legacy;
  }

  async #erase(keys: Set<string>) {
    if (!keys.size) return;
    const { errors, deleted } = await this.client.deleteObjects([...keys]);
    const ack = new Set(deleted);
    check(!errors.length && [...keys].every((k) => ack.has(k)));
  }

  trackUnpublished() {
    this.#unpublished = new Set();
  }

  async discardUnpublished() {
    const keys = this.#unpublished;
    this.#unpublished = undefined;
    if (keys) await this.#erase(keys);
  }

  get revision(): number { return this.#state?.pin.revision ?? 0; }
  get revisionHash(): string | null { return this.#state?.pin.hash ?? null; }
  get ledger(): string | null { return this.#state?.pin.ledger ?? null; }

  get changed() { return this.#rootDirty || !!(this.#dirty.size || this.#released.size || this.#retired.size || this.#allocated.size); }

  async commit(events: S3Tombstone[], now?: number, guard?: () => void | Promise<void>) {
    const access = this.#access;
    const state = this.#state;
    check(access && state && !this.#closed);
    access.check();
    await this.bundles.flush(this.#released, now ?? events[0]?.deletedAt);
    for (const key of this.#allocated) check(this.#liveObject(key));
    this.#closed = true;
    // The previous fence already retired these names. Repeat the deletion after a crash.
    await this.#erase(this.#previous);
    let root = state.root;
    if (this.#rootDirty || this.#dirty.size || this.#retired.size) {
      for (const p of this.#dirty) {
        const old = this.#pages.get(p);
        if (old) this.#retired.add(this.#path(old));
        this.#pages.delete(p);
        await this.#split(p, this.#loaded.get(p)!);
      }
      if (root) this.#retired.add(this.#path(root));
      const rows = new Map(this.#pages);
      for (const [key, value] of this.#rootRows) rows.set(key, value);
      for (const key of this.#retired) rows.set("-" + key, "");
      root = await this.#write("C1", encode("C1", rows));
    }
    if (guard) await guard();
    access.check();
    const pending = this.#pending();
    if (pending.legacy || pending.compaction) access.syncUpkeep?.(state.pin, pending, true);
    // A failed fence request can have published these keys.
    this.#unpublished = undefined;
    const next = await this.fence.commit(state, access.owner, root, events);
    await access.save(next.pin, false, pending);
    await this.#erase(this.#retired);
    this.#committedHash = next.pin.hash;
  }
}
