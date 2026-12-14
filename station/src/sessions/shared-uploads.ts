// Only a thread that outlives a session can take its uploads. Copy before the write lock.
// Check the same session instances and attachment rows again inside the deletion transaction.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, realpath, unlink, open } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import { cloneFile } from "../ops/clone.ts";
import { clean, samePath, within } from "../ops/paths.ts";
import type { UploadTransfer } from "../store/attachment-paths.ts";
import { OWNED_WS_SQL } from "../store/conversations.ts";
import type { Store } from "../store/store.ts";
import { lock, workspaceArchive, workspaceFile } from "./archive.ts";
import { roomIn, roomOfSoon } from "./footprint.ts";
import { isExternalWorkspaceLexical, isManagedSessionWorkspace, sessionUploadsDir } from "./uploads-dir.ts";

const changed = () => new Error("The shared attachments changed. Check the chat and try again.");
const cold = () => new Error("Restore the shared chat from its backup before you delete this session.");
const managed = (data: string, workspace: string) => isManagedSessionWorkspace(data, workspace) || isExternalWorkspaceLexical(data, workspace);

type Ref = { thread: number; table: "entries" | "letters"; n: number; raw: string };
type Owner = { thread: number; cold: number; members: string } &
  ({ key: string; workspace: string; created_at: number } | { key: null; workspace: null; created_at: null });

function owners(store: Store, key: string, home: string | null): Owner[] {
  const page = store.db.prepare(`SELECT a.thread, b.key, b.workspace, b.created_at,
    (t.cloud_evicted_at IS NOT NULL OR s.cloud_evicted_at IS NOT NULL OR b.cloud_evicted_at IS NOT NULL) AS cold,
    (SELECT json_group_array(json_array(m.session,m.left_at,m.joined_at,v.created_at,v.workspace,COALESCE(v.ws,?1)) ORDER BY m.session) FROM thread_sessions m JOIN sessions v ON v.key=m.session WHERE m.thread=a.thread) AS members
    FROM thread_sessions a JOIN sessions s ON s.key=a.session JOIN threads t ON t.id=a.thread
    LEFT JOIN sessions b ON b.key=(SELECT u.session FROM thread_sessions u JOIN sessions v ON v.key=u.session
      WHERE u.thread=a.thread AND u.session<>a.session AND COALESCE(v.ws,?1) IS COALESCE(s.ws,?1)
      ORDER BY u.left_at IS NOT NULL, v.created_at, v.key LIMIT 1)
    WHERE a.session=?2 AND a.thread>?3 AND (b.key IS NOT NULL OR EXISTS(
      SELECT 1 FROM thread_sessions u JOIN sessions v ON v.key=u.session
      WHERE u.thread=a.thread AND u.session<>a.session AND COALESCE(v.ws,?1) IS NOT COALESCE(s.ws,?1)
        AND ${OWNED_WS_SQL} AND COALESCE(v.ws,'') NOT LIKE 'retired:%'
        AND NOT EXISTS (SELECT 1 FROM handed_over h WHERE h.session=v.key)))
    ORDER BY a.thread LIMIT 128`);
  const all: Owner[] = [];
  for (;;) {
    const rows = page.all(home, key, all.at(-1)?.thread ?? 0) as Owner[];
    all.push(...rows);
    if (rows.length < 128) return all;
  }
}

export function needsSharedRestore(store: Store, data: string, key: string, home: string | null): boolean {
  const s = store.getSession(key);
  return !!s && managed(data, s.workspace) && owners(store, key, home).some((o) => o.cold);
}

function snapshot(store: Store, data: string, key: string, home: string | null) {
  const s = store.getSession(key);
  if (!s) throw changed();
  const dir = sessionUploadsDir(data, key, s.workspace);
  const targets = managed(data, s.workspace) ? owners(store, key, home) : [];
  const rows: Ref[] = [];
  const files: { thread: number; from: string; owner: string; dir: string; workspace: string }[] = [];
  const detached: { thread: number; from: string }[] = [];
  const seen = new Set<string>();
  for (const o of targets) {
    if (o.cold) throw cold();
    for (const table of ["entries", "letters"] as const) {
      const read = store.db.prepare(`SELECT n,attachments FROM ${table} WHERE thread=? AND n>? ORDER BY n LIMIT 500`);
      let after = Number.MIN_SAFE_INTEGER;
      for (;;) {
        const page = read.all(o.thread, after);
        for (const r of page) {
          after = Number(r.n);
          if (!r.attachments || r.attachments === "[]") continue;
          const raw = String(r.attachments);
          let items: unknown;
          try {
            items = JSON.parse(raw);
          } catch (error) {
            if (o.key !== null) throw error;
            continue;
          }
          if (!Array.isArray(items)) {
            if (o.key !== null) throw changed();
            continue;
          }
          let found = false;
          for (const item of items) {
            const from = item?.path;
            if (typeof from !== "string" || dirname(from) !== dir || from !== join(dir, basename(from))) continue;
            if (o.key === null && from.includes("\0")) continue;
            if (o.key !== null && (!managed(data, o.workspace) || samePath(o.workspace, s.workspace) &&
                !isExternalWorkspaceLexical(data, s.workspace))) throw changed();
            found = true;
            const id = o.thread + ":" + from;
            if (seen.has(id)) continue;
            seen.add(id);
            if (o.key === null) detached.push({ thread: o.thread, from });
            else files.push({ thread: o.thread, from, owner: o.key, dir: sessionUploadsDir(data, o.key, o.workspace), workspace: o.workspace });
          }
          if (found) rows.push({ thread: o.thread, table, n: after, raw });
        }
        if (page.length < 500) break;
      }
    }
  }
  return { key, workspace: s.workspace, ws: s.ws ?? home, born: s.createdAt, conv: store.conversationOf(key), targets, files, detached, rows };
}

