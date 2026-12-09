// Workspace-wide shared settings carried across a workspace's stations and devices (client/core-ts/src/views/workspace-settings.ts).
// GET /workspace-settings gives the workspace's record (`workspaceSettings`, null before any) to any member; PUT /workspace-settings
// `{workspaceSettings}` requires workspace owner or admin, keeps the newer of what is kept and what arrived (`newerWorkspaceSettings`),
// and notifies every connected device of that workspace (`workspaceSettings`, `{workspace}`).
import { type Answer, type Request, codedError, error, genericError, json } from "../request.ts";
import type { Route } from "../admin.ts";
import { log } from "../../ops/log.ts";
import { RecordRefusal, canonical } from "../../../../client/core-ts/src/preset-records.ts";
import { type WorkspaceSettings, newerWorkspaceSettings, workspaceSettingsOf } from "../../../../client/core-ts/src/workspace-settings.ts";

export type WorkspaceSettingsKept = { workspaceSettings(ws: string): string | null; putWorkspaceSettings(ws: string, json: string): void };

const BODY_MOST = 4096;

export function routes({ kept, told }: { kept: WorkspaceSettingsKept; told?: (ws: string) => void }): Route[] {
  const read = (ws: string): WorkspaceSettings | null => {
    const text = kept.workspaceSettings(ws);
    try {
      return text === null ? null : workspaceSettingsOf(JSON.parse(text));
    } catch (e) {
      log.warn("workspace-settings", "workspace settings do not read; taken as not set", { error: (e as Error).message });
      return null;
    }
  };
  return [
    {
      method: "GET",
      pattern: /^\/workspace-settings$/,
      handle: async (r: Request): Promise<Answer> => {
        if (!r.viewer.workspace || !r.viewer.sub) return error(403, "workspace settings belong to a workspace");
        return json(200, JSON.stringify({ workspaceSettings: read(r.viewer.workspace) }));
      },
    },
    {
      method: "PUT",
      pattern: /^\/workspace-settings$/,
      handle: async (r: Request): Promise<Answer> => {
        if (!r.viewer.workspace || !r.viewer.sub || (r.viewer.role !== "owner" && r.viewer.role !== "admin")) {
          return codedError(403, "only workspace owners and admins can change workspace settings", "station.refused.workspace.managersOnly");
        }
        if (r.body.length > BODY_MOST) return genericError(413, "request too large");
        let given: WorkspaceSettings;
        try {
          given = workspaceSettingsOf((JSON.parse(r.body.toString("utf8") || "{}") as { workspaceSettings?: unknown } | null)?.workspaceSettings);
        } catch (e) {
          return e instanceof RecordRefusal ? error(400, e.message) : genericError(400, "invalid JSON");
        }
        const ws = r.viewer.workspace;
        const was = read(ws);
        const now = was === null ? given : newerWorkspaceSettings(was, given);
        if (was === null || canonical(now) !== canonical(was)) {
          kept.putWorkspaceSettings(ws, JSON.stringify(now));
          told?.(ws);
        }
        return json(200, JSON.stringify({ workspaceSettings: now }));
      },
    },
  ];
}
