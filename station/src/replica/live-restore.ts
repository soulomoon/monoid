// The origin hint only finds a catalog. The catalog decides which heads a new station can restore.
import type { Store } from "../store/store.ts";
import { catalogRead, deleteTargetScope } from "./catalog-access.ts";
import { Catalog } from "./catalog.ts";
import { parseEncryptionKey, sfb1Open } from "./crypto.ts";
import { GEN, STATION, WORKSPACE, asHead, genMade, type Head } from "./format.ts";
import { stageLiveFilter } from "./live-filter.ts";
import { LiveView, liveKey, liveObjectsOf, type LiveHead } from "./live-roots.ts";
import type { S3Place } from "./s3.ts";

async function open(place: S3Place, ws: string, origin: string, store?: Store) {
  return Catalog.open(place.client, ws, origin, null, store && catalogRead(store, place.target, ws, origin, true));
}

export async function liveGenerations(place: S3Place, ws: string, origin: string, store: Store) {
  const cat = await open(place, ws, origin, store);
  const gens = await new LiveView(place.client, ws, origin, cat).generations();
  cat.read?.check();
  return [...gens.keys()];
}

export async function liveOrigins(place: S3Place, ws: string, store?: Store): Promise<{ origin: string; heads: Head[] }[]> {
  if (!WORKSPACE.test(ws)) return [];
  const { client, target } = place;
  const key = parseEncryptionKey(target.encryptionKey);
  const base = (target.prefix ? target.prefix + "/" : "") + place.wsTag(ws) + "/";
  const origins = new Map<string, string>();
  const keys = await client.listPrefix(base);
  for (const physical of keys) {
    const [tag, objectKind, name, ...extra] = physical.slice(base.length).split("/");
    if (!tag || !/^[0-9a-f]{32}$/.test(tag) || extra.length || origins.has(tag)) continue;
    try {
      let origin: string | undefined;
      if (objectKind === "origin.enc" && !name) {
        const enc = await client.getObject(physical, 1024);
        origin = sfb1Open(key, { ws, origin: tag, logicalPath: "origin" }, enc).toString("utf8");
      } else if (objectKind === "head" && name?.endsWith(".enc") && GEN.test(name.slice(0, -4))) {
        const enc = await client.getObject(physical, 256 << 20);
        const bytes = sfb1Open(key, { ws, origin: tag, logicalPath: "head/" + name.slice(0, -4) }, enc);
        origin = asHead(JSON.parse(bytes.toString("utf8")))?.origin;
      }
      if (origin && STATION.test(origin) && place.originTag(origin) === tag) origins.set(tag, origin);
    } catch {
      // Try the next hint. Never return a head from discovery alone.
    }
  }
  const result: { origin: string; heads: Head[] }[] = [];
  const checks: Array<() => void> = [];
  for (const origin of origins.values()) {
    const view = new LiveView(client, ws, origin, await open(place, ws, origin, store));
    const available: LiveHead[] = [];
    for (const [gen, key] of await view.generations()) {
      try {
        available.push(await view.head(gen, key));
      } catch { /* Other generations can still restore. */ }
    }
    liveObjectsOf(available);
    const heads = available.map(h => h.head).filter(h => h.batches.length);
    if (view.cat.read) checks.push(view.cat.read.check);
    if (heads.length) result.push({ origin, heads: heads.sort((a, b) => genMade(a.gen) - genMade(b.gen)) });
  }
  for (const check of checks) check();
  return result;
}

export async function liveRestore(place: S3Place, ws: string, origin: string, gen: string, store?: Store) {
  if (!GEN.test(gen)) throw new Error("Invalid S3 copy generation");
  const { client } = place;
  const view = new LiveView(client, ws, origin, await open(place, ws, origin, store));
  const id = "h:" + gen;
  const selected = await view.cat.get(id);
  if (selected === "-") throw new Error("The S3 copy has retired");
  const key = selected === null ? view.base + "head/" + gen + ".enc" : liveKey(view.cat, "head", selected);
  const published = await view.cat.get("g:" + gen);
  if (published && !view.cat.ledger) throw new Error("Missing S3 deletion ledger");
  const h = await view.head(gen, key);
  view.cat.read?.check();
  return {
    source: (owner: string) => h.head.partial || !h.digest ? undefined : {
      origin, owner, workspace: ws, target: client.target.id, scope: deleteTargetScope(client.target),
      gen, key, digest: h.digest,
    },
    filter: (dir: string) => stageLiveFilter(view.cat, dir),
    changed: async () => (await open(place, ws, origin, store)).revisionHash !== view.cat.revisionHash,
    held: { gens: [{ gen, head: h.head, batches: h.head.batches }], files: [...h.chunks] },
    stream: (g: string | null, name: string) => view.read(h, g, name),
    check: async () => {
      const fresh = await open(place, ws, origin, store);
      if (view.cat.revisionHash !== fresh.revisionHash || await fresh.get(id) !== selected) throw new Error("The S3 copy changed. Restore it again.");
      if (h.legacy && (await view.head(gen, key)).digest !== h.digest) throw new Error("The S3 copy changed. Restore it again.");
      fresh.read?.check();
      view.cat.read?.check();
    },
  };
}
