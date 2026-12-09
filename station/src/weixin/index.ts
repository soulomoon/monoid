// Personal WeChat (ClawBot / iLink) connects on the station: kept as every platform's are
// (connects/connects.ts: connected as config.json and the station's workspace say, people in <data>/weixin-names.json),
// with sync cursors & context_tokens in <data>/weixin-state.json and QR registrations in <data>/weixin-registrations.json.
import { join } from "node:path";
import type { Clock } from "effect";
import type { Connection } from "../connects/connections.ts";
import { type ConnectsOptions, makeConnects } from "../connects/connects.ts";
import { NAMES_FILE } from "../connects/keys.ts";
import type { NameBook } from "../connects/names.ts";
import { DEFAULT_BASE_URL, DEFAULT_CDN_BASE_URL, type FetchLike, normalizeBaseUrl } from "./client.ts";
import { WeixinRegistrations, type WeixinQrApi } from "./register.ts";
import { WeixinState } from "./state.ts";
import { WeixinSurface } from "./surface.ts";

type Json = any;

export type WeixinConnect = {
  id: string;
  enabled: boolean;
  token: string;
  botId: string;
  baseUrl: string;
  cdnBaseUrl: string;
  userId: string | null;
  routeTag: string | null;
  botName: string | null;
  registration: string | null;
  bindingId: string | null;
  workspace?: string | null;
};

const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

/// Non-reusable per-binding key for `WeixinState` so deleting or rebinding a connect never inherits stale state.
export function weixinStateKey(
  c: Pick<WeixinConnect, "id" | "botId" | "workspace" | "bindingId" | "registration">,
): string {
  const binding = c.bindingId || c.registration || c.id;
  return `${c.workspace ?? ""}|${c.botId}|${binding}`;
}

export function weixinConnects(raw: Json): WeixinConnect[] {
  return (Array.isArray(raw?.connects) ? raw.connects : [])
    .filter((c: Json) => c?.kind === "weixin")
    .map((c: Json): WeixinConnect => {
      const w = c?.weixin ?? {};
      return {
        id: String(c?.id ?? ""),
        enabled: c?.enabled !== false,
        token: typeof w.token === "string" ? w.token.trim() : "",
        botId: typeof w.botId === "string" ? w.botId.trim() : "",
        baseUrl: normalizeBaseUrl(w.baseUrl, DEFAULT_BASE_URL),
        cdnBaseUrl: normalizeBaseUrl(w.cdnBaseUrl, DEFAULT_CDN_BASE_URL),
        userId: nonEmpty(w.userId),
        routeTag: nonEmpty(w.routeTag),
        botName: nonEmpty(w.botName),
        registration: nonEmpty(w.registration),
        bindingId: nonEmpty(w.bindingId),
        workspace: nonEmpty(c?.workspace),
      };
    });
}

export type WeixinOptions = ConnectsOptions & {
  clock?: Clock.Clock;
  fetch?: FetchLike;
  qrApi?: WeixinQrApi;
  pollGapMs?: number;
  create?: (connect: WeixinConnect, book: NameBook, state: WeixinState) => Connection;
};

export type WeixinParts = ReturnType<typeof makeWeixin>;

export function makeWeixin(options: WeixinOptions) {
  const state = new WeixinState(join(options.data, "weixin-state.json"));
  const registrations = new WeixinRegistrations({
    clock: options.clock,
    api: options.qrApi,
    fetch: options.fetch,
    pollGapMs: options.pollGapMs,
    file: join(options.data, "weixin-registrations.json"),
  });
  const create =
    options.create ??
    ((c: WeixinConnect, book: NameBook, st: WeixinState) =>
      new WeixinSurface({
        connect: c.id,
        stateKey: weixinStateKey(c),
        bindingId: c.bindingId ?? c.registration,
        token: c.token,
        botId: c.botId,
        userId: c.userId,
        baseUrl: c.baseUrl,
        cdnBaseUrl: c.cdnBaseUrl,
        routeTag: c.routeTag ?? undefined,
        botName: c.botName,
        state: st,
        book,
        fetch: options.fetch,
        clock: options.clock,
      }));

  const connects = makeConnects<WeixinConnect>(options, {
    kind: "weixin",
    names: NAMES_FILE.weixin,
    connects: weixinConnects,
    credentials: (c) =>
      c.token === "" || c.botId === ""
        ? null
        : `${c.botId}\n${c.token}\n${c.userId ?? ""}\n${c.baseUrl}\n${c.cdnBaseUrl}\n${c.routeTag ?? ""}\n${c.bindingId ?? c.registration ?? ""}`,
    create: (c, book) => create(c, book, state),
    seen: () => null,
  });

  // Push QR registration transitions (scanned, verify, refresh, done, failed, cancel) to subscribed clients.
  const stopRegs = registrations.onChange(connects.tell);
  const pruneState = () => {
    const active = new Set(weixinConnects(options.config.raw()).map(weixinStateKey));
    state.prune(active);
  };
  pruneState();
  const stopPrune = options.config.listen(pruneState);

  return {
    ...connects,
    weixinState: state,
    registrations,
    close: async () => {
      stopRegs();
      stopPrune();
      await connects.close();
      await registrations.close();
      await state.written();
    },
    /// Overview representation of a WeChat connect (token is NEVER returned).
    shown: (raw: Json): Record<string, unknown> => {
      const [c] = weixinConnects({ connects: [raw] });
      const live = connects.chat(String(raw?.id ?? ""))?.identity();
      return {
        name: c?.botName ?? live?.botName ?? c?.botId ?? raw?.id,
        team: null,
        botImage: null,
        weixin: {
          botId: c?.botId ?? "",
          baseUrl: c?.baseUrl ?? DEFAULT_BASE_URL,
          botName: c?.botName ?? null,
          userId: c?.userId ?? null,
          hasToken: c !== undefined && c.token !== "",
        },
      };
    },
  };
}
