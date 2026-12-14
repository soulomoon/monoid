// still.fail's browser extension: the toolbar button and the context menu hand what is in front of
// the person (the page, a link, a video, the words selected) to one of their still.fail chats. Each opens the page's
// /share in a small window of its own, signed in as the person's still.fail page is (the same browser); that page lists
// the chats, and the one picked has it in its composer. The page then asks here to open that chat in the browser's
// still.fail tab, and the small window closes.
// Nothing of the page shared is read beyond its address and title and what was clicked (activeTab); the only pages it
// reaches into are still.fail's own (its host permission), to go to the chat there.

const ORIGIN = "https://app.still.fail";
const WIDTH = 420;
const HEIGHT = 640;
// Give each share window its own key so opening or closing one cannot change another's record.
const popupKey = (id) => `sharePopup:${id}`;

async function ownsPopup(id) {
  const key = popupKey(id);
  const data = await chrome.storage.session.get({ [key]: false }).catch(() => ({}));
  return data[key] === true;
}

function forgetPopup(id) {
  return chrome.storage.session.remove(popupKey(id)).catch(() => {});
}

chrome.windows.onRemoved.addListener((id) => {
  void forgetPopup(id);
});

/** Where still.fail is: the options page's (a dev cloud), else the app's. */
async function origin() {
  const { origin } = await chrome.storage.sync.get({ origin: ORIGIN });
  return typeof origin === "string" && /^https?:\/\//.test(origin) ? origin.replace(/\/+$/, "") : ORIGIN;
}

/** A web page's own address (not the browser's pages, a file, a blob: a video plays from). */
const web = (url) => typeof url === "string" && /^https?:\/\//i.test(url) ? url : null;

/** Opens /share with what is shared, in a window of its own over the middle of the one in front. */
async function share({ url, title, text }) {
  const params = new URLSearchParams();
  if (url) params.set("url", url);
  if (title) params.set("title", title);
  if (text) params.set("text", text);
  params.set("popup", "1");
  // Who to ask to open the chat picked there (onMessageExternal, below).
  params.set("ext", chrome.runtime.id);
  const at = `${await origin()}/share?${params}`;
  const front = await chrome.windows.getLastFocused().catch(() => null);
  const place = front && typeof front.left === "number" && typeof front.width === "number"
    ? { left: Math.round(front.left + (front.width - WIDTH) / 2), top: Math.round((front.top ?? 0) + 72) }
    : {};
  const created = await chrome.windows.create({ url: at, type: "popup", width: WIDTH, height: HEIGHT, focused: true, ...place });
  if (created?.id !== undefined) {
    await chrome.storage.session.set({ [popupKey(created.id)]: true }).catch(() => {});
  }
}

const MENU = [
  { id: "page", contexts: ["page"], title: "menuPage" },
  { id: "link", contexts: ["link"], title: "menuLink" },
  { id: "media", contexts: ["video", "audio"], title: "menuMedia" },
  { id: "selection", contexts: ["selection"], title: "menuSelection" },
];

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    for (const item of MENU) chrome.contextMenus.create({ id: item.id, contexts: item.contexts, title: chrome.i18n.getMessage(item.title) });
  });
});

// The toolbar button: the page in front.
chrome.action.onClicked.addListener((tab) => {
  void share({ url: web(tab.url), title: tab.title || null });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const page = web(info.pageUrl) ?? web(tab?.url);
  const title = tab?.title || null;
  switch (info.menuItemId) {
    case "page": return void share({ url: page, title });
    // A link: its address, the words it is (when the browser says them) as its title.
    case "link": return void share({ url: web(info.linkUrl) ?? page, title: info.linkText || info.selectionText || null });
    // A video or a sound: the page it is on (where it can be fetched from), and its own address when that is one.
    case "media": {
      const src = web(info.srcUrl);
      return void share(src && src !== page ? { url: src, title, text: page } : { url: page, title });
    }
    // Words selected: them, and the page they are on.
    case "selection": return void share({ url: page, title, text: info.selectionText || null });
  }
});

/** How long the small window stays once the chat's tab is going there: what it put in the chat kept on the device by then. */
const STAYS_MS = 1200;
const TAB_REPLY_MS = 500;
const TAB_SEARCH_MS = 2000;

/** Ask a live tab to open the chat. A script that starts after the deadline leaves the tab alone. */
async function askTab(tabId, at, searchEnd) {
  const deadline = Math.min(searchEnd, Date.now() + TAB_REPLY_MS);
  let timer;
  try {
    return await Promise.race([
      chrome.scripting.executeScript({
        target: { tabId },
        injectImmediately: true,
        func: (to, expectedOrigin, until) => Date.now() < until && location.origin === expectedOrigin &&
          !window.dispatchEvent(new CustomEvent("stillfail.share.open", { detail: to, cancelable: true })),
        args: [at.pathname + at.search + at.hash, at.origin, deadline],
      }).then(([frame]) => frame?.result === true, () => false),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now())); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The chat already opened. Refusal to focus its window must not send the popup through its fallback. */
async function focusWindow(id) {
  if (id !== undefined) await chrome.windows.update(id, { focused: true }).catch(() => {});
}

/**
 * Open the chat in the most recent tab that accepts it. If none accepts, use a discarded tab or open a new tab.
 * Then close the share window.
 * Use only tabs of the origin configured in the extension.
 */
async function openInApp(open, senderUrl, popup) {
  const at = new URL(open);
  const home = await origin();
  let from = null;
  try { from = typeof senderUrl === "string" ? new URL(senderUrl).origin : null; } catch {}
  if (from !== home || at.origin !== home) throw new Error(`not ${home}`);
  const tabs = await chrome.tabs.query({ url: `${home}/*`, windowType: "normal" }).catch(() => []);
  tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  const discarded = tabs.find((tab) => tab.id !== undefined && tab.discarded);
  const searchEnd = Date.now() + TAB_SEARCH_MS;
  let opened = false;
  for (const tab of tabs) {
    if (Date.now() >= searchEnd) break;
    if (tab.id === undefined || tab.discarded) continue;
    if (!await askTab(tab.id, at, searchEnd)) continue;
    // The tab took the chat. A refusal to activate it (a tab being dragged) is not a failed share either.
    opened = true;
    const active = await chrome.tabs.update(tab.id, { active: true }).catch(() => undefined);
    await focusWindow(active?.windowId ?? tab.windowId);
    break;
  }
  if (!opened && discarded) {
    opened = await chrome.tabs.update(discarded.id, { active: true, url: at.href }).then(async (active) => {
      await focusWindow(active?.windowId ?? discarded.windowId);
      return true;
    }, () => false);
  }
  if (!opened) {
    const front = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
    const active = await chrome.tabs.create({ url: at.href, active: true, ...(front?.id !== undefined ? { windowId: front.id } : {}) });
    await focusWindow(active?.windowId ?? front?.id);
  }
  if (popup !== undefined && await ownsPopup(popup)) {
    await forgetPopup(popup);
    const win = await chrome.windows.get(popup).catch(() => null);
    if (win?.type === "popup") setTimeout(() => { chrome.windows.remove(popup).catch(() => {}); }, STAYS_MS);
  }
}

// The small window's page, a chat picked (web/src/mbui/share.ts openFromPopup).
chrome.runtime.onMessageExternal.addListener((message, sender, reply) => {
  if (typeof message?.open !== "string") return false;
  openInApp(message.open, sender.url ?? sender.tab?.url, sender.tab?.windowId).then(() => reply({ ok: true }), (e) => reply({ ok: false, error: String(e) }));
  return true;
});
