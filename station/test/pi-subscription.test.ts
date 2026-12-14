// A Pi profile signed in to the Google AI Ultra plan (Pi 1.9.0's `google-ai-ultra` provider): the access it takes, the
// command a person is shown, the sign-in in a terminal of its own (against a stand-in `pi` saying what Pi 1.9.0 says),
// its check (`pi auth check`), its allowance, its sharing, and the failure that asks to sign in again; and that all of
// it follows the plan's table (accounts/ultra.ts), another harness's entry being all another needs.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { type LoginJob, LoginManager, parse } from "../src/accounts/login.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { ULTRA, ULTRA_PLAN, ULTRA_REAUTH_MS, type UltraHarness, noteUltraAccount, readUltraAccount, ultraAccountFile, ultraModel } from "../src/accounts/ultra.ts";
import { overview } from "../src/api/overview.ts";
import { Accounts, accountEmailSoon, isDefaultSubscriptionName } from "../src/accounts/index.ts";
import { accessKinds, checkProfile, loginCommand, runtimesOf, URLS } from "../src/accounts/profiles.ts";
import { checkQuota } from "../src/accounts/quota.ts";
import { piHome } from "../src/agents/pi.ts";
import { profileRuntimes } from "../src/agents/profiles.ts";
import { failureOf } from "../src/agents/runtime.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { stationLang, tr } from "../src/ops/i18n.ts";
import { platform, WINDOWS } from "../src/platform/index.ts";
import { shareRefusal, signInFiles } from "../src/share/index.ts";
import { Store } from "../src/store/store.ts";
import { exe, machine, temp, upon } from "./accounts-fakes.ts";

const NO_TERMINAL = WINDOWS && "no terminal to sign in in";

/// Its link as Pi 1.9.0 prints it: Google's, coming back to Pi's own loopback port, asking for the plan's allowance.
const LINK = "https://accounts.google.com/o/oauth2/v2/auth?client_id=c&redirect_uri=http%3A%2F%2F127.0.0.1%3A4567%2Foauth2callback&response_type=code&scope=openid+email+profile+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fgenerative-language.peruserquota&state=s1";
const SAID = [
  "Open this URL to sign in:",
  `  ${LINK}`,
  "Requests on the Google AI Ultra plan follow Google's Unpaid Services terms: Google may log and review prompts and responses.",
  "  Unpaid Services terms: https://ai.google.dev/gemini-api/terms#unpaid-services",
  "Continue with Google in your browser. If the browser is on another machine, paste the final URL from its address bar here: (http://127.0.0.1:4567/oauth2callback): ",
].join("\n");

/// A stand-in `pi`: what it was run with goes to $FAKE_DUMP; `auth check` answers by `<dir>/state`; `auth login` says
/// what Pi 1.9.0 says (an older Pi's refusal where $FAKE_PI is `old`), takes the final URL of this sign-in (`state=s1`).
const FAKE_PI = `#!/bin/sh
printf '%s\\n' "$*|$PI_CODING_AGENT_DIR|$PI_TELEMETRY|$PI_SKIP_VERSION_CHECK|\${GEMINI_API_KEY-unset}|\${PI_CODING_AGENT_SESSION_DIR-unset}" >> "\${FAKE_DUMP:-/dev/null}"
if [ "$1" = auth ] && [ "$2" = check ]; then
  case "$(cat "$PI_CODING_AGENT_DIR/state" 2>/dev/null)" in
    ready) echo '{"status":"ready","provider":"google-ai-ultra"}'; exit 0;;
    invalid) echo '{"status":"invalid","provider":"google-ai-ultra","reason":"refresh_failed"}'; exit 2;;
    old) echo '{"status":"not_ready","provider":"google-ai-ultra","reason":"provider_not_found"}'; exit 1;;
    unreachable) echo '{"status":"invalid","provider":"google-ai-ultra","reason":"invalid_state"}'; exit 2;;
    ancient) echo 'Error: Unknown auth command "check". Use "pi auth print-api-key".' >&2; exit 2;;
    pre087) echo 'Error: Unknown option: --json' >&2; exit 1;;
    broken) echo 'something broke' >&2; exit 3;;
  esac
  echo '{"status":"not_ready","provider":"google-ai-ultra","reason":"credentials_not_configured"}'; exit 1
fi
if [ "$FAKE_PI" = old ]; then echo 'Unknown provider "google-ai-ultra".' >&2; echo 'Providers: anthropic, google' >&2; exit 1; fi
if [ "$FAKE_PI" = ancient ]; then echo 'Error: Unknown auth command "login". Use "pi auth print-api-key" or "pi auth check".' >&2; exit 1; fi
if [ "$FAKE_PI" = pre087 ]; then printf 'No API key found for the selected model.\n\nUse /login to log into a provider via OAuth or API key.\n' >&2; exit 1; fi
cat <<'EOF'
${SAID}
EOF
IFS= read -r line
case "$line" in
  *state=s1*) mkdir -p "$PI_CODING_AGENT_DIR"; echo ready > "$PI_CODING_AGENT_DIR/state"; echo 'Google AI Ultra plan connected. Credentials saved to auth.json'; exit 0;;
esac
echo 'Failed to log in to Google AI Ultra: Sign-in state mismatch' >&2
exit 1
`;

