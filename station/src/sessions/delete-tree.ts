// Cascade subchat discovery (`POST /sessions/subchats`) and bottom-up chunked cascade deletion
// (`POST /sessions/delete`), 1:1 with Pion `pion/station-host/host_sessions/src/delete_tree.pion`.
// Invariants:
// - `opened_chats` rows are never physically deleted on session delete or unbind (only `led = 0`),
//   preserving ancestor/tombstone audit trails and preventing stale cross-station re-adoption.
// - Cross-station cascade discovery and deletion are orchestrated exclusively by client core over
//   member links; stations only operate locally and never fan out deletes to peer stations.
import { codedRefusal } from "../api/request.ts";
import { sessionSeen } from "../api/seen.ts";
import { log } from "../ops/log.ts";
import { handedWs, sees, type InWorkspace } from "../store/rows.ts";
import type { Hub } from "./hub.ts";
import {
  INLINE_FS_BUDGET_MS,
  type SessionFsCleanup,
  deleteSessionDbAndCollect,
  runBatchFsCleanup,
} from "./lifecycle.ts";

export const SUBCHAT_MAX_DEPTH = 16;
export const SUBCHAT_MAX_NODES = 512;
export const CASCADE_CHUNK_SIZE = 4;

export type RemoteSubchat = { station: string; session: string; depth: number };

export type DeletableSubchat = {
  key: string;
  expectedParentStation: string;
  expectedParent: string;
  createdAt: number;
};

export type SubchatPreviewItem = {
  root: string;
  deletable: DeletableSubchat[];
  runningCount: number;
  unarchivedCount: number;
  protected: { held: number; moving: number };
  independentCount: number;
  remote: RemoteSubchat[];
  truncated: number;
};

export type CascadeDeleteTarget = {
  key: string;
  expectedParentStation?: string;
  expectedParent?: string;
  createdAt?: number;
};

export type CascadeSkipReason = "held" | "moving" | "changed" | "notFound";
export type CascadeSkipped = { key: string; reason: CascadeSkipReason };

export type CascadeDeleteResult = {
  ok: true;
  deleted: string[];
  skipped: CascadeSkipped[];
  rootKept: boolean;
};

function isSessionMoving(hub: Hub, key: string): boolean {
  const store = hub.store;
  return (
    store.chatWrites.moving(key) ||
    (store.handedTo(key) !== null && !store.sessionWs(key)?.startsWith(handedWs("")))
  );
}

function isSessionHeld(hub: Hub, key: string): boolean {
  return hub.restoring(key) || hub.chatHeld(key) !== null;
}

