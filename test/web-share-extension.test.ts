import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { acceptExtensionNavigation } from "../web/src/mbui/navigate.ts";

const source = readFileSync(new URL("../apps/extension/background.js", import.meta.url), "utf8");
const origin = "https://app.still.fail";
const path = "/o/ws/st/chat?entry=12";
type Tab = { id: number; windowId: number; lastAccessed: number; ready: boolean; discarded?: boolean; stalled?: boolean };
type Reply = (result: { ok: boolean }) => void;

function extension(tabs: Tab[], options: { movedTo?: number; refuseFocus?: boolean; refuseActivate?: boolean } = {}) {
  const navigated: Array<[number, unknown]> = [];
  const opened: Array<{ url: string; windowId?: number; active: boolean }> = [];
  const activated: number[] = [];
  const popups: number[] = [];
  const closed: number[] = [];
  const focused: number[] = [];
  const session: Record<string, unknown> = {};
  const stalled = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  const noListener = { addListener: () => {} };
  let receive!: (message: unknown, sender: unknown, reply: Reply) => void;
  let click!: (tab: { url: string }) => void;
  let removed!: (windowId: number) => void;
  const chrome = {
    action: { onClicked: { addListener: (listener: typeof click) => { click = listener; } } },
    contextMenus: { onClicked: noListener },
    runtime: { id: "test-extension", onInstalled: noListener, onMessageExternal: { addListener: (listener: typeof receive) => { receive = listener; } } },
    storage: {
      sync: { get: async () => ({ origin }) },
      session: {
        get: async (defaults: Record<string, unknown>) => Object.fromEntries(
          Object.entries(defaults).map(([key, value]) => [key, structuredClone(session[key] ?? value)]),
        ),
        set: async (updates: Record<string, unknown>) => { Object.assign(session, structuredClone(updates)); },
        remove: async (key: string) => { delete session[key]; },
      },
    },
    tabs: {
      query: async () => tabs,
      update: async (id: number, update: { active: boolean; url?: string }) => {
        if (options.refuseActivate && !update.url) throw new Error("Tabs cannot be edited right now");
        if (update.active) activated.push(id);
        if (update.url) navigated.push([id, update.url]);
        const tab = tabs.find((tab) => tab.id === id);
        return tab && { ...tab, windowId: options.movedTo ?? tab.windowId };
      },
      create: async (tab: typeof opened[number]) => {
        opened.push(tab);
        return { windowId: tab.windowId ?? 9 };
      },
    },
    windows: {
      onRemoved: { addListener: (listener: typeof removed) => { removed = listener; } },
      update: async (id: number) => {
        focused.push(id);
        if (options.refuseFocus) throw new Error("Cannot focus the window");
      },
      getLastFocused: async () => ({ id: 9 }),
      create: async () => {
        const id = 10 + popups.length;
        popups.push(id);
        return { id };
      },
      get: async () => ({ type: "popup" }),
      remove: async (id: number) => { closed.push(id); removed(id); },
    },
    scripting: { executeScript: async ({ target, func, args }: { target: { tabId: number }; func: () => unknown; args: unknown[] }) => {
      const tab = tabs.find((tab) => tab.id === target.tabId)!;
      if (tab.stalled) {
        stalled.resolve();
        await resume.promise;
      }
      const window = new EventTarget();
      window.addEventListener("stillfail.share.open", (event) => {
        acceptExtensionNavigation(event, tab.ready, (target) => {
          navigated.push([tab.id, target]);
          return true;
        });
      });
      const result = runInNewContext(`(${func})(...args)`, { window, location: { origin }, CustomEvent, args, Date });
      if (tab.stalled) resumed.resolve();
      return [{ result }];
    } },
  };
  runInNewContext(source, { chrome, URL, URLSearchParams, Date, setTimeout, clearTimeout });
  return {
    navigated, opened, activated, popups, closed, focused,
    showPopup: () => click({ url: "https://example.com" }),
    stalled: stalled.promise,
    resume: () => { resume.resolve(); return resumed.promise; },
    share: (windowId?: number) => new Promise<boolean>((resolve) => {
      receive({ open: origin + path }, { url: origin + "/share", tab: { windowId } }, (reply) => resolve(reply.ok));
    }),
  };
}

test("share popups opened together each close after a chat is picked", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = extension([]);
  app.showPopup();
  app.showPopup();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(app.popups, [10, 11]);
  for (const id of app.popups) assert.equal(await app.share(id), true);
  t.mock.timers.tick(1200);
  assert.deepEqual(app.closed, [10, 11]);
});

