// Signing in from the pages, and the machine's own logins: with stand-in CLIs in
// temp homes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeCodeOf, deviceCode, kiroChose, kiroLinked, lastLines, type LoginJob, LoginManager, type LoginState, parse, stripAnsi, VERIFY_WAIT_MS } from "../src/accounts/login.ts";
import { Accounts } from "../src/accounts/index.ts";
import { checkProfile, loginCommand } from "../src/accounts/profiles.ts";
import { kiroAccountFile, kiroData, KiroDriver, kiroHome, kiroMacAuthHome, kiroMethodNoted, kiroMethodOf, kiroNotedIn, kiroWhoami, noteKiroAccount } from "../src/agents/kiro.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store } from "../src/store/store.ts";
import { MachineLogins } from "../src/accounts/machine.ts";
import { linkCodexAuthSoon } from "../src/agents/machine-logins.ts";
import { approval, exe, fakeBrowser, fakeKiro, fakeLogin, idToken, machine, sameAs, script, temp, upon } from "./accounts-fakes.ts";
import { platform, WINDOWS } from "../src/platform/index.ts";
import { callbackError } from "../src/ops/command-output.ts";
import { tr } from "../src/ops/i18n.ts";
import { testClock } from "./hub-fakes.ts";

test("a subscription sign-in relays the link, the code and the result", async () => {
  const dir = temp("login");
  const fake = join(dir, "fake-login");
  const approved = approval(dir);
  script(fake, fakeLogin(approved.path));
  const logins = new LoginManager(dir, { claude: exe(fake), codex: exe(fake) });
  const heard: string[] = [];
  logins.changes((id) => heard.push(id));
  const wait = (profile: string, state: LoginState) =>
    upon((wake) => logins.changes(wake), () => (logins.get(profile)?.state === state ? logins.get(profile) : undefined), `${profile} ${state}`);
  try {
    const sub = { id: "sub", runtime: "claude" as const, home: join(dir, "homes", "sub") };
    await logins.start(sub, "zh");
    const job = await wait("sub", "needs_code");
    assert.ok(job.url!.startsWith("https://claude.com/cai/oauth/authorize?"), JSON.stringify(job));
    assert.equal(heard[0], "sub");
    await logins.submitCode("sub", "wrong#y", "zh");
    assert.ok((await wait("sub", "failed")).error!.includes("invalid code"));
    await assert.rejects(logins.submitCode("sub", "x", "zh"), /未在等待授权码/);
    await logins.start(sub, "zh");
    await wait("sub", "needs_code");
    await assert.rejects(logins.submitCode("sub", "  ", "zh"), /空/);
    await logins.submitCode("sub", " good-code#y ", "zh");
    await wait("sub", "done");

    const cxs = { id: "cxs", runtime: "codex" as const, home: join(dir, "homes", "cxs") };
    await logins.start(cxs, "zh");
    const device = await wait("cxs", "needs_approval");
    assert.deepEqual([device.url, device.userCode], ["https://auth.openai.com/codex/device", "ABCD-12345"]);
    await approved.approve();
    await wait("cxs", "done");
    const doneCxs = logins.get("cxs")!;
    assert.equal(doneCxs.state, "done");
    // clearFinished ignores a mismatched startedAt and clears a matching finished job.
    logins.clearFinished("cxs", doneCxs.startedAt - 1);
    assert.equal(logins.get("cxs")?.state, "done");
    const beforeClear = heard.length;
    logins.clearFinished("cxs", doneCxs.startedAt);
    assert.equal(logins.get("cxs"), null);
    assert.equal(heard[beforeClear], "cxs");
    // cancel() on an already-finished job clears it and notifies listeners (FB-64).
    const beforeCancel = heard.length;
    logins.cancel("sub");
    assert.equal(logins.get("sub"), null);
    assert.equal(heard[beforeCancel], "sub");

    // A cancelled sign-in stops its command and says so.
    await logins.start(sub, "zh");
    await wait("sub", "needs_code");
    logins.cancel("sub");
    assert.equal(logins.get("sub")!.state, "cancelled");

    // A command that cannot run is a failed sign-in that says why.
    const none = new LoginManager(dir, { claude: join(dir, "no-such-command"), codex: "x" });
    const failed = await none.start(sub, "zh");
    assert.equal(failed.state, "failed");
    assert.ok(failed.error!.startsWith("无法运行登录命令"), failed.error!);
    await none.close();
  } finally {
    await logins.close();
  }
});

test("Claude's code is checked before it goes in: one it would not take is refused saying what to paste, the sign-in still waiting for a code", async () => {
  const dir = temp("login");
  const fake = join(dir, "fake-login");
  script(fake, fakeLogin());
  const logins = new LoginManager(dir, { claude: exe(fake), codex: exe(fake) });
  const wait = (profile: string, state: LoginState) =>
    upon((wake) => logins.changes(wake), () => (logins.get(profile)?.state === state ? logins.get(profile) : undefined), `${profile} ${state}`);
  try {
    const sub = { id: "sub", runtime: "claude" as const, home: join(dir, "homes", "sub") };
    await logins.start(sub, "zh");
    await wait("sub", "needs_code");
    // Only what precedes `#`: refused, the same sign-in still waiting; its command still running.
    await assert.rejects(logins.submitCode("sub", "good-code", "zh"), { message: tr("zh", "station.login.claudeIncompleteCode") });
    await assert.rejects(logins.submitCode("sub", "good-code#", "zh"), { message: tr("zh", "station.login.claudeIncompleteCode") });
    await assert.rejects(logins.submitCode("sub", "#y", "zh"), { message: tr("zh", "station.login.claudeIncompleteCode") });
    await assert.rejects(logins.submitCode("sub", "a#b#y", "zh"), { message: tr("zh", "station.login.claudeIncompleteCode") });
    // Another sign-in's: refused, saying where the new one is.
    await assert.rejects(logins.submitCode("sub", "good-code#other", "en"), { message: tr("en", "station.login.claudeWrongState") });
    assert.equal(logins.get("sub")!.state, "needs_code");
    // The whole code then signs in on the same sign-in, with no new link.
    await logins.submitCode("sub", "good-code#y", "zh");
    await wait("sub", "done");

    // The address its page was at, pasted: its code and state taken out of it.
    await logins.start(sub, "zh");
    await wait("sub", "needs_code");
    await assert.rejects(logins.submitCode("sub", "https://platform.claude.com/oauth/code/callback?code=good-code", "zh"), { message: tr("zh", "station.login.claudeIncompleteCode") });
    await assert.rejects(logins.submitCode("sub", "https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y", "zh"), { message: tr("zh", "station.login.claudeIncompleteCode") });
    await assert.rejects(logins.submitCode("sub", "https://platform.claude.com/oauth/code/callback?code=good-code&state=other", "zh"), { message: tr("zh", "station.login.claudeWrongState") });
    await logins.submitCode("sub", " https://platform.claude.com/oauth/code/callback?code=good-code&state=y ", "zh");
    await wait("sub", "done");
  } finally {
    await logins.close();
  }
});

test("a code Claude's command says it would not take, or one it says nothing of, ends the sign-in saying to start again", async () => {
  const dir = temp("login");
  const fake = join(dir, "fake-login");
  script(fake, fakeLogin());
  const time = testClock();
  const logins = new LoginManager(dir, { claude: exe(fake), codex: exe(fake) }, undefined, time.clock);
  const wait = (profile: string, state: LoginState) =>
    upon((wake) => logins.changes(wake), () => (logins.get(profile)?.state === state ? logins.get(profile) : undefined), `${profile} ${state}`);
  try {
    const sub = { id: "sub", runtime: "claude" as const, home: join(dir, "homes", "sub") };
    await logins.start(sub, "zh");
    await wait("sub", "needs_code");
    await logins.submitCode("sub", "refused#y", "zh");
    assert.equal((await wait("sub", "failed")).error, tr("zh", "station.login.claudeIncompleteCode"));

    await logins.start(sub, "zh");
    await wait("sub", "needs_code");
    await logins.submitCode("sub", "silent#y", "zh");
    assert.equal(logins.get("sub")!.state, "verifying");
    await time.adjust(VERIFY_WAIT_MS - 1);
    assert.equal(logins.get("sub")!.state, "verifying");
    await time.adjust(1);
    assert.equal((await wait("sub", "failed")).error, tr("zh", "station.login.verifyTimedOut"));
  } finally {
    await logins.close();
  }
});

