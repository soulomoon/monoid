// Comma on the station: its connects as every platform's are kept (connects/connects.ts: connected as config.json and
// the station's workspace say, what Comma calls its people in <data>/comma-names.json), and the Comma Tasks their
// agents work in (<data>/comma-tasks.json). A Comma connect is made of the line Comma's still.fail plugin shows:
// `comma <server> <token>`.
import { hostname } from "node:os";
import { join } from "node:path";
import type { Connection } from "../connects/connections.ts";
import { type ConnectsOptions, makeConnects } from "../connects/connects.ts";
import { NAMES_FILE } from "../connects/keys.ts";
import type { NameBook } from "../connects/names.ts";
import { log } from "../ops/log.ts";
import { type CommaPeerInfo, type CommaProduct, commaDisplayName, commaPeerFromConfig, commaTeamLabel } from "./identity.ts";
import { type CommaChats, type CommaCmftBridge, type CommaIndexes, type CommaTaskPeers, type CommaWorkspaceMeta, CommaSurface } from "./surface.ts";
import type { DynamicMcpSpec } from "../tools/managed-mcp.ts";
import { CommaTasks } from "./tasks.ts";

type Json = any;

/// A Comma connect as config.json has it, as far as its connection goes.
export type CommaConnect = { id: string; enabled: boolean; server: string; token: string; workspace?: string | null; ownerEmail?: string | null; product?: CommaProduct | null; tenantName?: string | null; groupName?: string | null };
type ScopedConnect = CommaConnect & { scope: string | null; scopeVersion: number; resolvedOwnerEmail: string | null };

const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const ownerEmailOf = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const email = v.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+$/.test(email) && email.length <= 200 ? email : null;
};

export function commaConnects(raw: Json): CommaConnect[] {
  return (Array.isArray(raw?.connects) ? raw.connects : [])
    .filter((c: Json) => c?.kind === "comma")
    .map((c: Json): CommaConnect => {
      const peer = commaPeerFromConfig(c?.comma);
      return {
        id: String(c?.id ?? ""),
        enabled: c?.enabled !== false,
        server: nonEmpty(c?.comma?.server) ?? "",
        token: nonEmpty(c?.comma?.token) ?? "",
        workspace: nonEmpty(c?.workspace),
        ownerEmail: ownerEmailOf(c?.createdBy?.id),
        product: peer.product,
        tenantName: peer.tenantName,
        groupName: peer.groupName,
      };
    });
}

/// The line Comma's still.fail plugin shows, `comma <server> <token>`, as its server (an https or http origin, also
/// when the line names the socket's `wss://` or `ws://`) and token; null when it is not one.
export function commaLine(line: string): { server: string; token: string } | null {
  const words = line.trim().split(/\s+/);
  if (words.length !== 3 || words[0] !== "comma") return null;
  const [, server, token] = words as [string, string, string];
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return null;
  }
  // Comma shows its connector's address, which may be the socket's (`wss://…`, as its production does): kept as the
  // https one, which the connection is made of either way (surface.ts).
  const scheme = ({ "https:": "https:", "http:": "http:", "wss:": "https:", "ws:": "http:" } as Record<string, string>)[url.protocol];
  if (scheme === undefined || !/^[A-Za-z0-9_-]{8,512}$/.test(token)) return null;
  return { server: `${scheme}//${url.host}`, token };
}

/// A token as the pages are shown it.
export const maskToken = (s: string) => (s.length <= 4 ? (s === "" ? "" : "••••") : `••••${s.slice(-4)}`);

