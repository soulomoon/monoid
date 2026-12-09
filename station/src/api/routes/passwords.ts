// Station HTTP routes for third-party password-manager approval requests and signed decisions.
// Kept separate from `station/src/api/routes/vault-requests.ts`.
import type { LockState } from "../../../../shared/lock.ts";
import type { Viewer } from "../../mesh/credential.ts";
import type { PasswordDeny, PasswordGrant } from "../../passwords/crypto.ts";
import type { Passwords } from "../../passwords/passwords.ts";
import type { Route } from "../admin.ts";
import { type Answer, type Request, json, refusalFields } from "../request.ts";
import { passwordRefusalCode } from "../../vault/refusal-codes.ts";

export type PasswordRoutesDeps = {
  passwords: Passwords;
  /// The lock a workspace's grants are verified against (workspace lock in safe mode, or members' personal locks).
  lock(workspace: string, viewer?: Viewer): LockState | null;
};

const refuse = (status: number, code: string, error: string): Answer =>
  json(status, JSON.stringify(refusalFields(error, passwordRefusalCode(code, error), { code })));

function body(r: Request): unknown {
  try {
    return JSON.parse(r.body.toString("utf8"));
  } catch {
    return undefined;
  }
}

export const routes = ({ passwords, lock }: PasswordRoutesDeps): Route[] => {
  const locked = (r: Request) => lock(r.viewer.workspace, r.viewer);
  const NEEDS_LOCK = () => refuse(409, "password_needs_lock", "password grants require a lock pinned on this station; enable safe mode or set up your personal lock in Settings > Security");
  const decide = (r: Request, f: (o: any) => string | null): Answer => {
    const o = body(r);
    if (o === null || typeof o !== "object") return refuse(400, "password_invalid", "a decision, as JSON");
    const why = f(o);
    return why === null ? json(200, JSON.stringify({ ok: true })) : refuse(409, "password_refused", why);
  };
  return [
    {
      method: "GET",
      pattern: /^\/passwords\/requests$/,
      handle: async (r) =>
        json(
          200,
          JSON.stringify({
            requests: passwords.pending(r.viewer.workspace, r.viewer.email),
            history: passwords.history(r.viewer.workspace, r.viewer.email),
          }),
        ),
    },
    {
      method: "POST",
      pattern: /^\/passwords\/grants$/,
      handle: async (r) => {
        const l = locked(r);
        return l === null ? NEEDS_LOCK() : decide(r, (o) => passwords.grant(l, r.viewer.workspace, r.viewer.sub, r.viewer.email, o as PasswordGrant));
      },
    },
    {
      method: "POST",
      pattern: /^\/passwords\/denials$/,
      handle: async (r) => {
        const l = locked(r);
        return l === null ? NEEDS_LOCK() : decide(r, (o) => passwords.deny(l, r.viewer.workspace, r.viewer.sub, r.viewer.email, o as PasswordDeny));
      },
    },
  ];
};