const job = (): LoginJob => ({ profile: "p", runtime: "pi", state: "starting", url: null, userCode: null, error: null, startedAt: 0, expiresAt: 0 });

test("Pi takes the Google AI Ultra plan as its subscription, first; DeepSeek Harness still none", () => {
  assert.deepEqual(accessKinds("pi"), ["subscription", "opencode-go", "anthropic-api", "api-provider", "env"]);
  assert.deepEqual(accessKinds("dsh"), ["opencode-go", "anthropic-api", "api-provider", "env"]);
  assert.deepEqual(runtimesOf("subscription", "pi"), ["pi"]);
  assert.deepEqual(runtimesOf("subscription", "dsh"), []);
  assert.deepEqual(profileRuntimes({ id: "p", runtime: "pi", home: "/h", access: { kind: "subscription" } }), ["pi"]);
  assert.equal(loginCommand("pi", "/h"), `PI_CODING_AGENT_DIR=${piHome("/h")} pi auth login google-ai-ultra`);
});

test("Pi's sign-in is read off what it says: its link once it asks for the final URL, an older Pi's refusal", () => {
  const j = job();
  assert.equal(parse(j, SAID.slice(0, SAID.indexOf("Continue with"))), false, "not before it asks");
  assert.equal(parse(j, SAID), true);
  assert.deepEqual([j.state, j.url], ["needs_code", LINK]);
  const other = job();
  assert.equal(parse(other, SAID.replace("generative-language.peruserquota", "cloud-platform")), false, "another Google sign-in's link is not its");
  const tooOld = ULTRA.pi!.login.tooOld;
  assert.equal(tooOld('Unknown provider "google-ai-ultra".\nProviders: anthropic, google'), true);
  assert.equal(tooOld("Provider google-ai-ultra not found"), true);
  assert.equal(tooOld('Error: Unknown auth command "login". Use "pi auth print-api-key" or "pi auth check".'), true, "Pi 0.87 to 1.5");
  assert.equal(tooOld("No API key found for the selected model.\n\nUse /login to log into a provider via OAuth or API key."), true, "Pi before 0.87 (login)");
  assert.equal(tooOld("Error: Unknown option: --json"), true, "Pi before 0.87 (check)");
  assert.equal(tooOld("Failed to log in to Google AI Ultra: Sign-in state mismatch"), false);
});

