// Signing a subscription profile in from the pages. The runtime's own login command runs here,
// on the station's machine, so the credentials land in the profile's home; the page only relays what the person has to
// do in their browser:
// - Claude: `claude auth login` prints an authorize link; after approving, the browser shows a code, which the person
//   pastes back and the station types in.
// - Codex: `codex login --device-auth` prints a link and a one-time code; the person enters the code on that page and
//   the command finishes by itself.
// - Grok Build: `grok login --device-auth` the same, its link at accounts.x.ai with the code in it; its home is the
//   profile's grok/ (agents/grok.ts).
// - Devin: `devin auth login --force-manual-token-flow` prints a link at app.devin.ai; after signing in, the page shows a
//   code the person pastes back, as Claude's. It reads the code only from a terminal: it runs in one (platform.terminalSoon).
//   Its sign-in lands in the profile's devin/data/ (XDG_DATA_HOME, agents/devin.ts).
// - Antigravity CLI: no login command; `agy` itself, in a terminal of its own as Devin's, with an empty directory of its
//   own as its HOME (<data>/run/agy-login/<profile>-<run>, removed as it ends) and told to keep its sign-in in a file
//   there (`AGY_FILE_TOKENS`: none of the keychain's), asks how to sign in (the station answers its first choice, Google
//   OAuth; for a company's Google account, `enterprise`, its second, a Google Cloud project, then Continue with Google
//   Cloud), prints a link at accounts.google.com and reads back the code the page shows, which the person pastes, as
//   Claude's. Not in the profile's agy/: finding a sign-in there (signing in again) it asks nothing and goes straight into
//   its interface (1.5.9), and a sign-in given up or failed would have overwritten the one there. Told it is a remote
//   session's, it first asks the terminal what it is (`ESC [ c`), which the station answers as a terminal would. It goes
//   on into its interface once signed in: the sign-in is done when its file is written whole (agents/agy.ts
//   agyTokenReady), then copied into the profile's agy/, and the command and those between stopped. A company's
//   account writes the file first with only its token, then fetches its licences: the first is chosen; with none, it
//   asks how to pay (Pay As You Go chosen) and for a Google Cloud project, which the person gives (`needs_project`,
//   taken as a code is).
// - Kiro: `kiro-cli login --use-device-flow`, in a terminal of its own as Devin's: only there does it ask how to sign
//   in (Builder ID, Google, GitHub, Your Organization, in that order; with no terminal it asks nothing and signs in to
//   AWS Builder ID, and its `--social` is not followed with a device code). The station answers with the way asked for
//   (`kiro`: arrows down to it, then Enter), reads back which it took (`Select login method · Use with …`) and ends
//   the sign-in where that is another: the same email signed in another way is another account. It then prints a link
//   (app.kiro.dev with `login_provider=` for Google and GitHub, view.awsapps.com for Builder ID) and a one-time code,
//   and finishes by itself, as Codex's; a link of another way than asked for is never shown. GitHub's was not tried:
//   taken to be Google's with its own name. Signed in already, it only says so and ends: its sign-in
//   (<home>/kiro/data/kiro-cli/data.sqlite3) is set aside before it starts, put back unless the sign-in is done, and
//   removed once it is (never `kiro-cli logout`, which could end the account's sign-in elsewhere). One left set aside by
//   a station that ended mid-sign-in is put back on start, check and session open whenever no sign-in is under way.
// - The Google AI Ultra plan (a profile whose `plan` is it): its harness's own sign-in, as its entry in ultra.ts says
//   (Pi's: `pi auth login google-ai-ultra`, in a terminal of its own as Devin's, its question reading only from one,
//   its directory the profile's pi/). It prints a link at accounts.google.com coming back to its own loopback port:
//   opened in the station's browser, the harness takes it there and ends by itself, as Claude's; in the person's own,
//   they paste the address it came back to (the final URL), typed in as Devin's code is. One too old to know the plan
//   says so its own way (`tooOld`).
// - OpenCode Go (`startConsole`): no command; the station asks the OpenCode Console for a code itself (console.ts) and
//   keeps asking until it is approved, then leaves the tokens in the profile's home. The page shows it as Codex's.
// - Kimi Code (`startKimi`): the same with Kimi's device grant (kimi.ts).
// - Cursor (`startCursor`): no command either; the station makes the login's page itself (accounts/cursor.ts), with no
//   code to enter: the person confirms it there, the station mints the profile's key and keeps it in its home.
// A stand-in `open` on PATH keeps the commands from opening a browser on the server; it writes down the page a command
// would have opened, which the station's own browser opens when a person asks (logins/pages.ts: Claude's comes back
// to the command's loopback port, with no code to paste). Who follows hears each change of a job (`changes`): pushed,
// not asked again.
import type { Clock } from "effect";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileCredentialsSoon } from "../agents/no-keychain.ts";
import { CONSOLE, type ConsoleLogin, type Device, type DeviceAnswer, deviceToken, startDevice, type Token, whoIs, writeConsole } from "./console.ts";
import { KIMI_AUTH, kimiDeviceToken, newDeviceId, readKimi, startKimiDevice, writeKimi } from "./kimi.ts";
import { CURSOR, type CursorUrls, cursorHandshake, mintCursorKey, pollCursor, writeCursor } from "./cursor.ts";
import { copilotDeviceToken, startCopilotDevice, writeCopilotToken } from "./copilot.ts";
import { cleanEnv } from "../agents/runtime.ts";
import { devinData } from "../agents/devin.ts";
import { ULTRA, type UltraHarness, ultraEnv, ultraOf } from "./ultra.ts";
import { runtimeLabel } from "../agents/runtime.ts";
import { type KiroMethod, kiroData, kiroHome, kiroMacAuthHome, prepareKiroMacAuthHome } from "../agents/kiro.ts";
import { AGY_LOGIN_ENV, AGY_NO_UPDATES, agyToken, agyTokenIn, agyTokenReady, noteAgyEmail } from "../agents/agy.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { Refused } from "../api/request.ts";
import type { Runtime } from "../agents/profiles.ts";
import { type Lang, stationLang, tr } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { withShellCommand } from "../ops/shell-path.ts";
import { Fibers, wall } from "../ops/fibers.ts";
import { platform } from "../platform/index.ts";
import { started } from "../platform/processes.ts";
import { callbackError, loopbackOf, poolCallbackPort, tailLines, urlsIn, webPage } from "../ops/command-output.ts";
import type { PoolBrowserEnd } from "../browser/pool-browser-wire.ts";
import type { PoolBrowser } from "../browser/pool-browser.ts";
import type { LoginPages } from "../logins/pages.ts";

export type LoginState = "starting" | "needs_code" | "needs_project" | "needs_approval" | "verifying" | "done" | "failed" | "cancelled";

export type LoginJob = {
  profile: string;
  runtime?: Runtime;
  /// Service id when signing in a non-agent service profile.
  service?: string;
  /// Signing in to OpenCode (an OpenCode Go profile) or Kimi (a Kimi Code profile) rather than the runtime's
  /// subscription (absent: the runtime's).
  provider?: "opencode" | "kimi" | "copilot";
  state: LoginState;
  url: string | null;
  userCode: string | null;
  error: string | null;
  startedAt: number;
  expiresAt: number;
  /// Its page can be opened in the station's browser now (`openPage`).
  browser?: boolean;
  /// The screen of the tab its page is open in, in the station's browser, while it is.
  screen?: string;
  /// Which start of a sign-in it is, one number a start for the whole manager: a sign-in started again over it is
  /// another (share/pool-login.ts follows its own run by it).
  run?: number;
  /// Started by the pool's console (share/pool-login.ts): never shown to, cancelled or given a code by a member.
  pool?: true;
};

/// A sign-in's tab in the station's browser (logins/pages.ts) is known by this.
const pageKey = (profile: string) => `profile:${profile}`;

const TIMEOUT_MS = 15 * 60_000;
/// How long Claude's, Devin's and Pi's commands are given to take a pasted code and end: past it the sign-in fails, saying to
/// start again, rather than showing 正在完成登录 till the sign-in's own 15 minutes run out.
export const VERIFY_WAIT_MS = 90_000;
/// What `claude auth login` says of a pasted code it would not take (2.1.321: no `#`, or nothing on one side of it); it
/// then waits for Enter and another code, never ending by itself.
const CLAUDE_CODE_REFUSED = "make sure the full code was copied";
/// Variables that would make the login command talk to something other than the subscription.
const SCRUBBED = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_HOME", "OPENAI_API_KEY", "GROK_HOME", "GROK_AUTH", "GROK_AUTH_PATH", "XAI_API_KEY", "WINDSURF_API_KEY", "XDG_DATA_HOME", "GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_ADC_AUTH", "AGY_ACCOUNT", "ANTIGRAVITY_GEMINI_DIR", "KIRO_HOME", "KIRO_DATA_DIR", "KIRO_API_KEY", "KIRO_MODEL"];
/// The terminal Devin's login runs in: wide, so that its link is printed on one line.
const DEVIN_COLS = 1000;
const DEVIN_ROWS = 40;

