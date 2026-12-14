// A manifest names logical items. A copy of a live frame changes only the b: mapping.
// c: is common to live and archive attachments. The packer's hash covers the stored bytes.
import { attachmentLoad } from "./attachment.ts";
import { type BundleEntry, type BundleDirectory, type BundleItem, openBundle, packBundles, readBundleFrame } from "./bundle.ts";
import type { Catalog } from "./catalog.ts";
import { verifiedTail } from "./object-proof.ts";
import type { Manifest } from "./cloud-archive.ts";
import { type FileMeta, HASH } from "./format.ts";
import { wall } from "../ops/fibers.ts";

const COMPACT_AFTER = 20 * 3600_000;
const logical = (hash: string, stored: boolean) => (stored ? "b:s:" : "b:r:") + hash;
type Pack = { path: string; dir: BundleDirectory; range: (offset: number, length: number) => Promise<Buffer> };

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid archive item");
}

export function archiveRefs(m: Manifest) {
  const refs = [m.chatBlob.key];
  for (const file of m.transcripts) for (const chunk of file.chunks) refs.push(chunk.key);
  for (const file of m.attachments) refs.push(file.key);
  return refs;
}

export function archiveManifest(cat: Catalog, name: string, text: string): Manifest {
  const m: Manifest = JSON.parse(text);
  check(m.v === 1 && m.ws === cat.ws && m.origin === cat.origin && "a:" + m.archiveId === name &&
    m.transcriptsComplete === true && Array.isArray(m.members) && m.members.includes(m.conversationKey) &&
    Array.isArray(m.transcripts) && Array.isArray(m.attachments) && HASH.test(m.chatBlob.sha256));
  for (const ref of archiveRefs(m)) check(cat.isArchivePath(ref) || /^(?:b:r:[0-9a-f]{64}|c:[0-9a-f]{64}|q:[0-9a-f]{32})$/.test(ref));
  return m;
}

export class CatalogBundles {
  readonly #cat: Catalog;
  readonly #pending = new Map<string, BundleItem>();
  readonly #opened = new Map<string, Pack>();
  #attachmentBudget: number;
  #frame: { name: string; bytes: Buffer } | null = null;

  constructor(cat: Catalog, attachmentBudget = 8 << 20) {
    this.#cat = cat;
    this.#attachmentBudget = attachmentBudget;
  }

  get #ctx() { return { ws: this.#cat.ws, origin: this.#cat.origin, logicalPath: "bundles/v1" }; }