test("Pi's check says ready with the plan's models, signed out or invalid as a sign-in, an older Pi as one to update", async () => {
  const m = machine({ pi: FAKE_PI });
  const home = join(m.home, "profile");
  const dump = join(m.home, "dump");
  const env = { ...m.env, FAKE_DUMP: dump, GEMINI_API_KEY: "g", PI_CODING_AGENT_SESSION_DIR: "/s" };
  const check = () => checkProfile({ runtime: "pi", kind: "subscription", key: "", via: {}, home, env, machine: false, lang: "en" });
  const state = (s: string) => writeFileSync(join(piHome(home), "state"), s);
  const signedOut = await check();
  assert.deepEqual([signedOut.state, signedOut.detail, signedOut.models], ["login", tr("en", "station.profile.signedOut"), null]);
  mkdirSync(piHome(home), { recursive: true });
  state("ready");
  const ready = await check();
  assert.deepEqual([ready.state, ready.detail, ready.models], ["ok", tr("en", "station.profile.signedIn"), ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"]]);
  state("invalid");
  assert.equal((await check()).state, "login");
  state("old");
  const old = await check();
  assert.deepEqual([old.state, old.detail], ["failed", tr("en", "station.login.ultraTooOld", { runtime: "Pi", version: "1.9.0" })]);
  state("ancient");
  const ancient = await check();
  assert.deepEqual([ancient.state, ancient.detail], ["failed", tr("en", "station.login.ultraTooOld", { runtime: "Pi", version: "1.9.0" })], "one with no `auth check` at all");
  state("pre087");
  const pre087 = await check();
  assert.deepEqual([pre087.state, pre087.detail], ["failed", tr("en", "station.login.ultraTooOld", { runtime: "Pi", version: "1.9.0" })], "one before 0.87 refusing `--json`");
  // Its sign-in not renewed (`invalid_state`: the network, Google's 5xx, or the grant over, which Pi does not tell
  // apart): a failed check saying what to do either way, then what Pi said.
  state("unreachable");
  const unreachable = await check();
  assert.equal(unreachable.state, "failed");
  assert.equal(unreachable.detail, `${tr("en", "station.profile.ultraRefreshFailed", { runtime: "Pi" })}\n{"status":"invalid","provider":"google-ai-ultra","reason":"invalid_state"}`);
  state("broken");
  const broken = await check();
  assert.equal(broken.state, "failed");
  assert.match(broken.detail, /something broke/);
  // Run in the profile's Pi directory, with no other directory or key.
  const runs = readFileSync(dump, "utf8").trim().split("\n");
  assert.ok(runs.every((l) => l === `auth check --provider google-ai-ultra --json|${piHome(home)}|0|1|unset|unset`), runs.join("\n"));
});

test("its allowance has nothing to read; it is never shared; its plan's sign-in running out asks to sign in again", async () => {
  const profile = { id: "p", runtime: "pi", home: "/h", access: { kind: "subscription" } } as never;
  const q = await checkQuota(profile, {}, undefined, undefined, "en");
  assert.deepEqual([q.state, q.detail], ["unsupported", null]);
  assert.equal(shareRefusal({ id: "p", runtime: "pi", access: { kind: "subscription" } }), "a Google AI Ultra sign-in cannot be shared with other stations yet");
  assert.equal(shareRefusal({ id: "p", runtime: "pi", access: { kind: "opencode-go", key: "k" } }), null, "a key's is as before");
  assert.equal(failureOf("Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again."), "auth");
});

test("Pi's sign-in runs in a terminal of its own: the final URL pasted back is typed in, a wrong one fails with what Pi said, an older Pi says to update", { skip: NO_TERMINAL }, async () => {
  const m = machine({ pi: FAKE_PI });
  const home = join(m.home, "profile");
  const dump = join(m.home, "dump");
  let env: Record<string, string> = { ...m.env, FAKE_DUMP: dump, GEMINI_API_KEY: "g", PI_CODING_AGENT_DIR: "/mine" };
  const logins = new LoginManager(join(m.home, "data"), { claude: "claude", codex: "codex", pi: exe(join(m.bin, "pi")) }, () => env);
  const reached = (state: string) => upon((wake) => logins.changes(wake), () => (logins.get("p")?.state === state ? logins.get("p")! : undefined), state);
  try {
    await logins.start({ id: "p", runtime: "pi", home }, "en");
    assert.equal((await reached("needs_code")).url, LINK);
    await logins.submitCode("p", "http://127.0.0.1:4567/oauth2callback?state=other&code=c", "en");
    assert.match((await reached("failed")).error ?? "", /Failed to log in to Google AI Ultra: Sign-in state mismatch$/, "with what Pi said");
    await logins.start({ id: "p", runtime: "pi", home }, "en");
    await reached("needs_code");
    await logins.submitCode("p", " http://127.0.0.1:4567/oauth2callback?state=s1&code=c ", "en");
    await reached("done");
    assert.equal(readFileSync(join(piHome(home), "state"), "utf8").trim(), "ready", "signed in where its sessions read it");
    const runs = readFileSync(dump, "utf8").trim().split("\n");
    assert.ok(runs.every((l) => l === `auth login google-ai-ultra|${piHome(home)}|0|1|unset|unset`), runs.join("\n"));
    for (const version of ["old", "ancient", "pre087"]) {
      env = { ...env, FAKE_PI: version };
      await logins.start({ id: "p", runtime: "pi", home }, "en");
      assert.equal((await reached("failed")).error, tr("en", "station.login.ultraTooOld", { runtime: "Pi", version: "1.9.0" }), version);
    }
  } finally {
    await logins.close();
  }
});

test("where there is no terminal for Pi's sign-in, it fails at once and says so", async () => {
  const terminal = platform.terminalSoon;
  platform.terminalSoon = async () => null;
  const logins = new LoginManager(temp("pi-no-terminal"), { claude: "claude", codex: "codex", pi: "pi" });
  try {
    const job = await logins.start({ id: "nt", runtime: "pi", home: join(temp("pi-no-terminal-home"), "h") }, "en");
    assert.deepEqual([job.state, job.error], ["failed", tr("en", "station.login.ultraNoTerminal", { runtime: "Pi" })]);
  } finally {
    platform.terminalSoon = terminal;
    await logins.close();
  }
});

test("a Pi account through the accounts: `login.new` with the plan makes a Google AI Ultra plan profile keeping it, named so; one naming no plan (a core from before) is the plan's too; another plan is refused", { skip: NO_TERMINAL }, async () => {
  const m = machine({ pi: FAKE_PI });
  const dir = temp("pi-accounts");
  const store = Store.open(":memory:", null);
  const config = new ConfigFile(dir);
  const accounts = new Accounts({
    data: dir,
    store,
    config,
    machine: null,
    checkOnStart: false,
    loginCommands: { claude: "claude", codex: "codex", pi: exe(join(m.bin, "pi")) },
    check: async () => ({ state: "ok", detail: "ok", models: null, checkedAt: 0 }),
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
  });
  const viewer = { email: "owner@example.com" } as never;
  accounts.start();
  try {
    await assert.rejects(accounts.newLogin({ runtime: "pi", plan: "chatgpt" }, viewer, "en"), /unknown plan "?chatgpt"? for pi/);
    await assert.rejects(accounts.newLogin({ runtime: "claude", plan: ULTRA_PLAN }, viewer, "en"), /unknown plan google-ai-ultra for claude/);
    await assert.rejects(accounts.newLogin({ runtime: "dsh" }, viewer, "en"), /unknown runtime dsh/, "non-subscription runtime refused instead of falling through to codex");
    await assert.rejects(accounts.newLogin({ runtime: "fx" }, viewer, "en"), /unknown runtime fx/, "planless fx refused");
    const direct = await accounts.logins.start({ id: "bad", runtime: "dsh", home: join(dir, "bad") }, "en");
    assert.deepEqual([direct.state, direct.error], ["failed", "unknown runtime dsh"]);
    const ovViewer = { sub: "s", email: "owner@example.com", name: "O", role: "owner" as const, workspace: "ws", device: "d", home: true };
    const ov = await overview({ store, hub: { processes: () => [], config: () => ({ dataDir: dir }) } as never, cloud: { state: null, membership: () => null, reached: true } as never, config: () => config.raw(), accounts }, ovViewer, "en") as { ultraRuntimes?: string[] };
    assert.deepEqual(ov.ultraRuntimes, Object.keys(ULTRA), "overview advertises supported ultraRuntimes");
    const noAccounts = await overview({ store, hub: { processes: () => [], config: () => ({ dataDir: dir }) } as never, cloud: { state: null, membership: () => null, reached: true } as never, config: () => config.raw() }, ovViewer, "en") as { ultraRuntimes?: string[] };
    assert.deepEqual(noAccounts.ultraRuntimes, [], "overview without accounts advertises none");
    const { id } = await accounts.newLogin({ runtime: "pi", plan: ULTRA_PLAN }, viewer, "en");
    const asked = await upon((wake) => accounts.logins.changes(wake), () => (accounts.logins.get(id)?.state === "needs_code" ? accounts.logins.get(id)! : undefined), "its link");
    assert.equal(asked.url, LINK);
    const made = upon((wake) => config.listen(wake), () => (config.raw().profiles ?? [])[0], "the profile made");
    await accounts.logins.submitCode(id, "http://127.0.0.1:4567/oauth2callback?state=s1&code=c", "en");
    const profile = await made;
    assert.deepEqual([profile.runtime, profile.access, profile.name], ["pi", { kind: "subscription", plan: ULTRA_PLAN }, tr(stationLang(), "station.profile.ultraSubscription", { runtime: "Pi" })]);
    assert.equal(readFileSync(join(piHome(join(dir, profile.home)), "state"), "utf8").trim(), "ready", "its sign-in moved with its home");
    // A core from before `plan` names the runtime alone: the plan's still, and kept so.
    const old = await accounts.newLogin({ runtime: "pi" }, viewer, "en");
    await upon((wake) => accounts.logins.changes(wake), () => accounts.logins.get(old.id)?.state === "needs_code" || undefined, "its link");
    const second = upon((wake) => config.listen(wake), () => (config.raw().profiles ?? [])[1], "the second profile made");
    await accounts.logins.submitCode(old.id, "http://127.0.0.1:4567/oauth2callback?state=s1&code=c", "en");
    assert.deepEqual((await second).access, { kind: "subscription", plan: ULTRA_PLAN });
  } finally {
    await accounts.close();
    store.close();
  }
});

test("a Pi subscription naming no plan (one made before `plan`) is the plan's: checked, allowance, sharing and command as one naming it", async () => {
  const m = machine({ pi: FAKE_PI });
  const home = join(m.home, "profile");
  mkdirSync(piHome(home), { recursive: true });
  writeFileSync(join(piHome(home), "state"), "ready");
  for (const access of [{ kind: "subscription" }, { kind: "subscription", plan: ULTRA_PLAN }]) {
    const profile = { id: "p", runtime: "pi", home, access } as never;
    const c = await checkProfile({ runtime: "pi", kind: "subscription", key: "", via: {}, profile, home, env: m.env, machine: false, lang: "en" });
    assert.equal(c.state, "ok");
    assert.equal((await checkQuota(profile, {}, undefined, undefined, "en")).state, "unsupported");
    assert.equal(shareRefusal({ runtime: "pi", access }), "a Google AI Ultra sign-in cannot be shared with other stations yet");
    assert.deepEqual(signInFiles({ runtime: "pi", access }), ["pi/auth.json", "pi/account.json"]);
    assert.equal(loginCommand("pi", "/h", false, undefined, (access as { plan?: string }).plan), `PI_CODING_AGENT_DIR=${piHome("/h")} pi auth login google-ai-ultra`);
  }
  // Another plan is no such sign-in, and config.json refuses it, as it refuses the plan on a runtime without one.
  const profile = { id: "p", runtime: "pi", home, access: { kind: "subscription", plan: "chatgpt" } } as never;
  assert.deepEqual(signInFiles({ runtime: "pi", access: { kind: "subscription", plan: "chatgpt" } }), []);
  assert.deepEqual(signInFiles({ runtime: "pi", access: { kind: "env" } }), []);
  assert.equal((await checkQuota(profile, {}, undefined, undefined, "en")).state, "unsupported");
  assert.throws(() => checkConfig({ profiles: [{ id: "p", home: "h", runtime: "pi", access: { kind: "subscription", plan: "chatgpt" } }] }, "/x"), /pi cannot use plan "chatgpt"/);
  assert.throws(() => checkConfig({ profiles: [{ id: "p", home: "h", runtime: "claude", access: { kind: "subscription", plan: ULTRA_PLAN } }] }, "/x"), /claude cannot use plan "google-ai-ultra"/);
  checkConfig({ profiles: [{ id: "p", home: "h", runtime: "pi", access: { kind: "subscription", plan: ULTRA_PLAN } }, { id: "q", home: "h2", runtime: "pi", access: { kind: "subscription" } }] }, "/x");
});

test("the plan's table drives it all: another harness's entry gives its runtime the access, command, sign-in, check, name and session model", async () => {
  // Hermes Agent as if it signed in to the plan, by a stand-in speaking as Pi does but without a terminal, its
  // directory hermes-ultra/ (none of this is wired up for Hermes Agent: only the table says so here).
  const m = machine({ pi: FAKE_PI });
  const harness: UltraHarness = {
    ...ULTRA.pi!,
    planless: false,
    minVersion: "9.9.9",
    command: "pi",
    dir: (home) => join(home, "hermes-ultra"),
    signInFiles: ["hermes-ultra/auth.json"],
    login: { ...ULTRA.pi!.login, terminal: false },
    sessionModel: (model) => `ultra:${model}`,
  };
  assert.equal(accessKinds("hermes").includes("subscription"), false);
  ULTRA.hermes = harness;
  try {
    assert.deepEqual(accessKinds("hermes"), ["subscription", "env"]);
    assert.deepEqual(runtimesOf("subscription", "hermes"), ["hermes"]);
    assert.equal(loginCommand("hermes", "/h", false, undefined, ULTRA_PLAN), `PI_CODING_AGENT_DIR=${join("/h", "hermes-ultra")} pi auth login google-ai-ultra`);
    assert.equal(loginCommand("hermes", "/h"), "", "Hermes Agent has other subscriptions to mean: none named is not the plan's");
    assert.equal(ultraModel(harness, undefined), "ultra:gemini-4-hydrogen");
    assert.equal(isDefaultSubscriptionName({ runtime: "hermes", name: tr("en", "station.profile.ultraSubscription", { runtime: "Hermes Agent" }), access: { kind: "subscription", plan: ULTRA_PLAN } }), true);
    assert.equal(shareRefusal({ runtime: "hermes", access: { kind: "subscription", plan: ULTRA_PLAN } }), "a Google AI Ultra sign-in cannot be shared with other stations yet");
    assert.deepEqual(signInFiles({ runtime: "hermes", access: { kind: "subscription", plan: ULTRA_PLAN } }), ["hermes-ultra/auth.json"]);
    assert.deepEqual(signInFiles({ runtime: "hermes", access: { kind: "subscription" } }), []);
    checkConfig({ profiles: [{ id: "h", home: "h", runtime: "hermes", access: { kind: "subscription", plan: ULTRA_PLAN } }] }, "/x");
    // Its sign-in, no terminal: its link, the final URL pasted (typed with a newline), its directory signed in.
    const home = join(m.home, "hermes-profile");
    const logins = new LoginManager(join(m.home, "data"), { claude: "claude", codex: "codex", hermes: exe(join(m.bin, "pi")) }, () => m.env);
    const reached = (state: string) => upon((wake) => logins.changes(wake), () => (logins.get("h")?.state === state ? logins.get("h")! : undefined), state);
    try {
      await logins.start({ id: "h", runtime: "hermes", home, plan: ULTRA_PLAN }, "en");
      assert.equal((await reached("needs_code")).url, LINK);
      await logins.submitCode("h", "http://127.0.0.1:4567/oauth2callback?state=s1&code=c", "en");
      await reached("done");
    } finally {
      await logins.close();
    }
    assert.equal(readFileSync(join(home, "hermes-ultra", "state"), "utf8").trim(), "ready");
    const profile = { id: "h", runtime: "hermes", home, access: { kind: "subscription", plan: ULTRA_PLAN } } as never;
    const c = await checkProfile({ runtime: "hermes", kind: "subscription", key: "", via: {}, profile, home, env: m.env, machine: false, lang: "en" });
    assert.deepEqual([c.state, c.models], ["ok", [...harness.models]]);
    writeFileSync(join(home, "hermes-ultra", "state"), "old");
    const old = await checkProfile({ runtime: "hermes", kind: "subscription", key: "", via: {}, profile, home, env: m.env, machine: false, lang: "en" });
    assert.equal(old.detail, tr("en", "station.login.ultraTooOld", { runtime: "Hermes Agent", version: "9.9.9" }));
    assert.deepEqual([
      (await checkQuota(profile, {}, undefined, undefined, "en")).state,
      (await checkQuota(profile, {}, undefined, undefined, "en")).detail,
    ], ["unsupported", null]);
  } finally {
    delete ULTRA.hermes;
  }
});

test("Pi check fetches Google account email via userinfo, persists account.json, seeds signedInAt, and reports 7-day reauthAt", async () => {
  const m = machine({ pi: FAKE_PI });
  const home = join(m.home, "profile");
  mkdirSync(piHome(home), { recursive: true });
  writeFileSync(join(piHome(home), "state"), "ready");
  writeFileSync(join(piHome(home), "auth.json"), JSON.stringify({ "google-ai-ultra": { type: "oauth", access: "tok-123", refresh: "ref-1", expires: 9999999999999 } }));
  let authHeader = "";
  let failUserinfo = false;
  const server = createServer((req, res) => {
    authHeader = String(req.headers.authorization ?? "");
    if (failUserinfo) {
      res.writeHead(503);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ email: "user@example.com" }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  const googleUserinfo = `http://127.0.0.1:${addr.port}/userinfo`;
  try {
    const first = await checkProfile({
      runtime: "pi",
      kind: "subscription",
      key: "",
      via: {},
      home,
      env: m.env,
      machine: false,
      lang: "en",
      urls: { ...URLS, googleUserinfo },
    });
    assert.equal(authHeader, "Bearer tok-123");
    assert.equal(first.state, "ok");
    assert.equal(first.detail, `${tr("en", "station.profile.signedIn")}${tr("en", "station.list.comma")}user@example.com`);
    assert.equal(typeof first.reauthAt, "number");
    const saved = await readUltraAccount(ULTRA.pi!, home);
    assert.equal(saved.email, "user@example.com");
    assert.equal(typeof saved.signedInAt, "number");
    assert.equal(first.reauthAt, saved.signedInAt! + ULTRA_REAUTH_MS);
    assert.equal(await accountEmailSoon("pi", home), "user@example.com");
    assert.equal(readFileSync(ultraAccountFile(ULTRA.pi!, home), "utf8").includes("user@example.com"), true);

    // Offline userinfo keeps cached email and signedInAt across subsequent checks.
    failUserinfo = true;
    const second = await checkProfile({
      runtime: "pi",
      kind: "subscription",
      key: "",
      via: {},
      home,
      env: m.env,
      machine: false,
      lang: "en",
      urls: { ...URLS, googleUserinfo },
    });
    assert.equal(second.state, "ok");
    assert.equal(second.detail, `${tr("en", "station.profile.signedIn")}${tr("en", "station.list.comma")}user@example.com`);
    assert.equal(second.reauthAt, first.reauthAt);

    // Explicit re-sign-in timestamp updates reauthAt by 7 days.
    const renewedAt = 1_800_000_000_000;
    await noteUltraAccount(ULTRA.pi!, home, { signedInAt: renewedAt });
    const third = await checkProfile({
      runtime: "pi",
      kind: "subscription",
      key: "",
      via: {},
      home,
      env: m.env,
      machine: false,
      lang: "en",
      urls: { ...URLS, googleUserinfo },
    });
    assert.equal(third.reauthAt, renewedAt + ULTRA_REAUTH_MS);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