/// The login commands, by runtime (a Google AI Ultra plan harness's by its runtime too: ultra.ts).
export type LoginCommands = { claude: string; codex: string; grok?: string; devin?: string; agy?: string; kiro?: string } & Partial<Record<keyof typeof ULTRA, string>>;
/// How often the Antigravity CLI's sign-in file is looked for once its code went in, and for how long.
const AGY_POLL_MS = 500;
const AGY_WAIT_MS = 90_000;
/// Between the arrow down and Enter in its menus (and between the keys of Kiro's).
const AGY_KEY_GAP_MS = 50;
/// What `kiro-cli login` asks first in a terminal, and how it then says which way it took (2.25.0, 3.7.1).
const KIRO_ASKS = "Select login method";
/// What it says, ending at once, where its data already holds a sign-in.
const KIRO_SIGNED_IN = "Already logged in";
/// How far down its menu each way is, and what its link says of each.
const KIRO_DOWN: Record<KiroMethod, number> = { "builder-id": 0, google: 1, github: 2 };
const KIRO_NAMES: Record<KiroMethod, string> = { "builder-id": "AWS Builder ID", google: "Google", github: "GitHub" };
/// Its sign-in, in its data (`<XDG_DATA_HOME>/kiro-cli`): the database and what SQLite keeps beside it.
const KIRO_SIGN_IN = ["data.sqlite3", "data.sqlite3-wal", "data.sqlite3-shm"];
/// How long its command is given to end once told to, before it is ended outright.
const KIRO_END_MS = 5_000;
/// The name each is set aside under while it signs in again.
const kiroAside = (name: string) => `${name}.before-sign-in`;
/// Normalized Kiro sign-in data directory for a profile home (shared key for `kiroFiles` and `kiroSigningIn`).
const kiroDataDir = (home: string) => resolve(kiroData(home), "kiro-cli");
/// What the Antigravity CLI says when a company's sign-in fails after its code or project went in (1.5.9).
/// (Its own errors say `[Auth Error]`.)
const AGY_FAILURES = ["[Auth Error]", "Couldn't sign in", "Failed to select license", "Failed to save GCP settings", "Permission denied"];
/// What it says where a Google Cloud account may not list its licences: no failure, it goes on to ask how to pay.
const AGY_NO_LICENCES = "Could not fetch licenses";
/// What it says where it could not give the account a licence of the project it was given (1.5.14), its only way on
/// back (Esc) to the project, then to how to pay.
const AGY_NO_LICENCE_THERE = "No license available for this project and location";
/// What it asks once its code went in: its licence, how to pay, a project's region, (none to be had there), its project.
const AGY_ASKS = ["Can't find your subscription?", "Pay only for the tokens you use", "Choose region:", AGY_NO_LICENCE_THERE, "Provide Google Cloud project"];
/// Its screens once its code went in: seen, the code was taken (a wait that runs out after is not the code's).
const AGY_PAST_CODE = ["Select billing model", "Pay only for the tokens you use", "Fetching licenses", "Can't find your subscription?", "Provide Google Cloud project", "Choose region:", AGY_NO_LICENCE_THERE];
/// What its unified sign-in asks, which this station does not answer: how to sign in (its title, and either choice), and
/// once the code went in, which plan.
const AGY_UNIFIED_TITLE = "Sign in to your account";
const AGY_UNIFIED_CHOICES = ["Continue with Google", "Use enterprise SSO"];
const AGY_PLAN_ASKS = ["Select a plan:", "Select a plan for "];
const agyUnifiedMenu = (said: string) => said.includes(AGY_UNIFIED_TITLE) && AGY_UNIFIED_CHOICES.some((c) => said.includes(c));
/// What it asks the terminal as a remote session's (its primary attributes, `ESC [ c`), and the answer it is given: a
/// VT100 with advanced video (and, for the secondary attributes it asks with it, a VT220's).
const AGY_TERMINAL_ASKED = "\u001b[c";
const AGY_TERMINAL_ANSWER = "\u001b[?1;2c\u001b[>0;276;0c";

/// Where a profile keeps the cookies and passkeys of its sign-in tab in the station's browser, inside its own home.
export const LOGIN_BROWSER_FILE = ".stillfail-login-state.json";

/// What a sign-in is for: a profile's id, the runtime it signs in to, its home, and (for Claude) the account email to
/// pre-populate on the authorize page when known.
/// `enterprise`: an Antigravity CLI sign-in to a company's Google account (Google Workspace, Gemini Enterprise, Google
/// Cloud) rather than a person's. `kiro`: how a Kiro sign-in signs in (absent: AWS Builder ID, what its command
/// chose by itself before the way could be chosen).
/// `plan`: the subscription's plan where it names one (ultra.ts: the Google AI Ultra plan's, its harness's sign-in).
/// `pool`: started by the pool's console (`LoginJob.pool`).
export type LoginProfile = { id: string; runtime: Runtime; home: string; email?: string | null; enterprise?: boolean; kiro?: KiroMethod; os?: string; plan?: string; pool?: boolean };
/// What a sign-in of the station's own (no command) is for: a profile's id and home, and whether the pool's console
/// started it.
type SignInProfile = { id: string; home: string; pool?: boolean };
const poolMark = (p: { pool?: boolean }): { pool?: true } => (p.pool === true ? { pool: true } : {});

/// A sign-in under way: its command (none for OpenCode's, which `stop` ends), and the file its stand-in browser writes
/// the pages it opens to.
/// `said`: what Claude's command said since its code went in (absent before), read for its refusal.
type Running = {
  /// Writing what it signed in with to the profile's home (a device sign-in's last step): not to be cancelled then.
  committing?: boolean;
  run: number;
  job: LoginJob;
  child: ChildProcess | null;
  raw: string;
  output: string;
  cancelTimer: () => void;
  exited: boolean;
  lang: Lang;
  stop?: () => void;
  opened?: string;
  back?: string;
  home?: string;
  chose?: boolean;
  agy?: AgySteps;
  kiro?: KiroSteps;
  /// A Google AI Ultra plan sign-in's harness.
  ultra?: UltraHarness;
  said?: string;
  validateCode?: (rawCode: string, lang: Lang) => string;
  onCode?: (code: string, lang: Lang) => Promise<void>;
  callbackCode?: (tabUrl: string | null) => string | null;
};

/// Where an Antigravity CLI sign-in is in its menus: which it answered, and what it said since its code (or project)
/// went in or it was last answered (`after`, null before the code), which is where its licences, how to pay, the
/// project and its region are asked. `stage`: its HOME, an empty directory of this sign-in's; `terminal`: whether its
/// question to the terminal was answered. How to pay: 1.5.9 asks once its licences were looked for and none listed
/// (`fetched`): Pay As You Go (`paid`, with `paidSent` once its delayed Enter goes in); 1.5.14 asks first, Subscriptions
/// chosen (`subscribed`), and where the project's licence cannot be had goes back (`back`, to the project; `backed`, on
/// to how to pay) to ask again, then Pay As You Go, the project the person gave (`project`) typed again (`retyped`).
/// `regions`: the ways its region was chosen on (1 Subscriptions', 2 Pay As You Go's). `accepted`: it went on past its
/// code. Each answered once: a screen drawn again is not asked again (nor re-enters `needs_project` once `project` is
/// set).
type AgySteps = {
  enterprise: boolean;
  cloud: boolean;
  license: boolean;
  subscribed: boolean;
  fetched: boolean;
  paid: boolean;
  paidSent: boolean;
  back: boolean;
  backed: boolean;
  regions: number;
  retyped: boolean;
  project: string | null;
  accepted: boolean;
  after: string | null;
  stage: string;
  terminal: boolean;
};

/// A Kiro sign-in: the way asked for, where its sign-in is kept (`data`), the setting aside of the one there
/// (`aside`, once begun: its end puts it back or removes it after), and `createdMacHome` if this sign-in freshly
/// created `<home>/kiro/mac-home` on macOS (removed on cancel/failure when no isolated DB exists so legacy profiles
/// stay working).
type KiroSteps = { method: KiroMethod; data: string; aside?: Promise<void>; createdMacHome?: string };

/// What refuses a start (or a drop) of a sign-in that is writing what it signed in with (409).
export const LOGIN_COMMITTING = "sign-in is already completing";

/// A sign-in not started: the one it would replace is writing what it signed in with, and ends as that write does.
export class LoginCommitting extends Refused {
  constructor() {
    super(409, LOGIN_COMMITTING);
  }
}

export class LoginManager {
  private jobs = new Map<string, Running>();
  /// What is under way on each Kiro data directory's sign-in (set aside, put back, removed): one after another, a
  /// sign-in started as another ends never crossing it.
  private kiroFiles = new Map<string, Promise<void>>();
  private finished = new Map<string, LoginJob>();
  private listeners = new Set<(profile: string) => void>();
  private runs = 0;
  private noBrowserDir: string;
  /// Where the Antigravity CLI's sign-ins each have their HOME (`run`: what runs, bounded-ephemeral).
  private agyLoginDir: string;
  /// This manager's mark on the HOMEs of its Antigravity sign-ins (`<profile>-<run>-<mark>`): its runs count from 1, as
  /// another's did before it (the station's before a restart, or another in the same process), whose HOMEs may still be
  /// there or still going.
  private readonly agyMark = randomBytes(4).toString("hex");
  private commands: LoginCommands;
  private background: Fibers;
  /// The environment the commands start from; variables that point a login elsewhere are removed at start.
  private env: () => Record<string, string>;

  /// The OpenCode Console signed in to (console.ts CONSOLE; a test's stand-in).
  private console: string;
  /// Kimi's sign-in server (kimi.ts KIMI_AUTH; a test's stand-in).
  private kimi: string;
  /// Cursor signed in to (cursor.ts CURSOR; a test's stand-in), and the name its key is given (the station's).
  private cursor: CursorUrls;
  private keyName: () => string;
  /// Where a sign-in's page opens in the station's browser (none until the browser's part attaches it).
  private pages: LoginPages | null = null;
  /// Where each profile's isolated sign-in browser context keeps its cookies and passkeys across re-logins.
  private stateFile: (profile: string) => string | null;

  constructor(data: string, commands: LoginCommands = { claude: "claude", codex: "codex" }, env: () => Record<string, string> = () => cleanEnv([]), clock?: Clock.Clock, console = CONSOLE, cursor: CursorUrls = CURSOR, keyName: () => string = () => "still.fail", kimi = KIMI_AUTH) {
    this.console = console;
    this.kimi = kimi;
    this.cursor = cursor;
    this.keyName = keyName;
    this.background = new Fibers("login", clock);
    this.noBrowserDir = join(data, "run", "no-browser");
    this.agyLoginDir = join(data, "run", "agy-login");
    this.commands = commands;
    this.env = env;
    this.stateFile = (profile) => {
      const home = this.jobs.get(profile)?.home;
      return home ? join(home, LOGIN_BROWSER_FILE) : null;
    };
  }

  /// Overrides how a profile's sign-in browser state file is located (accounts/index.ts: follows a new profile's home
  /// once `newLogin` renames it).
  setStateFile(resolve: (profile: string) => string | null) {
    this.stateFile = resolve;
  }

