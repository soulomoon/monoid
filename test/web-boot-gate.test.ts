import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { type IdbFactory, parseStoredAccounts, probeAuth } from "../web/src/mbui/auth-probe.ts";
import { type BootPorts, decideBootAction, TAB_WORKSPACE_KEY, TAB_WORKSPACE_LINK_KEY, isPageRevisit, isSharePopup, stayedRoute, stayInWeb, webStep } from "../web/src/mbui/boot-gate.ts";
import { browserOf, handoffWords, hasWasmJspi, jspiGuideFor, type Lang } from "../web/src/mbui/gpu.ts";
import { LINK_OPENS_APP, LINK_OPENS_KEY, STAY_IN_WEB_KEY } from "../web/src/mbui/link-handoff.ts";
import { PENDING } from "../web/src/mbui/referral.ts";

const DESKTOP_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36";
const PHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1";
const ACCOUNT = { sub: "u1", email: "lin@example.com", name: "Lin", picture: "", access: "a", refresh: "r", access_expires: 1 };
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

// ---- a browser's IndexedDB, as much of it as the probe uses ----

type Fired = { onsuccess?: (() => void) | null; onerror?: ((e: { preventDefault(): void }) => void) | null; result?: unknown };

/** IndexedDB with `dbs` (name → store → key → value). `open` answers on a later turn, as a browser's does; `fail` makes
 *  it fail, `hang` never answer. Counts what was opened and closed. */
function fakeIdb(dbs: Map<string, Map<string, Map<string, unknown>>>, how: { fail?: boolean; hang?: boolean; getFails?: boolean; txAborts?: boolean } = {}) {
  const seen = { opened: 0, closed: 0, transactions: [] as string[] };
  const idb: IdbFactory = {
    open(name: string) {
      const request: Record<string, unknown> & Fired & { onupgradeneeded?: (e: { oldVersion: number }) => void; transaction?: { abort(): void } | null } = {};
      setImmediate(() => {
        if (how.hang) return;
        if (how.fail) {
          request.onerror?.({ preventDefault() {} });
          return;
        }
        let stores = dbs.get(name);
        if (!stores) {
          let aborted = false;
          request.transaction = { abort: () => { aborted = true; } };
          request.onupgradeneeded?.({ oldVersion: 0 });
          request.transaction = null;
          if (aborted) {
            request.onerror?.({ preventDefault() {} });
            return;
          }
          stores = new Map();
          dbs.set(name, stores);
        }
        const held = stores;
        seen.opened++;
        request.result = {
          onversionchange: null,
          objectStoreNames: { contains: (s: string) => held.has(s) },
          close: () => { seen.closed++; },
          transaction(store: string, mode: string) {
            seen.transactions.push(`${store}:${mode}`);
            const tx: { onabort?: ((e: { preventDefault(): void }) => void) | null; onerror?: unknown } = {};
            // (aborted before its get answers: the get then never does)
            if (how.txAborts) setImmediate(() => tx.onabort?.({ preventDefault() {} }));
            return Object.assign(tx, {
              objectStore: (s: string) => ({
                get(key: string) {
                  const get: Fired = {};
                  setImmediate(() => {
                    if (how.txAborts) return;
                    if (how.getFails) return get.onerror?.({ preventDefault() {} });
                    get.result = held.get(s)?.get(key);
                    get.onsuccess?.();
                  });
                  return get;
                },
              }),
            });
          },
        };
        request.onsuccess?.();
      });
      return request as unknown as IDBOpenDBRequest;
    },
  };
  return { idb, seen };
}

const withAccounts = (value: unknown) => new Map([["stillfail-core", new Map([["values", new Map([["accounts", value]])]])]]);
const none = () => [];