test("Claude's pasted code is read as its command takes it", () => {
  const auth = "https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=st8";
  assert.equal(claudeCodeOf("abc#st8", auth, "en"), "abc#st8");
  assert.equal(claudeCodeOf("abc # st8", auth, "en"), "abc#st8");
  assert.equal(claudeCodeOf("abc#anything", null, "en"), "abc#anything");
  assert.equal(claudeCodeOf("https://platform.claude.com/oauth/code/callback?code=abc&state=st8", auth, "en"), "abc#st8");
  assert.throws(() => claudeCodeOf("abc", auth, "en"), { message: tr("en", "station.login.claudeIncompleteCode") });
  assert.throws(() => claudeCodeOf("abc#other", auth, "en"), { message: tr("en", "station.login.claudeWrongState") });
});

test("a sign-in's page opens in the station's browser: Claude's loopback page (no code to paste), a device code's page; its tab closed as it ends", { skip: WINDOWS && "the stand-in browser writes nothing down on Windows" }, async () => {
  const dir = temp("login");
  const fake = join(dir, "fake-login");
  const approved = approval(dir);
  // Claude Code opens its loopback page and prints the one to paste a code from.
  const loopback = "https://claude.com/cai/oauth/authorize?code=true&client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback&state=y";
  script(fake, fakeLogin(approved.path).replace('echo "Opening browser to sign in…"', `open '${loopback}'\necho "Opening browser to sign in…"`));
  const b = fakeBrowser();
  const logins = new LoginManager(dir, { claude: exe(fake), codex: exe(fake) });
  logins.attach(b.pages);
  const until = (profile: string, ok: (j: NonNullable<ReturnType<typeof logins.get>>) => boolean, what: string) =>
    upon((wake) => logins.changes(wake), () => { const j = logins.get(profile); return j && ok(j) ? j : undefined; }, what);
  try {
    const sub = { id: "sub", runtime: "claude" as const, home: join(dir, "homes", "sub") };
    await logins.start(sub, "zh");
    const job = await until("sub", (j) => j.state === "needs_code", "needs_code");
    assert.deepEqual([job.browser, job.screen], [true, undefined]);
    assert.notEqual(job.url, loopback, "the page to paste a code from is still the one shown");
    assert.equal(await logins.openPage("sub", "zh"), "browser:T1");
    assert.deepEqual([...b.tabs.values()], [loopback], "the page it opened, which comes back to it here");
    await until("sub", (j) => j.screen === "browser:T1", "its tab told");
    // Started again: the old tab goes with the old sign-in.
    await logins.start(sub, "zh");
    assert.equal(b.tabs.size, 0);
    await until("sub", (j) => j.state === "needs_code", "needs_code again");
    await logins.openPage("sub", "zh");
    logins.cancel("sub");
    assert.deepEqual([b.tabs.size, logins.get("sub")!.screen, logins.get("sub")!.browser], [0, undefined, undefined]);
    await assert.rejects(logins.openPage("sub", "zh"), /没有需要在浏览器中打开的页面/);

    const cxs = { id: "cxs", runtime: "codex" as const, home: join(dir, "homes", "cxs") };
    await logins.start(cxs, "zh");
    await until("cxs", (j) => j.state === "needs_approval", "needs_approval");
    assert.equal(await logins.openPage("cxs", "zh"), "browser:T3");
    assert.equal(b.tabs.get("T3"), "https://auth.openai.com/codex/device");
    await approved.approve();
    await until("cxs", (j) => j.state === "done", "done");
    assert.equal(b.tabs.size, 0);
  } finally {
    await logins.close();
  }
});

test("a sign-in refused on its page in the station's browser says why, without the callback's code or state", async () => {
  const dir = temp("login");
  const fake = join(dir, "fake-login");
  script(fake, fakeLogin(approval(dir).path));
  const b = fakeBrowser();
  const logins = new LoginManager(dir, { claude: exe(fake), codex: exe(fake) });
  logins.attach(b.pages);
  const wait = (state: LoginState) =>
    upon((wake) => logins.changes(wake), () => (logins.get("sub")?.state === state ? logins.get("sub") : undefined), `sub ${state}`);
  try {
    await logins.start({ id: "sub", runtime: "claude" as const, home: join(dir, "homes", "sub") }, "zh");
    await wait("needs_code");
    await logins.openPage("sub", "zh");
    // Asked for but not moved to: the command can be over before the tab is heard to have moved.
    b.asks("T1", "http://localhost:54545/callback?error=access_denied&error_description=The+user%0Adenied+it&code=secretcode&state=secretstate");
    await logins.submitCode("sub", "wrong#y", "zh");
    const error = (await wait("failed"))!.error!;
    const [first, ...rest] = error.split("\n");
    assert.equal(first, tr("zh", "station.login.callbackError", { reason: "access_denied: The user denied it" }));
    assert.ok(rest.join("\n").includes("invalid code"), "what the command said stays");
    assert.ok(!error.includes("secretcode") && !error.includes("secretstate"), error);
    assert.equal(b.tabs.size, 0);
  } finally {
    await logins.close();
  }
});

test("only a loopback callback's error is read", () => {
  assert.equal(callbackError("http://127.0.0.1:5000/callback?error=access_denied&state=s"), "access_denied");
  assert.equal(callbackError("http://[::1]:5000/cb?error_description=on+hold"), "on hold");
  assert.equal(callbackError("http://localhost:5000/callback?code=c&state=s"), null);
  assert.equal(callbackError("https://claude.ai/oauth/authorize?error=access_denied"), null);
  assert.equal(callbackError("about:blank"), null);
  assert.equal(callbackError(null), null);
  assert.equal(callbackError(`http://localhost:5000/callback?error=${"x".repeat(400)}`)!.length, 300);
});

test("device codes and escapes are read", () => {
  assert.equal(deviceCode("enter\n   ABCD-12345\n"), "ABCD-12345");
  assert.equal(deviceCode("a one-time code"), null);
  assert.equal(stripAnsi("\u001b[94mhttps://x\u001b[0m"), "https://x");
});