  /// Hears the profile id of each login job that changes; gives the function that stops it.
  changes(listener: (profile: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /// The station's browser, for the pages of sign-ins (logins/module.ts): a tab coming or going is told as a change.
  attach(pages: LoginPages) {
    this.pages = pages;
    pages.changes((key) => {
      const profile = key.startsWith("profile:") ? key.slice("profile:".length) : null;
      if (profile === null) return;
      const running = this.jobs.get(profile);
      if (running === undefined) return;
      // The Antigravity CLI's page come back with its code in the station's browser: taken from there, its tab closed,
      // nothing to paste (its code goes to antigravity.google alone, never back to this machine).
      if (running.job.state === "needs_code") {
        const code =
          running.callbackCode !== undefined
            ? running.callbackCode(pages.urlOf(key))
            : running.job.runtime === "agy"
              ? agyCallbackCode(pages.urlOf(key), running.job.url)
              : null;
        if (code !== null) {
          if (!running.job.pool) pages.close(key);
          void this.submitCode(profile, code, running.lang).catch((error) => log.warn("login", "a code read off the station's browser was not taken", { profile, error: (error as Error).message }));
          return;
        }
      }
      this.emit(profile);
    });
  }

  get(profile: string): LoginJob | null {
    const running = this.jobs.get(profile);
    if (running) {
      const job: LoginJob = { ...running.job };
      if (this.pages !== null) {
        const screen = this.pages.screenOf(pageKey(profile));
        if (screen !== null && !job.pool) job.screen = screen;
        if ((screen !== null || this.hasPage(running)) && this.pages.can()) job.browser = true;
      }
      return job;
    }
    const done = this.finished.get(profile);
    return done ? { ...done } : null;
  }

  /// The page a sign-in under way opens in the station's browser: the one its command opened where that comes back to
  /// it here (Claude's loopback one), else the one it gives to open; null when it has none (yet).
  private async stationPage(running: Running): Promise<string | null> {
    const { job } = running;
    if (job.state !== "needs_code" && job.state !== "needs_approval") return null;
    if (running.opened) {
      const opened = urlsIn(await readFile(running.opened, "utf8").catch(() => ""));
      const back = opened.findLast((u) => job.pool ? poolCallbackPort(u) !== null : loopbackOf(u) !== null);
      if (back !== undefined) return (running.back = back);
    }
    return webPage(job.url) ? job.url : null;
  }

  /// Whether it has a page to open (`stationPage`) as far as is known without reading what its command opened: the
  /// page it gives (every command's is one), or the one it opened as it was last read.
  private hasPage(running: Running): boolean {
    const { job } = running;
    return (job.state === "needs_code" || job.state === "needs_approval") && (running.back !== undefined || webPage(job.url));
  }

  /// Opens the page of `profile`'s sign-in in the station's browser (the tab open already, if there is one): its
  /// screen.
  openPage(profile: string, lang: Lang = stationLang(), workspace: string | null = null): Promise<string> {
    return this.#openPage(profile, lang, workspace, false);
  }

  browserAvailable(): boolean { return this.pages?.can() ?? false; }

  poolBrowser(profile: string): PoolBrowser | null {
    return this.pages?.poolBrowser(pageKey(profile)) ?? null;
  }

  async openPoolPage(profile: string, run: number | undefined): Promise<PoolBrowser> {
    const running = this.jobs.get(profile);
    if (!running?.job.pool || running.job.run !== run) throw new Error("the pool sign-in has changed");
    await this.#openPage(profile, running.lang, null, true);
    const browser = this.poolBrowser(profile);
    if (browser === null) throw new Error("the pool sign-in browser closed");
    return browser;
  }

  async #openPage(profile: string, lang: Lang, workspace: string | null, pool: boolean): Promise<string> {
    const running = this.jobs.get(profile);
    if (!running || Boolean(running.job.pool) !== pool) throw new Error(tr(lang, "station.loginPage.nothing"));
    if (this.pages === null || !this.pages.can()) throw new Error(tr(lang, "station.loginPage.noBrowser"));
    const url = await this.stationPage(running);
    if (this.jobs.get(profile) !== running) throw new Error(tr(lang, "station.loginPage.nothing"));
    if (url === null && this.pages.screenOf(pageKey(profile)) === null) throw new Error(tr(lang, "station.loginPage.nothing"));
    let screen: string;
    try {
      screen = await this.pages.open(pageKey(profile), url ?? "about:blank", { stateFile: () => this.stateFile(profile), workspace, ...(pool ? { pool: true } : {}) });
    } catch (error) {
      throw new Error(tr(lang, "station.loginPage.failed", { error: (error as Error).message }));
    }
    // Ended (or started again) meanwhile: its tab goes too.
    if (this.jobs.get(profile) !== running) {
      this.pages.close(pageKey(profile));
      throw new Error(tr(lang, "station.loginPage.nothing"));
    }
    return screen;
  }

  /// Starts a sign-in for a subscription profile, replacing any running one.
  async start(profile: LoginProfile, lang: Lang = stationLang()): Promise<LoginJob> {
    // (a pseudo-terminal where its command reads only from one: looked for first, before anything is recorded)
    const ultra = ultraOf(profile.runtime, { kind: "subscription", plan: profile.plan });
    const terminal =
      ultra !== undefined ? (ultra.login.terminal ? await platform.terminalSoon(this.commands[profile.runtime] ?? ultra.command, [...ultra.login.args], DEVIN_COLS, DEVIN_ROWS) : null)
      : profile.runtime === "devin" ? await platform.terminalSoon(this.commands.devin ?? "devin", ["auth", "login", "--force-manual-token-flow"], DEVIN_COLS, DEVIN_ROWS)
      : profile.runtime === "agy" ? await platform.terminalSoon(this.commands.agy ?? "agy", [], DEVIN_COLS, DEVIN_ROWS)
      : profile.runtime === "kiro" ? await platform.terminalSoon(this.commands.kiro ?? "kiro-cli", ["login", "--use-device-flow"], DEVIN_COLS, DEVIN_ROWS)
      : null;
    this.replace(profile.id);
    this.finished.delete(profile.id);
    const noBrowser = this.noBrowserDir;
    const sourceEnv = this.env();
    const clean = Object.fromEntries(Object.entries(sourceEnv).filter(([k]) => !SCRUBBED.includes(k)));
    let env = platform.prependPath(clean, noBrowser) as Record<string, string>;
    const run = ++this.runs;
    // The pages it opens, written down for the station's browser (one file a sign-in: one ended before is taken away
    // off this thread, never this one's).
    const opened = join(noBrowser, `${profile.id}-${run}.opened`);
    env.STILLFAIL_LOGIN_OPENED = opened;
    /// The directories it needs, made once it is recorded.
    const dirs = [profile.home];
    let command: string;
    let args: string[];
    let pathCommand: string | undefined;
    // The Antigravity CLI's HOME: an empty directory of this sign-in's (the top of this file says why).
    const stage = profile.runtime === "agy" ? join(this.agyLoginDir, `${profile.id}-${run}-${this.agyMark}`) : null;
    if (ultra !== undefined) {
      env = ultraEnv(ultra, profile.home, env);
      dirs.push(ultra.dir(profile.home));
      pathCommand = this.commands[profile.runtime] ?? ultra.command;
      if (!ultra.login.terminal) [command, args] = [pathCommand, [...ultra.login.args]];
      else if (terminal === null) return this.refused(profile.id, profile.runtime, tr(lang, "station.login.ultraNoTerminal", { runtime: runtimeLabel(profile.runtime) }));
      else [command, args] = terminal;
    } else if (profile.runtime === "claude") {
      env.CLAUDE_CONFIG_DIR = profile.home;
      const email = typeof profile.email === "string" && profile.email.trim() !== "" ? profile.email.trim() : null;
      [command, args] = [this.commands.claude, ["auth", "login", "--claudeai", ...(email ? ["--email", email] : [])]];
    } else if (profile.runtime === "grok") {
      env.GROK_HOME = join(profile.home, "grok");
      env.GROK_DISABLE_AUTOUPDATER = "1";
      dirs.push(env.GROK_HOME);
      [command, args] = [this.commands.grok ?? "grok", ["login", "--device-auth"]];
    } else if (profile.runtime === "kiro") {
      // On macOS, `kiro-cli` ignores XDG_DATA_HOME / KIRO_DATA_DIR and reads `$HOME/Library/Application Support/kiro-cli/`,
      // so `HOME` is pointed to `<profile.home>/kiro/mac-home` whose `Library/Application Support/kiro-cli` symlinks back
      // to `<profile.home>/kiro/data/kiro-cli` (`prepareKiroMacAuthHome`).
      env.KIRO_HOME = kiroHome(profile.home);
      env.XDG_DATA_HOME = kiroData(profile.home);
      env.KIRO_DATA_DIR = join(env.XDG_DATA_HOME, "kiro-cli");
      env.KIRO_NO_AUTO_UPDATE = "1";
      env.KIRO_DISABLE_TELEMETRY = "1";
      dirs.push(env.KIRO_HOME, env.XDG_DATA_HOME, env.KIRO_DATA_DIR);
      pathCommand = this.commands.kiro ?? "kiro-cli";
      if (terminal === null) return this.refused(profile.id, profile.runtime, tr(lang, "station.login.kiroNoTerminal"));
      [command, args] = terminal;
    } else if (profile.runtime === "devin") {
      env.XDG_DATA_HOME = devinData(profile.home);
      dirs.push(env.XDG_DATA_HOME);
      pathCommand = this.commands.devin ?? "devin";
      if (terminal === null) return this.refused(profile.id, profile.runtime, tr(lang, "station.login.devinNoTerminal"));
      [command, args] = terminal;
    } else if (stage !== null) {
      env.HOME = stage;
      // (Windows: its home is USERPROFILE's, HOME aside)
      env.USERPROFILE = stage;
      // Its sign-in kept in a file in that HOME, none of the keychain's (as a remote session's: it then asks the terminal
      // what it is, which `agyAnswer` answers).
      Object.assign(env, AGY_LOGIN_ENV, AGY_NO_UPDATES);
      delete env.SSH_CONNECTION;
      pathCommand = this.commands.agy ?? "agy";
      if (terminal === null) return this.refused(profile.id, profile.runtime, tr(lang, "station.login.agyNoTerminal"), undefined, profile.pool === true);
      [command, args] = terminal;
    } else if (profile.runtime === "codex") {
      env.CODEX_HOME = profile.home;
      [command, args] = [this.commands.codex, ["login", "--device-auth"]];
    } else {
      return this.refused(profile.id, profile.runtime, `unknown runtime ${profile.runtime}`);
    }
    const now = this.background.now();
    const job: LoginJob = { profile: profile.id, runtime: profile.runtime, state: "starting", url: null, userCode: null, error: null, startedAt: now, expiresAt: now + TIMEOUT_MS, run, ...poolMark(profile) };
    const id = profile.id;
    // The shell lookup can take time. Record the sign-in first so cancelling or replacing it stops this start too.
    const running: Running = {
      run, job, child: null, raw: "", output: "", exited: true, opened, lang, home: profile.home,
      ...(ultra !== undefined ? { ultra } : {}),
      ...(profile.runtime === "kiro" ? { kiro: { method: profile.kiro ?? "builder-id", data: kiroDataDir(profile.home) } } : {}),
      ...(stage !== null ? { agy: { enterprise: profile.enterprise === true, cloud: false, license: false, subscribed: false, fetched: false, paid: false, paidSent: false, back: false, backed: false, regions: 0, retyped: false, project: null, accepted: false, after: null, stage, terminal: false } } : {}),
      cancelTimer: this.background.after(TIMEOUT_MS, () => this.failRun(id, run, tr(lang, "station.login.timedOut"))),
    };
    this.jobs.set(id, running);
    this.emit(id);
    try {
      // (Claude Code kept off the keychain: its sign-in in the profile's home)
      const keychain = profile.runtime === "claude" ? fileCredentialsSoon(env) : null;
      const [open] = await Promise.all([this.noBrowser(), rm(opened, { force: true }), keychain, ...dirs.map((d) => mkdir(d, { recursive: true }))]);
      env.BROWSER = open;
    } catch (e) {
      if (this.jobs.get(id) !== running) return { ...job, state: "cancelled" };
      const error = tr(lang, "station.login.cannotRun", { error: (e as Error).message });
      this.finish(id, "failed", error);
      return { ...job, state: "failed", error };
    }
    if (this.jobs.get(id) !== running) return { ...job, state: "cancelled" };
    // Kiro's sign-in there already is set aside: with it in place the command only says it is signed in. (Ended
    // meanwhile, its end puts it back, and removes a freshly-created macOS `mac-home` if no DB was written.)
    if (running.kiro) {
      const kiro = running.kiro;
      const { data } = kiro;
      const wantKiroMac = (profile.os ?? platform.os) === "macos";
      let macPrepError: unknown = null;
      kiro.aside = this.kiroFile(data, async () => {
        if (wantKiroMac) {
          const macAuthPath = kiroMacAuthHome(profile.home);
          if (!(await access(macAuthPath).then(() => true, () => false))) kiro.createdMacHome = macAuthPath;
          try {
            env.HOME = await prepareKiroMacAuthHome(profile.home);
          } catch (e) {
            macPrepError = e;
            return;
          }
        }
        await kiroSetAside(data);
      });
      await kiro.aside;
      if (this.jobs.get(id) !== running) return { ...job, state: "cancelled" };
      if (macPrepError !== null) {
        const error = tr(lang, "station.login.cannotRun", { error: macPrepError instanceof Error ? macPrepError.message : String(macPrepError) });
        this.finish(id, "failed", error);
        return { ...job, state: "failed", error };
      }
    }
    const dropStage = () => (stage !== null ? rm(stage, { recursive: true, force: true }).catch(() => {}) : Promise.resolve());
    if (stage !== null) {
      // Those an earlier sign-in of this profile left (the station ended under it, or another manager's) go first; never
      // a later one's of this manager, made while this listing was read. (`<run>` alone: a station's before the mark.)
      const left = await readdir(this.agyLoginDir).catch(() => [] as string[]);
      if (this.jobs.get(id) !== running) return { ...job, state: "cancelled" };
      const mine = (name: string) => {
        if (!name.startsWith(`${profile.id}-`)) return false;
        const left = /^(\d+)(?:-([0-9a-f]{8}))?$/.exec(name.slice(profile.id.length + 1));
        return left !== null && (left[2] !== this.agyMark || Number(left[1]) < run);
      };
      await Promise.all(left.filter(mine).map((name) => rm(join(this.agyLoginDir, name), { recursive: true, force: true }).catch(() => {})));
      try {
        await mkdir(stage, { recursive: true });
      } catch (e) {
        if (this.jobs.get(id) !== running) return { ...job, state: "cancelled" };
        const error = tr(lang, "station.login.cannotRun", { error: (e as Error).message });
        this.finish(id, "failed", error);
        return { ...job, state: "failed", error };
      }
      if (this.jobs.get(id) !== running) {
        await dropStage();
        return { ...job, state: "cancelled" };
      }
    }
    const foundEnv = await withShellCommand(pathCommand ?? command, env, sourceEnv);
    if (this.jobs.get(id) !== running) {
      await dropStage();
      return { ...job, state: "cancelled" };
    }
    // The browser stand-ins must stay ahead of any Node bin added for the login command.
    if (foundEnv !== env) env = platform.prependPath(foundEnv, noBrowser) as Record<string, string>;
    let child: ChildProcess;
    try {
      const r = await platform.runnableSoon(command, args, env);
      if (this.jobs.get(id) !== running) {
        await dropStage();
        return { ...job, state: "cancelled" };
      }
      child = spawn(r.file, r.args, { cwd: stage ?? profile.home, env, stdio: ["pipe", "pipe", "pipe"], windowsVerbatimArguments: r.windowsVerbatimArguments, windowsHide: true });
    } catch (e) {
      if (this.jobs.get(id) !== running) {
        await dropStage();
        return { ...job, state: "cancelled" };
      }
      void dropStage();
      running.exited = true;
      const error = tr(lang, "station.login.cannotRun", { error: (e as Error).message });
      this.finish(id, "failed", error);
      return { ...job, state: "failed", error };
    }
    running.child = child;
    running.exited = false;
    // Its HOME goes with it, whatever its end (what it signed in is copied out before it is stopped).
    if (stage !== null) child.once("close", () => void dropStage());
    const spawned = await started(child);
    if (this.jobs.get(id) !== running) {
      void dropStage();
      return { ...job, state: "cancelled" };
    }
    if (spawned) {
      void dropStage();
      // Recorded like any other failure, so the page shows why.
      running.exited = true;
      const error = tr(lang, "station.login.cannotRun", { error: spawned.message });
      this.finish(id, "failed", error);
      return { ...job, state: "failed", error };
    }
    // A later failure to write (the command gone) is its end's to say.
    child.stdin?.on("error", () => {});
    for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk: Buffer) => this.output(id, run, chunk.toString("utf8")));
    // Everything it said is in before its end is judged: `close` comes after its output ends.
    child.once("close", (code, signal) => {
      const current = this.jobs.get(id);
      if (!current || current.run !== run) return;
      current.exited = true;
      if (code === 0) return this.finish(id, "done", null);
      if (current.ultra?.login.tooOld(current.output)) return this.finish(id, "failed", tr(lang, "station.login.ultraTooOld", { runtime: runtimeLabel(profile.runtime), version: current.ultra.minVersion }));
      const after = current.said !== undefined ? lastLines(stripAnsi(current.said)) : "";
      const said = after !== "" ? after : lastLines(current.output);
      const shown = code !== null ? String(code) : signal ? "signal" : "signal";
      const why = said !== "" ? said : tr(lang, "station.login.exited", { code: shown });
      // Its page in the station's browser may say what the command does not (Claude Code: only that no code came), and
      // the tab goes with the sign-in: read before it does.
      const refused = callbackError(this.pages?.askedOf(pageKey(id)) ?? null) ?? callbackError(this.pages?.urlOf(pageKey(id)) ?? null);
      this.finish(id, "failed", refused === null ? why : `${tr(lang, "station.login.callbackError", { reason: refused })}\n${why}`);
    });
    log.info("login", "login started", { profile: id, runtime: profile.runtime });
    this.emit(id);
    return { ...job };
  }

  /// Starts signing an OpenCode Go profile in to the person's OpenCode Console account, replacing any running sign-in:
  /// a code from the Console, then asked about at the interval it gives until it is approved, refused or runs out.
  startConsole(profile: SignInProfile, lang: Lang = stationLang()): Promise<LoginJob> {
    return this.deviceSignIn(profile, "opencode", lang, {
      start: () => startDevice(this.console),
      ask: (code) => deviceToken(this.console, code),
      keep: async (token) => {
        const who = await whoIs(this.console, token.access, token.org);
        return () => writeConsole(profile.home, { access: token.access, refresh: token.refresh, expiresAt: wall.now() + token.expiresInMs, org: token.org, ...who } satisfies ConsoleLogin);
      },
    });
  }

  /// Starts signing a Copilot profile in to GitHub the same way (copilot.ts, the Copilot CLI's OAuth app): a code for
  /// github.com/login/device, then the token the profile keeps for its sessions.
  startCopilot(profile: SignInProfile, lang: Lang = stationLang()): Promise<LoginJob> {
    return this.deviceSignIn(profile, "copilot", lang, {
      start: () => startCopilotDevice(),
      ask: (code) => copilotDeviceToken(code),
      keep: async (token) => () => writeCopilotToken(profile.home, token.access),
    });
  }

  /// Starts signing a Kimi Code profile in to the person's Kimi account the same way (kimi.ts), for a device of its own:
  /// the one it signed in on before where it has one (Kimi renews a token only for the device it was given to).
  async startKimi(profile: SignInProfile & { authBase?: string }, lang: Lang = stationLang()): Promise<LoginJob> {
    const prev = await readKimi(profile.home);
    const deviceId = prev?.deviceId ?? newDeviceId();
    const base = (profile.authBase ?? prev?.authBase ?? this.kimi).replace(/\/+$/, "");
    return this.deviceSignIn(profile, "kimi", lang, {
      start: () => startKimiDevice(base, deviceId),
      ask: (code) => kimiDeviceToken(base, code, deviceId),
      keep: async (token) => () => writeKimi(profile.home, { access: token.access, refresh: token.refresh, expiresAt: wall.now() + token.expiresInMs, lifeMs: token.expiresInMs, deviceId, authBase: base }),
    });
  }

  /// A device authorization grant (RFC 8628) the station follows itself: a code, then asked about at the interval given
  /// until it is approved, refused or runs out; then what `keep` makes of the tokens written to the profile's home.
  private async deviceSignIn(
    profile: SignInProfile,
    provider: "opencode" | "kimi" | "copilot",
    lang: Lang,
    steps: { start: () => Promise<Device>; ask: (deviceCode: string) => Promise<DeviceAnswer>; keep: (token: Token) => Promise<() => void | Promise<void>> },
  ): Promise<LoginJob> {
    const [failed, expired, denied, unreachable] =
      provider === "kimi"
        ? ["station.login.kimiFailed", "station.login.kimiExpired", "station.login.kimiDenied", "could not ask Kimi about a sign-in"]
        : provider === "copilot"
          ? ["station.login.copilotFailed", "station.login.copilotExpired", "station.login.copilotDenied", "could not ask GitHub about a sign-in"]
          : ["station.login.consoleFailed", "station.login.consoleExpired", "station.login.consoleDenied", "could not ask the OpenCode Console about a sign-in"];
    this.replace(profile.id);
    this.finished.delete(profile.id);
    const id = profile.id;
    const now = this.background.now();
    const run = ++this.runs;
    const job: LoginJob = { profile: id, provider, state: "starting", url: null, userCode: null, error: null, startedAt: now, expiresAt: now + TIMEOUT_MS, run, ...poolMark(profile) };
    const running: Running = { run, job, child: null, raw: "", output: "", exited: true, lang, home: profile.home, cancelTimer: () => {} };
    this.jobs.set(id, running);
    this.emit(id);
    const current = () => this.jobs.get(id)?.run === run;
    let device: Device;
    try {
      await mkdir(profile.home, { recursive: true });
      if (!current()) return this.ownJob(job, run);
      device = await steps.start();
    } catch (e) {
      if (current()) this.finish(id, "failed", tr(lang, failed, { error: (e as Error).message }));
      return this.ownJob(job, run);
    }
    if (!current()) return this.ownJob(job, run);
    Object.assign(job, { state: "needs_approval", url: device.url, userCode: device.userCode, expiresAt: now + Math.min(device.expiresInMs, TIMEOUT_MS) });
    running.cancelTimer = this.background.after(job.expiresAt - now, () => this.failRun(id, run, tr(lang, expired)));
    let interval = device.intervalMs;
    const ask = async () => {
      if (!current()) return;
      let answer: DeviceAnswer;
      try {
        answer = await steps.ask(device.deviceCode);
      } catch (e) {
        // The network, for once: asked again at the next interval.
        log.warn("login", unreachable, { profile: id, error: (e as Error).message });
        answer = { pending: true as const, slowDown: false };
      }
      if (!current()) return;
      if ("pending" in answer) {
        if (answer.slowDown) interval += 5_000;
        running.stop = this.background.after(interval, ask);
        return;
      }
      if ("error" in answer) {
        if (answer.error === "access_denied") return this.finish(id, "failed", tr(lang, denied));
        return this.finish(id, "failed", answer.error === "expired_token" ? tr(lang, expired) : tr(lang, failed, { error: answer.error }));
      }
      job.state = "verifying";
      this.emit(id);
      const write = await steps.keep(answer.token);
      if (!current()) return;
      // (written whole or failed: a cancel meanwhile is refused, never said over a sign-in that then lands)
      running.committing = true;
      try {
        await write();
      } catch (e) {
        if (current()) this.finish(id, "failed", tr(lang, "station.login.homeFailed", { error: (e as Error).message }));
        return;
      } finally {
        running.committing = false;
      }
      if (current()) this.finish(id, "done", null);
    };
    running.stop = this.background.after(interval, ask);
    log.info("login", "device sign-in started", { profile: id, provider });
    this.emit(id);
    return { ...job };
  }

  /// Starts signing a Cursor profile in to the person's Cursor account, replacing any running sign-in: a page to confirm
  /// the login on (no code), asked about until it is confirmed or runs out; then the key minted for the station.
  async startCursor(profile: SignInProfile, lang: Lang = stationLang()): Promise<LoginJob> {
    this.replace(profile.id);
    this.finished.delete(profile.id);
    const id = profile.id;
    const now = this.background.now();
    const handshake = cursorHandshake(this.cursor);
    const run = ++this.runs;
    const job: LoginJob = { profile: id, runtime: "cursor", state: "needs_approval", url: handshake.url, userCode: null, error: null, startedAt: now, expiresAt: now + TIMEOUT_MS, run };
    const running: Running = { run, job, child: null, raw: "", output: "", exited: true, lang, home: profile.home, cancelTimer: () => {} };
    this.jobs.set(id, running);
    running.cancelTimer = this.background.after(TIMEOUT_MS, () => this.failRun(id, run, tr(lang, "station.login.timedOut")));
    const current = () => this.jobs.get(id)?.run === run;
    try {
      await mkdir(profile.home, { recursive: true });
    } catch (e) {
      if (current()) this.finish(id, "failed", tr(lang, "station.login.homeFailed", { error: (e as Error).message }));
      return this.ownJob(job, run);
    }
    if (!current()) return this.ownJob(job, run);
    // Asked often at first (the person is on the page), less as it goes on.
    let interval = 1_000;
    const ask = async () => {
      if (!current()) return;
      let answer;
      try {
        answer = await pollCursor(this.cursor, handshake);
      } catch (e) {
        // The network, for once: asked again at the next interval.
        log.warn("login", "could not ask Cursor about a sign-in", { profile: id, error: (e as Error).message });
        answer = { pending: true as const };
      }
      if (!current()) return;
      if ("pending" in answer) {
        interval = Math.min(Math.round(interval * 1.2), 5_000);
        running.stop = this.background.after(interval, ask);
        return;
      }
      job.state = "verifying";
      this.emit(id);
      let minted;
      try {
        minted = await mintCursorKey(this.cursor, answer.accessToken, this.keyName());
      } catch (e) {
        if (current()) this.finish(id, "failed", tr(lang, "station.login.cursorKeyFailed", { error: (e as Error).message }));
        return;
      }
      if (!current()) return;
      try {
        await writeCursor(profile.home, { apiKey: minted.apiKey, email: minted.email, keyName: this.keyName(), createdAt: wall.now() });
      } catch (e) {
        if (current()) this.finish(id, "failed", tr(lang, "station.login.homeFailed", { error: (e as Error).message }));
        return;
      }
      if (current()) this.finish(id, "done", null);
    };
    running.stop = this.background.after(interval, ask);
    log.info("login", "Cursor sign-in started", { profile: id });
    this.emit(id);
    return { ...job };
  }

  /// Starts an OAuth2 authorization-code sign-in for a service profile (no CLI child process).
  async startOAuthCode(
    profile: { id: string; home: string; service: string },
    flow: {
      authUrl: string;
      validate?: (rawCode: string, lang: Lang) => string;
      exchange: (code: string, lang: Lang) => Promise<void>;
      callbackCode?: (tabUrl: string | null) => string | null;
    },
    lang: Lang = stationLang(),
  ): Promise<LoginJob> {
    this.replace(profile.id);
    this.finished.delete(profile.id);
    const id = profile.id;
    const now = this.background.now();
    const run = ++this.runs;
    const job: LoginJob = {
      profile: id,
      service: profile.service,
      state: "needs_code",
      url: flow.authUrl,
      userCode: null,
      error: null,
      startedAt: now,
      expiresAt: now + TIMEOUT_MS,
      run,
    };
    const running: Running = {
      run,
      job,
      child: null,
      raw: "",
      output: "",
      exited: true,
      lang,
      home: profile.home,
      ...(flow.validate !== undefined ? { validateCode: flow.validate } : {}),
      onCode: flow.exchange,
      ...(flow.callbackCode !== undefined ? { callbackCode: flow.callbackCode } : {}),
      cancelTimer: this.background.after(TIMEOUT_MS, () => this.failRun(id, run, tr(lang, "station.login.timedOut"))),
    };
    this.jobs.set(id, running);
    try {
      await mkdir(profile.home, { recursive: true });
    } catch (e) {
      if (this.jobs.get(id) === running) this.finish(id, "failed", tr(lang, "station.login.homeFailed", { error: (e as Error).message }));
      return this.ownJob(job, run);
    }
    if (this.jobs.get(id) !== running) return this.ownJob(job, run);
    log.info("login", "OAuth code sign-in started", { profile: id, service: profile.service });
    this.emit(id);
    return { ...job };
  }

  /// What a start answers its caller once it waited: its own sign-in as it stands (ended, where it failed), or, where
  /// another start took the profile meanwhile, its own as cancelled: never the other's (its run, its console's).
  private ownJob(job: LoginJob, run: number): LoginJob {
    const now = this.get(job.profile);
    return now !== null && now.run === run ? now : { ...job, state: "cancelled" };
  }

  /// A sign-in that cannot be started here, recorded like any other failure, so the page shows why.
  private refused(id: string, runtime: Runtime | undefined, error: string, service?: string, pool = false): LoginJob {
    const now = this.background.now();
    const failed: LoginJob = { profile: id, ...(runtime !== undefined ? { runtime } : {}), ...(service !== undefined ? { service } : {}), state: "failed", url: null, userCode: null, error, startedAt: now, expiresAt: now, run: ++this.runs, ...poolMark({ pool }) };
    this.finished.set(id, failed);
    this.emit(id);
    return { ...failed };
  }

  /// Claude and Devin: the code the browser showed after approving; the Google AI Ultra plan's harness: the address its
  /// browser came back to. The Antigravity CLI's company account with no
  /// licence: its Google Cloud project, the same way (`needs_project`).
  async submitCode(profile: string, code: string, lang: Lang = stationLang()): Promise<LoginJob> {
    const running = this.jobs.get(profile);
    if (!running || (running.job.state !== "needs_code" && running.job.state !== "needs_project")) throw new Error(tr(lang, "station.login.notWaitingForCode"));
    const trimmed = code.trim();
    if (trimmed === "") throw new Error(tr(lang, "station.login.emptyCode"));
    if (running.onCode !== undefined) {
      const clean = running.validateCode ? running.validateCode(trimmed, lang) : trimmed;
      running.stop?.();
      running.stop = this.background.after(VERIFY_WAIT_MS, () => { // timer: a deadline for OAuth code exchange
        if (this.jobs.get(profile) === running && running.job.state === "verifying") this.finish(profile, "failed", tr(running.lang, "station.login.verifyTimedOut"));
      });
      running.job.state = "verifying";
      const job = { ...running.job };
      this.emit(profile);
      try {
        await running.onCode(clean, lang);
        if (this.jobs.get(profile) === running && running.job.state === "verifying") this.finish(profile, "done", null);
      } catch (e) {
        if (this.jobs.get(profile) === running && running.job.state === "verifying") this.finish(profile, "failed", (e as Error).message);
      }
      return this.get(profile) ?? job;
    }
    // Claude's is checked before it goes in: one it would not take is refused here, the sign-in still waiting for a code.
    const clean = running.job.runtime === "claude" ? claudeCodeOf(trimmed, running.job.url, lang) : trimmed;
    // What it says from here on is read for what comes next (its question for the project, which was said, not again).
    if (running.agy) {
      if (running.job.state === "needs_project") running.agy.project = clean;
      running.agy.after = "";
    }
    running.stop?.();
    running.stop = undefined;
    running.job.state = "verifying";
    if (running.job.runtime === "claude") running.said = "";
    if (running.job.runtime === "claude" || running.job.runtime === "devin" || running.ultra !== undefined) {
      running.stop = this.background.after(VERIFY_WAIT_MS, () => { // timer: a deadline for the command to take the code
        if (this.jobs.get(profile) === running && running.job.state === "verifying") this.finish(profile, "failed", tr(running.lang, "station.login.verifyTimedOut"));
      });
    }
    const job = { ...running.job };
    await new Promise<void>((resolve, reject) => {
      const stdin = running.child?.stdin;
      if (!stdin || stdin.destroyed) return resolve();
      // Devin, the Antigravity CLI and the Google AI Ultra plan's harness (where it says so) read it in a terminal of
      // their own, where Enter is a carriage return.
      const terminal = running.job.runtime === "devin" || running.job.runtime === "agy" || running.ultra?.login.terminal === true;
      stdin.write(`${clean}${terminal ? "\r" : "\n"}`, (error) => (error ? reject(error) : resolve()));
    });
    if (running.job.runtime === "agy") this.awaitAgy(profile, running);
    this.emit(profile);
    return job;
  }

  /// The Antigravity CLI goes on into its interface once signed in: done when it has written its sign-in whole in its
  /// HOME (a company's account writes it first with only its token, its licence or project after: `agyTokenReady`),
  /// which is then written into the profile's agy/ (the one there kept until then: a sign-in given up or failed leaves
  /// it as it was); failed when it has not in a while (a code it did not take: it says nothing a program can read of
  /// it). While it waits for a project from the person it is not timed (the sign-in's own expiry still holds).
  private awaitAgy(profile: string, running: Running) {
    const until = this.background.now() + AGY_WAIT_MS;
    const steps = running.agy!;
    const signedIn = agyTokenIn(join(steps.stage, ".gemini"));
    const look = async () => {
      if (this.jobs.get(profile) !== running || running.job.state !== "verifying") return;
      const home = running.home;
      if (home !== undefined) {
        const text = await readFile(signedIn, "utf8").catch(() => "");
        if (this.jobs.get(profile) !== running || running.job.state !== "verifying") return;
        if (agyTokenReady(text, steps.enterprise)) {
          try {
            await writePrivateSoon(agyToken(home), text);
          } catch (e) {
            if (this.jobs.get(profile) === running) this.finish(profile, "failed", tr(running.lang, "station.login.homeFailed", { error: (e as Error).message }));
            return;
          }
          await noteAgyEmail(home, text).catch(() => null);
          if (this.jobs.get(profile) === running && running.job.state === "verifying") this.finish(profile, "done", null);
          return;
        }
      }
      if (this.background.now() > until) {
        // Gone on past its code, it stopped somewhere after: what it shows there is said, not the code blamed.
        const error = steps.accepted ? tr(running.lang, "station.login.agyStopped", { screen: agyScreen(running.output) }) : tr(running.lang, "station.login.agyCodeRefused");
        return this.finish(profile, "failed", error);
      }
      running.stop = this.background.after(AGY_POLL_MS, () => void look());
    };
    void look();
  }

  /// Keys typed one after another, a moment between them: a menu reads an arrow and Enter apart.
  private keys(profile: string, running: Running, keys: string[]) {
    const [first, ...rest] = keys;
    if (first === undefined) return;
    running.child?.stdin?.write(first);
    if (rest.length === 0) return;
    const run = running.run;
    this.background.after(AGY_KEY_GAP_MS, () => {
      if (this.jobs.get(profile)?.run === run) this.keys(profile, running, rest);
    });
  }

  /// Whether a Kiro sign-in for `data` is currently under way.
  private kiroSigningIn(data: string): boolean {
    for (const running of this.jobs.values()) {
      if (running.kiro?.data === data) return true;
    }
    return false;
  }

  /// Puts a Kiro sign-in left set aside by a station that ended mid-sign-in back where it was, through the same
  /// per-directory queue as sign-ins (`kiroFiles`); skipped while a sign-in of that data directory is under way.
  restoreKiro(home: string): Promise<void> {
    const data = kiroDataDir(home);
    if (this.kiroSigningIn(data)) return Promise.resolve();
    return this.kiroFile(data, async () => {
      if (this.kiroSigningIn(data)) return;
      await kiroPutBack(data);
    });
  }

  /// One thing after another on a Kiro data directory's sign-in (`kiroFiles`); what fails is logged, not thrown.
  private kiroFile(data: string, work: () => Promise<void>): Promise<void> {
    const next = (this.kiroFiles.get(data) ?? Promise.resolve()).then(work).catch((e) => log.warn("login", "a Kiro sign-in's files could not be moved", { data, error: (e as Error).message }));
    this.kiroFiles.set(data, next);
    void next.then(() => {
      if (this.kiroFiles.get(data) === next) this.kiroFiles.delete(data);
    });
    return next;
  }

  /// What `kiro-cli login` asks, answered (`output`): how to sign in, once, with the way asked for; what it then says
  /// it took, or the link it gives, being another way's ends the sign-in (it would sign in to another account), as
  /// does its saying it is signed in already.
  private kiroAnswer(profile: string, running: Running) {
    const { method } = running.kiro!;
    if (running.job.state !== "starting") return;
    if (running.output.includes(KIRO_SIGNED_IN)) return this.finish(profile, "failed", tr(running.lang, "station.login.kiroAlreadySignedIn"));
    const took = kiroChose(running.output) ?? kiroLinked(running.output);
    if (took !== null && took !== method) {
      return this.finish(profile, "failed", tr(running.lang, "station.login.kiroWrongMethod", { asked: KIRO_NAMES[method], took: took === "other" ? "?" : KIRO_NAMES[took] }));
    }
    if (!running.chose && running.output.includes(KIRO_ASKS)) {
      running.chose = true;
      this.keys(profile, running, [...Array<string>(KIRO_DOWN[method]).fill("\u001b[B"), "\r"]);
    }
  }

  /// What the Antigravity CLI asks, answered (`output`): how to sign in, and for a company's account the way into
  /// Google Cloud; once its code went in, how to pay (`AgySteps`), its licence (the first), the project (asked of the
  /// person) and its region (the first, global); what it says of a failure ends the sign-in at once, saying it.
  private agyAnswer(profile: string, running: Running, chunk: string) {
    const steps = running.agy!;
    const write = (keys: string) => running.child?.stdin?.write(keys);
    // A choice further down: the arrow, then Enter a moment later (it reads the two apart).
    const second = (after?: () => void) => {
      write("\u001b[B");
      const run = running.run;
      this.background.after(AGY_KEY_GAP_MS, () => {
        if (this.jobs.get(profile)?.run !== run) return;
        after?.();
        write("\r");
      });
    };
    // Its question to the terminal, as a remote session's, answered once, before it asks anything else.
    if (running.job.state === "starting" && !running.chose && !steps.terminal && running.raw.includes(AGY_TERMINAL_ASKED)) {
      steps.terminal = true;
      write(AGY_TERMINAL_ANSWER);
    }
    // Its unified menu (what it shows where `AGY_UNIFIED_LOGIN=0` is not heeded) is none this station answers: said at
    // once, not left to wait out `AGY_WAIT_MS`.
    if (running.job.state === "starting" && !running.chose && !running.output.includes("Select login method") && agyUnifiedMenu(running.output)) {
      return this.finish(profile, "failed", tr(running.lang, "station.login.agyUnsupportedMenu", { screen: agyScreen(running.output) }));
    }
    if (running.job.state === "starting" && !running.chose && running.output.includes("Select login method")) {
      running.chose = true;
      if (steps.enterprise) second();
      else write("\r");
      return;
    }
    if (steps.enterprise && !steps.cloud && running.job.state === "starting" && (running.output.includes("Google Cloud sign-in method") || running.output.includes("Continue with Google Cloud"))) {
      steps.cloud = true;
      write("\r");
      return;
    }
    if (steps.after === null) return;
    // Read whole: an escape can be cut between two pieces.
    const raw = [...(steps.after + chunk)];
    steps.after = raw.slice(Math.max(0, raw.length - 16000)).join("");
    const said = stripAnsi(steps.after);
    // (a line of its licences not listed is no failure, whatever it says: it goes on)
    const failed = said.split(/\r?\n/).find((l) => !l.includes(AGY_NO_LICENCES) && AGY_FAILURES.some((f) => l.includes(f)));
    if (failed !== undefined && (running.job.state === "verifying" || running.job.state === "needs_project")) {
      const line = failed.trim().replace(/^\[Auth Error\]\s*/, "").trim();
      return this.finish(profile, "failed", tr(running.lang, "station.login.agyFailed", { error: line.slice(0, 300) }));
    }
    // A plan to pick once its code went in (the unified sign-in's) is none this station answers either.
    if ((running.job.state === "verifying" || running.job.state === "needs_project") && AGY_PLAN_ASKS.some((s) => said.includes(s))) {
      return this.finish(profile, "failed", tr(running.lang, "station.login.agyUnsupportedMenu", { screen: agyScreen(said) }));
    }
    if (AGY_PAST_CODE.some((s) => said.includes(s))) steps.accepted = true;
    if (said.includes("Fetching licenses")) steps.fetched = true;
    // Each answer read off what it said since the last one: a menu answered is not answered again on its old words.
    const answer = (keys: () => void) => {
      steps.after = "";
      keys();
    };
    // What it asks now: of the questions still open in this state, the last in what it said (a stale redraw of an
    // earlier screen — Subscriptions' region or no-licence while backing out or switching to Pay As You Go — cannot
    // shadow a newer prompt or take Pay As You Go's region before its project is typed again).
    const wantRegions = steps.paidSent && steps.retyped ? 2 : 1;
    const canAnswer = (q: string): boolean => {
      if (q === AGY_ASKS[0]) return !steps.license;
      if (q === AGY_ASKS[1]) return (!steps.fetched && !steps.subscribed) || (steps.fetched && !steps.paid);
      if (q === AGY_ASKS[2]) return steps.regions < wantRegions && (!steps.paid || steps.paidSent);
      if (q === AGY_NO_LICENCE_THERE) return (!steps.back && !steps.paid) || (steps.paidSent && (!steps.back || steps.regions >= 2));
      if (q === AGY_ASKS[4]) {
        if (steps.back && !steps.paid) return !steps.backed;
        if (steps.paid) return steps.paidSent && (steps.back && steps.project !== null ? !steps.retyped : steps.project === null && running.job.state === "verifying");
        return steps.project === null && running.job.state === "verifying";
      }
      return false;
    };
    const asked = AGY_ASKS.filter(canAnswer)
      .map((q) => ({ q, at: said.lastIndexOf(q) }))
      .reduce((a, b) => (b.at > a.at ? b : a), { q: "", at: -1 });
    if (asked.at < 0) return;
    if (asked.q === AGY_ASKS[0]) {
      steps.license = true;
      return answer(() => write("\r"));
    }
    if (asked.q === AGY_ASKS[1]) {
      if (!steps.fetched && !steps.subscribed) {
        steps.subscribed = true;
        return answer(() => write("\r"));
      }
      steps.paid = true;
      return answer(() => second(() => {
        steps.paidSent = true;
        steps.after = "";
      }));
    }
    // Its region asked once on each way (Subscriptions', then Pay As You Go's), not again on the same screen drawn again.
    if (asked.q === AGY_ASKS[2]) {
      steps.regions = wantRegions;
      return answer(() => write("\r"));
    }
    if (asked.q === AGY_NO_LICENCE_THERE) {
      if (steps.paid) {
        const line = said.split(/\r?\n/).find((l) => l.includes(AGY_NO_LICENCE_THERE)) ?? AGY_NO_LICENCE_THERE;
        return this.finish(profile, "failed", tr(running.lang, "station.login.agyFailed", { error: line.trim().slice(0, 300) }));
      }
      steps.back = true;
      return answer(() => write("\u001b"));
    }
    if (asked.q === AGY_ASKS[4]) {
      // Gone back from the licence it could not have: on back to how to pay.
      if (steps.back && !steps.paid) {
        steps.backed = true;
        return answer(() => write("\u001b"));
      }
      if (steps.paid && steps.back && steps.project !== null) {
        steps.retyped = true;
        return answer(() => write(`${steps.project}\r`));
      }
      running.stop?.();
      running.stop = undefined;
      running.job.state = "needs_project";
      this.emit(profile);
    }
  }

  /// Whether it was cancelled: not one writing its sign-in now (`committing`), which ends as that write does.
  cancel(profile: string): boolean {
    if (this.jobs.get(profile)?.committing === true) return false;
    if (this.jobs.has(profile)) this.finish(profile, "cancelled", null);
    else if (this.finished.delete(profile)) this.emit(profile);
    return true;
  }

  /// Drops a finished sign-in record (for example once post-sign-in checks settle still needing login),
  /// leaving any newer sign-in untouched.
  clearFinished(profile: string, startedAt?: number) {
    const done = this.finished.get(profile);
    if (!done) return;
    if (startedAt !== undefined && done.startedAt !== startedAt) return;
    this.finished.delete(profile);
    this.emit(profile);
  }

  stopAll() {
    for (const id of [...this.jobs.keys()]) this.cancel(id);
  }

  /// Stops every sign-in and what waits on them.
  async close() {
    this.stopAll();
    await Promise.all([...this.kiroFiles.values()]);
    await this.background.close();
  }

  private output(profile: string, run: number, chunk: string) {
    const running = this.jobs.get(profile);
    if (!running || running.run !== run) return;
    // Read whole: an escape can be cut between two pieces.
    running.raw += chunk;
    const raw = [...running.raw];
    if (raw.length > 16000) running.raw = raw.slice(raw.length - 16000).join("");
    running.output = stripAnsi(running.raw);
    if (running.agy) {
      this.agyAnswer(profile, running, chunk);
      if (this.jobs.get(profile) !== running) return;
    }
    if (running.kiro) {
      this.kiroAnswer(profile, running);
      if (this.jobs.get(profile) !== running) return;
    }
    if (running.said !== undefined && running.job.state === "verifying") {
      const said = [...(running.said + chunk)];
      running.said = said.slice(Math.max(0, said.length - 4000)).join("");
      // It waits on for Enter and another code: ended here, saying what to paste.
      if (stripAnsi(running.said).toLowerCase().includes(CLAUDE_CODE_REFUSED)) return this.finish(profile, "failed", tr(running.lang, "station.login.claudeIncompleteCode"));
    }
    if (parse(running.job, running.output, running.kiro?.method, running.ultra)) this.emit(profile);
  }

  /// Run `run` of `profile`'s sign-in failed at its deadline, unless it is writing what it signed in with (`committing`):
  /// that write ends it.
  private failRun(profile: string, run: number, error: string) {
    const running = this.jobs.get(profile);
    if (running?.run === run && running.committing !== true) this.finish(profile, "failed", error);
  }

  /// `profile`'s sign-in ended for another, never one writing what it signed in with (refused then: LoginCommitting).
  private replace(profile: string) {
    if (this.jobs.get(profile)?.committing === true) throw new LoginCommitting();
    if (this.jobs.has(profile)) this.finish(profile, "cancelled", null, "replaced");
    else this.cancel(profile);
  }

  private finish(profile: string, state: LoginState, error: string | null, browserEnd?: PoolBrowserEnd) {
    const running = this.jobs.get(profile);
    if (!running) return;
    this.jobs.delete(profile);
    running.cancelTimer();
    running.stop?.();
    // (a command still running is waited for before its files are touched: `gone`)
    const gone = !running.exited && running.child ? new Promise<void>((done) => running.child!.once("close", () => done())) : Promise.resolve();
    if (!running.exited && running.child) {
      const child = running.child;
      // The Antigravity CLI does not end by itself once signed in, in a terminal of its own: the processes between
      // (macOS: a shell, `cat`, script) end with it, all of them found first, as they would be left behind.
      // Kiro's command itself, those between left to end after it: its files are put back once all are gone, and
      // Linux's `script`, told to end, first gives its command two seconds.
      if ((running.job.runtime === "agy" || running.kiro !== undefined) && child.pid !== undefined) {
        const pid = child.pid;
        const below = running.kiro !== undefined;
        void platform.descendants(pid).then((pids) => {
          for (const p of below && pids.length > 0 ? pids : [pid, ...pids]) {
            try {
              process.kill(p, "SIGTERM");
            } catch {}
          }
          if (!below) return;
          // One that does not end when told to is ended outright: its files wait on it.
          const stop = this.background.after(KIRO_END_MS, () => { // timer: a deadline for a command told to end
            for (const p of [pid, ...pids]) {
              try {
                process.kill(p, "SIGKILL");
              } catch {}
            }
          });
          void gone.then(stop);
        });
      } else {
        try {
          child.kill("SIGTERM");
        } catch {}
      }
    }
    if (running.opened) void rm(running.opened, { force: true }).catch(() => {});
    // Kiro's sign-in set aside as it started: removed once another took its place, put back on any other end, once
    // its command is gone (one still closing its database would take the log put back beside it for its own, and
    // remove it).
    if (running.kiro?.aside !== undefined) {
      const kiro = running.kiro;
      const { data } = kiro;
      void this.kiroFile(data, async () => {
        await gone;
        await (state === "done" && (await kiroSignedIn(data)) ? kiroDropAside(data) : kiroPutBack(data));
        if (kiro.createdMacHome !== undefined && !(await kiroSignedIn(data)) && !(await kiroHeld(data))) {
          await rm(kiro.createdMacHome, { recursive: true, force: true }).catch(() => {});
        }
      });
    }
    this.pages?.close(pageKey(profile), browserEnd ?? (state === "done" ? "done" : state === "cancelled" ? "cancelled" : "error"));
    this.finished.set(profile, { ...running.job, state, error });
    log.info("login", "login ended", { profile, state, error });
    this.emit(profile);
  }

  private emit(profile: string) {
    for (const listener of this.listeners) {
      try {
        listener(profile);
      } catch (e) {
        log.warn("login", "a login listener failed", { error: (e as Error).message });
      }
    }
  }

  /// Makes the directory whose `open` and `xdg-open` open nothing, put first on the login command's PATH
  /// (`noBrowserDir`); gives what `open` is to be called by (BROWSER). Each writes the pages it is given to the file
  /// STILLFAIL_LOGIN_OPENED names (on Windows it does nothing).
  private async noBrowser(): Promise<string> {
    await mkdir(this.noBrowserDir, { recursive: true });
    const script = `#!/bin/sh\n# A browser for a sign-in run by still.fail (station/src/accounts/login.ts): the page goes to the station.\n[ -n "$STILLFAIL_LOGIN_OPENED" ] || exit 0\nfor a in "$@"; do printf '%s\\n' "$a" >> "$STILLFAIL_LOGIN_OPENED"; done\nexit 0\n`;
    const [open] = await Promise.all(["open", "xdg-open"].map((name) => platform.makeCommandSoon(join(this.noBrowserDir, name), script, true)));
    return open!;
  }
}

