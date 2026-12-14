// A wake during a drain schedules another pass. Only failures need a timer.
// The queue in the store survives a restart. Slow archive uploads use a separate task.
import type { Fibers } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import type { Hub } from "../sessions/hub.ts";
import { deleteSession } from "../sessions/lifecycle.ts";
import type { CloudReplay } from "../store/cloud-archive.ts";
import type { Store } from "../store/store.ts";
import type { BackupView } from "./backup-config.ts";

export function compactStatus(view: BackupView, manage: boolean): BackupView {
  return manage && view.s3.length > 0 ? { ...view, canCompact: true } : view;
}

// Take both limits in the same SQLite statement. Deletions after the click
// cannot extend this wait. A second click can raise the limits during a run.
export function compactRequests(fibers: Pick<Fibers, "spawn">, store: Store, now: () => number,
  compact: (now: number, force: boolean, workspace: string, scope: string) => Promise<void>) {
  const { db } = store;
  const running = new Set<string>();
  let closed = false;
  let queued = false;
  function wake() {
    if (closed || queued) return;
    queued = true;
    fibers.spawn(async () => {
      queued = false;
      if (closed) return;
      const rows = db.prepare(`SELECT c.* FROM cloud_compactions c
        WHERE NOT EXISTS (SELECT 1 FROM cloud_delete_queue q WHERE q.ws=c.ws AND q.id<=c.through_id
          AND (q.target_scope=c.target_scope OR (q.target_scope='' AND q.target_id=c.target_id)))
        AND c.retire_at<=COALESCE((SELECT requested_at FROM replica_retire_old_gens
          WHERE ws=c.ws AND target_id=c.target_id),0)`).all() as {
        ws: string; target_id: string; target_scope: string; through_id: number; retire_at: number;
      }[];
      if (!rows.length) return;
      const routes = store.cloudDeleteRoutes?.();
      if (!routes) return;
      const work = rows.filter(({ ws, target_id: id, target_scope: scope }) => {
        const key = ws + "\n" + scope;
        if (running.has(key) || !routes.targets.some(([name, domain]) => name === id && domain === scope)) return false;
        running.add(key);
        return true;
      });
      // Bound concurrent copies. A slow destination must leave room for another.
      await Promise.all(Array.from({ length: Math.min(4, work.length) }, async () => {
        while (work.length && !closed) {
          const { ws, target_id: id, target_scope: scope, through_id, retire_at } = work.shift()!;
          try {
            if (!store.cloudDeleteRoutes?.().targets.some(([name, domain]) => name === id && domain === scope)) continue;
            await compact(now(), true, ws, scope);
            if (closed) return;
            const result = db.prepare(`DELETE FROM cloud_compactions WHERE ws=?1 AND target_scope=?2
              AND target_id=?3 AND through_id=?4 AND retire_at=?5`).run(ws, scope, id, through_id, retire_at);
            if (!result.changes) wake();
          } catch (error) {
            log.warn("copies", "backup cleanup deferred", { target: id, error: (error as Error).message });
          } finally {
            running.delete(ws + "\n" + scope);
          }
        }
      }));
    });
  }
  function request(ws: string) {
    const routes = store.cloudDeleteRoutes?.();
    if (closed || !routes?.targets.length) return false;
    db.prepare(`INSERT INTO cloud_compactions(ws,target_id,target_scope,through_id,retire_at)
      SELECT ?1, json_extract(value,'$[0]'), json_extract(value,'$[1]'),
        COALESCE((SELECT MAX(id) FROM cloud_delete_queue WHERE ws=?1
          AND (target_scope=json_extract(value,'$[1]') OR (target_scope='' AND target_id=json_extract(value,'$[0]')))),0),
        COALESCE((SELECT MAX(requested_at) FROM replica_retire_old_gens WHERE target_id='*' AND ws IN (?1,'')),0)
      FROM json_each(?2) WHERE true
      ON CONFLICT(ws,target_scope) DO UPDATE SET target_id=excluded.target_id,
        through_id=MAX(through_id,excluded.through_id),retire_at=MAX(retire_at,excluded.retire_at)`).run(ws, JSON.stringify(routes.targets));
    wake();
    return true;
  }
  return { request, wake, close() { closed = true; } };
}