/// Walks `opened_chats` along `led = 1` edges from each key in `keys` (bounded by depth 16 and
/// a shared 512-node budget across all keys in the request, with cycle detection on normalized
/// `(station, sessionKey)`).
/// When `opts.subchats === true` (`hop > 0` cross-station expansion), each key is evaluated
/// independently (no batch-wide 404 on missing keys; handed-over, tombstone, unled, and self
/// classification apply to the key itself as well as its `led = 1` descendants).
export function listSubchats(
  hub: Hub,
  viewer: InWorkspace,
  keys: readonly string[],
  opts?: { subchats?: boolean; maxDepth?: number; maxNodes?: number },
): { items: SubchatPreviewItem[] } {
  const store = hub.store;
  const subchatsMode = opts?.subchats === true;
  const maxDepth = Math.min(SUBCHAT_MAX_DEPTH, Math.max(1, opts?.maxDepth ?? SUBCHAT_MAX_DEPTH));
  const maxNodes = Math.min(SUBCHAT_MAX_NODES, Math.max(1, opts?.maxNodes ?? SUBCHAT_MAX_NODES));
  const items: SubchatPreviewItem[] = [];
  // Shared node budget across all roots in one request (never reset per root).
  let totalNodes = 0;

  for (const root of keys) {
    const visited = new Set<string>();
    const deletable: DeletableSubchat[] = [];
    let runningCount = 0;
    let unarchivedCount = 0;
    let protectedHeld = 0;
    let protectedMoving = 0;
    let independentCount = 0;
    let truncated = 0;
    const remote: RemoteSubchat[] = [];

    const walk = (parentKey: string, depth: number): void => {
      const children = store.openedBy(parentKey);
      for (const o of children) {
        const isLed = o.led === true;
        if (o.childStation !== "") {
          const norm = `${o.childStation}\0${o.child}`;
          if (visited.has(norm)) continue;
          if (!isLed) {
            visited.add(norm);
            independentCount++;
            continue;
          }
          if (depth >= maxDepth || totalNodes >= maxNodes) {
            truncated++;
            continue;
          }
          visited.add(norm);
          totalNodes++;
          remote.push({ station: o.childStation, session: o.child, depth: depth + 1 });
          continue;
        }

        // Local child row: check if handed over to another station (`sessions.ws` starts with `handed:`).
        const handed = store.handedTo(o.child);
        if (handed !== null && store.sessionWs(o.child)?.startsWith(handedWs("")) === true) {
          if (!sees(viewer, handed.ws)) continue;
          const norm = `${handed.station}\0${o.child}`;
          if (visited.has(norm)) continue;
          if (!isLed) {
            visited.add(norm);
            independentCount++;
            continue;
          }
          if (depth >= maxDepth || totalNodes >= maxNodes) {
            truncated++;
            continue;
          }
          visited.add(norm);
          totalNodes++;
          remote.push({ station: handed.station, session: o.child, depth: depth + 1 });
          continue;
        }

        // Local session: tombstones (missing from `sessions`) are ignored completely.
        const childRow = store.getSession(o.child);
        if (childRow === null) continue;
        if (!sessionSeen(store, viewer, o.child)) continue;

        const norm = `\0${o.child}`;
        if (visited.has(norm)) continue;
        if (!isLed) {
          visited.add(norm);
          independentCount++;
          continue;
        }
        if (depth >= maxDepth || totalNodes >= maxNodes) {
          truncated++;
          continue;
        }
        visited.add(norm);
        totalNodes++;

        // Post-order: recurse into children before emitting this node.
        walk(o.child, depth + 1);

        if (isSessionMoving(hub, o.child)) {
          protectedMoving++;
        } else if (isSessionHeld(hub, o.child)) {
          protectedHeld++;
        } else {
          deletable.push({
            key: o.child,
            expectedParentStation: o.parentStation,
            expectedParent: o.parent,
            createdAt: childRow.createdAt,
          });
          if (childRow.running) runningCount++;
          if (childRow.archivedAt === null) unarchivedCount++;
        }
      }
    };

    if (subchatsMode) {
      // Hop > 0: evaluate `root` itself independently without throwing batch-wide 404.
      const handed = store.handedTo(root);
      if (handed !== null && store.sessionWs(root)?.startsWith(handedWs("")) === true) {
        if (sees(viewer, handed.ws)) {
          const opener = store.openerOf(root);
          if (opener?.led !== true) {
            independentCount++;
          } else if (totalNodes >= maxNodes) {
            truncated++;
          } else {
            totalNodes++;
            remote.push({ station: handed.station, session: root, depth: 1 });
          }
        }
      } else {
        const rootRow = store.getSession(root);
        if (rootRow !== null && sessionSeen(store, viewer, root)) {
          const opener = store.openerOf(root);
          if (opener?.led !== true) {
            independentCount++;
          } else if (totalNodes >= maxNodes) {
            truncated++;
          } else {
            visited.add(`\0${root}`);
            totalNodes++;
            walk(root, 0);
            if (isSessionMoving(hub, root)) {
              protectedMoving++;
            } else if (isSessionHeld(hub, root)) {
              protectedHeld++;
            } else {
              deletable.push({
                key: root,
                expectedParentStation: opener.parentStation,
                expectedParent: opener.parent,
                createdAt: rootRow.createdAt,
              });
              if (rootRow.running) runningCount++;
              if (rootRow.archivedAt === null) unarchivedCount++;
            }
          }
        }
      }
    } else {
      const rootRow = store.getSession(root);
      if (!rootRow || !sessionSeen(store, viewer, root)) {
        throw codedRefusal(404, `unknown session ${root}`, "station.refused.chat.gone");
      }
      visited.add(`\0${root}`);
      walk(root, 0);
    }

    items.push({
      root,
      deletable,
      runningCount,
      unarchivedCount,
      protected: { held: protectedHeld, moving: protectedMoving },
      independentCount,
      remote,
      truncated,
    });
  }

  return { items };
}

function verifyTargetParentChain(
  hub: Hub,
  target: CascadeDeleteTarget,
  root: string | undefined,
  skippedKeys: ReadonlySet<string>,
): boolean {
  const store = hub.store;
  const row = store.getSession(target.key);
  if (!row) return false;
  if (target.createdAt !== undefined && row.createdAt !== target.createdAt) return false;
  const opener = store.openerOf(target.key);
  if (!opener || opener.led !== true) return false;
  if (target.expectedParentStation !== undefined && opener.parentStation !== target.expectedParentStation) return false;
  if (target.expectedParent !== undefined && opener.parent !== target.expectedParent) return false;

  // Walk local led ancestor chain: stop at `root` (when present) or at a remote parent boundary
  // (`parentStation !== ""` or a handed-over parent stub on this station) without passing through
  // any skipped/unled/missing/re-parented node.
  const seen = new Set<string>([target.key]);
  let cur = opener;
  for (let depth = 0; depth < SUBCHAT_MAX_DEPTH; depth++) {
    if (cur.parentStation !== "") {
      return true;
    }
    if (root !== undefined && cur.parent === root) return true;
    if (skippedKeys.has(cur.parent)) return false;
    if (seen.has(cur.parent)) return false;
    seen.add(cur.parent);
    if (store.handedTo(cur.parent) !== null && store.sessionWs(cur.parent)?.startsWith(handedWs("")) === true) {
      return true;
    }
    if (store.getSession(cur.parent) === null) return false;
    const next = store.openerOf(cur.parent);
    if (!next || next.led !== true) return false;
    cur = next;
  }
  return false;
}

