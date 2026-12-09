// The workspaces the station is in: GET lists them, to the owners and admins of any of them
// all of them, to anyone else only their own; POST /workspaces/join `{token}` (one-time, from the workspace to join) has
// it join one more, staying in those it is in: for the owners and admins of any of them. `lock`: that workspace's
// lock's head as the asking device has it, which the station pins there (a locked station joins locked ones only); a lock
// it keeps there already, not holding that head, stays (409, cli.ts `KeptLock`): only its machine resets it.
import { type Answer, type Request, codedError, error, genericError, json } from "../request.ts";
import type { Route } from "../admin.ts";
import { managesStation } from "../../mesh/credential.ts";
import type { Cloud } from "../../cloud/state.ts";
import { KeptLock, joinWorkspace } from "../../cli.ts";

export type WorkspacesDeps = { cloud: Cloud; data: string; changed?: () => void };

const view = (cloud: Cloud, r: Request) => ({
  workspaces: cloud
    .memberships()
    .filter((m) => managesStation(r.viewer) || m.workspace === r.viewer.workspace)
    .map((m) => ({ workspace: m.workspace, workspaceName: m.workspace_name, name: m.name, home: m.home, mode: m.rig !== undefined ? "tasks" : "full" })),
  // Whether it may join more (a locked one: locked workspaces only).
  canJoin: managesStation(r.viewer),
});

export const routes = ({ cloud, data, changed }: WorkspacesDeps): Route[] => [
  { method: "GET", pattern: /^\/workspaces$/, handle: async (r: Request) => json(200, JSON.stringify(view(cloud, r))) },
  {
    method: "POST",
    pattern: /^\/workspaces\/join$/,
    handle: async (r: Request): Promise<Answer> => {
      if (!managesStation(r.viewer)) return codedError(403, "only the owners and admins of this station's workspaces add it to another workspace", "station.refused.workspace.joinManagersOnly");
      let token: unknown;
      let lock: unknown;
      let rig: unknown;
      let person: unknown;
      try {
        ({ token, lock, rig, person } = JSON.parse(r.body.toString("utf8") || "{}") ?? {});
      } catch {
        return genericError(400, "invalid JSON");
      }
      if (typeof token !== "string" || token === "") return error(400, "token is required");
      if (lock !== undefined && lock !== null && (typeof lock !== "string" || !/^[0-9a-f]{64}$/.test(lock))) return error(400, "lock: a lock's hash");
      if (rig === true && (typeof person !== "string" || !/^[0-9a-f]{64}$/.test(person))) return error(400, "person: owner's personal lock hash");
      try {
        const joined = await joinWorkspace(data, token, typeof lock === "string" ? lock : undefined, { cloud, ...(rig === true ? { rig: person as string } : {}) });
        cloud.reload(true);
        changed?.();
        return json(200, JSON.stringify({ joined: { workspace: joined.workspace, workspaceName: joined.workspace_name, name: joined.name }, ...view(cloud, r) }));
      } catch (e) {
        // Joined, the lock it keeps there left as it is (cli.ts `nameJoinedLock`): what it is in now is read again.
        if (e instanceof KeptLock) {
          cloud.reload(true);
          changed?.();
        }
        return error(409, (e as Error).message);
      }
    },
  },
];
