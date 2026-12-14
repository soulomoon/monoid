// The browser context used by one pool login. Only the local status socket holds this capability.
import type { PoolBrowserEnd, PoolBrowserFit, PoolBrowserNav, PoolBrowserTabs } from "./pool-browser-wire.ts";
import { wall } from "../ops/fibers.ts";
import type { Cdp, CdpEvent } from "./cdp.ts";
import { BEHIND } from "./gate.ts";
import { poolRequestAllowed, poolTabUrl } from "./pool-navigation.ts";
import { TabView } from "./view.ts";

const TAB_MOST = 6;
const ATTACH_MS = 5000;
const FILTER = [...["page", "iframe", "worker", "shared_worker", "service_worker"].map((type) => ({ type })), { exclude: true }];
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: FILTER };
const ATTACH_CHILDREN = { ...AUTO_ATTACH, filter: FILTER.filter((entry) => !("type" in entry && entry.type === "service_worker")) };
const BLOCKED_WSS = ["localhost", "*.localhost", "*.internal", "*.local", "0.*", "10.*", "127.*", "169.254.*", "192.168.*", "[*]",
  ...Array.from({ length: 16 }, (_, i) => `172.${i + 16}.*`),
  ...Array.from({ length: 64 }, (_, i) => `100.${i + 64}.*`),
];
const BLOCKED_URLS = ["file:*", "chrome:*", "chrome-untrusted:*", "javascript:*", "ws:*",
  ...BLOCKED_WSS.flatMap((host) => ["/*", ":*/*"].map((tail) => `wss://${host}${tail}`)),
];
// WebSocket handshakes bypass Fetch. Blink enforces this additional policy in pages and workers.
// The policy allows secure WebSockets. Checking their destination IP and pinning DNS needs egress enforcement.
const CONNECTION_POLICY = { name: "Content-Security-Policy", value: "connect-src https: wss: data: blob:" };
// Chromium can load a service worker's first script outside Fetch. Reject registration in pool documents.
const NO_SERVICE_WORKER = `if (typeof ServiceWorkerContainer !== "undefined") {
  Object.defineProperty(ServiceWorkerContainer.prototype, "register", {
    value: () => Promise.reject(new DOMException("Service workers are disabled during pool sign-in", "SecurityError")),
    configurable: false, writable: false,
  });
}`;
// Chromium reports a dedicated worker's main script as Other on its parent session.
const FETCH_PATTERNS = [{ urlPattern: "*" }, ...["Document", "Other"].map((resourceType) => ({
  urlPattern: "*", requestStage: "Response", resourceType,
}))];
const POLICY_BODY_MOST = 8 * 1024 * 1024;
const POLICY_PENDING_MOST = 48;
const POLICY_DESTINATIONS = ["document", "iframe", "worker", "sharedworker", "serviceworker"];

type Header = { name: string; value: string };
type PolicyResponse = { requestId: string; responseCode: number; responsePhrase?: string; responseHeaders: Header[] };

function fetchDestination(params: CdpEvent["params"]): string | undefined {
  const value = Object.entries(params.request?.headers ?? {}).find(([name]) => name.toLowerCase() === "sec-fetch-dest")?.[1];
  return typeof value === "string" ? value.toLowerCase() : undefined;
}

type Target = {
  id: string;
  url: string;
  title: string;
  session: string;
  loading: boolean;
  ready: Promise<void>;
};

type Parts = {
  cdp: Cdp;
  connect(): Promise<Cdp>;
  context: string;
  callbackPort: number | null;
  noteRequest(url: string): void;
  noteNavigation(url: string): void;
  now(): number;
  used(): void;
  dispose(): void;
};

type Events = { changed(): void; ended(reason: PoolBrowserEnd): void };

function describe(target: Target, primary: string) {
  let host = "";
  let path = "";
  try {
    const url = new URL(target.url);
    if (url.protocol === "http:" || url.protocol === "https:") host = url.host;
    path = url.pathname + url.search + url.hash;
  } catch {}
  const title = target.title.trim();
  const safe = title === target.url || title.includes("://") || title.includes("?") && title.includes("=") ||
    (path.length > 1 && path.includes("?") && title.includes(path)) || Buffer.byteLength(title, "utf8") > 512 ? "" : title;
  return { id: target.id, host, title: safe, primary: target.id === primary };
}

export class PoolBrowser {
  readonly #p: Parts;
  readonly #pages = new Map<string, Target>();
  readonly #sessions = new Map<string, string>();
  readonly #listeners = new Set<Events>();
  readonly #attaching = new Map<string, (tab: Target | null) => void>();
  readonly #off: () => void;
  readonly #policyQueue: { session: string; response: PolicyResponse }[] = [];
  #policyPending = 0;
  #primary = "";
  #active = "";
  #end: PoolBrowserEnd | null = null;

