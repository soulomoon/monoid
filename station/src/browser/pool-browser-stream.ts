// A status socket view of the current pool login. Two unacknowledged pictures at most.
import type { Duplex } from "node:stream";
import { wall } from "../ops/fibers.ts";
import type { TabView } from "./view.ts";
import type { PoolBrowser } from "./pool-browser.ts";
import type { ScreenInput } from "../screens/source.ts";
import { PoolBrowserKind as Kind, type PoolBrowserEnd, type PoolBrowserFit, POOL_BROWSER_FRAME_MOST, poolBrowserAction, poolBrowserFrame, poolBrowserRead } from "./pool-browser-wire.ts";

const HELD = 2;
const BUFFER_MOST = 2 * POOL_BROWSER_FRAME_MOST + 8192;

export async function servePoolBrowser(socket: Duplex, head: Buffer, browser: PoolBrowser, allowed: () => boolean): Promise<void> {
  const iter = socket[Symbol.asyncIterator]();
  const incoming = poolBrowserRead(async () => {
    const next = await iter.next();
    return next.done ? null : Buffer.from(next.value);
  }, head);

  const pendingKeys = new Map<string, Extract<ScreenInput, { t: "key" }>>();
  let pointer: Extract<ScreenInput, { t: "pointer" }> | null = null;
  let done = false;
  const current: { view: TabView | null; wake: (() => void) | null } = { view: null, wake: null };
  let releaseDone = Promise.resolve();
  let active = "";
  let fit: PoolBrowserFit = { width: 1280, height: 900, scale: 1 };
  let pendingFrames = 0;
  let previousTabs = "";
  let previousState = "";
  let previousConfig = "";
  let pendingRefresh = false;
  let refreshing: Promise<void> | null = null;

  function write(kind: number, payload: Buffer): void {
    if (done || socket.destroyed || !allowed()) return;
    if (socket.writableLength + payload.length > BUFFER_MOST) { end("error"); return; }
    socket.write(poolBrowserFrame(kind, payload));
  }

  function json(kind: number, value: unknown): void {
    write(kind, Buffer.from(JSON.stringify(value)));
  }

  function end(reason?: PoolBrowserEnd): void {
    if (done) return;
    done = true;
    current.wake?.();
    if (reason && !socket.destroyed) {
      const stop = wall.after(2000, () => socket.destroy()); // timer: cap the terminal frame's drain on a stalled client
      socket.once("close", stop);
      socket.end(poolBrowserFrame(Kind.ended, Buffer.from(JSON.stringify({ reason }))), () => socket.destroy());
    } else socket.destroy();
  }

  function live() { return !done && allowed(); }

  function release(): void {
    const old = current.view;
    current.view = null;
    current.wake?.();
    if (!old) return;
    const held: ScreenInput[] = [...pendingKeys.values()].map((key) => ({ ...key, kind: "up" }));
    if (pointer && pointer.buttons !== 0) held.push({ ...pointer, kind: "up", buttons: 0 });
    pendingKeys.clear();
    pointer = null;
    releaseDone = releaseDone.then(async () => {
      try {
        await Promise.allSettled(held.map((input) => old.input(input)));
      } finally { old.close(); }
    });
  }

  async function capture(selected: TabView): Promise<void> {
    while (live() && current.view === selected) {
      if (pendingFrames >= HELD) {
        await new Promise<void>((resolve) => { current.wake = resolve; });
        current.wake = null;
        continue;
      }
      const picture = await selected.next();
      if (!live() || current.view !== selected) return;
      if (picture === null) {
        if (browser.tabs().active === active) {
          // Let the browser connection handle a pending target removal before we end the stream.
          await browser.state(active);
          if (!live() || current.view !== selected) return;
        }
        if (browser.tabs().active === active) end("error");
        else refresh();
        return;
      }
      if (picture.data.byteLength > POOL_BROWSER_FRAME_MOST) {
        selected.reduceFrameSize();
        continue;
      }
      if (picture.config !== undefined) {
        const config = JSON.stringify({ width: picture.config.width, height: picture.config.height, dpr: fit.scale });
        if (config !== previousConfig) { previousConfig = config; write(Kind.config, Buffer.from(config)); }
      }
      pendingFrames++;
      write(Kind.frame, Buffer.from(picture.data.buffer, picture.data.byteOffset, picture.data.byteLength));
    }
  }

  async function refreshNow(): Promise<void> {
    while (pendingRefresh && live()) {
      pendingRefresh = false;
      const tabs = browser.tabs();
      const nextTabs = JSON.stringify(tabs);
      if (previousTabs !== nextTabs) { previousTabs = nextTabs; write(Kind.tabs, Buffer.from(nextTabs)); }
      if (active !== tabs.active || current.view === null) {
        release();
        await releaseDone;
        if (!live()) return;
        active = tabs.active;
        const selected = await browser.view(active, fit);
        if (!live() || browser.tabs().active !== active) {
          selected.close();
          continue;
        }
        current.view = selected;
        previousConfig = "";
        previousState = "";
        json(Kind.config, { width: Math.round(fit.width * fit.scale), height: Math.round(fit.height * fit.scale), dpr: fit.scale });
        json(Kind.cursor, { shape: "default" });
        void capture(selected).catch(() => end("error"));
      }
      const state = await browser.state(active);
      if (!state) continue;
      const nextState = JSON.stringify(state);
      if (nextState !== previousState) { previousState = nextState; write(Kind.state, Buffer.from(nextState)); }
    }
  }

  function refresh(): void {
    if (done) return;
    pendingRefresh = true;
    if (refreshing !== null) return;
    refreshing = refreshNow().catch(() => end("error")).finally(() => {
      refreshing = null;
      if (pendingRefresh) refresh();
    });
  }

  socket.on("error", () => end());
  const off = browser.watch({ changed: refresh, ended: end });
  refresh();
  try {
    for (let frame = await incoming.next(); frame !== null && live(); frame = await incoming.next()) {
      const action = poolBrowserAction(frame.kind, frame.payload);
      if (!action) { end("error"); break; }
      if (action.t === "ack") {
        if (pendingFrames > 0) pendingFrames--;
        current.wake?.();
        continue;
      }
      await refreshing;
      if (!live()) break;
      switch (action.t) {
        case "input":
          const view = current.view;
          if (view === null || browser.tabs().active !== active) break;
          if (action.input.t === "key") {
            if (action.input.kind === "down") pendingKeys.set(action.input.code || action.input.key, action.input);
            else pendingKeys.delete(action.input.code || action.input.key);
          }
          if (action.input.t === "pointer") pointer = action.input;
          await view.input(action.input);
          if (action.input.t === "pointer" && action.input.kind === "move") {
            void view.cursorShape().then((shape) => {
              if (shape && current.view === view) json(Kind.cursor, { shape });
            }).catch(() => {});
          }
          break;
        case "paste":
          if (action.text !== "") await current.view?.input({ t: "text", text: action.text });
          break;
        case "resize":
          if (fit.width !== action.fit.width || fit.height !== action.fit.height || fit.scale !== action.fit.scale) {
            fit = action.fit;
            release();
            refresh();
          }
          break;
        case "nav":
          await browser.navigate(active, action.action, live);
          break;
        case "open":
          await browser.openTab(action.url, live);
          break;
        case "switch":
          browser.switchTab(action.tabId);
          break;
        case "close":
          if (action.tabId === active && browser.tabs().tabs.some((tab) => tab.id === active && !tab.primary)) {
            release();
            await releaseDone;
          }
          await browser.closeTab(action.tabId);
          break;
      }
    }
  } catch { end("error"); }
  finally {
    off();
    release();
    end();
  }
}