// Check each parent before creating a child. Never write in an external repository.
async function directory(data: string, dir: string, create: boolean) {
  if (!within(dir, data) || samePath(dir, data)) throw changed();
  let path = await realpath(data);
  for (const part of relative(data, dir).split(/[\\/]/)) {
    path = join(path, part);
    if (create) await mkdir(path, { mode: 0o700 }).catch((e) => { if (e.code !== "EEXIST") throw e; });
    if (!(await lstat(path)).isDirectory()) throw changed();
  }
  return path;
}

async function stamp(path: string) {
  const st = await lstat(path, { bigint: true });
  if (!st.isFile()) throw changed();
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join("/");
}

async function transferRoom(data: string, workspace: string, create: boolean): Promise<string | null> {
  const room = roomIn(clean(join(data, "sessions")), clean(workspace));
  if (room === null) return null;
  const path = await directory(data, room, create);
  const real = await roomOfSoon(data, workspace);
  if (real === null || !samePath(path, real)) throw changed();
  return real;
}

export async function withPreparedUploads<T>(store: Store, data: string, key: string, home: string | null,
  commit: (transfers: UploadTransfer[], apply: () => void, detached: string[]) => T): Promise<T> {
  const plan = snapshot(store, data, key, home);
  const transfers: UploadTransfer[] = [];
  const stamps = new Map<string, string>();
  const rollback = async () => {
    await Promise.all(transfers.map(async ({ to }) => {
      try {
        await directory(data, dirname(to), false);
        if (!stamps.has(to) || stamps.get(to) === await stamp(to)) await unlink(to);
      } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    }));
  };
  const apply = () => {
    if (JSON.stringify(snapshot(store, data, key, home)) !== JSON.stringify(plan)) throw changed();
    const paths = new Map(transfers.map((f) => [f.thread + ":" + f.from, f.to]));
    for (const { thread, from } of plan.detached) paths.set(thread + ":" + from, "");
    for (const { thread, table, n, raw } of plan.rows) {
      const items = JSON.parse(raw);
      for (const f of items) {
        if (typeof f?.path !== "string") continue;
        const to = paths.get(thread + ":" + f.path);
        if (to !== undefined) f.path = to;
        if (to === "") delete f.inlinePreview;
      }
      if (store.db.prepare(`UPDATE ${table} SET attachments=? WHERE thread=? AND n=? AND attachments=?`)
        .run(JSON.stringify(items), thread, n, raw).changes !== 1) throw changed();
    }
  };
  const releases: (() => void)[] = [];
  try {
    const sourceRoom = plan.files.length ? await transferRoom(data, plan.workspace, false) : null;
    const destinations = new Map<string, string>();
    for (const workspace of new Set(plan.files.map(file => file.workspace))) {
      const room = await transferRoom(data, workspace, true);
      if (room !== null) {
        if (sourceRoom !== null && samePath(room, sourceRoom)) throw changed();
        destinations.set(workspace, room);
      }
    }
    // Packing and restoring can replace a workspace, including its uploads directory.
    const rooms = new Set(destinations.values());
    if (sourceRoom !== null) rooms.add(sourceRoom);
    for (const room of [...rooms].sort()) {
      const before = await lstat(room, { bigint: true });
      releases.push(await lock(room));
      const after = await lstat(room, { bigint: true });
      if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino) throw changed();
    }
    for (const [workspace, room] of destinations) {
      if (!samePath(await transferRoom(data, workspace, false) ?? "", room)) throw changed();
    }
    if (sourceRoom !== null && !samePath(await transferRoom(data, plan.workspace, false) ?? "", sourceRoom)) throw changed();
    for (const { thread, from, owner, dir } of plan.files) {
      await directory(data, dir, true);
      const ext = extname(from);
      const to = join(dir, randomBytes(16).toString("hex") + "-upload" + (ext.length <= 32 ? ext : ""));
      const source = await lstat(from).catch((e) => { if (e.code !== "ENOENT") throw e; return null; });
      if (source !== null) {
        if (!source.isFile()) throw changed();
        await directory(data, dirname(from), false);
        stamps.set(from, await stamp(from));
        await cloneFile(from, to, { excl: true });
        transfers.push({ thread, from, to, owner });
      } else {
        if (sourceRoom === null) throw changed();
        const archive = workspaceArchive(sourceRoom);
        stamps.set(archive, await stamp(archive));
        const bytes = await workspaceFile(sourceRoom, "uploads/" + basename(from));
        if (bytes === null) throw changed();
        const file = await open(to, "wx", 0o600);
        transfers.push({ thread, from, to, owner });
        try { await file.writeFile(bytes); } finally { await file.close(); }
      }
      stamps.set(to, await stamp(to));
    }
    // Keep disk checks outside the write lock. A replaced source or a newly packed room must retry.
    for (const [path, saved] of stamps) {
      await directory(data, dirname(path), false);
      if (await stamp(path) !== saved) throw changed();
    }
    return await commit(transfers, apply, plan.detached.map(f => f.from));
  } catch (error) {
    await rollback();
    throw error;
  } finally {
    for (const release of releases.reverse()) release();
  }
}
