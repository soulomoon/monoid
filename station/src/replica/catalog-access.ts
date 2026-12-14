// The station keeps a pin for each physical fence. A local target name can change.
// A pending deletion also binds the endpoint so a configuration change cannot redirect it.
import { createHash, createHmac } from "node:crypto";
import { CMFT_READY } from "../store/cmft-retention.ts";
import { yieldLoop } from "../ops/walk.ts";
import { type CatalogPending, saveCatalogUpkeep, markRetireOldGensInTx, type CloudDeleteItem, type CloudReceipt, type DeleteRoutes } from "../store/cloud-archive.ts";
import type { Store } from "../store/store.ts";
import type { NormalizedBackupConfig, NormalizedS3Target } from "./backup-config.ts";
import { parseEncryptionKey } from "./crypto.ts";
import { HASH, STATION, WORKSPACE } from "./format.ts";
import { S3Client } from "./s3.ts";
import { S3Fence, type FencePin, type S3Tombstone } from "./s3-fence.ts";

export type CatalogAccess = {
  owner: string;
  formerly: boolean;
  pin: FencePin | null;
  replay(target: NormalizedS3Target, ws: string, origin: string): {
    observe(events: S3Tombstone[]): Promise<void>;
    submit(): void;
  };
  syncUpkeep?(pin: FencePin, pending: CatalogPending, reserve?: boolean): void;
  save(pin: FencePin, clear: boolean, pending?: CatalogPending): Promise<void>;
  check(): void;
};

const digest = (...parts: string[]) => createHash("sha256").update(parts.join("\n")).digest("hex");

export function deleteTargetScope(t: NormalizedS3Target): string {
  return digest(t.endpoint, t.bucket, t.prefix, t.encryptionKey);
}

export function deleteRoutes(backup: NormalizedBackupConfig, owner: string, formerly: readonly string[], home: string | null): DeleteRoutes {
  return { owner, home: home ?? "", origins: [...new Set([owner, ...formerly])], targets: backup.s3.map(t => [t.id, deleteTargetScope(t)]) };
}

function assertTarget(item: Pick<CloudReceipt, "targetId" | "ws" | "origin" | "archiveId" | "manifestKey">, scope: string, target: NormalizedS3Target): void {
  if (!STATION.test(item.origin) || !WORKSPACE.test(item.ws)
    || (scope ? scope !== deleteTargetScope(target) : item.targetId !== target.id)) {
    throw new Error("The backup target changed. Restore its settings before cleanup.");
  }
  if (scope) return;
  // A legacy receipt names the encrypted manifest. The caller must authenticate it before deletion.
  if (/^[0-9a-f]{32}$/.test(item.archiveId)) {
    const fence = new S3Fence(new S3Client(target), item.ws, item.origin);
    if (item.manifestKey === `${fence.base}/conv/${item.archiveId}/manifest.json.enc`) return;
  }
  throw new Error("Cannot verify the original backup target. Keep the archive.");
}

export function assertDeleteTarget(item: CloudDeleteItem, target: NormalizedS3Target): void {
  assertTarget(item, item.targetScope, target);
}

export function receiptTargetScope(store: Store, receipt: CloudReceipt): string {
  const row = store.db.prepare("SELECT target_scope,manifest_key,manifest_sha256 FROM cloud_archives WHERE conversation_key=? AND target_id=? AND ws=? AND archive_id=? AND origin=?")
    .get(receipt.conversationKey, receipt.targetId, receipt.ws, receipt.archiveId, receipt.origin);
  if (!row || row.manifest_key !== receipt.manifestKey || row.manifest_sha256 !== receipt.manifestSha256) throw new Error("The archive receipt changed. Read it again.");
  if (typeof row.target_scope !== "string") throw new Error("Cannot read the backup target.");
  return row.target_scope;
}

export function assertReceiptTarget(store: Store, receipt: CloudReceipt, target: NormalizedS3Target, callerOrigin = ""): void {
  const scope = receiptTargetScope(store, receipt);
  // Older stations used short names. Only an exact legacy manifest can be read.
  const sealer = receipt.origin || callerOrigin;
  if (scope === "" && !STATION.test(receipt.origin) && WORKSPACE.test(sealer)
    && receipt.targetId === target.id && WORKSPACE.test(receipt.ws) && /^[0-9a-f]{32}$/.test(receipt.archiveId)) {
    const key = parseEncryptionKey(target.encryptionKey);
    const tag = (value: string) => createHmac("sha256", key).update(value).digest("hex").slice(0, 32);
    const base = (target.prefix ? target.prefix + "/" : "") + "archive/" + tag("ws:" + receipt.ws) + "/" + tag("origin:" + sealer);
    if (receipt.manifestKey === base + "/conv/" + receipt.archiveId + "/manifest.json.enc") return;
  }
  assertTarget(receipt, scope, target);
}

