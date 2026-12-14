// Retire a former Live root only after the successor has published its own complete copy.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { log } from "../ops/log.ts";
import type { Store } from "../store/store.ts";
import type { NormalizedBackupConfig } from "./backup-config.ts";
import { Catalog } from "./catalog.ts";
import { catalogAccess, deleteTargetScope } from "./catalog-access.ts";
import { GEN, HASH, STATION, genMade } from "./format.ts";
import { collectLiveRefs, liveObjectsOf, LiveView } from "./live-roots.ts";
import type { LiveRestoreSource } from "./restore.ts";
import type { S3Client } from "./s3.ts";

export async function retireFormerLive(client: S3Client, store: Store, data: string, ws: string, owner: string,
    formerly: readonly string[], backup: () => NormalizedBackupConfig, source: LiveRestoreSource) {
  const { target } = client;
  const { origin, gen, key, digest } = source;
  if (!STATION.test(origin) || origin === owner || source.owner !== owner || !formerly.includes(origin) ||
      source.workspace !== ws || source.target !== target.id || source.scope !== deleteTargetScope(target) ||
      !GEN.test(gen) || !HASH.test(digest)) return;
  const marker = join(data, "replica", "former-live-retired");
  const done = [source.scope, ws, owner, origin, gen, digest].join("\n");
  try {
    const last = await readFile(marker, "utf8").catch(() => "");
    if (last === done) return;

    const access = catalogAccess(store, target, ws, origin, owner, formerly, backup);
    if (access.pin?.owner !== owner) return;
    // This operation cannot claim an origin. It needs the already installed fence.
    const cat = await Catalog.open(client, ws, origin, { ...access, formerly: false });
    const view = new LiveView(client, ws, origin, cat);
    const heads = await view.all();
    if ([...heads.keys()].some(g => g !== gen && genMade(g) >= genMade(gen))) return;
    const restored = heads.get(gen);
    if (!restored) {
      if (await cat.get("h:" + gen) !== "-") return;
      // Retry physical deletes authorized by a prior commit.
      await cat.commit([]);
    } else {
      if (restored.key !== key || restored.digest !== digest ||
          (!target.includeTranscripts && [...heads.values()].some(h => h.chunks.size))) return;
      const refs = collectLiveRefs(view, heads.values());
      for (const hash of refs.stored) {
        if (!await cat.get("f:" + hash) || !await cat.get("c:" + hash)) throw new Error("Incomplete S3 copy index");
        await cat.set("f:" + hash, null);
        // Catalog flush checks all archive manifests before removing a CAS object.
        await cat.releaseCas(hash);
      }
      for (const [g] of heads) {
        await cat.set("h:" + g, "-");
        await cat.set("g:" + g, null);
      }
      for (const name of liveObjectsOf(heads.values())) await cat.retire(name);
      for (const name of refs.legacy) if (name.startsWith(view.base)) await cat.retireLegacy(name);
      const checkLegacy = [...heads.values()].some(h => h.legacy) ? async () => {
        const current = await Catalog.open(client, ws, origin, null);
        const live = new LiveView(client, ws, origin, current);
        const fresh = await live.generations();
        if (current.revisionHash === cat.revisionHash && fresh.size === heads.size &&
            [...heads].every(([g, h]) => fresh.get(g) === h.key)) {
          for (const [g, h] of heads) {
            if (h.legacy && (await live.head(g, h.key)).digest !== h.digest) throw new Error("The former Live head changed");
          }
          return;
        }
        throw new Error("The former Live catalog changed");
      } : undefined;
      await cat.commit([], undefined, checkLegacy);
    }
    await writeFile(marker, done, { mode: 0o600 });
  } catch (error) {
    log.warn("copies", "former Live backup cleanup deferred", { origin, ws, target: target.id, error: (error as Error).message });
  }
}