test("the core's stored accounts read as its own load reads them, failing open", () => {
  assert.equal(parseStoredAccounts(null), "signed-out");
  assert.equal(parseStoredAccounts(undefined), "signed-out");
  assert.equal(parseStoredAccounts(bytes([])), "signed-out");
  assert.equal(parseStoredAccounts(bytes([ACCOUNT])), "signed-in");
  assert.equal(parseStoredAccounts(bytes([{ ...ACCOUNT, session: "s" }]).buffer), "signed-in");
  assert.equal(parseStoredAccounts(Array.from(bytes([ACCOUNT]))), "signed-in");
  assert.equal(parseStoredAccounts(new TextEncoder().encode("{not json")), "unknown");
  assert.equal(parseStoredAccounts(bytes({ accounts: [] })), "unknown");
  assert.equal(parseStoredAccounts(bytes([{ ...ACCOUNT, refresh: 1 }])), "unknown");
  assert.equal(parseStoredAccounts(bytes([ACCOUNT, { ...ACCOUNT, access_expires: "1" }])), "unknown");
  assert.equal(parseStoredAccounts(bytes([{ ...ACCOUNT, session: 2 }])), "unknown");
  assert.equal(parseStoredAccounts(new Uint8Array([0xff, 0xfe])), "unknown");
  assert.equal(parseStoredAccounts("[]"), "unknown");
});

test("accounts handed on by the sign-in page say signed in at once, never opening the database", async () => {
  let opened = 0;
  const idb: IdbFactory = { open: () => { opened++; throw new Error("not asked"); } };
  assert.equal(await probeAuth({ readHanded: () => [ACCOUNT], indexedDB: idb }), "signed-in");
  assert.equal(opened, 0);
});

test("storage refused is not known, never signed out", async () => {
  let opened = 0;
  const idb: IdbFactory = { open: () => { opened++; throw new Error("not asked"); } };
  const refused = () => { throw new DOMException("denied", "SecurityError"); };
  assert.equal(await probeAuth({ readHanded: refused, indexedDB: idb }), "unknown");
  assert.equal(await probeAuth({ readHanded: () => null, indexedDB: idb }), "unknown");
  assert.equal(opened, 0);
  assert.equal(await probeAuth({ readHanded: none, indexedDB: undefined }), "unknown");
});

test("no database is signed out, and none is made by asking", async () => {
  const dbs = new Map();
  const { idb, seen } = fakeIdb(dbs);
  assert.equal(await probeAuth({ readHanded: none, indexedDB: idb }), "signed-out");
  assert.equal(dbs.size, 0);
  assert.equal(seen.opened, 0);
});

test("a database with no accounts in it is signed out", async () => {
  for (const dbs of [new Map([["stillfail-core", new Map()]]), new Map([["stillfail-core", new Map([["values", new Map()]])]]), withAccounts(bytes([]))]) {
    const { idb, seen } = fakeIdb(dbs);
    assert.equal(await probeAuth({ readHanded: none, indexedDB: idb }), "signed-out");
    assert.equal(seen.closed, seen.opened);
  }
});

test("the core's accounts are signed in, read once and readonly, the database closed", async () => {
  for (const value of [bytes([ACCOUNT]), bytes([ACCOUNT]).buffer]) {
    const { idb, seen } = fakeIdb(withAccounts(value));
    assert.equal(await probeAuth({ readHanded: none, indexedDB: idb }), "signed-in");
    assert.deepEqual(seen.transactions, ["values:readonly"]);
    assert.equal(seen.opened, 1);
    assert.equal(seen.closed, 1);
  }
});

test("whatever cannot be read is not known: the app loads", async () => {
  for (const [dbs, how] of [
    [withAccounts(new TextEncoder().encode("[{")), {}],
    [withAccounts(bytes([{ sub: "u1" }])), {}],
    [withAccounts(bytes([ACCOUNT])), { fail: true }],
    [withAccounts(bytes([ACCOUNT])), { getFails: true }],
  ] as const) {
    const { idb, seen } = fakeIdb(dbs as never, how);
    assert.equal(await probeAuth({ readHanded: none, indexedDB: idb }), "unknown");
    assert.equal(seen.closed, seen.opened);
  }
  const { idb: throwing } = { idb: { open: () => { throw new Error("blocked"); } } as IdbFactory };
  assert.equal(await probeAuth({ readHanded: none, indexedDB: throwing }), "unknown");
});

