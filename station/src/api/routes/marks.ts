// What a viewer marks on chats and sessions, written straight to the store (admin/mod.rs): read positions, names,
// pins, keeping, dismissing, closing a card, widget states. What needs a running session (messages, archiving, stopping)
// is the hub's (routes/hub.ts).
import { checkWrite, members } from "../seen.ts";
import { type Request, type Answer, codedError, codedRefusal, genericRefusal, segment, ok, Refused, input, saidRefusal, thrownAnswer } from "../request.ts";
import type { Route, Tools } from "../admin.ts";
import { STILLFAIL_SURFACE, cardOfEntry } from "../../store/rows.ts";
import type { Store } from "../../store/store.ts";
import { matchCloseCardOption } from "../../store/card-choice.ts";


/// The most a widget's state takes, as JSON; the most of its modelContent the agent
/// is told, in characters.
const WIDGET_STATE_MAX = 16384;
const WIDGET_MODEL_MAX = 4000;


/// A name given by hand (`title`): trimmed, at most 80 characters; none or empty is null.
function title(i: Record<string, unknown>): string | null {
  const t = typeof i.title === "string" ? i.title.trim() : "";
  return t === "" ? null : [...t].slice(0, 80).join("");
}

/// What of a widget's state is for the agent: its modelContent, a string as it is and anything else as JSON, cut.
function widgetModel(state: unknown): string | null {
  if (state === null || typeof state !== "object" || !("modelContent" in state)) return null;
  const model = (state as any).modelContent;
  if (model === null) return null;
  return [...(typeof model === "string" ? model : JSON.stringify(model))].slice(0, WIDGET_MODEL_MAX).join("");
}

/// A whole number from JSON (`as_f64` with no fraction), at least `min`.
function whole(v: unknown, min: number): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= min ? v : null;
}