export function cloudCatalogScopes(store: Store, target: NormalizedS3Target): Array<[string, string]> {
  return store.db.prepare("SELECT ws,origin FROM cloud_fence_pins WHERE target_scope=? ORDER BY ws,origin")
    .all(deleteTargetScope(target)).map(r => [String(r.ws), String(r.origin)]);
}

export function exportWatermark(store: Store, ws: string): number {
  return Number(store.db.prepare("SELECT MAX(requested_at) AS n FROM replica_retire_old_gens WHERE target_id IN ('*','!') AND ws IN (?1,'')").get(ws)?.n ?? 0);
}

export function cloudTier(store: Store, session: string): [string, string] {
  const db = store.db;
  if (db.prepare(`SELECT 1 FROM pins WHERE session=?1 UNION ALL
    SELECT 1 FROM thread_sessions t JOIN kept_chats k ON k.thread=t.thread WHERE t.session=?1 LIMIT 1`).get(session)) return ["T2", ""];
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cmft_short_lived'").get()) {
    const r = db.prepare("SELECT due FROM cmft_short_lived WHERE session=? AND version=1").get(session);
    if (typeof r?.due === "number" && db.prepare(CMFT_READY).get(session, r.due)) return ["T0", String(Math.floor(r.due / 86400000))];
  }
  return ["T1", ""];
}

function samePin(a: FencePin | null, b: FencePin | null) {
  return a?.hash === b?.hash && a?.ledger === b?.ledger && a?.owner === b?.owner &&
    a?.epoch === b?.epoch && a?.revision === b?.revision;
}

function pinReader(store: Store, target: NormalizedS3Target, ws: string, origin: string, fence: S3Fence) {
  const { db } = store;
  const scope = digest(target.bucket, fence.base);
  const binding = deleteTargetScope(target);
  return (): FencePin | null => {
    const row = db.prepare("SELECT * FROM cloud_fence_pins WHERE scope=?").get(scope);
    if (!row) return null;
    if (row.target_scope !== binding || row.ws !== ws || row.origin !== origin) {
      throw new Error("The backup endpoint changed. Restore its settings before cleanup.");
    }
    const { owner, epoch, revision, hash, ledger } = row;
    return { owner, epoch, revision, hash, ledger } as FencePin;
  };
}

type CatalogSession = { group: string; key: string; created: number; home: boolean };

async function sessionTags(store: Store, ws: string, fence: S3Fence, check: () => void, fallback = "") {
  const tags = new Map<string, CatalogSession>();
  const page = store.db.prepare("SELECT key,created_at,ws,conv FROM sessions WHERE key>? ORDER BY key LIMIT 256");
  const home = store.cloudDeleteRoutes?.().home ?? fallback;
  let after = "";
  for (;;) {
    check();
    const rows = page.all(after);
    for (const r of rows) {
      after = String(r.key);
      if (r.ws !== ws && (r.ws !== null || ws !== home)) continue;
      const created = Number(r.created_at);
      tags.set(fence.sessionTag(after, created), { group: String(r.conv || after), key: after, created, home: r.ws === null });
    }
    if (rows.length < 256) return tags;
    await yieldLoop();
  }
}

// A read observes only the suffix after the writer's pin. It cannot own the
// fence, acknowledge a deletion, or start replay while restoring a conversation.
export function catalogRead(store: Store, target: NormalizedS3Target, ws: string, origin: string, live = false) {
  const fence = new S3Fence(new S3Client(target), ws, origin);
  const read = pinReader(store, target, ws, origin, fence);
  const pin = read();
  const deleted = new Set<string>();
  function check() {
    if (read()?.hash !== pin?.hash) throw new Error("The backup pin changed. Open the catalog again.");
  }
  return {
    pin, check, store,
    matchesPin(expected: FencePin) { return samePin(read(), expected); },
    observer(client: S3Client, workspace: string, sealer: string) {
      if (ws !== workspace || origin !== sealer || deleteTargetScope(client.target) !== deleteTargetScope(target)) {
        throw new Error("The backup source changed. Open the catalog again.");
      }
      let tags: Map<string, CatalogSession> | undefined;
      return async (events: S3Tombstone[]) => {
        // A Live restore filters the staged database against the whole ledger.
        if (live) return;
        tags ??= await sessionTags(store, ws, fence, check, ws);
        for (const event of events) {
          const session = tags.get(event.sessionTag);
          if (session) deleted.add(session.key);
        }
      };
    },
    allowed(members: string[]) {
      check();
      return !members.some(key => deleted.has(key));
    },
  };
}

export type CatalogRead = ReturnType<typeof catalogRead>;

