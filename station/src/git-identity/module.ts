// Per-workspace, per-member Git commit identity as a part of the station (parts.ts):
// exposes the `git_identity` MCP tool for agents (scoped to the chat's workspace) and `/git-identities`
// admin API routes for clients (scoped to `r.viewer.workspace`), refreshing live sessions in that workspace
// when a member's binding changes.
import { Effect, Layer } from "effect";
import type { Route } from "../api/admin.ts";
import { codedError, error, input, ok, param, type Answer, type Request } from "../api/request.ts";
import { CodedRefusal } from "../ops/notice-code.ts";
import { managesStation, readOnly } from "../mesh/credential.ts";
import {
  deleteGitIdentity,
  listGitIdentities,
  memberGitStatus,
  normalizeMemberEmail,
  normalizeWorkspace,
  resolveSessionGitIdentity,
  setGitIdentity,
} from "../ops/git-identity.ts";
import { Agents } from "../sessions/agents.ts";
import { Parts, Paths } from "../services.ts";
import type { Tool } from "../tools/mcp.ts";

export type GitIdentityDeps = {
  data: string;
  sessionMember: (session: string) => string | null;
  sessionWorkspace: (session: string) => string | null;
  onChanged: (email: string, workspace: string) => void;
};

export const GIT_IDENTITY = {
  name: "git_identity",
  description:
    "Manage per-workspace, per-member Git commit user.name/user.email on this station (status/set/clear for the current chat's workspace). For GitHub pushes, sign in one dedicated bot/machine GitHub account on the station instead of personal tokens.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["status", "set", "clear"], description: "Default: status." },
      email: { type: "string", description: "Member email (default: chat starter)." },
      all: { type: "boolean", description: "status: list all members in this workspace." },
      gitName: { type: "string", description: "set: user.name." },
      gitEmail: { type: "string", description: "set: user.email." },
    },
    additionalProperties: false,
  },
};

export function gitIdentityTools(deps: GitIdentityDeps): Tool[] {
  const targetEmail = (session: string, raw: unknown): string => {
    if (typeof raw === "string" && raw.trim() !== "") {
      const normalized = normalizeMemberEmail(raw);
      if (normalized === null) throw new Error(`invalid email: ${raw}`);
      return normalized;
    }
    const resolved = deps.sessionMember(session);
    if (resolved === null) {
      throw new Error("this chat is not owned by a workspace member email; pass email explicitly");
    }
    return resolved;
  };

  const targetWorkspace = (session: string): string => {
    const ws = normalizeWorkspace(deps.sessionWorkspace(session));
    if (ws === null) {
      throw new Error("this chat does not belong to a workspace");
    }
    return ws;
  };

  return [
    {
      ...GIT_IDENTITY,
      run: async (session: string, args: Record<string, unknown>) => {
        const action = typeof args.action === "string" ? args.action : "status";
        const workspace = targetWorkspace(session);
        if (action === "status") {
          if (args.all === true) {
            return JSON.stringify({ workspace, members: await listGitIdentities(deps.data, workspace) }, null, 2);
          }
          const email = targetEmail(session, args.email);
          const status = await memberGitStatus(deps.data, workspace, email);
          const active = await resolveSessionGitIdentity(deps.data, workspace, email);
          return JSON.stringify(
            {
              workspace,
              ...status,
              active: active !== null,
              note:
                active === null
                  ? "No Git commit identity configured yet for this workspace; sessions fall back to the station's default git config. Use git_identity {action: \"set\", gitName, gitEmail} to set this member's commit author for this workspace."
                  : "Active: sessions and local jobs for this member in this workspace automatically inject their Git user.name/user.email via GIT_CONFIG_*.",
            },
            null,
            2,
          );
        }
        if (action === "set") {
          const email = targetEmail(session, args.email);
          const saved = await setGitIdentity(deps.data, {
            workspace,
            email,
            ...(typeof args.gitName === "string" ? { gitName: args.gitName } : {}),
            ...(typeof args.gitEmail === "string" ? { gitEmail: args.gitEmail } : {}),
          });
          deps.onChanged(email, workspace);
          return JSON.stringify({ workspace, updated: await memberGitStatus(deps.data, workspace, saved.email, saved) }, null, 2);
        }
        if (action === "clear") {
          const email = targetEmail(session, args.email);
          const removed = await deleteGitIdentity(deps.data, workspace, email);
          if (removed) deps.onChanged(email, workspace);
          return JSON.stringify({ workspace, email, removed }, null, 2);
        }
        throw new Error(`unknown action: ${action}`);
      },
    },
  ];
}

