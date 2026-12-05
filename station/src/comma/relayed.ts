// The Comma Tasks another station of the workspace hands this one to run (`comma.task`): Comma asked that station's
// connect for one to run here (`task.invite` `start.station`). Its connect is this station's hub's as
// `<connect>@<station>` (connects/remote.ts `localOf`), a connect whose surface is a CommaSurface that speaks to Comma
// through that station (`comma.task_back`) instead of a socket of its own: the same Tasks protocol, kept in this
// station's comma-tasks.json under that id, with the station and workspace it came from (so after a restart its chats
// have their surface again before that station asks anything).
import type { Handler, ModelChoice } from "../sessions/chat.ts";
import type { Connect, Runtime } from "../sessions/config.ts";
import type { Store } from "../store/store.ts";
import { TASK_BACK, TASK_OPS } from "./peer.ts";
import { CommaSurface } from "./surface.ts";
import type { CommaTasks, TaskPlace } from "./tasks.ts";

type Json = any;

/// A connect of another station's, as the Tasks it hands here have it.
class RelayedSurface extends CommaSurface {
  private readonly where: Required<Pick<TaskPlace, "relayStation" | "workspace">>;
  private readonly back: (op: string, params: Json) => Promise<Json>;

  constructor(o: {
    id: string; relayStation: string; workspace: string; tasks: CommaTasks; store: Store; models: () => ModelChoice[];
    inScope: () => boolean; receive: Handler; back: (op: string, params: Json) => Promise<Json>;
  }) {
    super({ connect: o.id, server: "", token: "", name: "", workspace: o.workspace, tasks: o.tasks, store: o.store, models: o.models, inScope: o.inScope });
    this.where = { relayStation: o.relayStation, workspace: o.workspace };
    this.back = o.back;
    this.handler = o.receive;
    this.me = { team: "Comma", teamId: "", url: "", botUserId: `stillfail:${o.id}`, botName: "Comma", botImage: null, botId: "" };
  }

  protected override place(): TaskPlace {
    return this.where;
  }

  /// Comma is asked through the connect's station; how long it may take is that station's to wait.
  protected override ask(method: string, params: Json): Promise<Json> {
    return this.back(method, params);
  }
}

export type RelayedOptions = {
  tasks: CommaTasks;
  store: Store;
  /// The models the profiles of workspace `ws` run here.
  models: (ws: string) => ModelChoice[];
  /// Whether this station is in `ws` now.
  within: (ws: string) => boolean;
  /// Takes what a relayed connect's Tasks say (the agents' `receive`).
  receive: (connect: string, event: Parameters<Handler>[0]) => Promise<void>;
  /// Asks another station of `ws` (the mesh).
  ask: (station: string, request: Json) => Promise<Json>;
};

/// The connects of other stations whose Tasks run here, their surfaces made as they are first used.
export class RelayedTasks {
  private readonly surfaces = new Map<string, RelayedSurface>();
  private readonly o: RelayedOptions;

  constructor(o: RelayedOptions) {
    this.o = o;
  }

  /// A Task's request from the station `peer` of workspace `ws`, for its connect `connect` there.
  async serve(peer: string, ws: string, connect: string, op: string, params: Json): Promise<Json> {
    if (!TASK_OPS.includes(op)) throw new Error("no such request");
    if (connect === "" || connect.includes("@") || connect.includes(":")) throw new Error("no such connect");
    const surface = this.make(`${connect}@${peer}`, peer, ws);
    return await surface.serveTask(op, params);
  }

  /// A relayed connect's surface (none for any other id).
  surface(id: string): CommaSurface | undefined {
    const had = this.surfaces.get(id);
    if (had !== undefined) return had;
    const kept = this.o.tasks.relayedConnects().find((c) => c.connect === id);
    return kept === undefined ? undefined : this.make(id, kept.relayStation, kept.workspace);
  }

  /// As the hub reads them, with config.json's: one for each relayed connect a Task is kept of.
  /// (Its own run is what its Tasks asked: every Task the connect's station hands on names its runtime, so a session is
  /// made on that, never on this bind; read without the hub, whose connects these are.)
  connects(): Connect[] {
    return this.o.tasks.relayedConnects().map(({ connect, workspace, runtime }) => ({
      id: connect, kind: "comma", enabled: true, mode: "multi-session", requireMention: true, slack: {},
      bind: { runtime: (runtime ?? "claude") as Runtime }, workspace, remote: true,
    }));
  }

  private make(id: string, relayStation: string, workspace: string): RelayedSurface {
    const kept = this.o.tasks.relayedConnects().find((c) => c.connect === id);
    if (kept !== undefined && kept.workspace !== workspace) throw new Error("that connect's Tasks are of another workspace here");
    const had = this.surfaces.get(id);
    if (had !== undefined) return had;
    const [connect] = id.split("@") as [string];
    const made = new RelayedSurface({
      id, relayStation, workspace, tasks: this.o.tasks, store: this.o.store,
      models: () => this.o.models(workspace),
      inScope: () => this.o.within(workspace),
      receive: (event) => this.o.receive(id, event),
      back: (op, params) => this.o.ask(relayStation, { method: TASK_BACK, workspace, connect, op, params }),
    });
    this.surfaces.set(id, made);
    return made;
  }
}