test("a transaction aborted is not known at once, the database closed, never waiting for the deadline", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { idb, seen } = fakeIdb(withAccounts(bytes([ACCOUNT])), { txAborts: true });
    assert.equal(await probeAuth({ readHanded: none, indexedDB: idb, timeoutMs: 1500 }), "unknown");
    assert.equal(seen.opened, 1);
    assert.equal(seen.closed, 1);
  } finally {
    mock.timers.reset();
  }
});

test("a database that does not answer by its deadline is not known", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { idb } = fakeIdb(withAccounts(bytes([])), { hang: true });
    const said = probeAuth({ readHanded: none, indexedDB: idb, timeoutMs: 1500 });
    mock.timers.tick(1499);
    let done = false;
    void said.then(() => { done = true; });
    await Promise.resolve();
    assert.equal(done, false);
    mock.timers.tick(1);
    assert.equal(await said, "unknown");
  } finally {
    mock.timers.reset();
  }
});

// ---- the gate ----

class Kept {
  readonly items = new Map<string, string>();
  constructor(init: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(init)) this.items.set(k, v);
  }
  getItem(k: string) { return this.items.get(k) ?? null; }
  setItem(k: string, v: string) { this.items.set(k, v); }
  removeItem(k: string) { this.items.delete(k); }
}

function page(url: string, o: { stayed?: string | null | undefined; ua?: string; auth?: "signed-in" | "signed-out" | "unknown"; gl?: boolean; jspi?: boolean; local?: Kept; session?: Kept; webdriver?: boolean; state?: unknown; nav?: string } = {}) {
  const u = new URL(url);
  const calls = { probe: 0, gl: 0, jspi: 0, replaced: [] as string[] };
  const ports: BootPorts = {
    where: { href: u.href, hostname: u.hostname, pathname: u.pathname, search: u.search, hash: u.hash },
    replace: (to) => { calls.replaced.push(to); },
    local: o.local ?? new Kept(),
    session: o.session ?? new Kept(),
    stayed: o.stayed,
    beta: u.hostname === "app.youdid.wtf",
    webdriver: o.webdriver ?? false,
    userAgent: o.ua ?? DESKTOP_UA,
    historyState: o.state ?? null,
    navType: o.nav ?? "navigate",
    now: 1_000,
    probeAuth: async () => { calls.probe++; return o.auth ?? "signed-in"; },
    hasWasmJspi: () => { calls.jspi++; return o.jspi ?? true; },
    hasWebgl2: () => { calls.gl++; return o.gl ?? true; },
  };
  return { ports, calls };
}

test("a link its person chose to open in the desktop app goes there before sign-in or WebGL 2 is asked", async () => {
  const { ports, calls } = page("https://app.still.fail/o/ws1/st1/s-c1?service=j-web#m", {
    auth: "signed-out",
    gl: false,
    local: new Kept({ [LINK_OPENS_KEY]: LINK_OPENS_APP }),
  });
  assert.deepEqual(await decideBootAction(ports), { kind: "handoff", desktopUrl: "stillfail://o/ws1/st1/s-c1?service=j-web#m", routeKey: "/o/ws1/st1/s-c1?service=j-web", where: ports.where });
  assert.equal(calls.probe, 0);
  assert.equal(calls.jspi, 0);
  assert.equal(calls.gl, 0);
});