export function gitIdentityRoutes(
  data: string,
  onChanged: (email: string, workspace: string) => void,
  defaultWorkspace?: () => string | null,
): Route[] {
  const wsOf = (r: Request): string | null => normalizeWorkspace(r.viewer.workspace) ?? normalizeWorkspace(defaultWorkspace?.());

  const resolveTarget = (r: Request, given: unknown): { workspace: string; email: string } | Answer => {
    if (readOnly(r.viewer)) return error(403, "read-only");
    const workspace = wsOf(r);
    if (workspace === null) return error(400, "workspace is required");
    const viewerEmail = normalizeMemberEmail(r.viewer.email);
    const requested = typeof given === "string" && given.trim() !== "" ? normalizeMemberEmail(given) : viewerEmail;
    if (requested === null) return error(400, "invalid member email");
    if (requested !== viewerEmail && !managesStation(r.viewer)) return codedError(403, "only a station admin may change another member's Git identity", "station.refused.git.managersOnly");
    return { workspace, email: requested };
  };

  return [
    {
      method: "GET",
      pattern: /^\/git-identities\/*$/,
      handle: async (r) => {
        const workspace = wsOf(r);
        const viewerEmail = normalizeMemberEmail(r.viewer.email);
        if (workspace === null) {
          return ok({
            members: [],
            ...(viewerEmail ? { me: { email: viewerEmail, gitName: null, gitEmail: null, updatedAt: null } } : {}),
          });
        }
        return ok({
          workspace,
          members: await listGitIdentities(data, workspace),
          ...(viewerEmail ? { me: await memberGitStatus(data, workspace, viewerEmail) } : {}),
        });
      },
    },
    {
      method: "PUT",
      pattern: /^\/git-identities\/*$/,
      handle: async (r) => {
        const body = input(r);
        const target = resolveTarget(r, body.email);
        if (!("email" in target)) return target;
        try {
          const saved = await setGitIdentity(data, {
            workspace: target.workspace,
            email: target.email,
            ...(body.gitName !== undefined ? { gitName: typeof body.gitName === "string" ? body.gitName : null } : {}),
            ...(body.gitEmail !== undefined ? { gitEmail: typeof body.gitEmail === "string" ? body.gitEmail : null } : {}),
          });
          onChanged(target.email, target.workspace);
          return ok({ workspace: target.workspace, member: await memberGitStatus(data, target.workspace, target.email, saved) });
        } catch (e) {
          return error(400, (e as Error).message, e instanceof CodedRefusal ? e.errorCode : undefined);
        }
      },
    },
    {
      method: "DELETE",
      pattern: /^\/git-identities\/*$/,
      handle: async (r) => {
        const target = resolveTarget(r, param(r, "email"));
        if (!("email" in target)) return target;
        const removed = await deleteGitIdentity(data, target.workspace, target.email);
        if (removed) onChanged(target.email, target.workspace);
        return ok({ workspace: target.workspace, email: target.email, removed });
      },
    },
  ];
}

export const GitIdentityLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { data } = yield* Paths;
    const parts = yield* Parts;
    const { hub } = yield* Agents;
    const onChanged = (email: string, workspace: string) => hub.refreshMemberGitIdentity(email, workspace);
    parts.routes(gitIdentityRoutes(data, onChanged, () => hub.wsOf(null)));
    parts.tools(
      gitIdentityTools({
        data,
        sessionMember: (session) => hub.memberEmailOf(session),
        sessionWorkspace: (session) => hub.wsOf(session),
        onChanged,
      }),
    );
  }),
);