test("sharing from a popup the extension did not open leaves it open", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = extension([]);
  assert.equal(await app.share(99), true);
  t.mock.timers.tick(1200);
  assert.deepEqual(app.closed, []);
});

test("sharing opens a new tab when the existing Monoid tab cannot receive the chat", async () => {
  const app = extension([{ id: 1, windowId: 8, lastAccessed: 4, ready: false }]);
  assert.equal(await app.share(), true);
  assert.deepEqual(app.activated, []);
  assert.deepEqual(app.navigated, []);
  assert.deepEqual(app.opened.map(({ url, windowId, active }) => [url, windowId, active]), [[origin + path, 9, true]]);
});

test("sharing prefers an older ready tab over a more recent unready page", async () => {
  const app = extension([
    { id: 1, windowId: 8, lastAccessed: 4, ready: false },
    { id: 2, windowId: 9, lastAccessed: 1, ready: true },
    { id: 3, windowId: 9, lastAccessed: 3, ready: false, discarded: true },
  ]);
  assert.equal(await app.share(), true);
  assert.deepEqual(app.activated, [2]);
  assert.deepEqual(app.navigated, [[2, path]]);
  assert.deepEqual(app.opened, []);
});

test("sharing focuses the current window of a tab that moved during navigation", async () => {
  const app = extension([{ id: 1, windowId: 8, lastAccessed: 1, ready: true }], { movedTo: 9 });
  assert.equal(await app.share(), true);
  assert.deepEqual(app.navigated, [[1, path]]);
  assert.deepEqual(app.focused, [9]);
});

test("sharing reports success if the chat opened but the browser refused window focus", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const candidates: Tab[][] = [
    [{ id: 1, windowId: 8, lastAccessed: 1, ready: true }],
    [{ id: 2, windowId: 8, lastAccessed: 1, ready: false, discarded: true }],
    [],
  ];
  for (const tabs of candidates) {
    const app = extension(tabs, { refuseFocus: true });
    app.showPopup();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(await app.share(10), true);
    assert.equal(app.navigated.length + app.opened.length, 1);
    t.mock.timers.tick(1200);
    assert.deepEqual(app.closed, [10]);
  }
});

test("sharing reports success if a tab took the chat but the browser refused to activate it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = extension([{ id: 1, windowId: 8, lastAccessed: 1, ready: true }], { refuseActivate: true });
  app.showPopup();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(await app.share(10), true);
  assert.deepEqual(app.navigated, [[1, path]]);
  assert.deepEqual(app.opened, []);
  assert.deepEqual(app.focused, [8]);
  t.mock.timers.tick(1200);
  assert.deepEqual(app.closed, [10]);
});

test("sharing reloads the most recent discarded tab when no live tab accepts the chat", async () => {
  const app = extension([
    { id: 1, windowId: 8, lastAccessed: 2, ready: false, discarded: true },
    { id: 2, windowId: 9, lastAccessed: 4, ready: false },
    { id: 3, windowId: 9, lastAccessed: 3, ready: false, discarded: true },
  ]);
  assert.equal(await app.share(), true);
  assert.deepEqual(app.activated, [3]);
  assert.deepEqual(app.navigated, [[3, origin + path]]);
  assert.deepEqual(app.opened, []);
});

test("sharing skips a stuck tab and a late script does not open the chat again", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const app = extension([{ id: 1, windowId: 8, lastAccessed: 4, ready: true, stalled: true }, { id: 2, windowId: 9, lastAccessed: 1, ready: true }]);
  const sent = app.share();
  await app.stalled;
  t.mock.timers.tick(1000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(app.activated, [2]);
  assert.equal(await sent, true);
  await app.resume();
  assert.deepEqual(app.navigated, [[2, path]]);
});

test("a ready web app only acknowledges a share it can open", () => {
  const accepted = new CustomEvent("stillfail.share.open", { detail: path, cancelable: true });
  let opened: unknown;
  acceptExtensionNavigation(accepted, true, (target) => { opened = target; return true; });
  assert.equal(opened, path);
  assert.equal(accepted.defaultPrevented, true);

  const refused = new CustomEvent("stillfail.share.open", { detail: path, cancelable: true });
  acceptExtensionNavigation(refused, true, () => false);
  assert.equal(refused.defaultPrevented, false);
});