/// Whether a Kiro sign-in is in its data directory.
const kiroSignedIn = (data: string) => access(join(data, KIRO_SIGN_IN[0]!)).then(() => true, () => false);
const kiroHeld = (data: string) => access(join(data, kiroAside(KIRO_SIGN_IN[0]!))).then(() => true, () => false);

/// Sets the Kiro sign-in in `data` aside. One still set aside (the station ended under a sign-in) is put back first:
/// that sign-in never came to be done.
export async function kiroSetAside(data: string): Promise<void> {
  await kiroPutBack(data);
  for (const name of KIRO_SIGN_IN) await rename(join(data, name), join(data, kiroAside(name))).catch(missing);
}

/// Puts the sign-in set aside back where it was, in place of whatever the sign-in given up left there (all of it: a
/// log left beside another database would be read into it). Nothing set aside: what is there stays.
export async function kiroPutBack(data: string): Promise<void> {
  if (!(await kiroHeld(data))) return;
  for (const name of KIRO_SIGN_IN) await rm(join(data, name), { force: true });
  for (const name of KIRO_SIGN_IN) await rename(join(data, kiroAside(name)), join(data, name)).catch(missing);
}

/// Removes the sign-in set aside: another took its place.
export async function kiroDropAside(data: string): Promise<void> {
  for (const name of KIRO_SIGN_IN) await rm(join(data, kiroAside(name)), { force: true });
}