test("the machine's own logins are read from the machine's own homes", async () => {
  const m = machine({
    // Only answers for the machine's own home: no CLAUDE_CONFIG_DIR may reach it.
    claude: `[ -n "$CLAUDE_CONFIG_DIR" ] && exit 3; echo '{"loggedIn":true,"authMethod":"claude.ai","email":"a@x.com","subscriptionType":"max"}'`,
    codex: `${sameAs("CODEX_HOME", ".codex")} || exit 3; echo "Logged in using ChatGPT"`,
  });
  mkdirSync(join(m.home, ".codex"));
  mkdirSync(join(m.home, ".claude"));
  writeFileSync(join(m.home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "at", expiresAt: Date.now() + 3_600_000 } }));
  writeFileSync(join(m.home, ".codex/auth.json"), JSON.stringify({ tokens: { id_token: idToken({ email: "b@x.com", "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } }) } }));
  const logins = new MachineLogins({ ...m.env, CLAUDE_CONFIG_DIR: "/elsewhere" }, async (runtime) => ({ state: "ok", detail: runtime === "claude" ? "Claude" : "Codex" }), () => "zh");
  let heard = 0;
  logins.changes(() => heard++);
  await logins.refresh();
  await logins.refresh();
  assert.equal(heard, 1, "the pages hear of the first reading, and not of one that says the same");
  const got = logins.get();
  assert.equal(got[0]!.text, "Claude Code 已登录 a@x.com（Max）");
  assert.deepEqual([got[0]!.usable, got[0]!.quota.detail], [true, "Claude"]);
  assert.deepEqual([got[1]!.email, got[1]!.plan, got[1]!.text], ["b@x.com", "plus", "Codex 已登录 b@x.com（Plus）"]);
});

test("the machine's Claude login distinguishes Ultra from Max using its tier metadata", async () => {
  const m = machine({ claude: `echo '{"loggedIn":true,"subscriptionType":"max"}'` });
  mkdirSync(join(m.home, ".claude"));
  const credentials = (tier: string) => writeFileSync(join(m.home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "at", expiresAt: Date.now() + 3_600_000, subscriptionType: "max", rateLimitTier: tier } }));
  const logins = new MachineLogins(m.env, undefined, () => "zh");
  credentials("default_claude_max_20x");
  await logins.refresh();
  assert.equal(logins.get()[0]!.plan, "ultra");
  credentials("default_claude_max_5x");
  await logins.refresh();
  assert.equal(logins.get()[0]!.plan, "max");
});

test("signed out, not installed and keychain only are said as such", async () => {
  let m = machine({ claude: `echo '{"loggedIn":false}'; exit 1` });
  let logins = new MachineLogins(m.env, undefined, () => "zh");
  await logins.refresh();
  let got = logins.get();
  assert.deepEqual([got[0]!.installed, got[0]!.loggedIn, got[0]!.text], [true, false, "Claude Code 未登录"]);
  assert.deepEqual([got[1]!.installed, got[1]!.text], [false, "未安装 Codex"]);
  m = machine({ claude: `echo '{"loggedIn":true,"email":"a@x.com","subscriptionType":"pro"}'`, codex: `echo "Logged in using ChatGPT"` });
  logins = new MachineLogins(m.env, undefined, () => "zh");
  await logins.refresh();
  got = logins.get();
  assert.deepEqual([got[0]!.usable, got[0]!.text], [false, "Claude Code 已登录 a@x.com（Pro），登录信息在钥匙串中，station 无法读取"]);
  assert.deepEqual([got[1]!.usable, got[1]!.text], [false, "Codex 已登录，登录信息保存在钥匙串中"]);
});

test("a machine profile's codex home links the machine's auth.json", async () => {
  const m = machine();
  const profile = join(m.home, "profile");
  await linkCodexAuthSoon(profile, m.env);
  assert.equal(readlinkSync(join(profile, "auth.json")), join(m.home, ".codex/auth.json"));
  unlinkSync(join(profile, "auth.json"));
  writeFileSync(join(profile, "auth.json"), "{}");
  await linkCodexAuthSoon(profile, m.env);
  assert.ok(lstatSync(join(profile, "auth.json")).isSymbolicLink());
});

test("an unexecutable claude stub does not crash MachineLogins or LoginManager", async () => {
  const m = machine();
  const stubText = 'echo "Error: claude native binary not installed." >&2\nexit 1\n';
  let claudePath: string;
  if (WINDOWS) {
    const stubBin = join(m.bin, "node_modules", "@anthropic-ai", "claude-code", "bin");
    mkdirSync(stubBin, { recursive: true });
    writeFileSync(join(stubBin, "claude.exe"), stubText);
    claudePath = join(m.bin, "claude.cmd");
    writeFileSync(claudePath, '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n');
  } else {
    claudePath = join(m.bin, "claude");
    writeFileSync(claudePath, stubText);
    chmodSync(claudePath, 0o755);
  }
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const logins = new MachineLogins(m.env, undefined, () => "zh");
    const done = upon((wake) => logins.changes(wake), () => {
      const got = logins.get();
      return got.length > 0 ? got : undefined;
    }, "machine logins read");
    // Triggers the background refresh from get() (where an uncaught sync execFile throw crashed Node).
    assert.deepEqual(logins.get(), []);
    const got = await done;
    assert.deepEqual([got[0]!.runtime, got[0]!.installed, got[0]!.loggedIn, got[0]!.text], ["claude", true, false, "无法读取 Claude Code 的登录信息"]);
    assert.deepEqual(unhandled, []);

    const dir = temp("login-unexec");
    const mgr = new LoginManager(dir, { claude: claudePath, codex: "x" });
    try {
      const waitFailed = upon((wake) => mgr.changes(wake), () => (mgr.get("sub")?.state === "failed" ? mgr.get("sub") : undefined), "stub login failed");
      const startedJob = await mgr.start({ id: "sub", runtime: "claude", home: join(dir, "homes", "sub") }, "zh");
      // macOS/Windows fail spawn synchronously; Linux execvp falls back to /bin/sh and exits 1.
      const failed = startedJob.state === "failed" ? startedJob : await waitFailed;
      assert.equal(failed.state, "failed");
      assert.ok(failed.error!.startsWith("无法运行登录命令") || failed.error!.includes("claude native binary not installed"), failed.error!);
      assert.equal(mgr.get("sub")?.state, "failed");
    } finally {
      await mgr.close();
    }

    // A synchronous spawn throw (on every OS, including Linux) fails the login cleanly.
    const syncFail = new LoginManager(dir, { claude: join(dir, "bad\0claude"), codex: "x" });
    try {
      const failed = await syncFail.start({ id: "sub2", runtime: "claude", home: join(dir, "homes", "sub2") }, "zh");
      assert.equal(failed.state, "failed");
      assert.ok(failed.error!.startsWith("无法运行登录命令"), failed.error!);
      assert.equal(syncFail.get("sub2")?.state, "failed");
    } finally {
      await syncFail.close();
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

const KIRO_GOOGLE = "https://app.kiro.dev/account/device?user_code=ABCD-EFGH&login_provider=Google";
const KIRO_GITHUB = "https://app.kiro.dev/account/device?user_code=ABCD-EFGH&login_provider=GitHub";
const KIRO_BUILDER = "https://view.awsapps.com/start/#/device?user_code=ABCD-EFGH";
const NO_TERMINAL = WINDOWS && "no terminal to sign in in";

/// A Kiro sign-in's files in a profile's home: its data directory's listing, and what its database says.
const kiroFiles = (home: string) => {
  const dir = join(kiroData(home), "kiro-cli");
  return { dir, names: () => readdirSync(dir).sort(), db: () => readFileSync(join(dir, "data.sqlite3"), "utf8") };
};

test("a Kiro sign-in answers the command's menu with the way asked for (Builder ID with none), and relays that way's link and code", { skip: NO_TERMINAL }, async () => {
  const dir = temp("kiro");
  const approved = approval(dir);
  script(join(dir, "kiro-cli"), fakeKiro(approved.path));
  const logins = new LoginManager(dir, { claude: "claude", codex: "codex", kiro: exe(join(dir, "kiro-cli")) });
  const wait = (profile: string, state: LoginState) =>
    upon((wake) => logins.changes(wake), () => (logins.get(profile)?.state === state ? logins.get(profile) : undefined), `${profile} ${state}`);
  try {
    for (const [kiro, url, took] of [[undefined, KIRO_BUILDER, "Builder ID"], ["builder-id", KIRO_BUILDER, "Builder ID"], ["google", KIRO_GOOGLE, "Google"], ["github", KIRO_GITHUB, "GitHub"]] as const) {
      const id = `k-${kiro}`;
      const home = join(dir, "homes", id);
      await logins.start({ id, runtime: "kiro", home, ...(kiro !== undefined ? { kiro } : {}) }, "en");
      const job = await wait(id, "needs_approval");
      assert.deepEqual([job.url, job.userCode], [url, "ABCD-EFGH"]);
      await approved.approve();
      await wait(id, "done");
      assert.equal(kiroFiles(home).db(), `signed in with ${took}`);
    }
  } finally {
    await logins.close();
  }
});

test("a Kiro profile signed in already signs in again: its sign-in is set aside for the command, removed once the new one is done, and put back when the sign-in is given up", { skip: NO_TERMINAL }, async () => {
  const dir = temp("kiro-again");
  const approved = approval(dir);
  script(join(dir, "kiro-cli"), fakeKiro(approved.path));
  const home = join(dir, "homes", "k");
  const files = kiroFiles(home);
  mkdirSync(files.dir, { recursive: true });
  const before = () => {
    writeFileSync(join(files.dir, "data.sqlite3"), "signed in before");
    writeFileSync(join(files.dir, "data.sqlite3-wal"), "its log");
  };
  const manager = () => {
    const logins = new LoginManager(dir, { claude: "claude", codex: "codex", kiro: exe(join(dir, "kiro-cli")) });
    const wait = (state: LoginState) => upon((wake) => logins.changes(wake), () => (logins.get("k")?.state === state ? logins.get("k") : undefined), `k ${state}`);
    return { logins, wait };
  };
  // Given up: what was there is back, whole, and nothing of the sign-in given up is left. (The stand-in, as the real
  // command, only says it is signed in where its database is in place: getting to its link shows it was set aside.)
  before();
  let m = manager();
  try {
    await m.logins.start({ id: "k", runtime: "kiro", home, kiro: "google" }, "en");
    await m.wait("needs_approval");
    assert.deepEqual(files.names(), ["data.sqlite3-wal.before-sign-in", "data.sqlite3.before-sign-in"]);
    m.logins.cancel("k");
  } finally {
    await m.logins.close();
  }
  assert.deepEqual([files.names(), files.db()], [["data.sqlite3", "data.sqlite3-wal"], "signed in before"]);
  // Done: the new sign-in in its place, the one set aside gone.
  m = manager();
  try {
    await m.logins.start({ id: "k", runtime: "kiro", home, kiro: "google" }, "en");
    await m.wait("needs_approval");
    await approved.approve();
    await m.wait("done");
  } finally {
    await m.logins.close();
  }
  assert.deepEqual([files.names(), files.db()], [["data.sqlite3"], "signed in with Google"]);
  // One the station ended under (still set aside, a half-made database in its place) is put back before the next.
  writeFileSync(join(files.dir, "data.sqlite3.before-sign-in"), "signed in before");
  writeFileSync(join(files.dir, "data.sqlite3"), "");
  m = manager();
  try {
    await m.logins.start({ id: "k", runtime: "kiro", home, kiro: "google" }, "en");
    await m.wait("needs_approval");
    m.logins.cancel("k");
  } finally {
    await m.logins.close();
  }
  assert.deepEqual([files.names(), files.db()], [["data.sqlite3"], "signed in before"]);
});

test("a Kiro sign-in that would sign in another way than asked for fails saying so, its link never shown; so does one the command says is signed in already, and one with no terminal", { skip: NO_TERMINAL }, async () => {
  const dir = temp("kiro-wrong");
  const approved = approval(dir);
  const home = join(dir, "homes", "k");
  const files = kiroFiles(home);
  const failed = async (stand: string, kiro: "google" | "github" | "builder-id") => {
    script(join(dir, "kiro-cli"), stand);
    const logins = new LoginManager(dir, { claude: "claude", codex: "codex", kiro: exe(join(dir, "kiro-cli")) });
    const seen: (string | null)[] = [];
    logins.changes(() => seen.push(logins.get("k")?.url ?? null));
    try {
      await logins.start({ id: "k", runtime: "kiro", home, kiro }, "en");
      const job = await upon((wake) => logins.changes(wake), () => (logins.get("k")?.state === "failed" ? logins.get("k") : undefined), "k failed");
      assert.deepEqual(seen.filter((u) => u !== null), [], "no link shown");
      return job.error;
    } finally {
      await logins.close();
    }
  };
  // It says it took another way than the keys asked for.
  assert.equal(await failed(fakeKiro(approved.path, { takes: "Builder ID" }), "google"), tr("en", "station.login.kiroWrongMethod", { asked: "Google", took: "AWS Builder ID" }));
  assert.equal(await failed(fakeKiro(approved.path, { takes: "Your Organization" }), "github"), tr("en", "station.login.kiroWrongMethod", { asked: "GitHub", took: "?" }));
  // It asks nothing and goes to AWS Builder ID (as with no terminal): right for Builder ID alone.
  assert.equal(await failed(fakeKiro(approved.path, { menu: false }), "google"), tr("en", "station.login.kiroWrongMethod", { asked: "Google", took: "AWS Builder ID" }));
  // A sign-in that could not be set aside (a directory in its place here): the command says it is signed in.
  mkdirSync(join(files.dir, "data.sqlite3", "x"), { recursive: true });
  mkdirSync(join(files.dir, "data.sqlite3.before-sign-in", "x"), { recursive: true });
  assert.equal(await failed(fakeKiro(approved.path), "google"), tr("en", "station.login.kiroAlreadySignedIn"));
  // No terminal: it would ask nothing, so it is not started.
  const terminal = platform.terminalSoon;
  platform.terminalSoon = async () => null;
  const logins = new LoginManager(dir, { claude: "claude", codex: "codex", kiro: exe(join(dir, "kiro-cli")) });
  try {
    const job = await logins.start({ id: "nt", runtime: "kiro", home: join(dir, "homes", "nt"), kiro: "google" }, "en");
    assert.deepEqual([job.state, job.error], ["failed", tr("en", "station.login.kiroNoTerminal")]);
  } finally {
    platform.terminalSoon = terminal;
    await logins.close();
  }
});

test("Kiro's words are read: the way it took, its link by the way asked for, the way an account is signed in", async () => {
  const job = (): LoginJob => ({ profile: "k", runtime: "kiro", state: "starting", url: null, userCode: null, error: null, startedAt: 0, expiresAt: 0 });
  const google = `✔ Select login method · Use with Google\n\nTo sign in with Google, visit:\n  ${KIRO_GOOGLE}\n\nAnd confirm the code: ABCD-EFGH\n\nWaiting for authorization...\n`;
  const builder = `Confirm the following code in the browser\nCode: ABCD-EFGH\n\nOpen this URL: ${KIRO_BUILDER}\n`;
  const read = (output: string, kiro?: "google" | "github" | "builder-id") => {
    const j = job();
    return parse(j, output, kiro) ? [j.state, j.url, j.userCode] : null;
  };
  assert.deepEqual(read(google, "google"), ["needs_approval", KIRO_GOOGLE, "ABCD-EFGH"]);
  assert.equal(read(google, "github"), null);
  assert.equal(read(google, "builder-id"), null);
  assert.equal(read(google), null, "with no way given, Builder ID's alone");
  assert.deepEqual(read(builder), ["needs_approval", KIRO_BUILDER, "ABCD-EFGH"]);
  assert.deepEqual(read(builder, "builder-id"), ["needs_approval", KIRO_BUILDER, "ABCD-EFGH"]);
  assert.equal(read(builder, "google"), null);
  assert.deepEqual(read(google.replaceAll("Google", "GitHub"), "github"), ["needs_approval", KIRO_GITHUB, "ABCD-EFGH"]);
  // The way it took: its confirmation line, whole; the menu itself says nothing of it.
  const menu = "? Select login method ›\n❯ Use with Builder ID\n  Use with Google\n  Use with GitHub\n  Use with Your Organization\n";
  assert.equal(kiroChose(menu), null);
  assert.equal(kiroChose(`${menu}✔ Select login method · Use with G`), null, "a line still coming");
  assert.deepEqual([google, google.replaceAll("Google", "GitHub"), "✔ Select login method · Use with Builder ID\n", "✔ Select login method · Use with Your Organization\n"].map(kiroChose), ["google", "github", "builder-id", "other"]);
  // The way its link is for: read once whole.
  assert.deepEqual([kiroLinked(google), kiroLinked(builder), kiroLinked("visit:\n  https://app.kiro.dev/account/device?user_code=ABCD-EFGH&login_provider=Goo"), kiroLinked("nothing")], ["google", "builder-id", null, null]);
  assert.equal(kiroLinked("https://app.kiro.dev/account/device?user_code=ABCD-EFGH&login_provider=Okta\n"), "other");
  // `kiro-cli whoami --format json`: the account's type says the way.
  assert.deepEqual(kiroWhoami('{"accountType":"SocialGoogle","email":"a@b.co"}'), { loggedIn: true, email: "a@b.co", method: "google" });
  assert.deepEqual(kiroWhoami('{"accountType":"BuilderId","email":"a@b.co"}'), { loggedIn: true, email: "a@b.co", method: "builder-id" });
  assert.deepEqual(kiroWhoami('{"account":null}'), { loggedIn: false, email: null, method: null });
  assert.deepEqual(["SocialGithub", "SocialGitHub", "IamIdentityCenter", undefined].map(kiroMethodOf), ["github", "github", null, null]);
  // Noted in the profile's home beside whose account it is; signing in again reads it (Builder ID where none is).
  const home = temp("kiro-noted");
  assert.equal(await kiroMethodNoted(home), "builder-id");
  await noteKiroAccount(home, { email: "a@b.co" });
  assert.equal(await kiroMethodNoted(home), "builder-id", "one noted before the way was");
  await noteKiroAccount(home, { method: "google" });
  assert.deepEqual(kiroNotedIn(readFileSync(kiroAccountFile(home), "utf8")), { email: "a@b.co", method: "google" });
  assert.equal(await kiroMethodNoted(home), "google");
});

test("a Kiro account through the accounts: `login.new`'s access says the way, the profile made notes it, and it signs in again the same way", { skip: NO_TERMINAL }, async () => {
  const dir = temp("kiro-accounts");
  const approved = approval(dir);
  script(join(dir, "kiro-cli"), fakeKiro(approved.path));
  const store = Store.open(":memory:", null);
  const config = new ConfigFile(dir);
  const accounts = new Accounts({
    data: dir,
    store,
    config,
    machine: null,
    checkOnStart: false,
    loginCommands: { claude: "claude", codex: "codex", kiro: exe(join(dir, "kiro-cli")) },
    check: async () => ({ state: "ok", detail: "ok", models: null, checkedAt: 0 }),
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
  });
  const viewer = { email: "owner@example.com" } as never;
  const wait = <T>(f: () => T | undefined | false, what: string) => upon((wake) => accounts.logins.changes(wake), f, what);
  accounts.start();
  try {
    const { id } = await accounts.newLogin({ runtime: "kiro", access: "kiro-google" }, viewer, "en");
    assert.equal((await wait(() => (accounts.logins.get(id)?.state === "needs_approval" ? accounts.logins.get(id)! : undefined), "its link")).url, KIRO_GOOGLE);
    const made = upon((wake) => config.listen(wake), () => (config.raw().profiles ?? [])[0], "the profile made");
    await approved.approve();
    const profile = await made;
    assert.deepEqual([profile.runtime, profile.access], ["kiro", { kind: "subscription" }]);
    const home = join(dir, profile.home);
    assert.equal(await kiroMethodNoted(home), "google");
    // Signed in again: Google's way without being told, over the sign-in there.
    await accounts.startLogin(profile.id, viewer, "en");
    assert.equal((await wait(() => (accounts.logins.get(profile.id)?.state === "needs_approval" ? accounts.logins.get(profile.id)! : undefined), "its link again")).url, KIRO_GOOGLE);
    assert.equal(existsSync(join(kiroFiles(home).dir, "data.sqlite3.before-sign-in")), true);
    accounts.logins.cancel(profile.id);
    // A core from before the choice names the runtime alone: AWS Builder ID, as then.
    const old = await accounts.newLogin({ runtime: "kiro" }, viewer, "en");
    assert.equal((await wait(() => (accounts.logins.get(old.id)?.state === "needs_approval" ? accounts.logins.get(old.id)! : undefined), "Builder ID's link")).url, KIRO_BUILDER);
    await accounts.dropLogin(old.id);
  } finally {
    await accounts.close();
    store.close();
  }
});

test("a new Kiro sign-in queries whoami to name the profile by email, and existing placeholder Kiro profiles upgrade to their email while keeping custom names", { skip: NO_TERMINAL }, async () => {
  const dir = temp("kiro-email-name");
  const approved = approval(dir);
  script(join(dir, "kiro-cli"), fakeKiro(approved.path, { email: "alice@example.com" }));
  const store = Store.open(":memory:", null);
  const config = new ConfigFile(dir);
  const accounts = new Accounts({
    data: dir,
    store,
    config,
    machine: null,
    checkOnStart: false,
    loginCommands: { claude: "claude", codex: "codex", kiro: exe(join(dir, "kiro-cli")) },
    check: async (req) => {
      if (req.runtime === "kiro") await noteKiroAccount(req.home, { email: "bob@example.com", method: "google" });
      return { state: "ok", detail: "ok", models: null, checkedAt: 0 };
    },
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
  });
  const viewer = { email: "owner@example.com" } as never;
  const wait = <T>(f: () => T | undefined | false, what: string) => upon((wake) => accounts.logins.changes(wake), f, what);
  accounts.start();
  try {
    // 1. New Kiro login gets its real email from `kiro-cli whoami` before saving config.json.
    const { id } = await accounts.newLogin({ runtime: "kiro", access: "kiro-google" }, viewer, "zh");
    assert.equal((await wait(() => (accounts.logins.get(id)?.state === "needs_approval" ? accounts.logins.get(id)! : undefined), "link")).url, KIRO_GOOGLE);
    const made = upon((wake) => config.listen(wake), () => (config.raw().profiles ?? []).find((p: any) => p.runtime === "kiro"), "new kiro profile");
    await approved.approve();
    const profile = await made;
    assert.equal(profile.id, "alice-example-com");
    assert.equal(profile.name, "alice@example.com");
    assert.deepEqual(kiroNotedIn(readFileSync(kiroAccountFile(join(dir, profile.home)), "utf8")), { email: "alice@example.com", method: "google" });

    // 2. Existing Kiro profiles with untouched default placeholder (`Kiro 账号`) vs custom name:
    //    - placeholder with account.json already on disk upgrades on homesReadSoon()
    //    - placeholder without account.json upgrades right after check() notes email
    //    - custom name is preserved while email still refreshes right after check()
    const existingHome = join(dir, "homes", "kiro-existing");
    await noteKiroAccount(existingHome, { email: "existing@example.com", method: "google" });
    const checkedHome = join(dir, "homes", "kiro-checked");
    const customHome = join(dir, "homes", "kiro-custom");
    mkdirSync(checkedHome, { recursive: true });
    mkdirSync(customHome, { recursive: true });
    await config.updateSoon((raw) => {
      raw.profiles = [
        ...(raw.profiles ?? []),
        { id: "kiro-existing", name: "Kiro 账号", runtime: "kiro", access: { kind: "subscription" }, home: "homes/kiro-existing", env: {} },
        { id: "kiro-checked", name: "Kiro account", runtime: "kiro", access: { kind: "subscription" }, home: "homes/kiro-checked", env: {} },
        { id: "kiro-custom", name: "Work Kiro", runtime: "kiro", access: { kind: "subscription" }, home: "homes/kiro-custom", env: {} },
      ];
    });
    await accounts.homesReadSoon();
    const upgradedExisting = await upon(
      (wake) => config.listen(wake),
      () => (config.raw().profiles ?? []).find((p: any) => p.id === "kiro-existing" && p.name === "existing@example.com"),
      "existing placeholder upgraded",
    );
    assert.equal(upgradedExisting.name, "existing@example.com");

    await accounts.check("kiro-checked", "en");
    const upgradedChecked = await upon(
      (wake) => config.listen(wake),
      () => (config.raw().profiles ?? []).find((p: any) => p.id === "kiro-checked" && p.name === "bob@example.com"),
      "checked placeholder upgraded",
    );
    assert.equal(upgradedChecked.name, "bob@example.com");
    const checkedView = accounts.profilesView().find((p: any) => p.id === "kiro-checked");
    assert.equal(checkedView?.email, "bob@example.com");
    assert.equal(checkedView?.name, "bob@example.com");

    await accounts.check("kiro-custom", "en");
    const customView = accounts.profilesView().find((p: any) => p.id === "kiro-custom");
    assert.equal(customView?.email, "bob@example.com");
    assert.equal(customView?.name, "Work Kiro");
    assert.equal((config.raw().profiles ?? []).find((p: any) => p.id === "kiro-custom")?.name, "Work Kiro");
  } finally {
    await accounts.close();
    store.close();
  }
});

test("checking one Kiro profile while homesReadSoon is reading another does not drop the other profile's email or name upgrade", async () => {
  const dir = temp("kiro-home-race");
  const store = Store.open(":memory:", null);
  const config = new ConfigFile(dir);
  let releaseCheck!: () => void;
  let inCheck!: () => void;
  const checkStarted = new Promise<void>((r) => (inCheck = r));
  const checkGate = new Promise<void>((r) => (releaseCheck = r));
  const accounts = new Accounts({
    data: dir,
    store,
    config,
    machine: null,
    checkOnStart: false,
    check: async (req) => {
      if (req.profile?.id === "kiro-a") {
        inCheck();
        await checkGate;
      }
      return { state: "ok", detail: "ok", models: null, checkedAt: 0 };
    },
    quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0 }),
  });
  accounts.start();
  try {
    const homeA = join(dir, "homes", "kiro-a");
    const homeB = join(dir, "homes", "kiro-b");
    mkdirSync(homeA, { recursive: true });
    await noteKiroAccount(homeB, { email: "b@example.com", method: "google" });
    await config.updateSoon((raw) => {
      raw.profiles = [
        { id: "kiro-a", name: "a@example.com", runtime: "kiro", access: { kind: "subscription" }, home: "homes/kiro-a", env: {} },
        { id: "kiro-b", name: "Kiro 账号", runtime: "kiro", access: { kind: "subscription" }, home: "homes/kiro-b", env: {} },
      ];
    });
    const checkA = accounts.check("kiro-a", "en");
    await checkStarted;
    // Start homesReadSoon (queues libuv fs I/O for kiro-b), then release kiro-a's check so its post-check home
    // invalidation runs on the microtask queue before kiro-b's async disk read completes.
    const read = accounts.homesReadSoon();
    releaseCheck();
    await Promise.all([checkA, read]);
    const viewB = accounts.profilesView().find((p: any) => p.id === "kiro-b");
    assert.equal(viewB?.email, "b@example.com");
    assert.equal(viewB?.name, "b@example.com");
    const upgradedB = await upon(
      (wake) => config.listen(wake),
      () => (config.raw().profiles ?? []).find((p: any) => p.id === "kiro-b" && p.name === "b@example.com"),
      "kiro-b placeholder upgraded",
    );
    assert.equal(upgradedB.name, "b@example.com");
  } finally {
    await accounts.close();
    store.close();
  }
});

test("a Kiro sign-in left set aside by an ended station is put back before checks, on start, and before opening a session", async () => {
  const dir = temp("kiro-recover");
  // Stand-in `kiro-cli`: reports signed in only when `data.sqlite3` holds the original sign-in and no leftover
  // `-shm` or `*.before-sign-in` file remains.
  const kiroCli = `#!/bin/sh
if [ "$1" = "whoami" ]; then
  db="$KIRO_DATA_DIR/data.sqlite3"
  if [ -f "$db" ] && [ "$(cat "$db")" = "signed in before" ] && [ ! -e "$KIRO_DATA_DIR/data.sqlite3-shm" ] && [ ! -e "$KIRO_DATA_DIR/data.sqlite3.before-sign-in" ]; then
    echo '{"accountType":"SocialGoogle","email":"a@b.co"}'
  else
    echo '{"account":null}'
  fi
  exit 0
fi
if [ "$1" = "chat" ]; then
  echo '{"models":[{"model_id":"claude-sonnet-4"}]}'
  exit 0
fi
exit 1
`;
  const m = machine({ "kiro-cli": kiroCli });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      profiles: [
        { id: "k1", name: "Kiro 1", runtime: "kiro", access: { kind: "subscription" }, home: "homes/k1", env: {} },
        { id: "k2", name: "Kiro 2", runtime: "kiro", access: { kind: "subscription" }, home: "homes/k2", env: {}, enabled: false },
        { id: "k-clean", name: "Kiro Clean", runtime: "kiro", access: { kind: "subscription" }, home: "homes/k-clean", env: {} },
        { id: "k-bor", name: "Kiro Borrowed", runtime: "kiro", access: { kind: "subscription" }, home: "homes/k-bor", env: {}, share: { borrowed: true, host: "other" } },
        { id: "k-env", name: "Kiro Env", runtime: "kiro", access: { kind: "env" }, home: "homes/k-env", env: {} },
      ],
    }),
  );
  const leaveAbandoned = (home: string, withWal = true) => {
    const f = kiroFiles(home);
    mkdirSync(f.dir, { recursive: true });
    writeFileSync(join(f.dir, "data.sqlite3.before-sign-in"), "signed in before");
    if (withWal) writeFileSync(join(f.dir, "data.sqlite3-wal.before-sign-in"), "old wal");
    writeFileSync(join(f.dir, "data.sqlite3"), "half written");
    writeFileSync(join(f.dir, "data.sqlite3-wal"), "half wal");
    writeFileSync(join(f.dir, "data.sqlite3-shm"), "half shm");
    return f;
  };

  const k1Home = join(dir, "homes", "k1");
  const k2Home = join(dir, "homes", "k2");
  const cleanHome = join(dir, "homes", "k-clean");
  const borHome = join(dir, "homes", "k-bor");
  const envHome = join(dir, "homes", "k-env");
  const k1 = leaveAbandoned(k1Home);
  const k2 = leaveAbandoned(k2Home, false);
  const bor = leaveAbandoned(borHome, false);
  const envP = leaveAbandoned(envHome, false);
  const clean = kiroFiles(cleanHome);
  mkdirSync(clean.dir, { recursive: true });
  writeFileSync(join(clean.dir, "data.sqlite3"), "signed in before");

  const store = Store.open(":memory:", null);
  const config = new ConfigFile(dir);
  const accounts = new Accounts({
    data: dir,
    store,
    config,
    env: m.env,
    machine: null,
    checkOnStart: false,
    quota: async () => ({ state: "unsupported", windows: [], detail: null, checkedAt: 0 }),
  });
  accounts.start();
  try {
    // 1. Account check puts back the set-aside sign-in (and drops leftovers) before running `kiro-cli whoami`.
    const checked = await accounts.check("k1", "en");
    assert.equal(checked.state, "ok", checked.detail);
    assert.deepEqual(checked.models, ["claude-sonnet-4"]);
    assert.deepEqual(k1.names(), ["data.sqlite3", "data.sqlite3-wal"]);
    assert.equal(k1.db(), "signed in before");
    assert.equal(readFileSync(join(k1.dir, "data.sqlite3-wal"), "utf8"), "old wal");

    // 2. Nothing set aside: recovery and check touch nothing (existing DB stays, missing home is not created).
    await accounts.logins.restoreKiro(cleanHome);
    assert.deepEqual([clean.names(), clean.db()], [["data.sqlite3"], "signed in before"]);
    assert.equal((await accounts.check("k-clean", "en")).state, "ok");
    assert.deepEqual([clean.names(), clean.db()], [["data.sqlite3"], "signed in before"]);
    const emptyHome = join(dir, "homes", "never-created");
    await accounts.logins.restoreKiro(emptyHome);
    assert.equal(existsSync(emptyHome), false);

    // 3. Start-up sweep (`restoreKiroSignIns`) restores local Kiro subscription profiles (even disabled ones),
    //    and leaves borrowed and env profiles untouched.
    await accounts.restoreKiroSignIns();
    assert.deepEqual([k2.names(), k2.db()], [["data.sqlite3"], "signed in before"]);
    assert.equal(existsSync(join(bor.dir, "data.sqlite3.before-sign-in")), true);
    assert.equal(existsSync(join(envP.dir, "data.sqlite3.before-sign-in")), true);

    // 4. Opening a Kiro session restores an abandoned sign-in before launching `kiro-cli`, and skips env profiles.
    leaveAbandoned(k1Home);
    const ac = new AbortController();
    const driver = new KiroDriver({
      data: dir,
      restoreSignIn: async (home) => {
        await accounts.logins.restoreKiro(home);
        ac.abort();
      },
    });
    await assert.rejects(
      driver.open(
        {
          key: "s-kiro-recover",
          profile: { id: "k1", runtime: "kiro", home: k1Home, access: { kind: "subscription" } },
          cwd: dir,
          instructions: "",
          mcpToken: "tok",
          mcpUrl: "http://127.0.0.1:1/mcp",
          route: "test",
          signal: ac.signal,
        },
        () => {},
      ),
      /open aborted/,
    );
    assert.deepEqual(k1.names(), ["data.sqlite3", "data.sqlite3-wal"]);
    assert.equal(k1.db(), "signed in before");
    assert.equal(readFileSync(join(k1.dir, "data.sqlite3-wal"), "utf8"), "old wal");

    // 5. Start-up check (`checkOnStart: true` on TestClock) also puts back an abandoned set-aside sign-in.
    leaveAbandoned(k1Home, false);
    const clock = testClock();
    const store2 = Store.open(":memory:", null);
    const accounts2 = new Accounts({
      data: dir,
      store: store2,
      config,
      env: m.env,
      machine: null,
      checkOnStart: true,
      clock: clock.clock,
      quota: async () => ({ state: "unsupported", windows: [], detail: null, checkedAt: 0 }),
    });
    accounts2.start();
    try {
      const done = upon((wake) => accounts2.onChange(wake), () => {
        const c = accounts2.health("k1").check;
        return c?.state === "ok" ? c : undefined;
      }, "k1 startup check");
      await clock.adjust(3_000);
      assert.equal((await done).state, "ok");
      assert.deepEqual([k1.names(), k1.db()], [["data.sqlite3"], "signed in before"]);
    } finally {
      await accounts2.close();
      store2.close();
    }
  } finally {
    await accounts.close();
    store.close();
  }
});

