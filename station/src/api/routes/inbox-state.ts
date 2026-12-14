// Per-person inbox triage state (dismissed alerts/failures and snoozed items) carried across devices (inbox-state.ts).
// GET /inbox-state gives the asker's own (`state`, null before any); PUT /inbox-state `{state}` merges per-key LWW
// with what is kept (`mergeInboxState`), saves if changed, and tells that person's devices alone (`inboxState`, `{workspace}`).
import { type Answer, type Request, error, genericError, json } from "../request.ts";
import type { Route } from "../admin.ts";
import { log } from "../../ops/log.ts";
import { RecordRefusal } from "../../../../shared/preset-records.ts";
import {
  INBOX_STATE_BODY_MOST,
  type InboxState,
  canonicalInboxState,
  inboxStateOf,
  mergeInboxState,
} from "../../../../shared/inbox-state.ts";

export type InboxStateKept = {
  inboxState(ws: string, sub: string): string | null;
  putInboxState(ws: string, sub: string, json: string): void;
};

export function routes({ kept, told, now }: { kept: InboxStateKept; told?: (ws: string, sub: string) => void; now?: () => number }): Route[] {
  const read = (ws: string, sub: string): InboxState | null => {
    const text = kept.inboxState(ws, sub);
    try {
      return text === null ? null : inboxStateOf(JSON.parse(text));
    } catch (e) {
      log.warn("inbox-state", "a person's inbox state does not read; taken as not set", { error: (e as Error).message });
      return null;
    }
  };
  return [
    {
      method: "GET",
      pattern: /^\/inbox-state$/,
      handle: async (r: Request): Promise<Answer> => {
        if (!r.viewer.sub) return error(403, "inbox state is a person's own");
        return json(200, JSON.stringify({ state: read(r.viewer.workspace, r.viewer.sub) }));
      },
    },
    {
      method: "PUT",
      pattern: /^\/inbox-state$/,
      handle: async (r: Request): Promise<Answer> => {
        if (!r.viewer.sub) return error(403, "inbox state is a person's own");
        if (r.body.length > INBOX_STATE_BODY_MOST) return genericError(413, "request too large");
        let given: InboxState;
        try {
          given = inboxStateOf((JSON.parse(r.body.toString("utf8") || "{}") as { state?: unknown } | null)?.state);
        } catch (e) {
          return e instanceof RecordRefusal ? error(400, e.message) : genericError(400, "invalid JSON");
        }
        const { workspace: ws, sub } = r.viewer;
        const was = read(ws, sub);
        const nowMs = now?.() ?? 0;
        const merged = was === null ? mergeInboxState(given, given, nowMs) : mergeInboxState(was, given, nowMs);
        if (was === null || canonicalInboxState(merged) !== canonicalInboxState(was)) {
          kept.putInboxState(ws, sub, JSON.stringify(merged));
          told?.(ws, sub);
        }
        return json(200, JSON.stringify({ state: merged }));
      },
    },
  ];
}
