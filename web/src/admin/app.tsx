// The admin's console (main.tsx), without the core: the accounts the sign-in page signed in taken in first (auth.ts),
// its words the language's alone (words.ts), its operator's `/v1/events` followed while it is shown (store.ts).
import { followAppearance } from "../theme.ts";
import { startScrollbars } from "../scrollbars.ts";
import { Tooltip } from "radix-ui";
import type { ComponentChildren } from "preact";
import { StrictMode, useEffect, useState } from "preact/compat";
import { createRoot } from "preact/compat/client";
import { I18nRoot, lang, t, useLang } from "../i18n.ts";
import { Illustration } from "../brand.tsx";
import { signInFrom } from "../login/return-to.ts";
import { ToastProvider } from "@stillfail/ui/toast.tsx";
import { Button, WaitLine } from "../ui.tsx";
import { Console } from "./console.tsx";
import { useAdminAccount } from "./account.ts";
import { loadAccounts, retryAccounts, useAccounts, useRetired, useStorageFailure } from "./auth.ts";
import { useSignOut } from "./sign-out.ts";
import { follow, probe, refreshViews } from "./store.ts";
import { consoleFollows, followEarly, letEarlyGo } from "./early.ts";
import { hasWords, loadWords } from "./words.ts";
import * as shellCss from "../styles/shell.css.ts";
import { NAME } from "../channel.ts";

/** Where to sign in, coming back to this page. */
const signInHere = () => signInFrom(location);

function AdminApp() {
  return (
    <ToastProvider>
      <Tooltip.Provider delayDuration={400}>
        <Home />
      </Tooltip.Provider>
    </ToastProvider>
  );
}

function Home() {
  const list = useAccounts();
  const unreadable = useStorageFailure();
  const retired = useRetired();
  const { account, error, retry } = useAdminAccount();
  // (its tab says the product and the console, in the language now)
  const language = useLang();
  const [words, setWords] = useState<{ error: Error | null; round: number }>({ error: null, round: 0 });
  useEffect(() => {
    let current = true;
    // (the words of a language chosen since: everything said again in it once they are here)
    loadWords(language).then(() => { if (current) { setWords((w) => ({ ...w, error: null })); refreshViews(); } },
      (e: unknown) => { if (current) setWords((w) => ({ ...w, error: e instanceof Error ? e : new Error(String(e)) })); });
    return () => { current = false; };
  }, [language, words.round]);
  // (the socket begun as the page started is let go of wherever no console of the account follows it: no words, no
  // accounts, another build's, none to show, or the page gone)
  const followed = consoleFollows({ words: hasWords(language), retired, unreadable: unreadable !== null, account });
  useEffect(() => {
    if (!followed) letEarlyGo();
  }, [followed]);
  useEffect(() => letEarlyGo, []);
  if (!hasWords(language)) {
    // (no words to say it in: what failed as it is, and a way to try again)
    return words.error
      ? <Unloaded error={words.error} retry={() => setWords((w) => ({ error: null, round: w.round + 1 }))} />
      : <div className={shellCss.gate}><WaitLine /></div>;
  }
  if (typeof document !== "undefined") document.title = `${NAME} ${t("web-pages.admin.title")}`;
  // (the origin serves another build now, which this tab gave way to: loaded again, it is that one)
  if (retired) {
    return <div className={shellCss.gate}><Button variant="primary" onClick={() => location.reload()}>{t("web-login.reload")}</Button></div>;
  }
  // (this browser's accounts cannot be read: said so, never taken for nobody signed in)
  if (unreadable) {
    return (
      <div className={shellCss.gate}>
        <p>{t("web-pages.admin.readFailed", { error: unreadable.message })}</p>
        <Button variant="primary" onClick={() => void retryAccounts().catch(() => undefined)}>{t("web-pages.admin.retry")}</Button>
      </div>
    );
  }
  if (list?.length === 0) {
    location.replace(signInHere());
    return null;
  }
  if (error !== null && !account) return <Unreachable error={error} retry={retry} />;
  if (account === undefined) return <div className={shellCss.gate}><WaitLine /></div>;
  if (account === null) return <NoPermission />;
  // (each sign-in its own console: nothing of one shown, or filled in, for the next)
  const key = `${account.sub}\u0000${account.session}`;
  return <Followed key={key} sub={account.sub}><Console key={key} account={account} /></Followed>;
}


/** What the cloud says changed for `sub`, heard while its console is shown. */
function Followed({ sub, children }: { sub: string; children: ComponentChildren }) {
  useEffect(() => {
    const stop = follow(sub);
    letEarlyGo();
    return stop;
  }, [sub]);
  return <>{children}</>;
}

/**
 * A file of the page that did not come (no words are here to say it in): what failed as it is, tried again (↻), or the
 * page loaded again (⟳), for a build since replaced whose files are gone. Never tried again by itself.
 */
export function Unloaded({ error, retry }: { error: Error; retry(): void }) {
  return (
    <div className={shellCss.gate}>
      <p>{error.message}</p>
      <Button variant="primary" onClick={retry}>↻</Button>
      <Button variant="ghost" onClick={() => location.reload()}>⟳</Button>
    </div>
  );
}

/** Whether an account is the admin's could not be asked (the network, the cloud's 5xx): said so, with a way to try
 * again, never as 没有权限. */
function Unreachable({ error, retry }: { error: Error; retry(): void }) {
  const list = useAccounts() ?? [];
  const signOut = useSignOut();
  return (
    <div className={shellCss.gate}>
      <Illustration name="station-offline" />
      <h1>{t("web-pages.admin.unreachable.title", { name: NAME })}</h1>
      <p>{t("web-pages.admin.readFailed", { error: error.message })}</p>
      <Button variant="primary" onClick={retry}>{t("web-pages.admin.retry")}</Button>
      <Button variant="ghost" busy={signOut.busy()} onClick={() => { for (const a of list) void signOut.signOut(a.sub); }}>{t("web-pages.admin.signOut")}</Button>
    </div>
  );
}

/** Signed in, but with no account that is the admin's. */
function NoPermission() {
  const list = useAccounts() ?? [];
  const signOut = useSignOut();
  return (
    <div className={shellCss.gate}>
      <Illustration name="sign-in" />
      <h1>{t("web-pages.admin.noPermission.title")}</h1>
      <p>{t("web-pages.admin.noPermission.body", { emails: list.map((a) => a.email).join(t("web-pages.admin.noPermission.separator")), name: NAME })}</p>
      <Button variant="primary" busy={signOut.busy()} onClick={() => { for (const a of list) void signOut.signOut(a.sub); }}>{t("web-pages.admin.signOut")}</Button>
      <Button variant="ghost" onClick={() => location.assign(signInHere())}>{t("web-pages.admin.switchAccount")}</Button>
    </div>
  );
}

export async function show(root: HTMLElement): Promise<void> {
  followAppearance();
  startScrollbars();
  // (the accounts and the words at once: neither waits on the other; either failing is said as the page is drawn)
  const [signedIn] = await Promise.all([loadAccounts().catch(() => [] as const), loadWords(lang()).catch(() => undefined)]);
  // (whose console it is asked before anything is drawn; its pages are read beside it)
  for (const a of signedIn) probe(a.sub).catch(() => undefined);
  // (one account: its socket begun now, so it is open before its lists are read where it can be)
  if (signedIn.length === 1) followEarly(signedIn[0]!.sub);
  // (in place of the splash index.html paints first)
  root.replaceChildren();
  createRoot(root).render(<StrictMode><I18nRoot><AdminApp /></I18nRoot></StrictMode>);
}