  constructor(parts: Parts) {
    this.#p = parts;
    this.#off = parts.cdp.on((event) => this.#heard(event));
    void parts.cdp.closed.then(() => this.close("error"));
  }

  get open(): boolean { return this.#end === null && this.#primary !== "" && this.#pages.has(this.#primary); }

  async start(url: string): Promise<string> {
    if (!poolRequestAllowed(url, this.#p.callbackPort)) throw new Error("the sign-in did not give an allowed browser URL");
    await this.#p.cdp.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId: this.#p.context });
    await this.#p.cdp.send("Target.setDiscoverTargets", { discover: true, filter: [{ type: "page" }, { exclude: true }] });
    await this.#p.cdp.send("Target.setAutoAttach", AUTO_ATTACH);
    const tab = await this.#newPage();
    this.#active = this.#primary = tab.id;
    await this.#p.cdp.send("Page.navigate", { url }, tab.session);
    if (!this.open) throw new Error("the sign-in browser closed");
    return tab.id;
  }

  tabs(): PoolBrowserTabs {
    return { active: this.#active, tabs: [...this.#pages.values()].map((page) => describe(page, this.#primary)) };
  }

  watch(events: Events): () => void {
    if (this.#end !== null) events.ended(this.#end);
    else {
      for (const previous of [...this.#listeners]) previous.ended("replaced");
      this.#listeners.clear();
      this.#listeners.add(events);
    }
    return () => void this.#listeners.delete(events);
  }

  async #newPage(): Promise<Target> {
    const { cdp, context } = this.#p;
    const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank", browserContextId: context, ...BEHIND });
    if (typeof targetId !== "string" || targetId === "" || this.#end !== null) throw new Error("the browser is closed");
    const attached = this.#pages.get(targetId);
    const tab = attached ?? await wall.within(ATTACH_MS, new Promise<Target | null>((resolve) => {
      this.#attaching.set(targetId, resolve);
    }), "the browser did not attach the login tab").finally(() => this.#attaching.delete(targetId));
    if (tab === null) throw new Error("the browser tab closed");
    await tab.ready;
    return tab;
  }

  async openTab(raw: string, valid: () => boolean): Promise<void> {
    if (this.#pages.size >= TAB_MOST || !this.open) return;
    const url = await poolTabUrl(raw);
    if (url === null || !valid() || !this.open || this.#pages.size >= TAB_MOST) return;
    const tab = await this.#newPage();
    if (!valid() || !this.open) {
      await this.#p.cdp.send("Target.closeTarget", { targetId: tab.id }).catch(() => {});
      return;
    }
    this.#active = tab.id;
    await this.#p.cdp.send("Page.navigate", { url }, tab.session);
    this.#changed();
  }

  switchTab(id: string): void {
    if (this.#pages.has(id) && this.open && this.#active !== id) {
      this.#active = id;
      this.#changed();
    }
  }

  async closeTab(id: string): Promise<void> {
    if (this.open && id !== this.#primary && this.#pages.has(id)) {
      if (this.#active === id) {
        this.#active = this.#primary;
        this.#changed();
      }
      await this.#p.cdp.send("Target.closeTarget", { targetId: id });
    }
  }

  async state(id: string) {
    const tab = this.#pages.get(id);
    if (tab === undefined) return null;
    const history = await this.#p.cdp.send("Page.getNavigationHistory", {}, tab.session).catch(() => null);
    const { host, title } = describe(tab, this.#primary);
    const index = Number.isInteger(history?.currentIndex) ? history.currentIndex : -1;
    return { tabId: id, host, title, canBack: index > 0, canForward: index >= 0 && Array.isArray(history?.entries) && index < history.entries.length - 1, loading: tab.loading };
  }

  async navigate(id: string, action: PoolBrowserNav, valid: () => boolean) {
    const tab = this.#pages.get(id);
    if (tab === undefined || this.#active !== id || !this.open) return;
    const { cdp } = this.#p;
    if (action === "reload") { await cdp.send("Page.reload", {}, tab.session); return; }
    const h = await cdp.send("Page.getNavigationHistory", {}, tab.session);
    const entry = h?.entries?.[h.currentIndex + (action === "back" ? -1 : 1)];
    if (typeof entry?.id === "number" && valid() && this.#active === id) await cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id }, tab.session);
  }

  async view(id: string, fit: PoolBrowserFit): Promise<TabView> {
    const page = this.#pages.get(id);
    if (!this.open || page === undefined) throw new Error("the browser tab closed");
    const cdp = await this.#p.connect();
    try {
      await page.ready;
      const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: id, flatten: true });
      if (!this.open || this.#pages.get(id) !== page) throw new Error("the browser tab closed");
      // Headless Chromium paints no screencast frame for a tab hidden behind another (a second one, or the first after it).
      await cdp.send("Target.activateTarget", { targetId: id }).catch(() => {});
      const view = new TabView({ cdp, session: sessionId, targetId: id, now: this.#p.now, used: this.#p.used });
      await view.start({ codecs: ["jpeg"], maxWidth: fit.width, maxHeight: fit.height, fit, control: true, passkeys: false }, undefined, { mobile: false, quality: 78 });
      return view;
    } catch (e) {
      cdp.close();
      throw e;
    }
  }

  close(reason: PoolBrowserEnd) {
    if (this.#end !== null) return;
    this.#end = reason;
    this.#policyQueue.length = 0;
    for (const listener of this.#listeners) listener.ended(reason);
    this.#listeners.clear();
    for (const complete of this.#attaching.values()) complete(null);
    this.#attaching.clear();
    this.#p.dispose();
    this.#off();
  }

  detach(): void {
    this.#off();
    this.#p.cdp.close();
  }

  #changed() { for (const listener of this.#listeners) listener.changed(); }

  #queuePolicy(params: CdpEvent["params"], session: string): void {
    const { requestId, responseStatusCode, responseStatusText, responseHeaders, resourceType } = params;
    const { cdp } = this.#p;
    const destination = fetchDestination(params);
    const protect = resourceType === "Document" || destination !== undefined && POLICY_DESTINATIONS.includes(destination) ||
      destination === undefined && resourceType === "Other" && Array.isArray(responseHeaders) &&
      responseHeaders.some((header: Header) => header.name.toLowerCase() === "content-type" && header.value.toLowerCase().includes("javascript"));
    if (!protect || params.responseErrorReason !== undefined || typeof responseStatusCode !== "number" || !Array.isArray(responseHeaders) ||
      responseStatusCode >= 300 && responseStatusCode < 400 && responseHeaders.some((header: Header) => header.name.toLowerCase() === "location")) {
      void cdp.send("Fetch.continueResponse", { requestId }, session).catch(() => {});
      return;
    }
    if (responseHeaders.some((header: Header) => header.name.toLowerCase() === "content-length" && Number(header.value) > POLICY_BODY_MOST)) {
      void cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, session).catch(() => {});
      return;
    }
    const headers = responseHeaders.filter((header: Header) => !["content-length", "content-encoding", "transfer-encoding"].includes(header.name.toLowerCase()));
    // HTTP/2 has no reason phrase. Omit the empty field so Chromium supplies the default.
    this.#policyQueue.push({ session, response: { requestId, responseCode: responseStatusCode,
      ...(responseStatusText ? { responsePhrase: responseStatusText } : {}),
      responseHeaders: [...headers, CONNECTION_POLICY] } });
    this.#drainPolicies();
  }

  #drainPolicies(): void {
    while (this.#end === null && this.#policyPending < POLICY_PENDING_MOST && this.#policyQueue.length > 0) {
      const { session, response } = this.#policyQueue.shift()!;
      if (!this.#sessions.has(session)) continue;
      this.#policyPending++;
      void this.#applyPolicy(response, session).finally(() => {
        this.#policyPending--;
        this.#drainPolicies();
      });
    }
  }

  async #applyPolicy(response: PolicyResponse, session: string): Promise<void> {
    const { cdp } = this.#p;
    const { requestId } = response;
    try {
      // Chromium keeps its parsed CSP with continueResponse. Fulfilling with the original decoded body reparses it.
      const { body, base64Encoded } = await cdp.send("Fetch.getResponseBody", { requestId }, session);
      const bytes = Buffer.from(body, base64Encoded ? "base64" : "utf8");
      if (bytes.length > POLICY_BODY_MOST) throw new Error("pool response too large");
      if (this.#end === null && this.#sessions.has(session)) {
        await cdp.send("Fetch.fulfillRequest", { ...response, body: bytes.toString("base64") }, session);
      }
    } catch {
      await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, session).catch(() => {});
    }
  }

  #heard(event: CdpEvent) {
    const { method, params, sessionId } = event;
    if (method === "Target.attachedToTarget") {
      void this.#attached(event).catch(() => this.close("error"));
      return;
    }
    if (this.#end !== null) return;
    if (method === "Fetch.requestPaused" && sessionId !== undefined && this.#sessions.has(sessionId)) {
      if (params?.responseStatusCode !== undefined || params?.responseErrorReason !== undefined) {
        this.#queuePolicy(params, sessionId);
        return;
      }
      const raw = params?.request?.url;
      const allowed = typeof raw === "string" && poolRequestAllowed(raw, this.#p.callbackPort) &&
        (!raw.startsWith("http:") || params.resourceType === "Document");
      const requestId = params?.requestId;
      if (allowed && raw.startsWith("http:")) this.#p.noteRequest(raw);
      const destination = fetchDestination(params);
      const interceptResponse = destination !== undefined && POLICY_DESTINATIONS.includes(destination);
      void this.#p.cdp.send(allowed ? "Fetch.continueRequest" : "Fetch.failRequest",
        allowed ? { requestId, ...(interceptResponse ? { interceptResponse } : {}) } : { requestId, errorReason: "BlockedByClient" }, sessionId).catch(() => {});
      return;
    }
    if (method === "Target.targetDestroyed" || method === "Target.detachedFromTarget") {
      const sid = params?.sessionId;
      const id = method === "Target.detachedFromTarget" ? this.#sessions.get(sid) : params?.targetId;
      if (typeof sid === "string") this.#sessions.delete(sid);
      if (typeof id === "string") {
        this.#attaching.get(id)?.(null);
        this.#attaching.delete(id);
        if (this.#pages.delete(id)) {
          if (this.#primary === id) this.close("tab_closed");
          else {
            if (this.#active === id) this.#active = this.#primary;
            this.#changed();
          }
        }
      }
      return;
    }
    if (method === "Target.targetInfoChanged") {
      const info = params?.targetInfo;
      const tab = info?.browserContextId === this.#p.context ? this.#pages.get(info.targetId) : undefined;
      if (tab && (tab.url !== info.url || tab.title !== info.title)) {
        const moved = tab.url !== info.url;
        tab.url = info.url;
        tab.title = info.title;
        if (moved) this.#p.noteNavigation(tab.url);
        this.#changed();
      }
    } else if (method === "Page.frameStartedLoading" || method === "Page.frameStoppedLoading" || method === "Page.navigatedWithinDocument") {
      const tab = this.#pages.get(this.#sessions.get(sessionId ?? "") ?? "");
      if (tab) {
        if (method !== "Page.navigatedWithinDocument") tab.loading = method === "Page.frameStartedLoading";
        this.#changed();
      }
    }
  }

  async #attached({ params, sessionId: parent }: CdpEvent) {
    const { cdp, context } = this.#p;
    const { targetInfo: info, sessionId } = params;
    if (info.browserContextId !== context && !(info.browserContextId === undefined && parent !== undefined && this.#sessions.has(parent))) {
      if (params.waitingForDebugger) await cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
      await cdp.send("Target.detachFromTarget", { sessionId }, parent).catch(() => {});
      return;
    }
    const id = info.targetId;
    if (info.type === "service_worker") {
      // Keep the target paused until it is closed, including registrations from another script world.
      const closed = await cdp.send("Target.closeTarget", { targetId: id });
      if (closed.success !== true) this.close("error");
      return;
    }
    if ([...this.#sessions.values()].includes(id)) {
      await cdp.send("Target.detachFromTarget", { sessionId }, parent).catch(() => {});
      return;
    }
    this.#sessions.set(sessionId, id);
    if (info.type === "page" && (this.#pages.size >= TAB_MOST || this.#end !== null)) {
      this.#attaching.get(id)?.(null);
      this.#attaching.delete(id);
      await cdp.send("Target.closeTarget", { targetId: id }).catch(() => {});
      return;
    }
    const ready = (async () => {
      // A dedicated worker uses its parent's Fetch interceptor. Shared workers have their own.
      if (info.type !== "worker") {
        await cdp.send("Fetch.enable", { patterns: FETCH_PATTERNS }, sessionId);
      }
      if (info.type === "page" || info.type === "iframe") {
        await cdp.send("Network.setBlockedURLs", { urls: BLOCKED_URLS }, sessionId);
        await cdp.send("Page.enable", {}, sessionId);
        await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: NO_SERVICE_WORKER, runImmediately: true }, sessionId);
        await cdp.send("Target.setAutoAttach", ATTACH_CHILDREN, sessionId);
      }
      if (params.waitingForDebugger) await cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
    })();
    if (info.type === "page") {
      const tab: Target = { id, url: info.url ?? "", title: info.title ?? "", session: sessionId, loading: false, ready };
      this.#pages.set(id, tab);
      this.#attaching.get(id)?.(tab);
      this.#attaching.delete(id);
      this.#changed();
    }
    await ready;
  }
}