  async stage(item: BundleItem) {
    const id = logical(item.hash, item.stored);
    if (!this.#pending.has(id) && !await this.#cat.get(id)) this.#pending.set(id, item);
    return id;
  }

  async stageSmall(hash: string, rawSize: number, session: string, load: () => Promise<Buffer>, tier: string, expiry: string) {
    if (await this.#cat.get("c:" + hash)) return;
    const id = await this.stage({ hash, rawSize, session, load, tier, expiry, stored: true });
    await this.#cat.set("c:" + hash, id);
  }

  attachmentLoader(path: string, meta: FileMeta, packed: Buffer | undefined, check?: () => void) {
    let kept: Buffer | undefined;
    if (meta.codec !== "raw" && packed && packed.length <= this.#attachmentBudget) {
      // A reader result can be a slice of a larger buffer.
      kept = Buffer.allocUnsafeSlow(packed.length);
      packed.copy(kept);
      this.#attachmentBudget -= kept.buffer.byteLength;
    }
    return attachmentLoad(path, meta, kept, check);
  }

  async forget(hash: string) {
    const id = logical(hash, true);
    check(await this.#cat.get("c:" + hash) === id);
    await this.#cat.set("c:" + hash, null);
    await this.forgetItem(id);
  }

  // Only a confirmed missing pack permits a repair. Keep the old mapping
  // pinned until every other member has also been repaired or removed.
  async forgetItem(id: string) {
    const locator = await this.#cat.get(id);
    await this.#cat.set(id, null);
    this.#pending.delete(id);
    if (!locator) return;
    for await (const [, other] of this.#cat.scan("b:")) if (other === locator) return;
    const [physical, toc] = locator.split(" ");
    check(HASH.test(physical) && HASH.test(toc));
    await this.#cat.set("d:" + toc, null);
    await this.#cat.retire(this.#cat.base + "/objects/bundle/" + physical + ".enc");
  }

  async #open(locator: string, eviction = false) {
    const cached = this.#opened.get(locator);
    if (!eviction && cached) return cached;
    const [physical, id, bytes, toc, ...extra] = locator.split(" ");
    check(!extra.length && HASH.test(physical) && HASH.test(id));
    const path = this.#cat.base + "/objects/bundle/" + physical + ".enc";
    const size = Number(bytes);
    let etag: string | undefined;
    const range = async (offset: number, length: number) => {
      if (eviction) return verifiedTail(this.#cat, path, size, offset, length);
      const r = await this.#cat.client.getRange(path, offset, length, etag);
      check(r.total === size && (!etag || etag === r.etag));
      etag = r.etag ?? undefined;
      return r.body;
    };
    const dir = await openBundle(this.#cat.key, this.#ctx, { id, size, tocBytes: Number(toc) }, range);
    const pack = { path, dir, range };
    if (eviction) return pack;
    if (this.#opened.size >= 4) this.#opened.delete(this.#opened.keys().next().value!);
    this.#opened.set(locator, pack);
    return pack;
  }

  async #lookup(id: string) {
    const locator = await this.#cat.get(id);
    check(locator);
    const pack = await this.#open(locator);
    const e = pack.dir.entries.find((e) => logical(e.hash, e.stored) === id);
    check(e);
    return { pack, e };
  }

  async read(id: string) {
    const { pack, e } = await this.#lookup(id);
    return this.#readEntry(pack, e);
  }

  async #readEntry(pack: Pack, e: BundleEntry) {
    const name = pack.path + ":" + e.frame;
    if (e.stored) {
      const frame = await readBundleFrame(this.#cat.key, this.#ctx, pack.dir, pack.range, e.frame);
      return Buffer.from(frame.subarray(e.offset, e.offset + e.length));
    }
    if (this.#frame?.name !== name) {
      this.#frame = { name, bytes: await readBundleFrame(this.#cat.key, this.#ctx, pack.dir, pack.range, e.frame) };
    }
    return Buffer.from(this.#frame.bytes.subarray(e.offset, e.offset + e.length));
  }

  async verify(ids: string[], eviction = false) {
    const groups = new Map<string, Set<string>>();
    for (const id of ids) {
      const ref = await this.#cat.get(id);
      check(ref);
      if (!groups.has(ref)) groups.set(ref, new Set());
      groups.get(ref)!.add(id);
    }
    for (const [locator, wanted] of groups) {
      for (const e of (await this.#open(locator, eviction)).dir.entries) wanted.delete(logical(e.hash, e.stored));
      check(!wanted.size);
    }
  }

  async #pack(items: BundleItem[]) {
    const cat = this.#cat;
    await packBundles(cat.key, this.#ctx, items, async (b) => {
      const path = cat.allocate("bundle");
      await cat.uploaded(path, await cat.client.putTracked(path, b.bytes));
      const locator = [path.slice(-68, -4), b.id, b.size, b.tocBytes].join(" ");
      for (const e of b.entries) await cat.set(logical(e.hash, e.stored), locator);
    });
  }

  // Detach dead items first. A separate CAS copies survivors so a slow rewrite
  // never delays the deletion log or exposes items while the copy retries.
  async #mark(locator: string, at: number) {
    const { path, dir } = await this.#open(locator);
    const live = await this.#cat.bundleMatches(dir.entries.map(e => logical(e.hash, e.stored)), locator);
    // Sum in directory order. A different order can change the half-full test.
    let total = 0;
    let dead = 0;
    let count = 0;
    for (const [i, e] of dir.entries.entries()) {
      const f = dir.frames[e.frame];
      const cost = f.size * (f.plain ? e.length / f.plain : 1 / f.entries.length);
      total += cost;
      if (live[i]) count++;
      else dead += cost;
    }
    const name = "d:" + dir.id;
    if (!count) {
      await this.#cat.retire(path);
      await this.#cat.set(name, null);
    } else {
      const old = await this.#cat.get(name);
      const first = old ? Math.min(Number(old.split(" ")[0]), at) : at;
      await this.#cat.set(name, [first, dead * 2 >= total ? 1 : 0, locator].join(" "));
    }
  }

  async due(now: number, force: boolean) {
    for await (const [, value] of this.#cat.scan("d:")) {
      const [time, half] = value.split(" ");
      if (force || half === "1" || now - Number(time) >= COMPACT_AFTER) return true;
    }
    return false;
  }

  async compact(now: number, force: boolean) {
    const cat = this.#cat;
    for (const [name, entry] of await cat.entries("d:")) {
      const [time, half, ...tail] = entry.split(" ");
      if (!force && half !== "1" && now - Number(time) < COMPACT_AFTER) continue;
      const locator = tail.join(" ");
      const pack = await this.#open(locator);
      const { path, dir } = pack;
      check("d:" + dir.id === name);
      const live = await cat.bundleMatches(dir.entries.map(e => logical(e.hash, e.stored)), locator);
      const items: BundleItem[] = [];
      for (const [i, e] of dir.entries.entries()) {
        if (!live[i]) continue;
        items.push({ hash: e.hash, stored: e.stored, rawSize: e.stored ? 0 : e.length,
          tier: dir.tier, expiry: dir.expiry, session: "", load: () => this.#readEntry(pack, e) });
      }
      await this.#pack(items);
      await cat.retire(path);
      await cat.set(name, null);
    }
  }

  async flush(released: Set<string>, at = wall.now()) {
    const cat = this.#cat;
    if (released.size) {
      // The same pass marks every candidate, independent of the number of deleted chats.
      for await (const [k, v] of cat.scan("a:")) {
        for (const ref of archiveRefs(archiveManifest(cat, k, v))) released.delete(ref);
      }
      const packs = new Set<string>();
      for (const ref of released) {
        if (ref.startsWith("c:") && await cat.get("f:" + ref.slice(2)) !== null) continue;
        let id = ref;
        if (this.#pending.delete(id)) continue;
        let value = await cat.get(id);
        if (value === null) continue;
        await cat.set(id, null);
        if (/^b:s:[0-9a-f]{64}$/.test(value)) {
          check(logical(ref.slice(2), true) === value);
          id = value;
          if (this.#pending.delete(id)) continue;
          value = await cat.get(id);
          check(value);
          await cat.set(id, null);
        }
        if (id.startsWith("b:")) packs.add(value);
        else await cat.retire(value);
      }
      for (const locator of packs) await this.#mark(locator, at);
    }
    await this.#pack([...this.#pending.values()]);
    this.#pending.clear();
  }
}