const missing = (e: unknown) => {
  if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
};

/// Which way `kiro-cli login` says it took (`Select login method · Use with Google`, the line whole); "other" for one
/// not offered here; null while it has not said.
export function kiroChose(output: string): KiroMethod | "other" | null {
  const said = [...output.matchAll(/Select login method\s*·\s*Use with ([^\r\n]*)[\r\n]/g)].at(-1)?.[1]?.toLowerCase();
  if (said === undefined) return null;
  return said.includes("google") ? "google" : said.includes("github") ? "github" : said.includes("builder id") ? "builder-id" : "other";
}

/// Which way the sign-in link `kiro-cli login` gave is for (a link read whole: something follows it); null with none.
export function kiroLinked(output: string): KiroMethod | "other" | null {
  const words = output.split(/\s+/);
  // (the last word may still be coming)
  if (!/\s$/.test(output)) words.pop();
  const url = words.filter((w) => w.includes("https://")).map((w) => w.slice(w.indexOf("https://"))).find((u) => (u.includes("awsapps.com/") || u.includes("kiro.dev/")) && u.includes("device"));
  if (url === undefined) return null;
  return (["builder-id", "google", "github"] as const).find((m) => kiroLink(m, url)) ?? "other";
}

/// Whether `url` is where `kiro-cli login` sends a sign-in of this way: AWS's device page for Builder ID, Kiro's with
/// the provider named for Google and GitHub.
function kiroLink(method: KiroMethod, url: string): boolean {
  if (!url.includes("device")) return false;
  if (method === "builder-id") return url.includes("awsapps.com/");
  return url.includes("kiro.dev/") && new RegExp(`[?&]login_provider=${method}(&|#|$)`, "i").test(url);
}