export type CommaOptions = ConnectsOptions & {
  /// How a connect's connection is made (tests); default a CommaSurface.
  create?: (connect: CommaConnect, book: NameBook, tasks: CommaTasks) => Connection;
  /// The index and Router of a workspace the station is in, its home one or one it joined, each connect sending
  /// Comma its own workspace's (null: the home one). Called only after the previous station has exited.
  scope: (workspace: string) => { indexes: CommaIndexes; chats: CommaChats };
  /// What a connect of a workspace the station is not in sends: an empty reset, clearing rows older stations may have
  /// sent to it.
  empty: CommaIndexes;
  home: () => string | null;
  /// Whether the station is in `workspace` now.
  within: (workspace: string) => boolean;
  /// Moves whenever the station's workspaces change (its home one, those it is in).
  scopeVersion: () => number;
  onScopeChange: (changed: () => void) => () => void;
  previousExited: Promise<void>;
  /// What the station calls itself to Comma for a connect of workspace `ws` (null: the home one): that workspace's
  /// name and its own there, so the still.fail stations Comma lists say which workspace each is. Default: the host's name.
  name?: (ws: string | null) => string;
  /// Fallback owner email for a connect whose config has no `createdBy` email (only when unambiguous, e.g. a
  /// single-member workspace).
  ownerEmail?: (ws: string | null) => string | null;
  /// Metadata of workspace `ws` (null: the home one) reported in capabilities.stillfail_workspace.
  workspaceMeta?: (ws: string | null) => CommaWorkspaceMeta | null;
  /// Notifies when workspace metadata may have changed.
  onWorkspaceMetaChange?: (changed: () => void) => () => void;
  /// Last activity timestamp (Unix ms) of the connect's owner in still.fail, reported in capabilities.stillfail_owner_active_at.
  ownerActiveAt?: (ws: string | null, ownerEmail: string | null) => number | null;
  /// Notifies when owner activity may have moved into a new 30-second bucket.
  onOwnerActiveChange?: (changed: () => void) => () => void;
  /// Cheap opaque revision token for the station's configured/discovered models list.
  modelsVersion?: () => unknown;
  /// Notifies when the station's profile/model configuration changes.
  onModelsChange?: (changed: () => void) => () => void;
  /// This station's id (cloud.state?.station ?? null), used to scope connect-level task.index fields.
  stationId?: () => string | null;
  /// CMFT v2 `/v1/connect` dispatch bridge.
  cmft?: CommaCmftBridge | null;
  /// How connect `connect` of workspace `workspace` reaches the workspace's other stations for the Tasks Comma asks to
  /// run there (`start.station`); none, every Task runs here.
  peers?: (workspace: string, connect: string) => CommaTaskPeers;
  /// Registers or clears an ephemeral workspace-scoped MCP server advertised by connect `connectId`'s `connected` frame.
  onMcp?: (connectId: string, spec: DynamicMcpSpec | null) => void;
};

export type CommaParts = ReturnType<typeof makeComma>;

