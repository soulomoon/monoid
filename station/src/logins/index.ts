// The station's logins to the command-line tools its agents use: each station logs in itself,
// the login landing in its own user's home and keychain (machine-wide: every chat's agent uses it); a person finishes it
// from their client, in their own browser. One way for every tool (用户定: no service supported one by one): the tool's
// own login command is run (run.ts), and what it asks of a person is read from what it does. Only agents start one (用户
// 定: nobody types a command), and the agent answers its prompts (Y/n, menus) through its `login` tool; a person does only
// the step that needs them, in their own browser. Nothing types a secret into it: a prompt read without echo is refused.
// Here: the logins under way and ended lately (their screens with them), and the record of those done through still.fail
// on this station (command, its chat, who finished it, when, how it ended: <data>/logins/history.json), which is all the
// station page lists.
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Clock } from "effect";
import { startEnv } from "../ops/agent-env.ts";
import { Fibers } from "../ops/fibers.ts";
import { PrivateFile } from "../ops/files.ts";
import { type Lang, stationLang, tr } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { platform } from "../platform/index.ts";
import { commandWords, devicePage, domainOf, programOf, webPage } from "../ops/command-output.ts";
import { codedRefusal } from "../api/request.ts";
import { type Answered, type Callback, Refused, relay } from "./relay.ts";
import type { LoginPages } from "./pages.ts";
import { type Key, KEYS, LoginRun, type Screen } from "./run.ts";
import { type InWorkspace, sees } from "../store/rows.ts";
import { hold as holdUpdates } from "../updates/holds.ts";

export { Refused };

/// An ended login (and its screen) is kept in memory this long; its record stays in the history.
const KEPT_MS = 10 * 60_000;
/// How many ended logins are kept in memory at most.
const KEPT_MOST = 20;
/// How many past logins the history keeps.
const HISTORY_MOST = 50;

export type Person = { email: string; name: string };
/// Who started a login: an agent (its session `chat`, its chat's title, in its chat's workspace; `by` its chat's starter).
/// One on another station of the workspace (its `login` tool's `station`): `peer`, that station and the agent's session
/// there, told as this station's own agents are (logins/module.ts).
export type Starter = { by: Person; workspace: string | null; chat?: string | null; chatTitle?: string | null; peer?: { station: string; session: string } };

export type Login = {
  id: string;
  /// What it is shown by: its command's program (gh, gcloud; devin for `env HOME=… /x/bin/devin auth login`).
  name: string;
  command: string[];
  state: string;
  step?: string;
  url?: string;
  domain?: string;
  /// Loopback: where the browser comes back to (`state` the page's: a client relays only that callback).
  callback?: { host: string; port: number; path: string; state: string | null; post: boolean };
  code?: string;
  codeUrl?: string;
  waiting: boolean;
  /// It waits for what its page gives (a code to paste back), as its agent says (`paste`): entered by the person from
  /// their card (`answer`).
  paste?: boolean;
  by: Person;
  workspace?: string;
  chat?: string;
  /// Its chat's title when it began.
  chatTitle?: string;
  /// Who finished it: the person whose browser came back through their client, or who cancelled it.
  doneBy?: Person;
  startedAt: number;
  expiresAt: number;
  endedAt?: number;
  error?: string;
  /// Failed for want of time.
  timedOut?: boolean;
  /// Its browser step can be done in the station's browser now (pages.ts): `POST …/browser` opens its page there.
  browser?: boolean;
  /// The screen of the tab its page is open in, in the station's browser, while it is.
  screen?: string;
  /// The login started again from it (from its card, once it failed or ran out of time): what its card follows.
  again?: string;
  /// The login it was started again from.
  from?: string;
  /// A person whose device cannot take its loopback callback (a web page) can switch to the same tool's login whose page
  /// gives a code to paste back, which its agent gave as it started it (`byCode`): `POST …/code` (`toCode`).
  byCode?: boolean;
};

/// A login started again by a person from its card: the one it was, the new one, whom it is for, who started it again;
/// `byCode` when it was a loopback login switched to its code-pasting one (`toCode`) rather than one that failed.
export type Again = { from: Login; login: Login; starter: Starter; by: Person; byCode?: boolean };