test("a Kiro sign-in under way is never put back by recovery, account check, or start sweep", { skip: NO_TERMINAL }, async () => {
  const dir = temp("kiro-active-recover");
  const approved = approval(dir);
  script(join(dir, "kiro-cli"), fakeKiro(approved.path));
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      profiles: [{ id: "k", name: "Kiro", runtime: "kiro", access: { kind: "subscription" }, home: "homes/k", env: {} }],
    }),
  );
  const home = join(dir, "homes", "k");
  const files = kiroFiles(home);
  mkdirSync(files.dir, { recursive: true });
  writeFileSync(join(files.dir, "data.sqlite3"), "signed in before");
  writeFileSync(join(files.dir, "data.sqlite3-wal"), "old wal");
  await noteKiroAccount(home, { method: "google" });

  const store = Store.open(":memory:", null);
  const config = new ConfigFile(dir);
  const restarted: string[] = [];
  let onRestart: (() => void) | null = null;
  const accounts = new Accounts({
    data: dir,
    store,
    config,
    machine: null,
    checkOnStart: false,
    loginCommands: { claude: "claude", codex: "codex", kiro: exe(join(dir, "kiro-cli")) },
    check: async () => ({ state: "ok", detail: "ok", models: null, checkedAt: 0 }),
    quota: async () => ({ state: "unsupported", windows: [], detail: null, checkedAt: 0 }),
    hub: {
      accounts: { setHealth() {}, healthOf: () => ({}) as never },
      profileLoginChanged: (id) => {
        restarted.push(id);
        onRestart?.();
      },
    },
  });
  const viewer = { email: "owner@example.com" } as never;
  const wait = (state: LoginState) => upon((wake) => accounts.logins.changes(wake), () => (accounts.logins.get("k")?.state === state ? accounts.logins.get("k")! : undefined), `k ${state}`);
  accounts.start();
  try {
    await accounts.startLogin("k", viewer, "en");
    await wait("needs_approval");
    assert.deepEqual(files.names(), ["data.sqlite3-wal.before-sign-in", "data.sqlite3.before-sign-in"]);
    // Simulate a database being written by the running sign-in.
    writeFileSync(join(files.dir, "data.sqlite3"), "in progress");
    // While the sign-in is under way, recovery, start sweep, and check must leave the set-aside files untouched.
    await accounts.logins.restoreKiro(home);
    await accounts.restoreKiroSignIns();
    await accounts.check("k", "en");
    assert.deepEqual(files.names(), ["data.sqlite3", "data.sqlite3-wal.before-sign-in", "data.sqlite3.before-sign-in"]);
    assert.equal(files.db(), "in progress");
    assert.equal(readFileSync(join(files.dir, "data.sqlite3.before-sign-in"), "utf8"), "signed in before");

    // Cancelling puts it back through the queue; awaiting restoreKiro waits for that queued put-back to settle.
    accounts.logins.cancel("k");
    await accounts.logins.restoreKiro(home);
    assert.deepEqual(files.names(), ["data.sqlite3", "data.sqlite3-wal"]);
    assert.equal(files.db(), "signed in before");
    assert.equal(readFileSync(join(files.dir, "data.sqlite3-wal"), "utf8"), "old wal");
    assert.equal(restarted.length, 0);

    // Finishing done: an immediate check chains behind kiroDropAside and never overwrites the new sign-in,
    // and live Kiro sessions are told to restart onto the new SQLite database.
    await accounts.startLogin("k", viewer, "en");
    await wait("needs_approval");
    await approved.approve();
    await wait("done");
    await upon((wake) => { onRestart = wake; return () => { onRestart = null; }; }, () => (restarted.includes("k") ? true : undefined), "k restarted");
    assert.deepEqual(restarted, ["k"]);
    await accounts.check("k", "en");
    assert.deepEqual([files.names(), files.db()], [["data.sqlite3"], "signed in with Google"]);
  } finally {
    await accounts.close();
    store.close();
  }
});