// The ledger is the durable work list until the local transaction commits. One
// session can appear in several ledgers. Close it once, outside the seal lock.
export function sessionReplays(hub: Hub, fibers: Pick<Fibers, "spawn">) {
  const { store } = hub;
  const active = new Map<string, { item: CloudReplay; current: () => boolean }>();
  const turns = new Map<string, number>();
  const replay = {
    // Rotate past failed conversations without retaining their keys or the remote pages.
    start(scope: string, count: number) {
      const start = (turns.get(scope) ?? 0) % count;
      if (count > 8) turns.set(scope, (start + 1) % count);
      else turns.delete(scope);
      return start;
    },
    busy(ws: string, domain: string, origin: string) {
      return [...active.values()].some(({ item: r }) => r.ws === ws && r.targetScope === domain && r.origin === origin);
    },
    pending(ws: string, domain: string, origin: string, key: string): CloudReplay | undefined {
      for (const { item, current } of active.values()) {
        if (item.ws === ws && item.targetScope === domain && item.origin === origin && item.key === key && current()) return item;
      }
      return undefined;
    },
    submit(r: CloudReplay) {
      const id = JSON.stringify([r.ws, r.key, r.createdAt]);
      if (active.has(id) || active.size >= 8) return;
      for (const { item } of active.values()) if (item.ws === r.ws && item.group === r.group) return;
      const routes = store.cloudDeleteRoutes?.();
      if (!routes || !routes.origins.includes(r.origin) || !routes.targets.some(([name, domain]) => name === r.targetId && domain === r.targetScope)) {
        throw new Error("The backup source changed. Retry backup replay.");
      }
      const expected = JSON.stringify(routes);
      const current = () => {
        const row = store.getSession(r.key);
        return store.cloudReplay === replay && row?.createdAt === r.createdAt && row.ws === (r.home ? null : r.ws)
          && store.conversationOf(r.key) === r.group && (!r.home || routes.home === r.ws) && JSON.stringify(store.cloudDeleteRoutes?.()) === expected;
      };
      active.set(id, { item: r, current });
      fibers.spawn(async () => {
        try {
          await deleteSession(hub, r.key, current, r);
        } catch (error) {
          log.warn("copies", "session cleanup during backup replay failed", { error: (error as Error).message });
        } finally {
          active.delete(id);
        }
      });
    },
  };
  return replay;
}

type QueueHead = { id: number; attempts: number };

export function cloudDeletes(fibers: Pick<Fibers, "after">, pending: () => QueueHead | undefined, drain: (limit: number) => Promise<number>) {
  let closed = false;
  const running = new Set<Promise<void>>();
  let cancel: (() => void) | undefined;
  let delay = 1000;
  let again = false;
  function kick() {
    if (closed) return;
    cancel?.();
    cancel = undefined;
    // The archive skips rows already in flight. Give a new deletion a second slot.
    if (running.size === 2) {
      again = true;
      return;
    }
    const pass = Promise.resolve().then(async () => {
      let wait = delay;
      try {
        const before = pending();
        if (!before) { wait = -1; return; }
        const done = await drain(64);
        if (closed) return;
        const after = pending();
        if (!after) wait = -1;
        else if (after.attempts <= before.attempts && (after.id !== before.id || done > 0)) wait = 0;
      } catch (error) {
        log.warn("copies", "backup deletion failed", { error: (error as Error).message });
      } finally {
        running.delete(pass);
        if (again) wait = 0;
        again = false;
        if (!closed && wait >= 0 && (!cancel || wait === 0)) {
          delay = wait === 0 ? 1000 : Math.min(delay * 2, 30000);
          cancel?.();
          cancel = fibers.after(wait, kick);
        }
      }
    });
    running.add(pass);
  }
  return {
    kick,
    /// `waitMs` 0 (a process handover): return at once; what is unacknowledged stays queued for the next process.
    async close(stopping?: Promise<void>, waitMs = 1000) {
      closed = true;
      cancel?.();
      if (waitMs <= 0 || (!running.size && !stopping)) return;
      // timer: bound hot handover. Unacknowledged rows stay in the store.
      let clear = () => {};
      const deadline = new Promise<void>(resolve => { clear = fibers.after(waitMs, () => resolve()); });
      try {
        await Promise.race([Promise.all([...running, stopping]), deadline]);
      } finally {
        clear();
      }
    },
  };
}
