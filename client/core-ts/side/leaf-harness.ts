// A station's leaf transport as the side tests meet it, on the station's own Node code in this process: its cloud
// (station/src/cloud/state.ts `Cloud`), its member admission and routes (mesh/serve.ts `serve`), its scope directory
// (mesh/scope-sync.ts `ScopeSync`, mesh/scope-directory.ts) and its leaf attachments (mesh/leaf.ts), over the native
// iroh endpoints and connections the test holds. The scope records a test gives are signed by their stations' keys and
// taken as a peer's exchange is; the station's own is its endpoint's answer to configuring the scope.
import { DatabaseSync } from "node:sqlite";
import { Cloud, writeState } from "../../../station/src/cloud/state.ts";
import { StationKey } from "../../../station/src/cloud/key.ts";
import { workspaceScope } from "../../../station/src/mesh/enrollment-door.ts";
import { LeafAttachments } from "../../../station/src/mesh/leaf.ts";
import { ScopeSync } from "../../../station/src/mesh/scope-sync.ts";
import { serve, type Members } from "../../../station/src/mesh/serve.ts";

export interface SignedRecordInput {
  descriptor: unknown;
  secretKey: Buffer | Uint8Array | string;
}

export interface LeafStationOptions {
  data: string;
  state: Record<string, unknown>;
  stationId: string;
  secretKey: Buffer | Uint8Array | string;
  records: Record<string, SignedRecordInput[]>;
  node: {
    meshAttachLeaf(conn: any, req: unknown): Promise<unknown>;
    meshDetachLeaf(req: unknown): Promise<unknown>;
  };
  onLeafView?: (workspace: string) => void;
  watchHeaders?: string[];
  onWatchedHead?: (head: any) => void;
  customStreams?: Record<string, (ctx: { head: any; stream: BridgedNodeStream }) => Promise<void>>;
}

export interface BridgedNodeStream {
  write(bytes: Buffer | Uint8Array): Promise<void>;
  finish(): Promise<void>;
  reset(code: number): Promise<void>;
  stopped(): Promise<number | null>;
}

export interface LeafStationHandle {
  handle: number;
  updateRecords(scope: string, records: SignedRecordInput[]): Promise<void>;
  serveConnection(conn: any): Promise<void>;
  close(): Promise<void>;
}

export interface LeafHarness {
  workspaceScope(origin: string, workspace: string): Promise<string>;
  createStation(opts: LeafStationOptions): Promise<LeafStationHandle>;
  close(): Promise<void>;
}

export async function writeLine(stream: { write(bytes: Buffer | Uint8Array): Promise<void> }, value: unknown): Promise<void> {
  await stream.write(Buffer.from(`${JSON.stringify(value)}\n`));
}

const keyOf = (k: Buffer | Uint8Array | string) => new StationKey(typeof k === "string" ? Buffer.from(k, "hex") : Buffer.from(k));

/// A scope announcement of `descriptor` signed by `key` (mesh/announcements.ts `Announcements.publish`'s form).
function announced(scope: string, descriptor: unknown, key: StationKey, revision: number): { body: string; signature: string } {
  const body = JSON.stringify({ scope, node: key.id, revision, descriptor });
  return { body, signature: key.sign(`mesh-announcement/v1\0${body}`) };
}

/// What the station's reader answers the directory's reads (read/pool.ts `internalMeshControl`), from its database.
function readMesh(db: DatabaseSync, args: any): string {
  if (args?.kind === "announcements") {
    const nodes: unknown[] = Array.isArray(args.nodes) ? args.nodes : [];
    const rows = nodes.flatMap((node) => db.prepare("SELECT body, signature FROM mesh_announcements WHERE scope = ? AND node = ?").all(args.scope, String(node)));
    return JSON.stringify(rows.map((r) => ({ body: String(r.body), signature: String(r.signature) })));
  }
  if (args?.kind === "relayRecords") {
    const rows = db.prepare("SELECT body, signature FROM mesh_relay_records WHERE scope = ?").all(args.scope);
    return JSON.stringify(rows.map((r) => ({ body: String(r.body), signature: String(r.signature) })));
  }
  return "[]";
}