test("macOS Kiro keeps multiple accounts isolated across login, checkProfile, and loginCommand even when kiro-cli ignores XDG_DATA_HOME", { skip: NO_TERMINAL || WINDOWS }, async () => {
  const dir = temp("kiro-macos-multi");
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const realHome = join(dir, "real-home");
  const globalDir = join(realHome, "Library", "Application Support", "kiro-cli");
  mkdirSync(globalDir, { recursive: true });
  writeFileSync(join(globalDir, "data.sqlite3"), JSON.stringify({ accountType: "SocialGoogle", email: "global@example.com" }));

  const approve1 = join(dir, "approve-1");
  const approve2 = join(dir, "approve-2");
  // Fake macOS kiro-cli: ignores XDG_DATA_HOME & KIRO_DATA_DIR completely, reading/writing ONLY
  // `$HOME/Library/Application Support/kiro-cli/data.sqlite3` just like real macOS kiro-cli 3.7.1.
  const macFakeKiro = (approveFile: string, email: string) => `#!/usr/bin/env node
    const fs = require("node:fs"), path = require("node:path");
    const args = process.argv.slice(2);
    const dbDir = path.join(process.env.HOME || "", "Library", "Application Support", "kiro-cli");
    const dbPath = path.join(dbDir, "data.sqlite3");
    if (args[0] === "whoami") {
      if (!fs.existsSync(dbPath)) { process.stdout.write(JSON.stringify({ account: null }) + "\\n"); process.exit(0); }
      process.stdout.write(fs.readFileSync(dbPath, "utf8") + "\\n");
      process.exit(0);
    }
    if (args[0] === "chat" && args.includes("--list-models")) {
      process.stdout.write(JSON.stringify({ models: [{ model_id: "claude-opus-5.5" }], default_model: "auto" }) + "\\n");
      process.exit(0);
    }
    if (args[0] === "login") {
      if (fs.existsSync(dbPath)) {
        process.stderr.write("error: Already logged in, please logout with kiro-cli logout first\\n");
        process.exit(1);
      }
      process.stdout.write("? Select login method ›\\n❯ Use for Free with Builder ID\\n  Use with Google\\n  Use with GitHub\\n");
      let buf = "", chosen = 0;
      const names = ["AWS Builder ID", "Google", "GitHub"];
      const types = ["BuilderId", "SocialGoogle", "SocialGithub"];
      const urls = ["https://view.awsapps.com/start/#/device?user_code=AAAA-1111", "https://app.kiro.dev/account/device?user_code=BBBB-2222&login_provider=Google", "https://app.kiro.dev/account/device?user_code=CCCC-3333&login_provider=Github"];
      const done = () => {
        process.stdout.write("✔ Select login method · Use with " + names[chosen] + "\\n" + urls[chosen] + "\\nCode: BBBB-2222\\n");
        const poll = setInterval(() => {
          if (!fs.existsSync(${JSON.stringify(approveFile)})) return;
          clearInterval(poll);
          fs.mkdirSync(dbDir, { recursive: true });
          fs.writeFileSync(dbPath, JSON.stringify({ accountType: types[chosen], email: ${JSON.stringify(email)} }));
          process.exit(0);
        }, 25);
      };
      if (process.stdin.isTTY) process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on("data", (d) => {
        buf += d.toString("utf8");
        while (buf.includes("\\x1b[B")) { chosen = Math.min(2, chosen + 1); buf = buf.replace("\\x1b[B", ""); }
        if (buf.includes("\\r") || buf.includes("\\n")) { process.stdin.pause(); done(); }
      });
    }
  `;
  const cli1 = join(dir, "kiro-1");
  const cli2 = join(dir, "kiro-2");
  script(cli1, macFakeKiro(approve1, "first@gmail.com"));
  script(cli2, macFakeKiro(approve2, "second@gmail.com"));
  // Also install a `kiro-cli` on PATH for checkProfile (`statusOf`).
  script(join(binDir, "kiro-cli"), macFakeKiro(approve1, "first@gmail.com"));

  const h1 = join(dir, "homes", "k1");
  const h2 = join(dir, "homes", "k2");
  const baseEnv = { ...process.env, HOME: realHome, PATH: `${binDir}:${process.env.PATH ?? ""}` };

  const logins1 = new LoginManager(join(dir, "d1"), { claude: "claude", codex: "codex", kiro: exe(cli1) }, () => baseEnv);
  const logins2 = new LoginManager(join(dir, "d2"), { claude: "claude", codex: "codex", kiro: exe(cli2) }, () => baseEnv);
  const wait = (mgr: LoginManager, id: string, state: LoginState) =>
    upon((wake) => mgr.changes(wake), () => (mgr.get(id)?.state === state ? mgr.get(id)! : undefined), `${id} ${state}`);
  try {
    // Sign in account 1 (Google) — never collides with realHome's global@example.com.
    await logins1.start({ id: "k1", runtime: "kiro", home: h1, kiro: "google", os: "macos" }, "en");
    await wait(logins1, "k1", "needs_approval");
    writeFileSync(approve1, "ok");
    await wait(logins1, "k1", "done");

    // Sign in account 2 (Google) — never collides with account 1 or realHome.
    await logins2.start({ id: "k2", runtime: "kiro", home: h2, kiro: "google", os: "macos" }, "en");
    await wait(logins2, "k2", "needs_approval");
    writeFileSync(approve2, "ok");
    await wait(logins2, "k2", "done");

    // Both DBs landed in their own canonical `<home>/kiro/data/kiro-cli/data.sqlite3` via the relative symlink.
    assert.equal(JSON.parse(readFileSync(join(kiroData(h1), "kiro-cli", "data.sqlite3"), "utf8")).email, "first@gmail.com");
    assert.equal(JSON.parse(readFileSync(join(kiroData(h2), "kiro-cli", "data.sqlite3"), "utf8")).email, "second@gmail.com");
    assert.equal(JSON.parse(readFileSync(join(globalDir, "data.sqlite3"), "utf8")).email, "global@example.com");

    // checkProfile isolates both profiles on macOS without leaking realHome's global account.
    const c1 = await checkProfile({ runtime: "kiro", kind: "subscription", key: "", via: {}, home: h1, env: baseEnv, machine: false, lang: "en", os: "macos" });
    const c2 = await checkProfile({ runtime: "kiro", kind: "subscription", key: "", via: {}, home: h2, env: baseEnv, machine: false, lang: "en", os: "macos" });
    const cEmpty = await checkProfile({ runtime: "kiro", kind: "subscription", key: "", via: {}, home: join(dir, "homes", "empty"), env: baseEnv, machine: false, lang: "en", os: "macos" });
    assert.equal(c1.state, "ok");
    assert.ok(c1.detail.includes("first@gmail.com"), c1.detail);
    assert.equal(c2.state, "ok");
    assert.ok(c2.detail.includes("second@gmail.com"), c2.detail);
    assert.equal(cEmpty.state, "login");

    // Pre-isolation legacy macOS profile (has account.json, no mac-home, no isolated DB) keeps reading realHome's
    // shared DB so existing Mac profiles do not sign out on upgrade; cancelling a re-login removes the freshly-created
    // empty mac-home so the legacy login stays intact, while completing re-login migrates it to isolated storage.
    const hLegacy = join(dir, "homes", "legacy");
    await noteKiroAccount(hLegacy, { email: "global@example.com", method: "google" });
    const cLegacy = await checkProfile({ runtime: "kiro", kind: "subscription", key: "", via: {}, home: hLegacy, env: baseEnv, machine: false, lang: "en", os: "macos" });
    assert.equal(cLegacy.state, "ok");
    assert.ok(cLegacy.detail.includes("global@example.com"), cLegacy.detail);
    assert.equal(existsSync(kiroMacAuthHome(hLegacy)), false);

    // Start re-login on the legacy profile, then cancel before approval: freshly-created mac-home must be cleaned up.
    const approveLegacy = join(dir, "approve-legacy");
    const cliLegacy = join(dir, "kiro-legacy");
    script(cliLegacy, macFakeKiro(approveLegacy, "migrated@gmail.com"));
    const loginsLegacy = new LoginManager(join(dir, "d-legacy"), { claude: "claude", codex: "codex", kiro: exe(cliLegacy) }, () => baseEnv);
    try {
      await loginsLegacy.start({ id: "legacy", runtime: "kiro", home: hLegacy, kiro: "google", os: "macos" }, "en");
      await wait(loginsLegacy, "legacy", "needs_approval");
      assert.equal(existsSync(kiroMacAuthHome(hLegacy)), true);
      loginsLegacy.cancel("legacy");
      await loginsLegacy.close();
    } finally {
      await loginsLegacy.close();
    }
    assert.equal(existsSync(kiroMacAuthHome(hLegacy)), false);
    const cLegacyAfterCancel = await checkProfile({ runtime: "kiro", kind: "subscription", key: "", via: {}, home: hLegacy, env: baseEnv, machine: false, lang: "en", os: "macos" });
    assert.equal(cLegacyAfterCancel.state, "ok");
    assert.ok(cLegacyAfterCancel.detail.includes("global@example.com"), cLegacyAfterCancel.detail);

    // Explicit profile.env.HOME is honored by checkProfile without overriding HOME or creating mac-home.
    const customProfileHome = join(dir, "homes", "custom-env-profile");
    const customMacHome = join(dir, "custom-home-override");
    mkdirSync(join(customMacHome, "Library", "Application Support", "kiro-cli"), { recursive: true });
    writeFileSync(join(customMacHome, "Library", "Application Support", "kiro-cli", "data.sqlite3"), JSON.stringify({ accountType: "SocialGoogle", email: "custom@gmail.com" }));
    const cCustom = await checkProfile({
      runtime: "kiro",
      kind: "subscription",
      key: "",
      via: {},
      home: customProfileHome,
      profile: { id: "k-custom", name: "k-custom", runtime: "kiro", runtimes: ["kiro"], models: [], named: [], backgroundOnMessage: false, access: { kind: "subscription" }, home: customProfileHome, env: { HOME: customMacHome }, maxConcurrentSessions: 1 },
      env: baseEnv,
      machine: false,
      lang: "en",
      os: "macos",
    });
    assert.equal(cCustom.state, "ok");
    assert.ok(cCustom.detail.includes("custom@gmail.com"), cCustom.detail);
    assert.equal(existsSync(kiroMacAuthHome(customProfileHome)), false);

    // If prepareKiroMacAuthHome fails (e.g. a regular file blocks `<home>/kiro/mac-home`), login fails cleanly
    // without spawning `kiro-cli` or falling back to the user's real `$HOME`.
    const blockedHome = join(dir, "homes", "mac-prep-blocked");
    mkdirSync(kiroHome(blockedHome), { recursive: true });
    writeFileSync(kiroMacAuthHome(blockedHome), "not-a-directory");
    const realHomeBefore = existsSync(join(realHome, "Library", "Application Support", "kiro-cli", "data.sqlite3"))
      ? readFileSync(join(realHome, "Library", "Application Support", "kiro-cli", "data.sqlite3"), "utf8")
      : "";
    const prepFailJob = await logins1.start(
      { id: "k-prep-fail", runtime: "kiro", home: blockedHome, os: "macos", kiro: "google" },
      "en",
    );
    assert.equal(prepFailJob.state, "failed");
    assert.ok((prepFailJob.error ?? "").length > 0);
    assert.equal(readFileSync(join(realHome, "Library", "Application Support", "kiro-cli", "data.sqlite3"), "utf8"), realHomeBefore);
    assert.equal(existsSync(join(kiroData(blockedHome), "kiro-cli", "data.sqlite3")), false);

    // loginCommand switches between HOME=... on macOS and XDG_DATA_HOME=... on Linux.
    assert.equal(loginCommand("kiro", h1, false, "macos"), `HOME=${kiroMacAuthHome(h1)} KIRO_HOME=${kiroHome(h1)} kiro-cli login --use-device-flow`);
    assert.equal(loginCommand("kiro", h1, false, "linux"), `XDG_DATA_HOME=${kiroData(h1)} KIRO_HOME=${kiroHome(h1)} kiro-cli login --use-device-flow`);
  } finally {
    logins1.close();
    logins2.close();
  }
});