export function makeComma(options: CommaOptions) {
  const tasks = new CommaTasks(join(options.data, "comma-tasks.json"));
  let closing = false;
  let configured = new Map(commaConnects(options.config.raw()).map((c) => [c.id, c]));
  // Update the guard before the connect manager begins its asynchronous reconciliation.
  const stopScope = options.config.listen((raw) => { configured = new Map(commaConnects(raw).map((c) => [c.id, c])); });
  let previousReady = false;
  void options.previousExited.then(() => { previousReady = true; }, () => {});
  const create =
    options.create ??
    ((c: ScopedConnect, book: NameBook, t: CommaTasks) => {
      const workspace = c.scope, version = c.scopeVersion;
      const within = () => workspace !== null && options.within(workspace);
      // A connect of a workspace the station is not in sends the empty reset, and stops as the station joins it.
      const isIn = within();
      const inScope = () => {
        if (closing) return false;
        // Also notice a config edited by another process before sending a page or answering a Router request.
        options.config.raw();
        const now = configured.get(c.id);
        return now !== undefined && now.enabled && now.server === c.server && now.token === c.token &&
          (now.workspace ?? null) === (c.workspace ?? null) && (options.inWorkspace?.(c.workspace ?? null) ?? true) &&
          within() === isIn && options.scopeVersion() === version;
      };
      const scoped = () => {
        if (!previousReady || workspace === null || !isIn || !inScope()) throw new Error("the workspace is handing over; retry");
        return options.scope(workspace);
      };
      const chats: CommaChats | null = isIn ? {
        read: (ref, after, limit) => scoped().chats.read(ref, after, limit),
        say: (ref, text, key, requester, connect, closeCard, expectedCardSeq, requesterEmail) => scoped().chats.say(ref, text, key, requester, connect, closeCard, expectedCardSeq, requesterEmail),
      } : null;
      return new CommaSurface({ connect: c.id, server: c.server, token: c.token, name: options.name?.(c.workspace ?? null) ?? hostname(), workspace, ownerEmail: c.resolvedOwnerEmail, tasks: t, store: options.store,
        models: () => options.models?.(c.id) ?? [], modelsVersion: options.modelsVersion,
        onModelsChange: isIn ? (options.onModelsChange ?? ((changed) => options.config.listen(() => changed()))) : undefined,
        book, stats: isIn ? () => scoped().indexes : options.empty,
        chats, inScope, previousExited: options.previousExited,
        workspaceMeta: isIn && options.workspaceMeta ? () => options.workspaceMeta!(c.workspace ?? null) : undefined,
        onWorkspaceMetaChange: isIn ? options.onWorkspaceMetaChange : undefined,
        ownerActiveAt: isIn && options.ownerActiveAt ? () => options.ownerActiveAt!(c.workspace ?? null, c.resolvedOwnerEmail) : undefined,
        onOwnerActiveChange: isIn ? options.onOwnerActiveChange : undefined,
        stationId: options.stationId,
        cmft: isIn ? (options.cmft ?? null) : null,
        peers: isIn && workspace !== null && options.peers ? options.peers(workspace, c.id) : null,
        onMcp: isIn && options.onMcp ? (spec) => options.onMcp!(c.id, spec) : undefined });
    });
  let livePeerOf = (_id: string): CommaPeerInfo | null => null;
  const connects = makeConnects<ScopedConnect>(options, {
    kind: "comma",
    names: NAMES_FILE.comma,
    connects: (raw) => commaConnects(raw).map((c) => ({
      ...c,
      scope: c.workspace ?? options.home(),
      scopeVersion: options.scopeVersion(),
      resolvedOwnerEmail: c.ownerEmail ?? ownerEmailOf(options.ownerEmail?.(c.workspace ?? null)),
    })),
    // A workspace or owner edit changes what this connection sends or is allowed to see, even if its token is unchanged.
    credentials: (c) => (c.server === "" || c.token === "" ? null : JSON.stringify([c.server, c.token, c.workspace ?? null, c.scope, c.scopeVersion, c.resolvedOwnerEmail])),
    create: (c, book) => create(c, book, tasks),
    seen: (c) => {
      const live = livePeerOf(c.id);
      if (live === null) return null;
      const switched = live.product !== null && c.product !== null && c.product !== undefined && live.product !== c.product;
      const product = live.product ?? c.product ?? null;
      const tenantName = live.tenantName ?? (switched ? null : (c.tenantName ?? null));
      const groupName = live.groupName ?? (switched ? null : (c.groupName ?? null));
      if (product === (c.product ?? null) && tenantName === (c.tenantName ?? null) && groupName === (c.groupName ?? null)) return null;
      return (entry) => {
        entry.comma = entry.comma !== null && typeof entry.comma === "object" ? entry.comma : {};
        if (product !== null) entry.comma.product = product;
        else delete entry.comma.product;
        if (tenantName !== null) entry.comma.tenantName = tenantName;
        else delete entry.comma.tenantName;
        if (groupName !== null) entry.comma.groupName = groupName;
        else delete entry.comma.groupName;
      };
    },
  });
  livePeerOf = (id: string) => {
    const surface = connects.chat(id) as { commaInfo?: () => CommaPeerInfo } | undefined;
    return typeof surface?.commaInfo === "function" ? surface.commaInfo() : null;
  };
  // Reconcile with a new snapshot even when the connection's configured token did not change.
  const stopWorkspaces = options.onScopeChange(() => {
    void connects.reconcile().catch((error) => log.warn("comma", "connects not brought in line with the workspace", { error: (error as Error).message }));
  });

  return {
    ...connects,
    close: async () => { closing = true; stopWorkspaces(); stopScope(); await connects.close(); await tasks.written(); },
    tasks,
    /// Sends a JSON-RPC notification frame (`cmft.usage`, `cmft.draft`, etc.) over connect `id`'s active socket.
    sendNotification: (id: string, method: string, params: Json): boolean => {
      const surface = connects.chat(id) as { sendNotification?: (m: string, p: Json) => boolean } | undefined;
      return typeof surface?.sendNotification === "function" ? surface.sendNotification(method, params) : false;
    },
    /// What the overview says of a Comma connect besides what all connects say.
    shown: (raw: Json): Record<string, unknown> => {
      const c = raw?.comma ?? {};
      const kept = commaPeerFromConfig(c);
      const live = livePeerOf(String(raw?.id ?? ""));
      const switched = live?.product !== null && live?.product !== undefined && kept.product !== null && live.product !== kept.product;
      const product = live?.product ?? kept.product;
      const tenantName = live?.tenantName ?? (switched ? null : kept.tenantName);
      const groupName = live?.groupName ?? (switched ? null : kept.groupName);
      return {
        name: commaDisplayName(product),
        team: commaTeamLabel(product, tenantName, groupName),
        botImage: null,
        comma: {
          server: nonEmpty(c.server) ?? "",
          token: maskToken(nonEmpty(c.token) ?? ""),
          ...(product !== null ? { product } : {}),
          ...(tenantName !== null ? { tenantName } : {}),
          ...(groupName !== null ? { groupName } : {}),
        },
      };
    },
  };
}