/// `letGo`: what keeps the station from updating itself while the login is under way (updates/holds.ts), let go as it
/// ends: its command and the person's step in the browser do not go on in the next station process.
/// `byCode`: the same tool's login whose page gives a code to paste back, for a person who cannot take this one's loopback
/// callback (its agent's); `pasteOnOpen`: one started for that (`toCode`), its card's field given once its page shows.
type Entry = {
  run: LoginRun;
  starter: Starter;
  doneBy?: Person;
  again?: string;
  from?: string;
  screens: Set<(screen: Screen) => void>;
  letGo: () => void;
  byCode?: string[];
  pasteOnOpen?: boolean;
};

export type LoginsOptions = {
  data: string;
  /// The environment logins run in (the station's: the same home and keychain its agents use).
  env?: () => Record<string, string>;
  clock?: Clock.Clock;
  lang?: () => Lang;
  /// Where its page opens in the station's browser (none: it does not).
  pages?: LoginPages;
};

/// A login's tab in the station's browser (pages.ts) is known by this.
const pageKey = (id: string) => `machine:${id}`;

/// The page a login's browser step opens in the station's browser: the one its command opened (a loopback one comes
/// back to it here), a device code's own page, or the page to open; null when its step needs no browser now.
function stationPage(r: LoginRun): string | null {
  if (!r.active || r.state === "verifying") return null;
  const url = r.step === "device" ? (r.codeUrl ?? r.url) : r.step === "loopback" || r.step === "open" ? r.url : null;
  return webPage(url) ? url : null;
}

/// What a Slack login card shows of a login (sessions/hub.ts `logins.page`): the page a person opens and, for a device
/// code, the code they enter there; `paste` when that page gives a code to enter back on the card. Null when its step
/// cannot be taken from Slack (a loopback one, nothing to open yet, a page on the station's own loopback) or it ended.
export type CardPage = { url: string; domain: string; code?: string; paste: boolean };
export function slackPage(login: Login): CardPage | null {
  if (login.endedAt !== undefined || login.state === "verifying") return null;
  const url = login.step === "device" ? (login.codeUrl ?? login.url) : login.step === "open" && login.paste === true ? login.url : null;
  if (!devicePage(url)) return null;
  const domain = domainOf(url) ?? url;
  if (login.step === "open") return { url, domain, paste: true };
  return login.code ? { url, domain, code: login.code, paste: false } : null;
}

export class Logins {
  readonly #data: string;
  readonly #env: () => Record<string, string>;
  readonly #fibers: Fibers;
  readonly #lang: () => Lang;
  readonly #pages: LoginPages | null;
  readonly #entries = new Map<string, Entry>();
  readonly #listeners = new Set<(change: { login: string }) => void>();
  readonly #ended = new Set<(login: Login, starter: Starter) => void>();
  readonly #agains = new Set<(again: Again) => void>();
  /// The logins whose end was told (once each).
  readonly #endedOnce = new Set<string>();
  /// The logins their agent's call waits on now (how many calls), told what they ask by that call's answer.
  readonly #heard = new Map<string, number>();
  #next = 0;
  /// The record of logins done here, newest first: read once as it starts, written through (`history.json`).
  #history: Login[] = [];
  readonly #historyFile: PrivateFile;
  /// Recorded before the file was read: written once it is, with what it kept.
  #loaded = false;
  readonly #ready: Promise<void>;