test("a referral code is taken off and kept before the link is planned", async () => {
  const local = new Kept({ [LINK_OPENS_KEY]: LINK_OPENS_APP });
  const { ports, calls } = page("https://app.youdid.wtf/o/ws1/st1/s-c1?ref=ABCD-EFGH&x=1#t", { local });
  const action = await decideBootAction(ports);
  assert.deepEqual({ ...action, where: undefined }, { kind: "handoff", desktopUrl: "stillfail-beta://o/ws1/st1/s-c1?x=1#t", routeKey: "/o/ws1/st1/s-c1?x=1", where: undefined });
  // (the address the handoff page goes on from is the cleaned one, whether or not the address bar took it)
  assert.equal(action.kind === "handoff" && action.where.href, "https://app.youdid.wtf/o/ws1/st1/s-c1?x=1#t");
  assert.deepEqual(calls.replaced, ["/o/ws1/st1/s-c1?x=1#t"]);
  assert.equal(JSON.parse(local.getItem(PENDING)!).code, "ABCDEFGH");
});

test("web=1 is taken off, its stay kept, and nothing goes to the desktop app", async () => {
  const session = new Kept();
  const { ports, calls } = page("https://app.still.fail/o/ws1/st1/s-c1?web=1&ref=ABCDEFGH", {
    local: new Kept({ [LINK_OPENS_KEY]: LINK_OPENS_APP }),
    session,
  });
  assert.deepEqual(await decideBootAction(ports), { kind: "boot-app" });
  assert.deepEqual(calls.replaced, ["/o/ws1/st1/s-c1?web=1", "/o/ws1/st1/s-c1"]);
  assert.equal(session.getItem(STAY_IN_WEB_KEY), "/o/ws1/st1/s-c1");
  assert.equal(stayedRoute(), "/o/ws1/st1/s-c1");
});

test("a stay chosen on this load holds where the tab's storage refuses it", async () => {
  const refusing = { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); }, removeItem: () => undefined };
  stayInWeb(refusing, "/o/ws9/st1/s-c9");
  assert.equal(stayedRoute(), "/o/ws9/st1/s-c9");
  const { ports } = page("https://app.still.fail/o/ws9/st1/s-c9", { local: new Kept({ [LINK_OPENS_KEY]: LINK_OPENS_APP }), session: refusing as never, stayed: stayedRoute() });
  assert.deepEqual(await decideBootAction(ports), { kind: "boot-app" });
  // (the gate reads no memory of its own: not handed the stay, the link goes to the desktop app)
  const { ports: unaware } = page("https://app.still.fail/o/ws9/st1/s-c9", { local: new Kept({ [LINK_OPENS_KEY]: LINK_OPENS_APP }), session: refusing as never });
  assert.equal((await decideBootAction(unaware)).kind, "handoff");
  // (the memory, chosen on this load, comes before an older route the tab kept, its storage full since)
  const { ports: both } = page("https://app.still.fail/o/ws8/st1/s-c8", { local: new Kept({ [LINK_OPENS_KEY]: LINK_OPENS_APP }), session: new Kept({ [STAY_IN_WEB_KEY]: "/o/ws-old/st1/s-old" }), stayed: "/o/ws8/st1/s-c8" });
  assert.deepEqual(await decideBootAction(both), { kind: "boot-app" });
  // (with nothing chosen on this load, the tab's own)
  const { ports: kept } = page("https://app.still.fail/o/ws8/st1/s-c8", { local: new Kept({ [LINK_OPENS_KEY]: LINK_OPENS_APP }), session: new Kept({ [STAY_IN_WEB_KEY]: "/o/ws8/st1/s-c8" }), stayed: null });
  assert.deepEqual(await decideBootAction(kept), { kind: "boot-app" });
});