/// Reads where to sign in from what the command said so far. Whether the job changed. `kiro`: the way a Kiro sign-in
/// was asked to sign in (a link of another way is not taken). `ultra`: a Google AI Ultra plan sign-in's harness (by
/// default, its runtime's where a subscription of it is the plan's with no plan named).
export function parse(job: LoginJob, output: string, kiro: KiroMethod = "builder-id", ultra: UltraHarness | undefined = ultraOf(job.runtime, { kind: "subscription" })): boolean {
  if (job.state !== "starting") return false;
  const urls = output
    .split(/\s+/)
    .filter((w) => w.includes("https://"))
    .map((w) => w.slice(w.indexOf("https://")));
  if (ultra !== undefined) {
    const url = urls.find(ultra.login.link);
    if (url !== undefined && output.toLowerCase().includes(ultra.login.waiting)) {
      job.url = url;
      job.state = "needs_code";
      return true;
    }
  } else if (job.runtime === "claude") {
    const url = urls.find((u) => u.includes("/oauth/authorize?") && !u.endsWith("?"));
    if (url !== undefined && output.toLowerCase().includes("paste code")) {
      job.url = url;
      job.state = "needs_code";
      return true;
    }
  } else if (job.runtime === "agy") {
    const url = urls.find((u) => u.startsWith("https://accounts.google.com/o/oauth2/") && u.includes("antigravity.google%2Foauth-callback"));
    if (url !== undefined && output.toLowerCase().includes("authorization code")) {
      job.url = url;
      job.state = "needs_code";
      return true;
    }
  } else if (job.runtime === "devin") {
    const url = urls.find((u) => u.startsWith("https://app.devin.ai/auth/cli/") && u.includes("code_challenge="));
    if (url !== undefined && output.toLowerCase().includes("paste it")) {
      job.url = url;
      job.state = "needs_code";
      return true;
    }
  } else if (job.runtime === "kiro") {
    const url = urls.find((u) => kiroLink(kiro, u));
    const code = deviceCode(output);
    if (url !== undefined && code !== null) {
      job.url = url;
      job.userCode = code;
      job.state = "needs_approval";
      return true;
    }
  } else {
    const site = job.runtime === "grok" ? "https://accounts.x.ai/" : "https://auth.openai.com/";
    const url = urls.find((u) => u.startsWith(site) && u.includes("device"));
    const code = deviceCode(output);
    if (url !== undefined && code !== null) {
      job.url = url;
      job.userCode = code;
      job.state = "needs_approval";
      return true;
    }
  }
  return false;
}

