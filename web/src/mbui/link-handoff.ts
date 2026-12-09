// Desktop deep-link handoff on initial web page load (`web/src/mbui/core.ts` `tellLink`).
// A link opened from another app (such as Slack or Feishu) can also open in the desktop app, by its URL scheme
// (`stillfail://`, `stillfail-beta://`, `monoid://`, `monoid-beta://`). A browser cannot tell whether that app is
// installed, and going to a scheme nothing takes shows the person an error (Safari's "address is invalid"), so the
// page never goes there unasked: it opens the link itself and offers the desktop app in the app (`offerUrl`, a saying
// with one button). Once the person takes the offer this browser remembers it (`LINK_OPENS_KEY`) and later links are
// handed over at once (`desktopUrl`), said with a button that makes it forget again. A link opened from the app via
// "Open Link in Browser" carries `web=1`: the page strips `web=1` from the address bar, remembers this route in
// `sessionStorage` across reloads and `/login` round-trips, and stays in the browser with no offer.

export const STAY_IN_WEB_PARAM = "web";
export const STAY_IN_WEB_KEY = "stillfail.stayInWeb";
/** Where this browser keeps that its person opens links in the desktop app (`localStorage`: "app", else nothing). */
export const LINK_OPENS_KEY = "stillfail.linkOpens";
export const LINK_OPENS_APP = "app";

export interface LinkHandoffInput {
  readonly href: string;
  readonly hostname: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
  readonly beta: boolean;
  readonly initial: boolean;
  readonly webdriver: boolean;
  readonly userAgent: string;
  readonly storedStay?: string | null | undefined;
  /** What this browser keeps of where links open (`LINK_OPENS_KEY`). */
  readonly linkOpens?: string | null | undefined;
  /** The page was loaded again, come back to, or is at an entry the app made (page-history.ts): no link just opened. */
  readonly revisit?: boolean | undefined;
}

export interface LinkHandoffResult {
  readonly appLink: string | null;
  readonly replaceUrl: string | null;
  readonly saveStay: string | null;
  /** Handed to the desktop app now: the person chose so before. */
  readonly desktopUrl: string | null;
  /** Offered in the app, the page going nowhere by itself. */
  readonly offerUrl: string | null;
}

/// The desktop app's URL scheme for this page's host (mac-app.sh, win.sh): `stillfail-beta` on `app.youdid.wtf`,
/// `monoid-beta` on `app.monoid.zone`, `monoid` on `app.monoid.build`, `stillfail` on `app.still.fail`.
export function appScheme(hostname: string, beta: boolean): string {
  const monoid = hostname.includes("monoid.");
  return `${monoid ? "monoid" : "stillfail"}${beta ? "-beta" : ""}`;
}

export function isAppLinkPath(pathname: string): boolean {
  return pathname.startsWith("/o/") || pathname.startsWith("/w/") || pathname === "/invite";
}

/** What kind of page an app link opens, read from its path and query alone (client/core-ts/src/asks.ts `linkTarget`):
 *  used to tailor the handoff page's title before anything of the app is fetched. */
export type HandoffTarget = "chat" | "invite" | "service" | "screen" | "terminal" | "profiles" | "adb" | "login" | "link";

const decodeSeg = (v: string): string => {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
};

export function handoffTarget(pathname: string, search = ""): HandoffTarget {
  const s = pathname.split("/").filter(Boolean);
  if (s.length === 1 && s[0] === "invite") return "invite";
  const hasService = () => {
    const v = new URLSearchParams(search).get("service");
    return v !== null && v !== "";
  };
  if (s[0] === "w") {
    if (s.length >= 5 && s[2] === "s") {
      if (s[4] === "chats" && (s.length === 5 || (s.length === 6 && s[5] !== ""))) return hasService() ? "service" : "chat";
      if (s.length === 5 && s[4] === "adb") return "adb";
      if (s.length === 5 && s[4] === "profiles") return "profiles";
      if (s[4] === "services" && (s.length === 5 || (s.length === 6 && s[5] !== ""))) return "service";
      if (s.length === 6 && s[4] === "screen" && s[5] !== "") return "screen";
      if (s.length === 6 && s[4] === "terminal" && s[5] !== "") return "terminal";
      if (s.length === 6 && s[4] === "login" && s[5] !== "") return "login";
    }
    if (hasService()) return "service";
    return "link";
  }
  if (s[0] === "o" && s.length === 4 && s[3] !== "") {
    const target = decodeSeg(s[3]!);
    if (target.startsWith("profile:") || target.startsWith("billed:")) return "profiles";
    if (hasService()) return "service";
    return "chat";
  }
  return "link";
}

export function planLinkHandoff(input: LinkHandoffInput): LinkHandoffResult {
  const p = input.pathname;
  if (p === "/" || p === "/mbui.html" || p === "/mbui" || p === "/share") {
    return { appLink: null, replaceUrl: null, saveStay: null, desktopUrl: null, offerUrl: null };
  }
  const params = new URLSearchParams(input.search);
  const hadStayParam = params.get(STAY_IN_WEB_PARAM) === "1";
  let cleanSearch = input.search;
  let replaceUrl: string | null = null;
  let appLink = input.href;
  if (hadStayParam) {
    params.delete(STAY_IN_WEB_PARAM);
    const rest = params.toString();
    cleanSearch = rest ? `?${rest}` : "";
    replaceUrl = `${p}${cleanSearch}${input.hash}`;
    try {
      const u = new URL(input.href);
      u.search = cleanSearch;
      appLink = u.href;
    } catch {
      appLink = input.href;
    }
  }
  const routeKey = `${p}${cleanSearch}`;
  const rememberedStay = input.storedStay === routeKey;
  const stayInWeb = hadStayParam || rememberedStay;
  const saveStay = hadStayParam ? routeKey : null;
  const desktopCanOpen =
    input.initial &&
    input.revisit !== true &&
    !stayInWeb &&
    !input.webdriver &&
    !/Android|iPhone|iPad/i.test(input.userAgent) &&
    isAppLinkPath(p);
  const url = desktopCanOpen ? `${appScheme(input.hostname, input.beta)}://${p.slice(1)}${cleanSearch}${input.hash}` : null;
  const handsOver = input.linkOpens === LINK_OPENS_APP;
  return { appLink, replaceUrl, saveStay, desktopUrl: handsOver ? url : null, offerUrl: handsOver ? null : url };
}