test("a page loaded again or at an entry the app numbered hands nothing over, with no stay known", async () => {
  const chose = () => new Kept({ [LINK_OPENS_KEY]: LINK_OPENS_APP });
  assert.equal((await decideBootAction(page("https://app.still.fail/o/ws7/st1/s-c7", { local: chose() }).ports)).kind, "handoff");
  for (const o of [{ nav: "reload" }, { nav: "back_forward" }, { state: { sf: 3 } }]) {
    const { ports } = page("https://app.still.fail/o/ws7/st1/s-c7", { ...o, local: chose(), stayed: undefined });
    assert.deepEqual(await decideBootAction(ports), { kind: "boot-app" }, JSON.stringify(o));
  }
});

test("signed out, a desktop browser's link is offered to the desktop app, WebGL 2 not asked", async () => {
  const { ports, calls } = page("https://app.still.fail/invite#token", { auth: "signed-out" });
  assert.deepEqual(await decideBootAction(ports), { kind: "offer-signed-out", offerUrl: "stillfail://invite#token", routeKey: "/invite", where: ports.where });
  assert.equal(calls.probe, 1);
  assert.equal(calls.gl, 0);
});

test("signed out anywhere else goes to sign in at once, keeping the address whole; the guide where WebGL 2 is not", async () => {
  const cases: [string, Parameters<typeof page>[1]][] = [
    ["https://app.still.fail/invite?x=1#token", { ua: PHONE_UA }],
    ["https://app.still.fail/", {}],
    ["https://app.still.fail/share?url=https%3A%2F%2Fexample.com", {}],
    ["https://app.still.fail/o/ws1/st1/s-c1?web=1", {}],
    ["https://app.still.fail/o/ws2/st1/s-c2", { nav: "reload" }],
    ["https://app.still.fail/o/ws3/st1/s-c3", { state: { sf: 3 } }],
  ];
  for (const [url, o] of cases) {
    const { ports } = page(url, { ...o, auth: "signed-out" });
    const action = await decideBootAction(ports);
    assert.equal(action.kind, "login", url);
    const back = new URL(url);
    back.searchParams.delete("web");
    const path = back.pathname + back.search + back.hash;
    assert.deepEqual(action, { kind: "login", loginUrl: `/login?return_to=${encodeURIComponent(path)}` }, url);
    const { ports: noGl } = page(url, { ...o, auth: "signed-out", gl: false });
    assert.deepEqual(await decideBootAction(noGl), { kind: "gpu-guide" }, url);
  }
});

test("signed in, or not known, loads the app where WebGL 2 is", async () => {
  for (const auth of ["signed-in", "unknown"] as const) {
    for (const url of ["https://app.still.fail/", "https://app.still.fail/o/ws1/st1/s-c1"]) {
      assert.deepEqual(await decideBootAction(page(url, { auth }).ports), { kind: "boot-app" }, `${auth} ${url}`);
      assert.deepEqual(await decideBootAction(page(url, { auth, gl: false }).ports), { kind: "gpu-guide" }, `${auth} ${url}`);
    }
  }
});

test("a browser a test drives, and the extension's share popup, go to the app without asking who is signed in", async () => {
  for (const [url, webdriver] of [["https://app.still.fail/o/ws1/st1/s-c1", true], ["https://app.still.fail/share?popup=1&ext=abc", false]] as const) {
    const { ports, calls } = page(url, { auth: "signed-out", webdriver });
    assert.deepEqual(await decideBootAction(ports), { kind: "boot-app" });
    assert.equal(calls.probe, 0);
  }
});

test("going on in the browser from the handoff page signs in, or loads the app, never offering again", async () => {
  const { ports } = page("https://app.still.fail/o/ws1/st1/s-c1", { auth: "signed-out" });
  assert.deepEqual(await webStep(ports, ports.where, null), { kind: "login", loginUrl: "/login?return_to=%2Fo%2Fws1%2Fst1%2Fs-c1" });
  const signedIn = page("https://app.still.fail/o/ws1/st1/s-c1").ports;
  assert.deepEqual(await webStep(signedIn, signedIn.where, null), { kind: "boot-app" });
});

