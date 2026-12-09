// The service worker's notices (web/public/sw.js) run as it is, over pages of the origin as the browser has them: a
// page counts as the app's only by answering (src/mbui/core.ts, once its app runs), never by being there.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const SW = readFileSync(new URL("../web/public/sw.js", import.meta.url), "utf8");

type Answer = Record<string, unknown> | null;
interface Page {
  visibilityState: string;
  focused: boolean;
  url: string;
  posted: unknown[];
  focuses: number;
  answers: (m: Record<string, unknown>) => Answer;
  closeOnAnswer?: boolean;
  focusFailure?: "closed" | "denied";
  closed?: boolean;
}

function page(url: string, visible: boolean, focused: boolean, answers: Page["answers"] = () => null): Page {
  return { url, visibilityState: visible ? "visible" : "hidden", focused, posted: [], focuses: 0, answers };
}
const app = (visible = true, focused = false) => page("https://app.example/w/a/chats", visible, focused, (m) => (m.stillfailShowing ? { showing: visible } : null));
const signIn = (visible = true, focused = false) => page("https://app.example/login", visible, focused);

function worker(pages: Page[], hold = false) {
  const timers: (() => void)[] = [];
  const handlers = new Map<string, (e: unknown) => void>();
  const shown: unknown[] = [];
  const opened: string[] = [];
  let windowInteraction = false;
  const consumeWindowInteraction = () => {
    if (!windowInteraction) throw new DOMException("No window interaction left", "InvalidAccessError");
    windowInteraction = false;
  };
  // (a port's answer comes at once; one that never answers is given up at its deadline, next turn here)
  class MessageChannel {
    port1: { onmessage: ((e: { data: unknown }) => void) | null } = { onmessage: null };
    port2 = { postMessage: (data: unknown) => this.port1.onmessage?.({ data }) };
  }
  const clientOf = (p: Page, id: string) => {
    const postMessage = (m: Record<string, unknown>, ports?: { postMessage(d: unknown): void }[]) => {
      p.posted.push(m);
      const a = p.answers(m);
      if (a && ports?.[0]) {
        ports[0].postMessage(a);
        if (p.closeOnAnswer) p.closed = true;
      }
    };
    return {
      id, get visibilityState() { return p.visibilityState; }, get focused() { return p.focused; }, url: p.url,
      focus: async () => {
        if (p.focusFailure === "denied") throw new DOMException("Cannot focus the tab", "InvalidAccessError");
        consumeWindowInteraction();
        if (p.focusFailure === "closed") p.closed = true;
        if (p.closed) throw new DOMException("The tab closed", "NotFoundError");
        p.focuses++;
        return { postMessage };
      },
      postMessage,
    };
  };
  const clients = new Map(pages.map((p, i) => [String(i), p]));
  const self = {
    addEventListener: (name: string, f: (e: unknown) => void) => handlers.set(name, f),
    clients: {
      matchAll: async () => Array.from(clients).filter(([, p]) => !p.closed).map(([id, p]) => clientOf(p, id)),
      get: async (id: string) => {
        const p = clients.get(id);
        return p && !p.closed ? clientOf(p, id) : undefined;
      },
      openWindow: async (u: string) => {
        consumeWindowInteraction();
        opened.push(u);
      },
      claim: async () => undefined,
    },
    registration: { showNotification: async (title: string, o: unknown) => { shown.push({ title, o }); } },
    skipWaiting: () => undefined,
    location: { origin: "https://app.example" },
  };
  vm.runInNewContext(SW, { self, MessageChannel, setTimeout: (f: () => void) => (hold ? timers.push(f) : setImmediate(f)), clearTimeout: () => undefined, URL, Response, ReadableStream });
  const run = (name: string, e: Record<string, unknown>) => {
    let waited: Promise<unknown> = Promise.resolve();
    handlers.get(name)!({ ...e, waitUntil: (p: Promise<unknown>) => { waited = p; } });
    return waited;
  };
  return {
    shown, opened, timers,
    push: () => run("push", { data: { json: () => ({ type: "notice", title: "Lin", body: "hi", tag: "t", url: "/w/a/chats/c1" }) } }),
    click: () => {
      windowInteraction = true;
      return run("notificationclick", { notification: { close: () => undefined, data: { url: "/w/a/chats/c1" } } });
    },
  };
}

