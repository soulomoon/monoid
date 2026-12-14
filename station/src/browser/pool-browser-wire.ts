// The local status socket uses the same five byte header as screens. The payload kinds are specific to pool logins.
import { FrameIn, frame, parseInput } from "../mesh/screens.ts";
import type { Stream } from "../mesh/endpoint.ts";
import type { ScreenInput } from "../screens/source.ts";

export const POOL_BROWSER_UPGRADE = "monoid-pool-browser";
export const POOL_BROWSER_FRAME_MOST = 480 * 1024;
const IN_MOST = 128 * 1024;
const PASTE_MOST = 64 * 1024;

export const PoolBrowserKind = {
  config: 1, frame: 2, state: 3, cursor: 4, ended: 5, tabs: 6,
  input: 16, ack: 17, paste: 18, nav: 19, resize: 20, tab: 21,
} as const;

export type PoolBrowserEnd = "done" | "cancelled" | "replaced" | "tab_closed" | "not_pool" | "error";
export type PoolBrowserFit = { width: number; height: number; scale: number };
export type PoolBrowserTab = { id: string; host: string; title: string; primary: boolean };
export type PoolBrowserTabs = { active: string; tabs: PoolBrowserTab[] };
export type PoolBrowserNav = "back" | "forward" | "reload";
export type PoolBrowserAction =
  | { t: "input"; input: ScreenInput }
  | { t: "ack" }
  | { t: "paste"; text: string }
  | { t: "nav"; action: PoolBrowserNav }
  | { t: "resize"; fit: PoolBrowserFit }
  | { t: "open"; url: string }
  | { t: "switch" | "close"; tabId: string };

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function poolBrowserFrame(kind: number, payload: Buffer): Buffer {
  if (payload.length > POOL_BROWSER_FRAME_MOST) throw new Error("pool browser frame too large");
  return frame(kind, payload);
}

export function poolBrowserRead(read: Stream["read"], head: Buffer): FrameIn {
  return new FrameIn({ read }, head, (kind) => kind === PoolBrowserKind.paste ? PASTE_MOST : kind === PoolBrowserKind.ack ? 0 : IN_MOST);
}

export function poolBrowserAction(kind: number, payload: Buffer): PoolBrowserAction | null {
  if (kind === PoolBrowserKind.ack) return payload.length === 0 ? { t: "ack" } : null;
  if (kind === PoolBrowserKind.paste) {
    if (payload.length > PASTE_MOST) return null;
    try { return { t: "paste", text: utf8.decode(payload) }; } catch { return null; }
  }
  if (payload.length > IN_MOST) return null;
  let v;
  try { v = JSON.parse(utf8.decode(payload)); } catch { return null; }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  switch (kind) {
    case PoolBrowserKind.input: {
      if (!["pointer", "wheel", "key", "text"].includes(v.t) || v.relative === true) return null;
      const input = parseInput(v);
      return input === null ? null : { t: "input", input };
    }
    case PoolBrowserKind.nav:
      return v.action === "back" || v.action === "forward" || v.action === "reload" ? { t: "nav", action: v.action } : null;
    case PoolBrowserKind.resize:
      if (!finite(v.width) || !finite(v.height) || (v.scale !== undefined && !finite(v.scale))) return null;
      return { t: "resize", fit: {
        width: Math.round(clamp(v.width, 480, 1440)),
        height: Math.round(clamp(v.height, 400, 1080)),
        scale: clamp(v.scale ?? 1, 1, 2),
      } };
    case PoolBrowserKind.tab:
      if (v.action === "open" && typeof v.url === "string" && v.url.length <= 8192) return { t: "open", url: v.url };
      if ((v.action === "switch" || v.action === "close") && typeof v.tabId === "string" && v.tabId.length <= 128) return { t: v.action, tabId: v.tabId };
      return null;
    default:
      return null;
  }
}

export function poolBrowserUpgrade(connection: string | undefined, upgrade: string | undefined): boolean {
  return upgrade?.toLowerCase() === POOL_BROWSER_UPGRADE && connection?.split(",").some((v) => v.trim().toLowerCase() === "upgrade") === true;
}