test("revisits and the share popup are told as core.ts tells them", () => {
  assert.equal(isPageRevisit(null, "navigate"), false);
  assert.equal(isPageRevisit(null, undefined), false);
  assert.equal(isPageRevisit({ sf: 0 }, "navigate"), true);
  assert.equal(isPageRevisit(null, "back_forward"), true);
  assert.equal(isPageRevisit(null, "reload"), true);
  assert.equal(isSharePopup("/share", "?popup=1"), true);
  assert.equal(isSharePopup("/share", "?url=x"), false);
  assert.equal(isSharePopup("/o/x", "?popup=1"), false);
});

test("the handoff page's words, in every language and for every link target: there, filled, distinct, and never naming an app by device", () => {
  const targets = ["link", "chat", "invite", "service", "screen", "terminal", "profiles", "adb", "login"] as const;
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"] as Lang[]) {
    const offerTitles = new Set<string>();
    const openedTitles = new Set<string>();
    for (const target of targets) {
      for (const state of [{ kind: "offer", target }, { kind: "opened", signedOut: false, target }, { kind: "opened", signedOut: true, target }] as const) {
        const w = handoffWords(state, lang, "monoid");
        for (const said of Object.values(w)) {
          if (said === null) continue;
          assert.ok(said.trim().length > 0, `${lang} ${state.kind} ${target}`);
          assert.doesNotMatch(said, /web-boot\.|\{\w+\}/, `${lang} ${state.kind} ${target}`);
          assert.doesNotMatch(said, /电脑版|手机版|桌面端|移动端|触屏设备/, `${lang} ${state.kind} ${target}`);
        }
        assert.ok(w.title.includes("monoid"), `${lang} ${state.kind} ${target}`);
        assert.equal(w.quiet === null, state.kind === "offer");
        if (state.kind === "offer") offerTitles.add(w.title);
        else openedTitles.add(w.title);
      }
    }
    assert.equal(offerTitles.size, targets.length, `${lang} distinct offer titles`);
    assert.equal(openedTitles.size, targets.length, `${lang} distinct opened titles`);
    assert.notEqual(handoffWords({ kind: "opened", signedOut: true }, lang, "x").secondary, handoffWords({ kind: "opened", signedOut: false }, lang, "x").secondary);
  }
});

test("signed out, the tab's workspace an earlier session kept is forgotten before signing in, a link's kept", async () => {
  const tab = (ws: string | null, link: string | null) => {
    const k = new Kept();
    if (ws !== null) k.setItem(TAB_WORKSPACE_KEY, ws);
    if (link !== null) k.setItem(TAB_WORKSPACE_LINK_KEY, link);
    return k;
  };
  for (const url of ["https://app.still.fail/", "https://app.still.fail/invite"]) {
    for (const [ws, link] of [["w-old", null], ["w-old", "w-link"]] as const) {
      const session = tab(ws, link);
      await decideBootAction(page(url, { auth: "signed-out", session }).ports);
      assert.equal(session.getItem(TAB_WORKSPACE_KEY), null, `${url} ${ws} ${link}`);
      assert.equal(session.getItem(TAB_WORKSPACE_LINK_KEY), null, `${url} ${ws} ${link}`);
    }
    const linked = tab("w1", "w1");
    await decideBootAction(page(url, { auth: "signed-out", session: linked }).ports);
    assert.equal(linked.getItem(TAB_WORKSPACE_KEY), "w1");
    assert.equal(linked.getItem(TAB_WORKSPACE_LINK_KEY), "w1");
    for (const auth of ["signed-in", "unknown"] as const) {
      const signedIn = tab("w-old", null);
      await decideBootAction(page(url, { auth, session: signedIn }).ports);
      assert.equal(signedIn.getItem(TAB_WORKSPACE_KEY), "w-old", `${url} ${auth}`);
    }
  }
});