export function catalogAccess(store: Store, target: NormalizedS3Target, ws: string, origin: string, owner: string,
  formerly: readonly string[], backup: () => NormalizedBackupConfig): CatalogAccess {
  const { db } = store;
  const fence = new S3Fence(new S3Client(target), ws, origin);
  const scope = digest(target.bucket, fence.base);
  const prior = formerly.includes(origin);
  const binding = deleteTargetScope(target);
  const read = pinReader(store, target, ws, origin, fence);
  const initial = read();
  let expected = initial;
  let failed = false;
  const check = () => {
    if (failed || (origin !== owner && !prior) || !backup().s3.some(t => t.id === target.id && deleteTargetScope(t) === deleteTargetScope(target))) {
      throw new Error("The backup configuration or replay changed. Open the catalog again.");
    }
  };
  return {
    owner, formerly: prior, pin: expected, check,
    syncUpkeep(pin, pending, reserve) {
      check();
      if (!samePin(expected, pin) || !samePin(read(), pin)) throw new Error("The backup pin changed. Open the catalog again.");
      saveCatalogUpkeep(db, binding, ws, origin, target.id, pin.hash, pending, reserve);
    },
    replay(source, workspace, from) {
      let routes: DeleteRoutes | undefined;
      let tags: Map<string, CatalogSession> | undefined;
      // Only the newest match in each local conversation can restore its files.
      const groups = new Map<string, CatalogSession>();
      return {
        async observe(events) {
          if (!tags) {
            routes = store.cloudDeleteRoutes?.();
            tags = await sessionTags(store, ws, fence, check);
          }
          for (const event of events) {
            const item = tags.get(event.sessionTag);
            if (item && !groups.has(item.group)) groups.set(item.group, item);
          }
        },
        submit() {
          if (source.id !== target.id || deleteTargetScope(source) !== binding || workspace !== ws || from !== origin ||
              !samePin(read(), initial)) {
            throw new Error("The backup source or pin changed. Open the catalog again.");
          }
          if (!tags) return;
          if (JSON.stringify(routes) !== JSON.stringify(store.cloudDeleteRoutes?.())) {
            throw new Error("The backup source changed. Retry backup replay.");
          }
          const worker = store.cloudReplay;
          if (!groups.size && !worker?.busy(ws, binding, origin)) return;
          // A seal can hold the conversation. Never wait for its own cancellation.
          failed = true;
          if (groups.size) {
            if (!worker || !routes || routes.owner !== owner || !routes.origins.includes(origin) ||
                !routes.targets.some(([id, scope]) => id === target.id && scope === binding)) {
              throw new Error("Session cleanup is unavailable. Retry backup replay.");
            }
            const items = [...groups.values()];
            const start = worker.start(scope, items.length);
            for (let i = 0; i < Math.min(items.length, 8); i++) {
              const { key, created, home, group } = items[(start + i) % items.length];
              const row = store.getSession(key);
              if (row?.createdAt !== created || row.ws !== (home ? null : ws) || store.conversationOf(key) !== group) continue;
              worker.submit({ key, createdAt: created, ws, home, group,
                targetScope: binding, origin, targetId: target.id, base: fence.base });
            }
          }
          throw new Error("Session cleanup pending. Retry backup replay.");
        },
      };
    },
    async save(pin, clear, pending) {
      check();
      store.saveCloudPin(() => {
        const current = read();
        if (!samePin(current, expected) || !STATION.test(pin.owner) || !HASH.test(pin.hash)
          || (pin.ledger !== null && !HASH.test(pin.ledger)) || !Number.isSafeInteger(pin.epoch) || pin.epoch < 1
          || !Number.isSafeInteger(pin.revision) || pin.revision < pin.epoch
          || (current && (pin.epoch < current.epoch || pin.revision - current.revision < pin.epoch - current.epoch
            || (pin.epoch === current.epoch && pin.owner !== current.owner) || (pin.revision === current.revision && (pin.hash !== current.hash || pin.ledger !== current.ledger))))) {
          throw new Error("The backup pin changed. Open the catalog again.");
        }
        if (clear) {
          const cache = target.id + ":" + digest(target.endpoint, target.bucket, target.prefix).slice(0, 16);
          db.prepare("DELETE FROM cloud_archive_objects WHERE target_id IN (?,?)").run(target.id, cache);
          markRetireOldGensInTx(db, ws, store.now(), true);
        }
        db.prepare("INSERT OR REPLACE INTO cloud_fence_pins(scope,owner,epoch,revision,hash,ledger,target_scope,ws,origin,target_id) VALUES (?,?,?,?,?,?,?,?,?,?)")
          .run(scope, pin.owner, pin.epoch, pin.revision, pin.hash, pin.ledger, binding, ws, origin, target.id);
        if (pending !== undefined) saveCatalogUpkeep(db, binding, ws, origin, target.id, pin.hash, pending);
      });
      expected = pin;
    },
  };
}