/// Bottom-up chunked cascade delete: validates each target against workspace visibility, `led = 1`,
/// expected parent chain + `createdAt` (re-verified inside the transaction), and `moving`/`held`
/// protection; yields after every `CASCADE_CHUNK_SIZE` (4) sessions (counting `root`), wakes
/// `cloudArchive` once at batch end, and runs aggregated disk cleanup with a 15s inline budget.
export async function deleteCascade(
  hub: Hub,
  viewer: InWorkspace,
  req: { root?: string; keepRoot?: boolean; subchats: readonly (string | CascadeDeleteTarget)[] },
  opts?: { budgetMs?: number; onChunkYield?: () => void },
): Promise<CascadeDeleteResult> {
  const store = hub.store;
  const root = req.root !== undefined && req.root !== "" ? req.root : undefined;
  const keepRoot = req.keepRoot === true;

  if (root !== undefined) {
    const rootRow = store.getSession(root);
    if (!rootRow || !sessionSeen(store, viewer, root)) {
      throw codedRefusal(404, `unknown session ${root}`, "station.refused.chat.gone");
    }
  }

  // Deduplicate subchats preserving caller's bottom-up order, excluding `root` if duplicated.
  const seen = new Set<string>();
  const subchats: CascadeDeleteTarget[] = [];
  for (const raw of req.subchats) {
    const t: CascadeDeleteTarget = typeof raw === "string" ? { key: raw } : raw;
    if (t.key === "" || t.key === root || seen.has(t.key)) continue;
    seen.add(t.key);
    subchats.push(t);
  }

  const deleted: string[] = [];
  const skipped: CascadeSkipped[] = [];
  const skippedKeys = new Set<string>();
  const cleanups: SessionFsCleanup[] = [];
  let rootKept = false;
  let stepped = 0;

  const markSkipped = (key: string, reason: CascadeSkipReason) => {
    skipped.push({ key, reason });
    skippedKeys.add(key);
  };

  const maybeYield = async (): Promise<void> => {
    stepped++;
    if (stepped % CASCADE_CHUNK_SIZE === 0) {
      opts?.onChunkYield?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };

  for (const target of subchats) {
    const key = target.key;
    const row = store.getSession(key);
    if (!row || !sessionSeen(store, viewer, key)) {
      markSkipped(key, "notFound");
      await maybeYield();
      continue;
    }
    if (!verifyTargetParentChain(hub, target, root, skippedKeys)) {
      markSkipped(key, "changed");
      await maybeYield();
      continue;
    }
    if (isSessionMoving(hub, key)) {
      markSkipped(key, "moving");
      await maybeYield();
      continue;
    }
    if (isSessionHeld(hub, key)) {
      markSkipped(key, "held");
      await maybeYield();
      continue;
    }
    try {
      const res = await deleteSessionDbAndCollect(
        hub,
        key,
        () => verifyTargetParentChain(hub, target, root, skippedKeys) && !isSessionMoving(hub, key) && !isSessionHeld(hub, key),
        undefined,
        { wakeCloud: false, collectAgyHomes: false },
      );
      if (res === null) {
        markSkipped(key, "changed");
      } else {
        deleted.push(key);
        cleanups.push(res.cleanup);
      }
    } catch (error) {
      log.warn("hub", "cascade delete subchat failed", { session: key, error: (error as Error).message });
      markSkipped(key, "changed");
    }
    await maybeYield();
  }

  if (root !== undefined) {
    if (keepRoot || skipped.length > 0) {
      rootKept = true;
    } else {
      const row = store.getSession(root);
      if (!row || !sessionSeen(store, viewer, root)) {
        markSkipped(root, "notFound");
      } else if (isSessionMoving(hub, root)) {
        markSkipped(root, "moving");
        rootKept = true;
      } else if (isSessionHeld(hub, root)) {
        markSkipped(root, "held");
        rootKept = true;
      } else {
        try {
          const res = await deleteSessionDbAndCollect(
            hub,
            root,
            () => !isSessionMoving(hub, root) && !isSessionHeld(hub, root),
            undefined,
            { wakeCloud: false, collectAgyHomes: false },
          );
          if (res === null) {
            markSkipped(root, "changed");
            rootKept = true;
          } else {
            deleted.push(root);
            cleanups.push(res.cleanup);
          }
        } catch (error) {
          log.warn("hub", "cascade delete root failed", { session: root, error: (error as Error).message });
          markSkipped(root, "changed");
          rootKept = true;
        }
      }
    }
  }

  if (deleted.length > 0) {
    hub.cloudArchive?.kick(hub.now());
  }

  await runBatchFsCleanup(hub, cleanups, { budgetMs: opts?.budgetMs ?? INLINE_FS_BUDGET_MS });

  return { ok: true, deleted, skipped, rootKept };
}
