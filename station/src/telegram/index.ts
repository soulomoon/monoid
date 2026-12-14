// Telegram bot connects on the station: kept as every platform's are (connects/connects.ts: connected as config.json and
// the station's workspace say, people in <data>/telegram-names.json), with update offsets and pairing codes in
// <data>/telegram-state.json. The bot's token and the Telegram users paired to it are in the connect's config.json entry
// (`telegram`); a user is paired by a code its owner asks for (ten minutes, once), told to the bot in a private chat.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Clock } from "effect";
import type { Connection } from "../connects/connections.ts";
import { type ConnectsOptions, makeConnects } from "../connects/connects.ts";
import { NAMES_FILE, personKey } from "../connects/keys.ts";
import type { NameBook } from "../connects/names.ts";
import { liveClock } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import type { FetchLike } from "./client.ts";
import { TelegramClient } from "./client.ts";
import { type Pairing, type StateFile, TelegramState } from "./state.ts";
import { MAX_USERS, TelegramSurface, type TelegramUser } from "./surface.ts";

type Json = any;

export type TelegramConnect = {
  id: string;
  enabled: boolean;
  token: string;
  botId: string;
  username: string;
  botName: string | null;
  users: TelegramUser[];
  workspace?: string | null;
};

const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

/// A bot's key in `TelegramState`: not reusable, so deleting a connect and making one of its id again never inherits its offset.
export const telegramStateKey = (c: Pick<TelegramConnect, "id" | "botId" | "workspace">): string => `${c.workspace ?? ""}|${c.botId}|${c.id}`;

export function telegramConnects(raw: Json): TelegramConnect[] {
  return (Array.isArray(raw?.connects) ? raw.connects : [])
    .filter((c: Json) => c?.kind === "telegram")
    .map((c: Json): TelegramConnect => {
      const t = c?.telegram ?? {};
      return {
        id: String(c?.id ?? ""),
        enabled: c?.enabled !== false,
        token: typeof t.botToken === "string" ? t.botToken.trim() : "",
        botId: typeof t.botId === "string" ? t.botId.trim() : "",
        username: typeof t.username === "string" ? t.username.trim() : "",
        botName: nonEmpty(t.botName),
        users: (Array.isArray(t.users) ? t.users : [])
          .filter((u: Json) => typeof u?.id === "string" && u.id !== "")
          .map((u: Json): TelegramUser => ({ id: u.id, name: typeof u.name === "string" ? u.name : u.id, ...(typeof u.by === "string" ? { by: u.by } : {}), ...(typeof u.at === "number" ? { at: u.at } : {}) })),
        workspace: nonEmpty(c?.workspace),
      };
    });
}

/// Pairing codes: eight of these, no look-alikes.
export const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const PAIRING_MS = 10 * 60_000;

const randomCode = (): string => Array.from(randomBytes(8), (b) => CODE_ALPHABET[b & 31]).join("");

const CODE_SHAPE = new RegExp(`^[${CODE_ALPHABET}]{8}$`);

/// (the buffers are made first: a text of equal length in UTF-16 units may not be so in bytes, and `timingSafeEqual` throws)
const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/// A pairing code asked for a connect that is not there (it was deleted meanwhile).
export class UnknownConnect extends Error {}

export type TelegramOptions = ConnectsOptions & {
  clock?: Clock.Clock;
  fetch?: FetchLike;
  /// The station's name, as a pairing tells it.
  station?: () => string;
  create?: (connect: TelegramConnect, book: NameBook, state: TelegramState) => Connection;
  /// Where the state file is written (a test's stand-in for it).
  stateFile?: StateFile;
  /// Where a pairing code comes from (a test's, to know it): eight characters of `CODE_ALPHABET`.
  newCode?: () => string;
};

export type TelegramParts = ReturnType<typeof makeTelegram>;