test("without WebAssembly JSPI, the boot gate shows the browser upgrade guide instead of booting or signing in", async () => {
  for (const auth of ["signed-in", "unknown", "signed-out"] as const) {
    const { ports, calls } = page("https://app.still.fail/", { auth, jspi: false });
    assert.deepEqual(await decideBootAction(ports), { kind: "jspi-guide" }, auth);
    assert.equal(calls.jspi, 1);
    assert.equal(calls.gl, 0);
  }
  for (const [url, webdriver] of [["https://app.still.fail/o/ws1/st1/s-c1", true], ["https://app.still.fail/share?popup=1&ext=abc", false]] as const) {
    const { ports } = page(url, { auth: "signed-out", webdriver, jspi: false });
    assert.deepEqual(await decideBootAction(ports), { kind: "jspi-guide" }, url);
  }
  // Desktop app handoff and signed-out offer still take precedence over browser JSPI checks.
  const { ports: handoffPorts, calls: handoffCalls } = page("https://app.still.fail/o/ws1/st1/s-c1", {
    auth: "signed-out",
    jspi: false,
    local: new Kept({ [LINK_OPENS_KEY]: LINK_OPENS_APP }),
  });
  assert.equal((await decideBootAction(handoffPorts)).kind, "handoff");
  assert.equal(handoffCalls.jspi, 0);
  const { ports: offerPorts, calls: offerCalls } = page("https://app.still.fail/invite#token", {
    auth: "signed-out",
    jspi: false,
  });
  assert.equal((await decideBootAction(offerPorts)).kind, "offer-signed-out");
  assert.equal(offerCalls.jspi, 0);
});

test("hasWasmJspi detects Suspending and promising, and jspiGuideFor renders every language", () => {
  assert.equal(hasWasmJspi({ Suspending() {}, promising() {} }), true);
  assert.equal(hasWasmJspi({ Suspending() {} }), false);
  assert.equal(hasWasmJspi({ promising() {} }), false);
  assert.equal(hasWasmJspi({}), false);
  assert.equal(hasWasmJspi(null), false);
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"] as Lang[]) {
    const g = jspiGuideFor(browserOf(DESKTOP_UA), lang, "monoid");
    const serialized = JSON.stringify(g);
    assert.doesNotMatch(serialized, /web-boot\.|\{\w+\}|\[\[|\]\]/, lang);
    assert.ok(g.title.trim().length > 0, lang);
    assert.ok(g.lead.includes("monoid") && g.lead.includes("WebAssembly JSPI"), lang);
    assert.ok(serialized.includes("Chrome 137+") && serialized.includes("Safari 27+"), lang);
  }
});

test("jspiGuideFor uses leadOther for mobile/unknown browsers instead of awkward browser-name phrasing", () => {
  const androidChromeUa =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
  for (const ua of [androidChromeUa, "CustomBrowser/1.0"]) {
    const b = browserOf(ua);
    assert.deepEqual(b, { kind: "other" }, ua);
    for (const lang of ["zh", "zh-TW", "en", "ja", "ko"] as Lang[]) {
      const g = jspiGuideFor(b, lang, "monoid");
      const serialized = JSON.stringify(g);
      assert.doesNotMatch(serialized, /web-boot\.|\{\w+\}|\[\[|\]\]/, `${lang} ${ua}`);
      assert.ok(g.lead.includes("monoid") && g.lead.includes("WebAssembly JSPI"), `${lang} ${ua}`);
      assert.doesNotMatch(
        g.lead,
        /当前版本的\s*这个浏览器|目前版本的\s*這個瀏覽器|This version of This browser|このバージョンの\s*このブラウザ|현재 버전의\s*이 브라우저/i,
        `${lang} ${ua}`,
      );
    }
    assert.ok(jspiGuideFor(b, "zh", "monoid").lead.includes("当前浏览器还不支持"), ua);
    assert.ok(jspiGuideFor(b, "en", "monoid").lead.includes("This browser does not support it yet"), ua);
  }
});