/// `conn` as the station's serve takes a connection: one a test made with no relay path of its own (`via`) is direct.
function connectionOf(conn: any): any {
  if (typeof conn.via === "function") return conn;
  return new Proxy(conn, {
    get: (target, key) => {
      if (key === "via") return () => null;
      const v = Reflect.get(target, key);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

export function startLeafHarness(): LeafHarness {
  const closers = new Set<() => Promise<void>>();
  let next = 0;
  return {
    async workspaceScope(origin: string, workspace: string): Promise<string> {
      return workspaceScope(origin, workspace);
    },
    async createStation(opts: LeafStationOptions): Promise<LeafStationHandle> {
      writeState(opts.data, opts.state as never);
      const cloud = new Cloud(opts.data, false);
      const key = keyOf(opts.secretKey);
      const db = new DatabaseSync(":memory:");
      const own = new Map<string, unknown>();
      const configured = new Map<string, () => void>();
      const waits: Promise<void>[] = [];
      let listen: ((scopes: { scope: string; descriptor: unknown }[]) => void) | undefined;
      for (const [scope, list] of Object.entries(opts.records)) {
        waits.push(new Promise<void>((resolve) => configured.set(scope, resolve)));
        for (const r of list) if (keyOf(r.secretKey).id === opts.stationId) own.set(scope, r.descriptor);
      }
      const endpoint = {
        id: () => opts.stationId,
        async meshConfigure(config: { scope: string }) {
          const descriptor = own.get(config.scope);
          if (descriptor === undefined) throw new Error(`missing own descriptor for scope ${config.scope}`);
          configured.get(config.scope)?.();
          return descriptor;
        },
        async meshRemove() {},
        meshListen(f: (scopes: { scope: string; descriptor: unknown }[]) => void) {
          listen = f;
          return () => { listen = undefined; };
        },
        meshAttachLeaf: (conn: unknown, req: unknown) => opts.node.meshAttachLeaf(conn, req),
        meshDetachLeaf: (req: unknown) => opts.node.meshDetachLeaf(req),
      };
      const sync = new ScopeSync(endpoint as never, db, cloud, key, async () => { throw new Error("unknown method"); }, async (args) => readMesh(db, args));
      // (the roster's first configuring of each scope, then its records reconciled: as the station starts)
      await Promise.all(waits);
      await sync.directory.reconcile();
      const leaves = new LeafAttachments(endpoint as never, sync, cloud);
      const view = leaves.view.bind(leaves);
      leaves.view = (workspace: string) => {
        opts.onLeafView?.(workspace);
        return view(workspace);
      };
      const revisions = new Map<string, number>();
      const said = new Map<string, string>();
      const records = async (scope: string, list: SignedRecordInput[]) => {
        const peers: { body: string; signature: string }[] = [];
        for (const r of list) {
          const k = keyOf(r.secretKey);
          const text = JSON.stringify(r.descriptor);
          if (k.id === opts.stationId) {
            if (JSON.stringify(own.get(scope)) === text) continue;
            own.set(scope, r.descriptor);
            listen?.([{ scope, descriptor: r.descriptor }]);
            continue;
          }
          const at = `${scope}:${k.id}`;
          if (said.get(at) === text) continue;
          const revision = (revisions.get(at) ?? 0) + 1;
          revisions.set(at, revision);
          said.set(at, text);
          peers.push(announced(scope, r.descriptor, k, revision));
        }
        if (peers.length > 0) await sync.directory.take(scope, peers as never);
      };
      for (const [scope, list] of Object.entries(opts.records)) await records(scope, list);
      const watched = opts.watchHeaders ?? [];
      const members: Members = {
        cloud,
        leaves,
        admin: { readers: { names: new Map() }, handle: async () => ({ status: 404, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "not found" }) }) } as never,
        up: () => true,
        streams: (head: any) => {
          if (watched.some((h) => head?.headers?.[h] !== undefined)) opts.onWatchedHead?.(head);
          const handler = opts.customStreams?.[head?.path];
          return handler === undefined ? undefined : (ask: any) => handler({ head: ask.head ?? head, stream: ask.stream });
        },
      };
      const handle = ++next;
      const close = async () => {
        if (!closers.delete(close)) return;
        await sync.close();
        await cloud.close();
        db.close();
      };
      closers.add(close);
      return {
        handle,
        updateRecords: records,
        serveConnection: (conn: any) => serve(members, connectionOf(conn)),
        close,
      };
    },
    async close(): Promise<void> {
      for (const close of [...closers]) await close();
    },
  };
}