test("only the sign-in page looked at: the notice is shown", async () => {
  const w = worker([signIn()]);
  await w.push();
  assert.equal(w.shown.length, 1);
});

test("the app looked at shows it itself: not shown; the app behind: shown", async () => {
  let w = worker([signIn(), app(true)]);
  await w.push();
  assert.equal(w.shown.length, 0);
  w = worker([app(false)]);
  await w.push();
  assert.equal(w.shown.length, 1);
});

test("a notice clicked with only the sign-in page focused opens its chat in a window of its own", async () => {
  const login = signIn(true, true);
  const w = worker([login]);
  await w.click();
  assert.deepEqual(w.opened, ["/w/a/chats/c1"]);
  assert.equal(login.focuses, 0);
});

test("a notice clicked goes to the app's page that says it opened the chat, focused", async () => {
  const login = signIn(true, true);
  const a = app(false, false);
  const w = worker([login, a]);
  await w.click();
  assert.deepEqual(w.opened, []);
  assert.equal(a.focuses, 1);
  assert.equal(login.focuses, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(a.posted)), [{ stillfailShowing: 1 }, { stillfailNavigate: "/w/a/chats/c1" }]);
  assert.deepEqual(JSON.parse(JSON.stringify(login.posted)), [{ stillfailShowing: 1 }], "the sign-in page told to open the chat");
});

test("a notice opens a new tab if the app tab closes after answering", async () => {
  const closing = app(true, true);
  closing.closeOnAnswer = true;
  const w = worker([closing]);
  await w.click();
  assert.deepEqual(w.opened, ["/w/a/chats/c1"]);
  assert.equal(closing.posted.length, 1);
});

test("a notice uses the next app tab if the focused app tab closes after answering", async () => {
  const closing = app(true, true);
  closing.closeOnAnswer = true;
  const other = app(false);
  const w = worker([other, closing]);
  await w.click();
  assert.deepEqual(w.opened, []);
  assert.equal(closing.focuses, 0);
  assert.equal(other.focuses, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(other.posted.at(-1))), { stillfailNavigate: "/w/a/chats/c1" });
});

test("a notice still reaches another tab if the first closes during focus", async () => {
  const closing = app(true, true);
  closing.focusFailure = "closed";
  const other = app(false);
  const w = worker([closing, other]);
  await w.click();
  assert.deepEqual(w.opened, []);
  assert.equal(other.focuses, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(other.posted.at(-1))), { stillfailNavigate: "/w/a/chats/c1" });
});

test("a notice still reaches a live app tab when the browser refuses focus", async () => {
  const a = app();
  a.focusFailure = "denied";
  const w = worker([a]);
  await w.click();
  assert.deepEqual(w.opened, []);
  assert.deepEqual(JSON.parse(JSON.stringify(a.posted.at(-1))), { stillfailNavigate: "/w/a/chats/c1" });
});

test("pages that never answer are asked together with the app's, not waited on one by one", async () => {
  const logins = [signIn(true, true), signIn(false), signIn(false)];
  const a = app(false, false);
  const w = worker([...logins, a], true);
  const clicked = w.click();
  await new Promise((done) => setImmediate(done));
  // (every page asked, and the deadlines of the three that never answer all running at once, before any has passed)
  for (const p of [...logins, a]) assert.deepEqual(JSON.parse(JSON.stringify(p.posted))[0], { stillfailShowing: 1 });
  assert.equal(w.timers.length, 4);
  for (const t of w.timers) t();
  await clicked;
  assert.equal(a.focuses, 1);
  assert.deepEqual(w.opened, []);
  for (const l of logins) assert.equal(l.posted.length, 1);
});
