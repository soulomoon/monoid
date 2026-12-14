// Telegram bot connects through the admin API:
// - POST /telegram/verify: a bot token checked against Telegram (who the bot is, whether it has a webhook set)
// - POST /telegram/connects: a connect made of a token (idempotent by bot), with a pairing code for its maker
// - POST /telegram/connects/:id/pairings, DELETE the same: a pairing code for the member asking, and taking it away
// - DELETE /telegram/connects/:id/users/:user: a Telegram user unbound
// - PUT /telegram/connects/:id/token: the same bot's new token
// - telegramEntry: config merge for PUT /connects/:id (a bot's identity, token and users are read-only there)
import { type Answer, type Request, error, percentDecode } from "../request.ts";
import type { Route } from "../admin.ts";
import { log } from "../../ops/log.ts";
import { tr } from "../../ops/i18n.ts";
import { TOKEN_RE, TelegramApiError } from "../../telegram/client.ts";
import { type TelegramParts, UnknownConnect, telegramConnects } from "../../telegram/index.ts";
import { PairingNotKept } from "../../telegram/state.ts";
import { MAX_USERS } from "../../telegram/surface.ts";
import type { EntryEdit } from "../../connects/connections.ts";
import { type ConnectEditDeps, Refused, connectEdits, connectSlug, field, idOf, input, isObject, nameOf, ok, str, type Input } from "./connects.ts";

type Json = any;

/// Thrown by a create's guard where the connect is written: this workspace has the bot's connect now. It is no refusal
/// the person sees (the create becomes the reuse of that connect and nothing is written); it is a `Refused` only so the
/// config edit's wrapper lets it through as it is.
class TelegramReuse extends Refused {
  readonly id: string;
  constructor(id: string) {
    super(409, `connect ${id} has this bot already`);
    this.id = id;
  }
}

export type TelegramRoutesDeps = Omit<ConnectEditDeps, "entry"> & { telegram: TelegramParts };

const identityKeys = ["botToken", "botId", "username"] as const;

/// A Telegram connect's part of its config entry (`telegram`) as PUT /connects/:id edits it: its token, bot and users are
/// its own (a token is changed by `/token`, users by pairing and unbinding), so what is given of them must be what is
/// there. A connect is made by `/telegram/connects`, not here.
export const telegramEntry: EntryEdit = (given, had) => {
  if (had === null) {
    if (!isObject(given)) return null;
    throw new Refused(400, "Telegram connects are added through the Telegram setup, not by editing a connect");
  }
  for (const key of identityKeys) {
    const [present, value] = field(given, key);
    if (present && value !== (typeof had[key] === "string" ? had[key].trim() : null)) throw new Refused(400, `Telegram ${key} cannot be edited directly`);
  }
  if (isObject(given) && given.users !== undefined) {
    const ids = (v: unknown) => (Array.isArray(v) ? v.map((u) => String(u?.id)).sort().join(",") : "");
    if (ids(given.users) !== ids(had.users)) throw new Refused(400, "Telegram users cannot be edited directly; pair or unbind them");
  }
  return { ...had };
};