/// The code to type into `claude auth login` of what was pasted (trimmed): `code#state` as its page shows it, or the
/// address that page was at (`…/callback?code=…&state=…`), made `code#state`. Refused, saying what to paste instead,
/// where the command would not take it (no `#`, nothing on a side of it: it says so and waits on, 2.1.321) or where its
/// state is another sign-in's than `authUrl`'s.
export function claudeCodeOf(clean: string, authUrl: string | null, lang: Lang): string {
  let expected = "";
  try {
    expected = authUrl !== null ? (new URL(authUrl).searchParams.get("state")?.trim() ?? "") : "";
  } catch {}
  let pasted: URL | null = null;
  if (/^https?:\/\//i.test(clean)) {
    try {
      pasted = new URL(clean);
    } catch {}
  }
  let code: string;
  let state: string;
  if (pasted !== null) {
    // (the authorize link itself, pasted back, says `code=true` and the state: no code of the person's)
    const authorize = /\/authorize\/?$/.test(pasted.pathname);
    code = authorize ? "" : (pasted.searchParams.get("code")?.trim() ?? "");
    state = pasted.searchParams.get("state")?.trim() ?? "";
  } else {
    const parts = clean.split("#");
    if (parts.length !== 2) throw new Error(tr(lang, "station.login.claudeIncompleteCode"));
    code = parts[0]!.trim();
    state = parts[1]!.trim();
  }
  if (code === "" || state === "") throw new Error(tr(lang, "station.login.claudeIncompleteCode"));
  if (expected !== "" && state !== expected) throw new Error(tr(lang, "station.login.claudeWrongState"));
  return `${code}#${state}`;
}