test("Claude login failure preserves the trailing error instead of front-truncating after a long authorize URL", async () => {
  const longUrl = `https://claude.com/cai/oauth/authorize?code=true&client_id=test&scope=${"x".repeat(520)}&state=st99`;
  const combined = `Opening browser to sign in...\nIf the browser didn't open, visit: ${longUrl}\nPaste code here if prompted > Couldn't log in: That code wasn't accepted.`;
  assert.equal(lastLines(combined), "Paste code here if prompted > Couldn't log in: That code wasn't accepted.");
  assert.equal(lastLines("a\nb\nc\nd\ne\n"), "b\nc\nd\ne");
  assert.equal(lastLines("   \n\r\n"), "");
  const singleLong = `${"a".repeat(650)}TAIL_ERROR`;
  const tail = lastLines(singleLong);
  assert.equal([...tail].length, 600);
  assert.ok(tail.startsWith("…") && tail.endsWith("TAIL_ERROR"), tail);

  const dir = temp("login-claude-err");
  const fake = join(dir, "fake-claude");
  script(
    fake,
    [
      "#!/bin/sh",
      'echo "Opening browser to sign in..."',
      `printf "If the browser didn't open, visit: ${longUrl}\\nPaste code here if prompted > "`,
      'if [ -f "$CLAUDE_CONFIG_DIR/fail-early" ]; then',
      '  echo "OAuth handshake failed: network unreachable" >&2',
      "  exit 1",
      "fi",
      "IFS= read -r line",
      `echo "Couldn't log in: That code wasn't accepted. Sign in again to get a new code." >&2`,
      "exit 1",
    ].join("\n"),
  );
  const logins = new LoginManager(dir, { claude: exe(fake), codex: exe(fake) });
  const wait = (profile: string, state: LoginState) =>
    upon((wake) => logins.changes(wake), () => (logins.get(profile)?.state === state ? logins.get(profile) : undefined), `${profile} ${state}`);
  try {
    // 1. After submitCode, the failure reports only the post-code error, not the startup banner or authorize URL.
    const sub = { id: "sub-post", runtime: "claude" as const, home: join(dir, "homes", "sub-post") };
    await logins.start(sub, "en");
    await wait("sub-post", "needs_code");
    await logins.submitCode("sub-post", "bad#st99", "en");
    const postFailed = await wait("sub-post", "failed");
    assert.equal(postFailed.error, "Couldn't log in: That code wasn't accepted. Sign in again to get a new code.");

    // 2. Before submitCode, a non-zero exit after the long URL drops the URL and keeps the trailing error.
    const earlyHome = join(dir, "homes", "sub-early");
    mkdirSync(earlyHome, { recursive: true });
    writeFileSync(join(earlyHome, "fail-early"), "1");
    await logins.start({ id: "sub-early", runtime: "claude" as const, home: earlyHome }, "en");
    const earlyFailed = await wait("sub-early", "failed");
    assert.ok(earlyFailed.error!.includes("OAuth handshake failed: network unreachable"), earlyFailed.error!);
    assert.ok(!earlyFailed.error!.includes("/oauth/authorize?"), earlyFailed.error!);
  } finally {
    await logins.close();
  }
});