export function makeTelegram(options: TelegramOptions) {
  const clock = options.clock ?? liveClock;
  const now = () => clock.currentTimeMillisUnsafe();
  const state = new TelegramState(join(options.data, "telegram-state.json"), now, options.stateFile);
  const find = (id: string) => telegramConnects(options.config.raw()).find((c) => c.id === id);
  const live = (id: string) => state.pairings(now()).filter((p) => p.connect === id);

  const redeem = async (id: string, code: string, user: { id: string; name: string }, book: NameBook): Promise<boolean> => {
    // (no text a stranger sends is a code unless it has a code's shape: nothing below can throw on it)
    if (!CODE_SHAPE.test(code)) return false;
    let found: Pairing | undefined;
    // (every code is compared: how long it takes says nothing of which was near)
    for (const p of live(id)) if (same(p.code, code) && found === undefined) found = p;
    const connect = find(id);
    if (found === undefined || connect === undefined || connect.users.length >= MAX_USERS || connect.users.some((u) => u.id === user.id)) return false;
    const taken = found;
    let wrote = false;
    await options.config.updateDurable((raw: Json) => {
      const entry = (Array.isArray(raw.connects) ? raw.connects : []).find((c: Json) => c?.id === id && c?.kind === "telegram");
      if (!entry) return;
      const t = (entry.telegram ??= {});
      const users: Json[] = Array.isArray(t.users) ? t.users : [];
      // (the check above is older than this write: it is made again on what is there now)
      if (users.length >= MAX_USERS || users.some((u: Json) => u?.id === user.id)) return;
      t.users = [...users, { id: user.id, name: user.name, by: taken.by, at: now() }];
      wrote = true;
    });
    if (!wrote) return false;
    state.removePairings(id, undefined, taken.code);
    book.person(personKey(id, user.id), async () => ({ name: user.name, email: "" }));
    log.info("telegram", "a Telegram user paired", { connect: id });
    connects.tell();
    return true;
  };

  const create =
    options.create ??
    ((c: TelegramConnect, book: NameBook, st: TelegramState) =>
      new TelegramSurface({
        connect: c.id,
        stateKey: telegramStateKey(c),
        token: c.token,
        botId: c.botId,
        username: c.username,
        botName: c.botName,
        state: st,
        // (read afresh for each message: a user taken away is refused at once, and none readable is none admitted)
        users: () => new Set(find(c.id)?.users.map((u) => u.id) ?? []),
        pairing: { live: () => live(c.id).length > 0, redeem: (code, user) => redeem(c.id, code, user, book) },
        station: options.station ?? (() => hostname()),
        book,
        fetch: options.fetch,
        clock: options.clock,
      }));

  const connects = makeConnects<TelegramConnect>(options, {
    kind: "telegram",
    names: NAMES_FILE.telegram,
    connects: telegramConnects,
    // (the users are no credentials: a user paired or taken away does not connect the bot again)
    credentials: (c) => (c.token === "" || c.botId === "" ? null : `${c.botId}\n${c.token}`),
    create: (c, book) => create(c, book, state),
    seen: (c, identity) => {
      const username = /t\.me\/(.+)$/.exec(identity.url)?.[1] ?? c.username;
      if (username === c.username && identity.botName === (c.botName ?? `@${c.username}`)) return null;
      return (entry) => {
        const t = (entry.telegram ??= {});
        t.username = username;
        t.botName = identity.botName;
      };
    },
  });

  const pruneState = () => {
    const all = telegramConnects(options.config.raw());
    state.prune(new Set(all.map(telegramStateKey)), new Set(all.map((c) => c.id)));
  };
  pruneState();
  const stopPrune = options.config.listen(pruneState);

  const link = (c: TelegramConnect, code: string) => `https://t.me/${c.username}?start=${code}`;
  const shown_ = (p: Pairing, c: TelegramConnect) => ({ connect: p.connect, code: p.code, link: link(c, p.code), expiresAt: p.expiresAt });

  return {
    ...connects,
    telegramState: state,
    /// A client of the Bot API for a token (the routes check tokens with it), on the fetch this was given.
    client: (token: string) => new TelegramClient({ token, fetch: options.fetch }),
    /// Pairing codes: a new one for `by` for connect `id` (the one it had goes), the ones `by` has (the overview's),
    /// and taking them away.
    pairings: {
      async start(id: string, workspace: string | null, by: string, byName: string) {
        const c = find(id);
        if (c === undefined) throw new UnknownConnect(`unknown connect ${id}`);
        const p: Pairing = { connect: id, workspace, code: (options.newCode ?? randomCode)(), by, byName, expiresAt: now() + PAIRING_MS };
        // (given only once the file has it: a code a restart would lose is none)
        await state.addPairing(p, now());
        connects.tell();
        return shown_(p, c);
      },
      cancel(id: string, by: string): boolean {
        const gone = state.removePairings(id, by);
        if (gone) connects.tell();
        return gone;
      },
      of(by: string, workspace: string | null) {
        return state
          .pairings(now())
          .filter((p) => p.by === by && (p.workspace ?? "") === (workspace ?? ""))
          .flatMap((p) => {
            const c = find(p.connect);
            return c === undefined ? [] : [shown_(p, c)];
          });
      },
    },
    close: async () => {
      stopPrune();
      await connects.close();
      await state.written();
    },
    /// Overview representation of a Telegram connect (the token is NEVER returned).
    shown: (raw: Json): Record<string, unknown> => {
      const [c] = telegramConnects({ connects: [raw] });
      return {
        name: c?.botName ?? (c ? `@${c.username}` : raw?.id),
        team: null,
        botImage: null,
        telegram: {
          botId: c?.botId ?? "",
          username: c?.username ?? "",
          botName: c?.botName ?? null,
          hasToken: c !== undefined && c.token !== "",
          link: `https://t.me/${c?.username ?? ""}`,
          users: (c?.users ?? []).map((u) => ({ id: u.id, name: u.name, by: u.by ?? null })),
        },
      };
    },
  };
}