  constructor(o: LoginsOptions) {
    this.#data = o.data;
    this.#historyFile = new PrivateFile(join(o.data, "logins", "history.json"));
    this.#ready = this.#load();
    this.#env = o.env ?? (() => startEnv(SCRUBBED));
    this.#fibers = new Fibers("logins", o.clock);
    this.#lang = o.lang ?? stationLang;
    this.#pages = o.pages ?? null;
    // Its tab came or went (a person closed it): told again.
    this.#pages?.changes((key) => {
      const id = key.startsWith("machine:") ? key.slice("machine:".length) : null;
      if (id !== null && this.#entries.has(id)) this.#tell({ login: id });
    });
  }

  // ── what is told ──

  /// Hears each login that changed (its id).
  changes(listener: (change: { login: string }) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /// Hears each login that ends (done, failed, cancelled), with who started it.
  onEnded(listener: (login: Login, starter: Starter) => void): () => void {
    this.#ended.add(listener);
    return () => this.#ended.delete(listener);
  }

  /// Hears each login a person started again from its card (`again`).
  onAgain(listener: (again: Again) => void): () => void {
    this.#agains.add(listener);
    return () => this.#agains.delete(listener);
  }

  #tell(change: { login: string }) {
    for (const l of this.#listeners) {
      try {
        l(change);
      } catch (e) {
        log.warn("logins", "a listener failed", { error: (e as Error).message });
      }
    }
  }

  // ── the history ──

  /// Once the history kept before is read (the station waits for it before it serves: module.ts).
  ready(): Promise<void> {
    return this.#ready;
  }

  /// Once what was recorded is written down (or failed).
  async written(): Promise<void> {
    await this.#ready;
    await this.#historyFile.written();
  }

  async #load(): Promise<void> {
    let kept: Login[] = [];
    try {
      const v = JSON.parse(await readFile(this.#historyFile.path, "utf8"));
      if (Array.isArray(v)) kept = v.filter((l) => l && typeof l.id === "string");
    } catch {}
    const recorded = new Set(this.#history.map((l) => l.id));
    this.#history = [...this.#history, ...kept.filter((l) => !recorded.has(l.id))].slice(0, HISTORY_MOST);
    this.#loaded = true;
    if (recorded.size > 0) this.#writeHistory();
  }

  /// The logins done through still.fail on this station, newest first: how each ended, no page, code or output. Each
  /// named by its command, as one under way is (one kept before names were the program's was named env).
  history(): Login[] {
    return this.#history.map((l: Login) => (Array.isArray(l.command) ? { ...l, name: programOf(l.command) } : l));
  }

  #record(login: Login) {
    const kept: Login = {
      id: login.id, name: login.name, command: login.command, state: login.state, waiting: false, by: login.by,
      ...(login.workspace ? { workspace: login.workspace } : {}), ...(login.chat ? { chat: login.chat } : {}),
      ...(login.chatTitle ? { chatTitle: login.chatTitle } : {}), ...(login.doneBy ? { doneBy: login.doneBy } : {}),
      startedAt: login.startedAt, expiresAt: login.expiresAt, ...(login.endedAt !== undefined ? { endedAt: login.endedAt } : {}),
      ...(login.timedOut ? { timedOut: true } : {}),
      ...(login.again ? { again: login.again } : {}), ...(login.from ? { from: login.from } : {}),
    };
    this.#history = [kept, ...this.#history.filter((l) => l.id !== login.id)].slice(0, HISTORY_MOST);
    if (this.#loaded) this.#writeHistory();
  }

  #writeHistory() {
    this.#historyFile.write(`${JSON.stringify(this.#history, null, 2)}\n`).catch((e) => log.warn("logins", "a login was not recorded", { error: (e as Error).message }));
  }

  // ── logins ──

  /// Those under way, then those ended: kept in memory as they are (with their pages and outcome), then the history's.
  logins(): Login[] {
    this.#sweep();
    const all = [...this.#entries.values()];
    const live = [...all.filter((e) => e.run.active), ...all.filter((e) => !e.run.active).reverse()].map((e) => this.#shown(e));
    return [...live, ...this.history().filter((h) => !this.#entries.has(h.id))];
  }

  /// Who started a login under way or ended lately (null: none such, or put away).
  starterOf(id: string): Starter | null {
    return this.#entries.get(id)?.starter ?? null;
  }

  get(id: string): Login | null {
    this.#sweep();
    const e = this.#entries.get(id);
    return e ? this.#shown(e) : (this.history().find((h) => h.id === id) ?? null);
  }

  /// A login started: a command (words, or a line split as a shell would). One under way for the same command is given
  /// rather than another. Throws Refused when it cannot be.
  async start(command: string | string[], starter: Starter, o: { byCode?: string | string[]; pasteOnOpen?: boolean } = {}): Promise<Login> {
    const lang = this.#lang();
    const wordsOf = (c: string | string[]) => {
      const words = Array.isArray(c) ? c : commandWords(c);
      if (words === null || words.length === 0 || words.some((w) => typeof w !== "string" || w === "") || words.join(" ").length > 2000) throw new Refused(400, tr(lang, "station.machineLogin.badCommand"));
      return words;
    };
    const words = wordsOf(command);
    const byCode = o.byCode === undefined ? undefined : wordsOf(o.byCode);
    const running = [...this.#entries.values()].find((e) => e.run.active && e.run.command.join("\0") === words.join("\0"));
    if (running) return this.#shown(running);
    const id = `${this.#fibers.now().toString(36)}${(++this.#next).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const dir = join(this.#data, "run", "logins");
    const [shims] = await Promise.all([this.#shims(), mkdir(dir, { recursive: true })]);
    // (one started meanwhile for the same command is given rather than another)
    const meanwhile = [...this.#entries.values()].find((e) => e.run.active && e.run.command.join("\0") === words.join("\0"));
    if (meanwhile) return this.#shown(meanwhile);
    const entry: Entry = {
      starter,
      screens: new Set(),
      run: undefined as unknown as LoginRun,
      letGo: holdUpdates(),
      ...(byCode ? { byCode } : {}),
      ...(o.pasteOnOpen ? { pasteOnOpen: true } : {}),
    };
    entry.run = new LoginRun({
      id,
      command: words,
      env: this.#env(),
      cwd: platform.home(this.#env()) ?? this.#data,
      shims,
      opened: join(dir, `${id}.opened`),
      fibers: this.#fibers,
      lang,
      changed: () => {
        // (one switched to from a loopback login: its card's field once its page shows, as its agent would give it)
        if (entry.pasteOnOpen && entry.run.active && !entry.run.paste && entry.run.step === "open" && entry.run.url) entry.run.askPaste(true);
        if (!entry.run.active) this.#endedNow(entry);
        this.#tell({ login: id });
      },
      drawn: () => {
        const screen = entry.run.screen();
        for (const s of entry.screens) s(screen);
      },
    });
    this.#entries.set(id, entry);
    try {
      await entry.run.start();
    } catch (e) {
      // (not started: nothing of it to wait for)
      entry.letGo();
      throw e;
    }
    return this.#shown(entry);
  }

  #endedNow(entry: Entry) {
    const id = entry.run.id;
    if (this.#endedOnce.has(id)) return;
    this.#endedOnce.add(id);
    entry.letGo();
    this.#pages?.close(pageKey(id));
    const shown = this.#shown(entry);
    try {
      this.#record(shown);
    } catch (e) {
      log.warn("logins", "a login was not recorded", { error: (e as Error).message });
    }
    for (const l of this.#ended) {
      try {
        l(shown, entry.starter);
      } catch (e) {
        log.warn("logins", "a listener failed", { error: (e as Error).message });
      }
    }
    // Let go of a while after (its screen with it): its record stays.
    this.#fibers.after(KEPT_MS, () => {
      const e = this.#entries.get(id);
      if (e && !e.run.active) {
        e.run.close();
        this.#entries.delete(id);
        this.#endedOnce.delete(id);
      }
    });
  }

  /// Ended logins past what is kept: the oldest go.
  #sweep() {
    const ended = [...this.#entries.values()].filter((e) => !e.run.active);
    for (const e of ended.slice(0, Math.max(0, ended.length - KEPT_MOST))) {
      e.run.close();
      this.#entries.delete(e.run.id);
    }
  }

  #entry(id: string): Entry {
    const e = this.#entries.get(id);
    if (!e) throw new Refused(404, tr(this.#lang(), "station.machineLogin.unknown"));
    return e;
  }

  /// Cancelled: by a person (`by`, from their client), or by its agent.
  cancel(id: string, by?: Person): Login {
    const e = this.#entry(id);
    if (e.run.active && by) e.doneBy = by;
    e.run.cancel();
    return this.#shown(e);
  }

  /// Started again by the person `by` from its card, once it ended without logging in (failed, out of time among
  /// them): the same command for the same chat, its agent told (onAgain) to answer what it asks, its card following the
  /// new one (`again`). Started again already: that one; one under way for the same command: that one (start).
  async again(id: string, by: Person): Promise<Login> {
    const lang = this.#lang();
    const entry = this.#entries.get(id);
    const was = entry ? this.#shown(entry) : this.history().find((h) => h.id === id);
    if (!was) throw new Refused(404, tr(lang, "station.machineLogin.unknown"));
    if (was.endedAt === undefined || was.state !== "failed") throw new Refused(409, tr(lang, "station.machineLogin.notAgain"));
    if (was.again) {
      const then = this.get(was.again);
      if (then) return then;
    }
    // (whom it was for as it began: what its record kept of them once it was let go from memory)
    const starter: Starter = entry?.starter ?? { by: was.by, workspace: was.workspace ?? null, chat: was.chat ?? null, chatTitle: was.chatTitle ?? null };
    const started = await this.start(was.command, starter);
    if (entry) entry.again = started.id;
    this.#history = this.#history.map((h) => (h.id === id ? { ...h, again: started.id } : h));
    if (this.#loaded) this.#writeHistory();
    const next = this.#entries.get(started.id);
    if (next && next.from === undefined) next.from = id;
    this.#tell({ login: id });
    this.#tell({ login: started.id });
    const again: Again = { from: this.get(id) ?? was, login: next ? this.#shown(next) : started, starter, by };
    for (const l of this.#agains) {
      try {
        l(again);
      } catch (e) {
        log.warn("logins", "a listener failed", { error: (e as Error).message });
      }
    }
    return again.login;
  }

  /// Switched by the person `by` from its card to the same tool's login whose page gives a code to paste back (its
  /// `byCode`), their device unable to take this one's loopback callback (a web page): that one started for the same
  /// chat, its card's field given once its page shows, its agent told (onAgain), the card following it (`again`); this
  /// one cancelled. Switched already: that one.
  async toCode(id: string, by: Person): Promise<Login> {
    const lang = this.#lang();
    const e = this.#entry(id);
    if (e.again) {
      const then = this.get(e.again);
      if (then) return then;
    }
    if (!e.run.active) throw new Refused(409, tr(lang, "station.machineLogin.ended"));
    if (!e.byCode || e.run.state === "verifying") throw codedRefusal(409, "this login has no code-pasting login to switch to", "station.refused.login.noCodeLogin");
    const started = await this.start(e.byCode, e.starter, { pasteOnOpen: true });
    e.again = started.id;
    const next = this.#entries.get(started.id);
    if (next && next.from === undefined) next.from = id;
    e.doneBy = by;
    e.run.cancel();
    this.#tell({ login: id });
    this.#tell({ login: started.id });
    const again: Again = { from: this.get(id)!, login: next ? this.#shown(next) : started, starter: e.starter, by, byCode: true };
    for (const l of this.#agains) {
      try {
        l(again);
      } catch (err) {
        log.warn("logins", "a listener failed", { error: (err as Error).message });
      }
    }
    return again.login;
  }

  /// When a login under way runs out of time (null: none such, or it ended).
  deadline(id: string): number | null {
    const e = this.#entries.get(id);
    return e && e.run.active ? e.run.expiresAt : null;
  }

  /// Typed into its terminal by its agent (its `login` tool): `{text}`, or `{key}`. Never into a prompt that reads
  /// without echo: a secret is nobody's to type here.
  input(id: string, given: { text?: unknown; key?: unknown }): void {
    const e = this.#entry(id);
    if (!e.run.active) throw new Refused(409, tr(this.#lang(), "station.machineLogin.ended"));
    if (e.run.secret) throw new Refused(409, "this command asks for a secret (a password or token, read without echo): nothing is typed into it here. Use the tool's browser or device-code login instead (gh auth login --web, az login --use-device-code…), or tell the person this tool cannot be logged in this way");
    if (typeof given.key === "string") {
      if (!(given.key in KEYS)) throw new Refused(400, `key: one of ${Object.keys(KEYS).join(", ")}`);
      e.run.input({ key: given.key as Key });
    } else if (typeof given.text === "string") {
      if (given.text.length > 10_000) throw new Refused(413, "too much text");
      e.run.input({ text: given.text });
    } else throw new Refused(400, "text or key");
  }

  /// What its page gave (a code), entered by the person `by` from their card, and Enter: only while it waits for one.
  answer(id: string, text: unknown, by?: Person): Login {
    const e = this.#entry(id);
    if (!e.run.active) throw new Refused(409, tr(this.#lang(), "station.machineLogin.ended"));
    if (!e.run.paste) throw codedRefusal(409, "this login does not wait for a code from its page", "station.refused.login.noCodeWait");
    if (e.run.state === "verifying") throw codedRefusal(409, "its code was entered: it is being checked", "station.refused.login.codeChecking");
    if (typeof text !== "string" || text.trim() === "") throw new Refused(400, "text");
    if (text.length > 10_000 || /[\r\n]/.test(text.trim())) throw codedRefusal(400, "one line of text", "station.refused.login.oneLine");
    e.run.input({ text: text.trim() });
    e.run.input({ key: "Enter" });
    e.run.answeredNow();
    if (by) e.doneBy = by;
    return this.#shown(e);
  }

  /// Its agent says it waits for what its page gives (a code to paste back), entered by the person on their card; or
  /// that it no longer does. Only once it has given a page to open, and never at a prompt that reads a secret.
  paste(id: string, on: boolean): Login {
    const e = this.#entry(id);
    if (!e.run.active) throw new Refused(409, tr(this.#lang(), "station.machineLogin.ended"));
    if (!e.run.askPaste(on)) {
      throw new Refused(409, e.run.secret
        ? "it waits on a prompt read without echo (a password or token): nobody enters a secret here"
        : "paste: only once it has given a page to open (https, one a person's device opens), with no device code or loopback (step open): the person opens it and enters what it gives");
    }
    return this.#shown(e);
  }

  /// Waits until the command has gone quiet (what it waits on is known), it ended, or `ms` passed.
  async settle(id: string, ms: number): Promise<Login | null> {
    const e = this.#entries.get(id);
    if (e) {
      this.#heard.set(id, (this.#heard.get(id) ?? 0) + 1);
      try {
        await Promise.race([e.run.nextQuiet(), this.#fibers.sleep(ms)]);
      } finally {
        const n = (this.#heard.get(id) ?? 1) - 1;
        if (n > 0) this.#heard.set(id, n);
        else this.#heard.delete(id);
      }
    }
    return this.get(id);
  }

  /// Whether its agent's call waits on it now (settle): what it asks is told in that call's answer, not a notice.
  heard(id: string): boolean {
    return this.#heard.has(id);
  }

  /// Its page opened in the station's browser for the person `by` (who goes on to finish it there): the screen of its
  /// tab, the one open already if there is one.
  async openPage(id: string, by?: Person, viewer?: InWorkspace): Promise<string> {
    const e = this.#entry(id);
    if (viewer !== undefined && !sees(viewer, e.starter.workspace)) throw new Refused(404, "no such login");
    const lang = this.#lang();
    if (!e.run.active) throw new Refused(409, tr(lang, "station.machineLogin.ended"));
    if (this.#pages === null || !this.#pages.can()) throw new Refused(501, tr(lang, "station.loginPage.noBrowser"));
    const url = stationPage(e.run);
    const open = this.#pages.screenOf(pageKey(id));
    if (url === null && open === null) throw new Refused(409, tr(lang, "station.loginPage.nothing"));
    let screen: string;
    try {
      screen = await this.#pages.open(pageKey(id), url ?? "about:blank", { workspace: e.starter.workspace });
    } catch (error) {
      throw new Refused(502, tr(lang, "station.loginPage.failed", { error: (error as Error).message }));
    }
    // Ended meanwhile: its tab goes too.
    if (!e.run.active) {
      this.#pages.close(pageKey(id));
      throw new Refused(409, tr(lang, "station.machineLogin.ended"));
    }
    if (by) e.doneBy = by;
    return screen;
  }

  /// Its screen as its agent reads it.
  screen(id: string): Screen | null {
    return this.#entries.get(id)?.run.screen() ?? null;
  }

  /// Whether it has asked a person for a browser step at some point.
  hadBrowserStep(id: string): boolean {
    return this.#entries.get(id)?.run.hadBrowserStep ?? false;
  }

  /// The browser's callback, from the client of the person `by`, relayed to the command.
  async callback(id: string, callback: Callback, by?: Person): Promise<Answered> {
    const e = this.#entry(id);
    const answered = await relay(e.run, callback);
    if (by) e.doneBy = by;
    return answered;
  }

  /// Its terminal: now, and each time it changes, until the returned function is called.
  follow(id: string, send: (screen: Screen) => void): () => void {
    const e = this.#entries.get(id);
    if (!e) return () => {};
    e.screens.add(send);
    send(e.run.screen());
    return () => e.screens.delete(send);
  }

  /// A login as clients have it (Logins.limited: as a read-only member may see it).
  #shown(e: Entry): Login {
    const r = e.run;
    const login: Login = {
      id: r.id,
      name: programOf(r.command),
      command: r.command,
      state: r.state,
      ...(r.step ? { step: r.step } : {}),
      waiting: r.waiting,
      ...(r.paste ? { paste: true } : {}),
      by: e.starter.by,
      ...(e.starter.workspace ? { workspace: e.starter.workspace } : {}),
      ...(e.starter.chat ? { chat: e.starter.chat } : {}),
      ...(e.starter.chatTitle ? { chatTitle: e.starter.chatTitle } : {}),
      ...(e.doneBy ? { doneBy: e.doneBy } : {}),
      startedAt: r.startedAt,
      expiresAt: r.expiresAt,
      ...(r.endedAt !== null ? { endedAt: r.endedAt } : {}),
      ...(r.timedOut ? { timedOut: true } : {}),
      ...(e.again ? { again: e.again } : {}),
      ...(e.from ? { from: e.from } : {}),
      ...(e.byCode && r.active && r.step === "loopback" && r.state !== "verifying" && !e.again ? { byCode: true } : {}),
    };
    if (r.url) {
      const domain = domainOf(r.url);
      if (domain) login.domain = domain;
      login.url = r.url;
    }
    if (r.loopback) login.callback = { ...r.loopback };
    if (r.code) login.code = r.code;
    if (r.codeUrl) login.codeUrl = r.codeUrl;
    if (r.error) login.error = r.error;
    if (this.#pages !== null && r.active) {
      const screen = this.#pages.screenOf(pageKey(r.id));
      if (screen !== null) login.screen = screen;
      if ((screen !== null || stationPage(r) !== null) && this.#pages.can()) login.browser = true;
    }
    return login;
  }

  /// A login as a read-only member may see it.
  static limited(login: Login): Login {
    const { url: _u, callback: _c, code: _k, codeUrl: _q, error: _e, browser: _b, screen: _s, ...rest } = login;
    return rest;
  }

  /// The stand-ins for the browser (`browser` for BROWSER; `open`, `xdg-open` and `osascript` first on the command's
  /// PATH): each writes the pages it is given to the file the login names, and does nothing else.
  async #shims(): Promise<string> {
    const dir = join(this.#data, "run", "login-shims");
    await mkdir(dir, { recursive: true });
    const pages = `#!/bin/sh\n# A browser for a login command run by still.fail (station/src/logins): the page goes to the station.\n[ -n "$STILLFAIL_LOGIN_OPENED" ] || exit 0\nfor a in "$@"; do printf '%s\\n' "$a" >> "$STILLFAIL_LOGIN_OPENED"; done\nexit 0\n`;
    // Python's opener before 3.14 says `open location "…"` on osascript's stdin.
    const osascript = `#!/bin/sh\n# osascript for a login command run by still.fail (station/src/logins): the page goes to the station.\n[ -n "$STILLFAIL_LOGIN_OPENED" ] || exit 0\nprintf '%s\\n' "$*" >> "$STILLFAIL_LOGIN_OPENED"\n[ -t 0 ] || cat >> "$STILLFAIL_LOGIN_OPENED"\nexit 0\n`;
    // (each left alone where it is as it is to be: makeCommandSoon)
    await Promise.all(([["browser", pages], ["open", pages], ["xdg-open", pages], ["osascript", osascript]] as const).map(([name, text]) => platform.makeCommandSoon(join(dir, name), text)));
    return dir;
  }

  /// Every login ended (the station stopping: they end with it).
  async close(): Promise<void> {
    for (const e of this.#entries.values()) {
      e.letGo();
      e.run.close();
    }
    this.#entries.clear();
    await this.#fibers.close();
    await this.written();
  }
}

/// What the login commands do not take from the station's environment: what would point a runtime elsewhere, and the
/// station's own.
const SCRUBBED = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "STILLFAIL_MESH_NATIVE", "STILLFAIL_RUNNER", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"];