export const routes = ({ read, store, cardChoice }: Tools): Route[] => {
  /// Answered by the store, its refusals as `{error}`; 503 while there is no store (a station starting).
  const write = async (f: (s: Store) => Promise<Answer> | Answer): Promise<Answer> => {
    if (store === undefined) return codedError(503, "station starting", "station.refused.station.starting");
    try {
      return await f(store);
    } catch (e) {
      return thrownAnswer(e, 500);
    }
  };
  const session = (s: Store, key: string) => {
    if (s.getSession(key) === null) throw codedRefusal(404, `unknown session ${key}`, "station.refused.chat.gone");
  };
  const thread = (s: Store, id: string) => {
    const n = /^[+-]?\d+$/.test(id) ? Number(id) : NaN;
    const found = Number.isSafeInteger(n) ? s.getThread(n) : null;
    if (found === null) throw codedRefusal(404, `unknown thread ${id}`, "station.refused.chat.gone");
    return found;
  };
  const threadView = (r: Request, id: number) => read(r, "thread", { id: String(id), viewer: r.viewer, lang: r.lang });

  return [
    {
      method: "POST",
      pattern: /^\/*sessions\/+([^/]+)\/+title(?:\/.*)?$/,
      handle: (r, [k]) =>
        write((s) => {
          const i = input(r);
          const key = segment(k!);
          session(s, key);
          const name = title(i);
          const anchor = s.conversationOf(key);
          s.setTitle(anchor, name);
          // Once the session has a chat of its own, the list names it by that chat: the chat takes the name too.
          const home = s.homeChat(anchor);
          if (home !== null) s.setThreadTitle(home.id, name);
          return ok({ ok: true });
        }),
    },
    {
      method: "PUT",
      pattern: /^\/*sessions\/+([^/]+)\/+widget-state(?:\/.*)?$/,
      handle: (r, [k]) =>
        write((s) => {
          const i = input(r);
          const key = segment(k!);
          session(s, key);
          const path = i.path === undefined || i.path === null ? "" : typeof i.path === "string" ? i.path : JSON.stringify(i.path);
          if (path === "") throw new Refused(400, "path is required");
          const state = i.state === undefined ? null : i.state;
          const text = JSON.stringify(state);
          if (Buffer.byteLength(text) > WIDGET_STATE_MAX) throw new Refused(400, `widget state is over ${WIDGET_STATE_MAX} bytes`);
          s.putWidgetState(key, path, text, widgetModel(state));
          return ok({ ok: true });
        }),
    },
    // A chat kept at the top of the viewer's list (PUT), or let go: by its item's id, its session's key.
    ...["PUT", "DELETE"].map(
      (method): Route => ({
        method,
        pattern: /^\/*sessions\/+([^/]+)\/+pin(?:\/.*)?$/,
        handle: (r, [k]) =>
          write((s) => {
            const key = segment(k!);
            session(s, key);
            const anchor = s.conversationOf(key);
            s.setPin(r.viewer.email, anchor, method === "PUT");
            return ok({ session: anchor, pinned: method === "PUT" });
          }),
      }),
    ),
    // A chat the viewer kept (PUT …/keep, below) let go.
    {
      method: "DELETE",
      pattern: /^\/*threads\/+([^/]+)\/+keep(?:\/.*)?$/,
      handle: (r, [rawId]) =>
        write((s) => {
          const t = thread(s, segment(rawId!));
          s.unkeepChat(r.viewer.email, t.id);
          return ok({ kept: false });
        }),
    },
    {
      method: "PUT",
      pattern: /^\/*threads\/+([^/]+)\/+(read|hidden|muted|title|keep|dismissed|closed-card)(?:\/.*)?$/,
      handle: (r, [rawId, action]) =>
        write(async (s) => {
          const t = thread(s, segment(rawId!));
          const viewer = r.viewer.email;
          switch (action) {
            case "hidden": {
              const hidden = input(r).hidden;
              if (typeof hidden !== "boolean") throw genericRefusal(400, "hidden must be a boolean");
              s.setChatHidden(viewer, t.id, hidden);
              return ok({ hidden });
            }
            case "muted": {
              const muted = input(r).muted;
              if (typeof muted !== "boolean") throw genericRefusal(400, "muted must be a boolean");
              s.setChatMuted(viewer, t.id, muted);
              return ok({ muted });
            }
            case "read": {
              const n = whole(input(r).n, 0);
              if (n === null) throw saidRefusal(r.lang, 400, "station.admin.badN");
              return ok({ viewer, thread: t.id, n: s.setRead(viewer, t.id, n) });
            }
            // A chat named by hand; no name (or an empty one) names it by its first message again.
            case "title": {
              if (t.surface !== STILLFAIL_SURFACE) throw saidRefusal(r.lang, 400, "station.admin.renameOnlyStillfail");
              s.setThreadTitle(t.id, title(input(r)));
              return threadView(r, t.id);
            }
            case "keep":
              s.keepChat(viewer, t.id);
              return ok({ kept: true });
            // A card (or a need) the viewer will not take up (its post's entry `n`): off their list, on every device of
            // theirs; still pending for everyone else.
            case "dismissed": {
              const n = whole(input(r).n, 1);
              if (n === null) throw saidRefusal(r.lang, 400, "station.admin.badN");
              const asked = s.entriesBetween(t.id, n, n)[0];
              if (asked === undefined || (cardOfEntry(asked) === undefined && asked.authorKind !== "agent")) {
                throw saidRefusal(r.lang, 404, "station.admin.nothingWaiting");
              }
              s.dismiss(viewer, t.id, n);
              return ok({ dismissed: { thread: t.id, n } });
            }
            // End this question without sending a message or starting an agent turn.
            default: {
              const i = input(r);
              const n = typeof i.n === "number" && Number.isSafeInteger(i.n) && i.n > 0 ? i.n : null;
              if (n === null) throw saidRefusal(r.lang, 400, "station.admin.badN");
              // (the chosen option's label, its id, or both: card-choice.ts says which decides)
              const option = typeof i.option === "string" ? i.option.trim() : "";
              const optionId = typeof i.optionId === "string" ? i.optionId.trim() : "";
              if (option === "" && optionId === "") throw saidRefusal(r.lang, 400, "station.admin.badOption");
              // (a part's own card, a station's retirement's: who may choose on it is the part's to say, as this member)
              const asked = s.entriesBetween(t.id, n, n)[0];
              const card = asked === undefined ? undefined : cardOfEntry(asked);
              const own = card === undefined || card === null ? undefined : cardChoice?.(card);
              const at = { thread: t.id, n, ts: asked?.ts ?? null };
              const why = own?.may(r.viewer, card, at) ?? null;
              if (why !== null) throw typeof why === "string" ? new Refused(403, why) : new Refused(403, why.message, { errorCode: why.errorCode });
              checkWrite(s, members(s, r.viewer, t.id));
              if (!s.closeCard(viewer, t.id, n, option, r.lang, optionId || undefined)) throw saidRefusal(r.lang, 409, "station.admin.waitChanged");
              // (the part is told the card's own label and only an id the card gives that option, never the words a
              // device showed it in: an id asked for on a card from before ids decides nothing)
              const matched = card !== undefined && card !== null ? matchCloseCardOption(card, option, optionId || undefined) : null;
              own?.chosen(r.viewer, card, matched?.label ?? option, at, matched?.id);
              s.setRead(viewer, t.id, n);
              return ok({ closedCard: { thread: t.id, n } });
            }
          }
        }),
    },
  ];
};