export const telegramRoutes = (deps: TelegramRoutesDeps): Route[] => {
  const { telegram } = deps;
  const { putConnect, save, raw, connectsRaw, mine, ofViewer, home } = connectEdits({
    ...deps,
    // (a new connect's part is what these routes checked against Telegram; only they make one)
    entry: (kind) => (kind === "telegram" ? ((given, had) => (had === null ? (isObject(given) ? { ...given } : null) : telegramEntry(given, had))) : undefined),
  });
  const answer = (f: (r: Request, args: string[]) => Promise<Answer> | Answer) => async (r: Request, args: string[]) => {
    try {
      return await f(r, args);
    } catch (e) {
      if (e instanceof Refused) return error(e.status, e.message);
      log.error("admin", "admin request failed", { path: r.path, error: (e as Error).message });
      return error(500, (e as Error).message);
    }
  };

  /// Who a token's bot is, and its webhook's address ("" for none); throws what a person is told when Telegram refuses it.
  const looked = async (r: Request, token: string) => {
    if (!TOKEN_RE.test(token)) throw new Refused(400, tr(r.lang, "station.telegram.badToken"));
    const client = telegram.client(token);
    let me: Json;
    try {
      me = await client.getMe();
    } catch (e) {
      if (e instanceof TelegramApiError && (e.status === 401 || e.status === 404)) throw new Refused(400, tr(r.lang, "station.telegram.badToken"));
      throw new Refused(502, (e as Error).message);
    }
    const info = await client.getWebhookInfo().catch((e) => {
      throw new Refused(502, (e as Error).message);
    });
    return { client, me, webhook: typeof info?.url === "string" ? info.url : "" };
  };

  const existing = (r: Request, id: string, kind = "telegram") => {
    const c = connectsRaw(raw()).find((c: Json) => c?.id === id && c?.kind === kind);
    if (c === undefined || !ofViewer(r, c)) throw new Refused(404, `unknown connect ${id}`);
    return c;
  };
  /// A pairing code for the member asking. Where the station cannot keep one (its state file cannot be read) none is made,
  /// and the person is told to ask again from the connect's page: a connect just made stays, with no code.
  const start = async (r: Request, id: string) => {
    await telegram.telegramState.recheck();
    // (the connect was looked at before that wait: it may be gone, moving or full by now)
    const c = telegramConnects({ connects: [existing(r, id)] })[0]!;
    busy(id);
    if (c.users.length >= MAX_USERS) throw new Refused(400, tr(r.lang, "station.telegram.tooManyUsers"));
    try {
      return await telegram.pairings.start(id, r.viewer.workspace || null, idOf(r.viewer), nameOf(r.viewer));
    } catch (e) {
      if (e instanceof PairingNotKept) throw new Refused(503, tr(r.lang, "station.telegram.pairingNotKept"));
      if (e instanceof UnknownConnect) throw new Refused(404, e.message);
      throw e;
    }
  };
  const busy = (id: string) => {
    if (deps.busy?.(id) === true) throw new Refused(409, `connect ${id} is moving to another station: edit it once it is there`);
  };

  return [
    {
      method: "POST",
      pattern: /^\/telegram\/verify$/,
      handle: answer(async (r) => {
        const token = (str(input(r).botToken) ?? "").trim();
        if (!TOKEN_RE.test(token)) return ok({ identity: null, webhook: null, errors: [tr(r.lang, "station.telegram.badToken")] });
        try {
          const { me, webhook } = await looked(r, token);
          return ok({
            identity: { botId: String(me.id), username: String(me.username ?? ""), botName: String(me.first_name ?? ""), canJoinGroups: me.can_join_groups === true, readsAllGroupMessages: me.can_read_all_group_messages === true },
            webhook: webhook === "" ? null : webhook,
            errors: [],
          });
        } catch (e) {
          if (e instanceof Refused) return ok({ identity: null, webhook: null, errors: [e.message] });
          throw e;
        }
      }),
    },
    {
      method: "POST",
      pattern: /^\/telegram\/connects$/,
      handle: answer(async (r) => {
        const i = input(r);
        const given = isObject(i.telegram) ? i.telegram : {};
        const token = (str(given.botToken) ?? "").trim();
        const { client, me, webhook } = await looked(r, token);
        const botId = String(me.id);
        const pair = (id: string) => start(r, id);
        // The connect this workspace has for the bot, with a new code: as a pairing asked for it (a connect moving is not
        // paired, and one with all its people takes no more).
        const reuse = async (had: Json) => {
          busy(had.id);
          if (telegramConnects({ connects: [had] })[0]!.users.length >= MAX_USERS) throw new Refused(400, tr(r.lang, "station.telegram.tooManyUsers"));
          return ok({ id: had.id, pairing: await pair(had.id), overview: await deps.overview(r.viewer, r.lang) });
        };
        // A bot already connected here: that connect (a second request, or one whose answer was lost), with a new code.
        const had = connectsRaw(raw()).find((c: Json) => c?.kind === "telegram" && c?.telegram?.botId === botId && ofViewer(r, c));
        if (had !== undefined) return await reuse(had);
        // A bot one Bot API reader serves: another workspace of this station connected it already, and two would read the
        // same updates. Said without naming that workspace, its connect or its people (a person here may not see them).
        const inUse = (doc: Json) => connectsRaw(doc).some((c: Json) => c?.kind === "telegram" && c?.telegram?.botId === botId && !ofViewer(r, c));
        if (inUse(raw())) throw new Refused(409, tr(r.lang, "station.telegram.botInUse"));
        const held = await deps.heldBy?.(r.viewer.workspace || home(), "telegram", { botId }, false);
        if (held != null) throw new Refused(409, tr(r.lang, "station.connect.heldElsewhere", { station: held }));
        if (webhook !== "") {
          if (given.takeOverWebhook !== true) throw new Refused(409, tr(r.lang, "station.telegram.webhookSet", { url: webhook }));
          await client.deleteWebhook(false).catch((e) => {
            throw new Refused(502, (e as Error).message);
          });
        }
        const username = String(me.username ?? "");
        const taken = new Set(connectsRaw(raw()).map((c: Json) => c?.id));
        const base = connectSlug(username || String(me.first_name ?? ""), "telegram");
        let id = base;
        for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
        const fields: Json = { botToken: token, botId, username, botName: String(me.first_name ?? ""), users: [] };
        // (checked again where it is written: Telegram and the webhook were asked meanwhile)
        let overview: Json;
        try {
          overview = await putConnect(r, id, { ...i, kind: "telegram", telegram: fields }, (doc) => {
            // (this workspace connected the bot meanwhile, a second request of the same person: that connect is reused, nothing is written)
            const same = connectsRaw(doc).find((c: Json) => c?.kind === "telegram" && c?.telegram?.botId === botId && ofViewer(r, c));
            if (same !== undefined) throw new TelegramReuse(same.id);
            if (inUse(doc)) throw new Refused(409, tr(r.lang, "station.telegram.botInUse"));
            // (this route only adds: another connect that took the id meanwhile is never taken for an edit and written over, as the Pion station's put_new_connect)
            if (connectsRaw(doc).some((c: Json) => c?.id === id)) throw new Refused(409, `connect ${id} is there already`);
          });
        } catch (e) {
          if (e instanceof TelegramReuse) {
            const same = connectsRaw(raw()).find((c: Json) => c?.id === e.id);
            if (same === undefined) throw new Refused(404, `unknown connect ${e.id}`);
            return await reuse(same);
          }
          throw e;
        }
        return ok({ id, pairing: await pair(id), overview });
      }),
    },
    {
      method: "POST",
      pattern: /^\/*telegram\/+connects\/+([^/]+)\/+pairings\/*$/,
      handle: answer(async (r, [rawId]) => {
        const id = mine(r, percentDecode(rawId!));
        busy(id);
        const c = telegramConnects({ connects: [existing(r, id)] })[0]!;
        if (c.users.length >= MAX_USERS) throw new Refused(400, tr(r.lang, "station.telegram.tooManyUsers"));
        const pairing = await start(r, id);
        return ok({ ...pairing, overview: await deps.overview(r.viewer, r.lang) });
      }),
    },
    {
      method: "DELETE",
      pattern: /^\/*telegram\/+connects\/+([^/]+)\/+pairings\/*$/,
      handle: answer(async (r, [rawId]) => {
        const id = mine(r, percentDecode(rawId!));
        existing(r, id);
        if (!telegram.pairings.cancel(id, idOf(r.viewer))) throw new Refused(404, tr(r.lang, "station.telegram.pairingNotFound"));
        return ok(await deps.overview(r.viewer, r.lang));
      }),
    },
    {
      method: "DELETE",
      pattern: /^\/*telegram\/+connects\/+([^/]+)\/+users\/+([^/]+)\/*$/,
      handle: answer(async (r, [rawId, rawUser]) => {
        const id = mine(r, percentDecode(rawId!));
        const user = percentDecode(rawUser!);
        busy(id);
        existing(r, id);
        return ok(
          await save(r, `telegram unbind ${user} of ${id}`, (doc) => {
            const entry = connectsRaw(doc).find((c: Json) => c?.id === id && c?.kind === "telegram");
            const users: Json[] = Array.isArray(entry?.telegram?.users) ? entry.telegram.users : [];
            if (!users.some((u) => u?.id === user)) throw new Refused(404, `unknown Telegram user ${user}`);
            entry.telegram.users = users.filter((u) => u?.id !== user);
          }),
        );
      }),
    },
    {
      method: "PUT",
      pattern: /^\/*telegram\/+connects\/+([^/]+)\/+token\/*$/,
      handle: answer(async (r, [rawId]) => {
        const id = mine(r, percentDecode(rawId!));
        busy(id);
        const had = existing(r, id);
        const token = (str(input(r).botToken) ?? "").trim();
        const { me } = await looked(r, token);
        if (String(me.id) !== String(had.telegram?.botId)) throw new Refused(400, tr(r.lang, "station.telegram.otherBot", { username: String(me.username ?? "") }));
        return ok(
          await save(r, `telegram token of ${id}`, (doc) => {
            // (a move may have begun, the connect gone or become another bot's while Telegram was asked)
            busy(id);
            const entry = connectsRaw(doc).find((c: Json) => c?.id === id && c?.kind === "telegram");
            if (entry === undefined) throw new Refused(404, `unknown connect ${id}`);
            if (String(me.id) !== String(entry.telegram?.botId)) throw new Refused(400, tr(r.lang, "station.telegram.otherBot", { username: String(me.username ?? "") }));
            entry.telegram = { ...entry.telegram, botToken: token, username: String(me.username ?? entry.telegram.username), botName: String(me.first_name ?? entry.telegram.botName) };
          }),
        );
      }),
    },
  ];
};