/// The code Google gave an Antigravity CLI sign-in, read off the page its browser came back to
/// (https://antigravity.google/oauth-callback?code=…&state=…), when that is its sign-in's (`authUrl`'s `state`); else null.
export function agyCallbackCode(tabUrl: string | null, authUrl: string | null): string | null {
  if (tabUrl === null) return null;
  let back: URL;
  try {
    back = new URL(tabUrl);
  } catch {
    return null;
  }
  if (back.origin !== "https://antigravity.google" || back.pathname.replace(/\/+$/, "") !== "/oauth-callback") return null;
  const code = back.searchParams.get("code")?.trim() ?? "";
  if (code === "") return null;
  let state = "";
  try {
    state = authUrl !== null ? (new URL(authUrl).searchParams.get("state") ?? "") : "";
  } catch {}
  if (state !== "" && back.searchParams.get("state") !== state) return null;
  return code;
}

/// A one-time code like ABCD-12345: four capitals or digits, a dash, four to six more.
export function deviceCode(output: string): string | null {
  const code = (s: string, min: number, max: number) => s.length >= min && s.length <= max && /^[A-Z0-9]+$/.test(s);
  for (const word of output.split(/[^A-Za-z0-9_-]/)) {
    const parts = word.split("-");
    for (let i = 0; i + 1 < parts.length; i++) {
      if (code(parts[i]!, 4, 4) && code(parts[i + 1]!, 4, 6)) return `${parts[i]}-${parts[i + 1]}`;
    }
  }
  return null;
}

/// Drops terminal escapes (colours, cursor moves): ESC [ parameters letter; and ESC ] … ended by BEL or ESC \ (a
/// link's target, as Devin writes its sign-in page: the page's address is in the text too).
export function stripAnsi(text: string): string {
  let out = "";
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if (c === "\u001b" && chars[i + 1] === "]") {
      i += 1;
      while (i + 1 < chars.length && chars[i + 1] !== "\u0007" && !(chars[i + 1] === "\u001b" && chars[i + 2] === "\\")) i += 1;
      i += chars[i + 1] === "\u0007" ? 1 : 2;
      continue;
    }
    if (c === "\u001b" && chars[i + 1] === "[") {
      i += 1;
      while (i + 1 < chars.length) {
        const p = chars[i + 1]!;
        i += 1;
        if (/[A-Za-z]/.test(p)) break;
        if (!/[0-9;?]/.test(p)) break;
      }
      continue;
    }
    out += c;
  }
  return out;
}

/// What the Antigravity CLI shows last (its lines with words, the last few), said where its sign-in stopped after its
/// code: its menus are drawn in place, so the last lines are where it waits.
export function agyScreen(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => /[\p{L}\p{N}]/u.test(l));
  const said = lines.slice(Math.max(0, lines.length - 4)).join(" / ");
  const points = [...said];
  return points.length > 300 ? `…${points.slice(points.length - 300).join("")}` : said;
}

export function lastLines(output: string): string {
  return tailLines(output, 4, 600);
}
