// Allowances and renewing a Claude login: against local providers, in temp homes.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { devNull } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Accounts } from "../src/accounts/index.ts";
import { agyAllowance, agyModelWindows, agyScopeForModel, agyVerify, clipKeepingLinks } from "../src/accounts/agy-quota.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store } from "../src/store/store.ts";
import { testClock } from "./hub-fakes.ts";
import { kiroAuthFromKv, kiroQuota, parseKiroQuota } from "../src/accounts/kiro-quota.ts";
import { claudeOAuthToken, RefreshLock } from "../src/accounts/oauth.ts";
import { readClaudeCredentials } from "../src/agents/machine-logins.ts";
import { URLS } from "../src/accounts/profiles.ts";
import { formatOverageCreditsNotice } from "../src/sessions/accounts.ts";
import { overageCredits } from "../src/sessions/pool.ts";
import { at, checkQuota, claudeUsage, claudeWithRefresh, codexQuota, codexUsage, codexWindows, copilotQuotaOf, grokQuotaOf, kimiWindows, machineUsage, windowKind, windowLabel } from "../src/accounts/quota.ts";
import { AGY_FILE_TOKENS, SESSIONS, agyAccountFile, agyConversations, agyHome, agyKeychain, agyToken, geminiDir } from "../src/agents/agy.ts";
import { kiroAccountFile, kiroData } from "../src/agents/kiro.ts";
import { tr } from "../src/ops/i18n.ts";
import { platform } from "../src/platform/index.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { machine, provider, script, temp, until } from "./accounts-fakes.ts";

describe("allowances and renewing", { concurrency: true }, () => {
  test("MiniMax Token Plan reports shared text quota and leaves ordinary keys alone", async (t) => {
    const start = 1_800_000_000_000;
    const end = start + 5 * 60 * 60_000;
    const weeklyEnd = start + 7 * 24 * 60 * 60_000;
    const p = await provider(() => ({
      status: 200,
      body: {
        base_resp: { status_code: 0 },
        model_remains: [
          { model_name: "video", current_interval_remaining_percent: 10, start_time: start, end_time: end },
          {
            model_name: "general", start_time: start, end_time: end, current_interval_remaining_percent: 75,
            weekly_start_time: start, weekly_end_time: weeklyEnd, current_weekly_remaining_percent: 95,
          },
        ],
      },
    }));
    t.after(p.close);
    const urls = { ...URLS, minimaxCnQuota: p.base + "/v1/token_plan/remains" };
    const profile = { id: "minimax", runtime: "claude", home: "homes/minimax" } as const;
    const check = (key: string) => {
      const configured = { ...profile, access: { kind: "api-provider", provider: "minimax-cn", key } };
      return checkQuota(hubConfig({ profiles: [configured] }, "/x").profiles[0]!, {}, undefined, urls, "en");
    };

    assert.equal((await check("ordinary-key")).state, "unsupported");
    assert.equal(p.asked.length, 0);
    const result = await check("sk-cp-test");
    assert.equal(result.state, "ok");
    assert.deepEqual(result.windows, [
      { label: "5 小时", kind: "rolling", minutes: 300, usedPercent: 25, resetsAt: end },
      { label: "每周", kind: "weekly", minutes: 10080, usedPercent: 5, resetsAt: weeklyEnd },
    ]);
    assert.deepEqual(p.asked.map((r) => [r.method, r.url, r.headers.authorization]), [
      ["GET", "/v1/token_plan/remains", "Bearer sk-cp-test"],
    ]);
  });

  test("GLM Coding Plan reports token windows and treats a failed lookup as unavailable", async (t) => {
    const reset = 1_800_000_000_000;
    let code = 200;
    const p = await provider(() => ({
      status: 200,
      body: {
        code,
        data: { limits: [
          { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 11, nextResetTime: reset },
          { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 0 },
          { type: "TIME_LIMIT", unit: 5, number: 1, percentage: 37, nextResetTime: reset },
        ] },
      },
    }));
    t.after(p.close);
    const urls = { ...URLS, glmCodingCnQuota: p.base + "/api/monitor/usage/quota/limit" };
    const profile = {
      id: "glm", runtime: "pi", home: "homes/glm",
      access: { kind: "api-provider", provider: "zai-coding-cn", key: "glm-test" },
    } as const;
    const check = () => checkQuota(hubConfig({ profiles: [profile] }, "/x").profiles[0]!, {}, undefined, urls, "en");

    const result = await check();
    assert.equal(result.state, "ok");
    assert.deepEqual(result.windows, [
      { label: "5 小时", kind: "rolling", minutes: 300, usedPercent: 0, resetsAt: null },
      { label: "每周", kind: "weekly", minutes: 10080, usedPercent: 11, resetsAt: reset },
    ]);
    assert.deepEqual(p.asked.map((r) => [r.method, r.url, r.headers.authorization]), [
      ["GET", "/api/monitor/usage/quota/limit", "Bearer glm-test"],
    ]);
    code = 401;
    assert.equal((await check()).state, "unavailable");
  });

  test("an account its provider refuses is blocked, a sign-in no longer good is not", async () => {
    let p = await provider(() => ({ status: 403, body: { error: { message: "This organization has been disabled." } } }));
    const blocked = await claudeUsage(p.base, "t", "zh");
    assert.equal(blocked.state, "blocked");
    assert.ok(blocked.detail!.includes("This organization has been disabled"));
    await p.close();
    p = await provider(() => ({ status: 401, body: { error: { message: "OAuth token has expired" } } }));
    const expired = await claudeUsage(p.base, "t", "zh");
    assert.deepEqual([expired.state, expired.detail], ["unavailable", "登录已过期或失效"]);
    await p.close();
    p = await provider(() => ({ status: 401, body: { detail: "Your account has been deactivated" } }));
    assert.equal((await claudeUsage(p.base, "t", "zh")).state, "blocked");
    await p.close();
  });

  test("a Claude subscription's allowance says whether its usage credits (what Fast is billed to) are on", async () => {
    let extra: unknown = { is_enabled: true, monthly_limit: 5000 };
    const p = await provider(() => ({ status: 200, body: { five_hour: { utilization: 5, resets_at: null }, extra_usage: extra } }));
    assert.equal((await claudeUsage(p.base, "t", "zh")).extraUsage, true);
    extra = { is_enabled: false };
    assert.equal((await claudeUsage(p.base, "t", "zh")).extraUsage, false);
    extra = null;
    assert.equal("extraUsage" in (await claudeUsage(p.base, "t", "zh")), false, "not said: not known");
    await p.close();
  });

  test("a model's own week under a Claude subscription's is read apart from the account's windows", async () => {
    // As Anthropic answered on 2026-11-09 (the fields this reads).
    const week = { utilization: 10, resets_at: "2026-11-16T11:59:59.936566+00:00" };
    const limits = [
      { kind: "weekly_all", group: "weekly", percent: 10, resets_at: week.resets_at, scope: null, is_active: true },
      { kind: "weekly_scoped", group: "weekly", percent: 8, resets_at: "2026-11-16T11:59:59.936748+00:00", scope: { model: { id: null, display_name: "Fable" }, surface: null }, is_active: false },
      { kind: "weekly_scoped", group: "weekly", percent: 40, resets_at: null, scope: { model: { id: null, display_name: "Opus" }, surface: null } },
      { kind: "session_scoped", group: "session", percent: 1, resets_at: null, scope: { model: { id: null, display_name: "Fable" }, surface: null } },
    ];
    const p = await provider(() => ({ status: 200, body: { five_hour: null, seven_day: week, seven_day_opus: { utilization: 40, resets_at: null }, limits } }));
    const quota = await claudeUsage(p.base, "t", "zh");
    const resetsAt = Date.parse("2026-11-16T11:59:59.936Z");
    assert.deepEqual(quota.windows, [
      { label: "每周", kind: "weekly", usedPercent: 10, resetsAt, minutes: 10080 },
      // (Opus's week of a group, the account's: no scope, which would weigh calls against it alone)
      { label: "每周 · Opus", kind: "weekly", group: "Opus", usedPercent: 40, resetsAt: null, minutes: 10080 },
    ]);
    assert.equal("scope" in quota.windows[1]!, false);
    assert.deepEqual(
      quota.scoped,
      [{ label: "每周 · Fable", kind: "weekly", group: "Fable", usedPercent: 8, resetsAt, minutes: 10080, scope: "Fable" }],
      "Opus's said once, by its field; a group not known left out",
    );
    // A login of the machine's that is no profile yet is offered by the account's own windows alone.
    const m = machine(); // (its `security` finds no keychain item: the login is the file's)
    mkdirSync(join(m.home, ".claude"));
    writeFileSync(join(m.home, ".claude", ".credentials.json"), JSON.stringify(credentials(Date.now() + 3_600_000)));
    const offered = await machineUsage("claude", m.env, { ...URLS, anthropic: p.base }, "zh");
    assert.deepEqual([offered!.windows.length, "scoped" in offered!], [2, false]);
    await p.close();
    const none = await provider(() => ({ status: 200, body: { seven_day: week, limits: [limits[0]] } }));
    assert.equal("scoped" in (await claudeUsage(none.base, "t", "zh")), false);
    await none.close();
  });

  test("an Antigravity CLI Google sign-in's allowance is read via `agy -p /usage` in its profile files", async () => {
    const home = temp("agy-quota");
    const dump = join(home, "dump");
    const fakePath = `${fileURLToPath(new URL("./fake", import.meta.url))}${delimiter}${process.env.PATH ?? ""}`;
    const tokenPath = agyToken(home);
    mkdirSync(join(home, "agy", ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(
      tokenPath,
      JSON.stringify({
        token: { access_token: "ya29.ok", token_type: "Bearer", refresh_token: "1//refresh" },
        auth_method: "oauth",
        id_token_email: "me@gmail.com",
      }),
    );
    const profile = hubConfig({ profiles: [{ id: "ag", home, runtime: "agy", access: { kind: "subscription" } }] }, "/x").profiles[0]!;
    // Google's API asked beside the CLI only when turned on (`directQuota: true`).
    const direct = { ...profile, directQuota: true };
    const env = { PATH: fakePath, FAKE_DUMP: dump, GEMINI_API_KEY: "machine-key" };
    const urls = { ...URLS, agyQuota: "https://aicode.example.test" };
    const q = await checkQuota(profile, env, undefined, urls, "zh");
    assert.equal(q.state, "ok");
    assert.deepEqual(q.windows, [
      { label: "每周 · Gemini", kind: "weekly", group: "Gemini", usedPercent: 25, resetsAt: Date.parse("2026-11-19T09:14:38Z"), minutes: 10080, scope: "gemini" },
      { label: "5 小时 · Gemini", kind: "rolling", group: "Gemini", usedPercent: 10, resetsAt: Date.parse("2026-11-12T14:14:38Z"), minutes: 300, scope: "gemini" },
      { label: "每周 · Claude / GPT", kind: "weekly", group: "Claude / GPT", usedPercent: 60, resetsAt: Date.parse("2026-11-19T09:14:38Z"), minutes: 10080, scope: "3p" },
      { label: "5 小时 · Claude / GPT", kind: "rolling", group: "Claude / GPT", usedPercent: 100, resetsAt: Date.parse("2026-11-12T14:14:38Z"), minutes: 300, scope: "3p" },
    ]);
    const ran = JSON.parse(readFileSync(dump, "utf8").trim().split("\n")[0]!);
    assert.deepEqual(ran.args, ["--log-file", devNull, "-p", "/usage", "--output-format", "json"]);
    assert.equal(ran.home, agyHome(home));
    assert.equal(ran.userProfile, agyHome(home));
    assert.equal(ran.geminiDir, geminiDir(home));
    assert.equal(ran.fileTokens, AGY_FILE_TOKENS.SSH_CLIENT);
    assert.equal(ran.forceFileTokens, AGY_FILE_TOKENS.AGY_CLI_FORCE_FILE_TOKEN_STORAGE);
    assert.equal(ran.cloudCodeUrl, "https://aicode.example.test");
    assert.equal(ran.key, null, "scrubs inherited GEMINI_API_KEY");
    assert.equal(ran.updates, "true", "agy takes only \"true\" to keep its updater off");

    let hasGeminiWeekly = true;
    const weeklyReset = "2030-01-20T08:00:00Z";
    const cliUserAgent = /^antigravity\/cli\/\d+\.\d+\.\d+/;
    const quotaApi = await provider((req) => {
      if (req.url.endsWith(":loadCodeAssist")) {
        return { status: 200, body: { paidTier: { id: "g1-pro-tier" }, cloudaicompanionProject: "aicode-consumers" } };
      }
      if (req.url.endsWith(":retrieveUserQuotaSummary")) {
        // Google omits the Gemini Models group when User-Agent lacks the CLI product segment.
        const includeGemini = cliUserAgent.test(String(req.headers["user-agent"] ?? ""));
        return {
          status: 200,
          body: {
            quotaSummary: {
              groups: [
                ...(includeGemini
                  ? [
                      {
                        displayName: "Gemini Models",
                        buckets: [
                          { bucketId: "gemini-5h", remainingFraction: 0.5 },
                          ...(hasGeminiWeekly ? [{ bucketId: "gemini-weekly", remainingFraction: 0.68, resetTime: weeklyReset }] : []),
                        ],
                      },
                    ]
                  : []),
                { displayName: "Gemini 4 Argon", buckets: [{ bucketId: "gemini-argon-wtu-weekly", remainingFraction: 0.8 }] },
              ],
            },
          },
        };
      }
      return { status: 404, body: {} };
    });
    try {
      const apiUrls = { ...URLS, agyQuota: quotaApi.base };
      const complete = await checkQuota(direct, { PATH: fakePath }, undefined, apiUrls, "zh");
      assert.deepEqual(complete.windows, q.windows);
      assert.deepEqual(quotaApi.asked, []);

      const partialEnv = { PATH: fakePath, FAKE_AGY_USAGE_NO_GEMINI_WEEKLY: "1" };
      const supplemented = await checkQuota(direct, partialEnv, undefined, apiUrls, "zh");
      assert.deepEqual(supplemented.windows, [
        { label: "每周 · Gemini", kind: "weekly", group: "Gemini", usedPercent: 32, resetsAt: Date.parse(weeklyReset), minutes: 10080, scope: "gemini" },
        ...q.windows.slice(1),
      ]);
      assert.deepEqual(
        quotaApi.asked.map(({ url, body, headers }) => [url, body, headers["user-agent"]]),
        [
          ["/v1internal:loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } }, "antigravity/cli/1.5.15"],
          ["/v1internal:retrieveUserQuotaSummary", { project: "aicode-consumers" }, "antigravity/cli/1.5.15"],
        ],
      );

      // By default (`directQuota` unset) and turned off, only the CLI is asked: Gemini's week stays missing.
      quotaApi.asked.length = 0;
      const notSupplemented = await checkQuota(profile, partialEnv, undefined, apiUrls, "zh");
      assert.deepEqual(notSupplemented.windows, q.windows.slice(1));
      assert.deepEqual(quotaApi.asked, []);
      const turnedOff = await checkQuota({ ...profile, directQuota: false }, partialEnv, undefined, apiUrls, "zh");
      assert.deepEqual(turnedOff.windows, q.windows.slice(1));
      assert.deepEqual(quotaApi.asked, []);

      hasGeminiWeekly = false;
      const unavailable = await checkQuota(direct, partialEnv, undefined, apiUrls, "zh");
      assert.deepEqual(unavailable.windows, q.windows.slice(1));
    } finally {
      await quotaApi.close();
    }

    // Supplementing a missing Gemini weekly window queries daily before production so the active daily pool's real
    // usage wins over production's separate pool, falling back to production only when daily answered cleanly and
    // omitted the window. A failed daily summary request must not fall back to production's untouched 0% pool.
    let dailySummaryStatus = 200;
    let dailyWeekly = true;
    const prodReset = "2030-01-21T08:00:00Z";
    const splitGeminiReset = "2030-01-15T08:00:00Z";
    const splitThirdPartyReset = "2030-01-15T08:15:00Z";
    const dailyApi = await provider((req) => {
      if (req.url.endsWith(":loadCodeAssist")) {
        return { status: 200, body: { paidTier: { id: "g1-ultra-tier" }, cloudaicompanionProject: "aicode-consumers" } };
      }
      if (req.url.endsWith(":retrieveUserQuotaSummary")) {
        if (dailySummaryStatus !== 200) return { status: dailySummaryStatus, body: { error: { message: "internal" } } };
        const includeGemini = cliUserAgent.test(String(req.headers["user-agent"] ?? ""));
        return {
          status: 200,
          body: {
            groups: [
              ...(includeGemini && dailyWeekly
                ? [{ displayName: "Gemini Models", buckets: [{ bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.68, resetTime: weeklyReset }] }]
                : []),
              { displayName: "Claude and GPT models", buckets: [{ bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.6 }] },
            ],
          },
        };
      }
      if (req.url.endsWith(":fetchAvailableModels")) {
        return {
          status: 200,
          body: {
            models: {
              "gemini-4-hydrogen-sonar": { quotaInfo: { remainingFraction: 0.92, resetTime: splitGeminiReset } },
              "claude-opus-5-5-high": { quotaInfo: { remainingFraction: 0.9, resetTime: splitThirdPartyReset } },
            },
          },
        };
      }
      return { status: 404, body: {} };
    });
    const prodApi = await provider((req) => {
      if (req.url.endsWith(":retrieveUserQuotaSummary")) {
        const includeGemini = cliUserAgent.test(String(req.headers["user-agent"] ?? ""));
        return {
          status: 200,
          body: {
            groups: [
              ...(includeGemini
                ? [{ displayName: "Gemini Models", buckets: [{ bucketId: "gemini-weekly", window: "weekly", remainingFraction: 1, resetTime: prodReset }] }]
                : []),
            ],
          },
        };
      }
      return { status: 404, body: {} };
    });
    try {
      const splitUrls = { ...URLS, agyQuota: dailyApi.base, agyQuotaProduction: prodApi.base };
      const partialEnv = { PATH: fakePath, FAKE_AGY_USAGE_NO_GEMINI_WEEKLY: "1" };

      const fromDaily = await checkQuota(direct, partialEnv, undefined, splitUrls, "zh");
      assert.deepEqual(fromDaily.windows[0], { label: "每周 · Gemini", kind: "weekly", group: "Gemini", usedPercent: 32, resetsAt: Date.parse(weeklyReset), minutes: 10080, scope: "gemini" });
      assert.equal(prodApi.asked.length, 0, "production is not queried when daily returns Gemini weekly");

      // Daily summary fails (500): do not query production or fabricate a 0% Gemini weekly window.
      dailySummaryStatus = 500;
      const dailyFailed = await checkQuota(direct, partialEnv, undefined, splitUrls, "zh");
      assert.deepEqual(dailyFailed.windows, q.windows.slice(1));
      assert.equal(prodApi.asked.length, 0, "production is not queried when daily summary fails");

      // Direct location-ineligible fallback with daily summary returning 500: do not query production either.
      const splitLocationErr = "Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.";
      const directDailyFailed = await checkQuota(direct, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: splitLocationErr }, undefined, splitUrls, "zh");
      assert.equal(directDailyFailed.state, "ok");
      assert.equal(directDailyFailed.windows.some((w) => w.scope === "gemini" && w.minutes === 10080), false);
      assert.deepEqual(directDailyFailed.windows, [
        { label: "5 小时 · Gemini", kind: "rolling", group: "Gemini", usedPercent: 8, resetsAt: Date.parse(splitGeminiReset), minutes: 300, scope: "gemini" },
        { label: "5 小时 · Claude / GPT", kind: "rolling", group: "Claude / GPT", usedPercent: 10, resetsAt: Date.parse(splitThirdPartyReset), minutes: 300, scope: "3p" },
      ]);
      assert.equal(prodApi.asked.length, 0, "direct fallback does not query production when daily summary fails");

      // Daily answers 200 cleanly but omits Gemini weekly: fall back to production on both paths.
      dailySummaryStatus = 200;
      dailyWeekly = false;
      const fromProd = await checkQuota(direct, partialEnv, undefined, splitUrls, "zh");
      assert.deepEqual(fromProd.windows[0], { label: "每周 · Gemini", kind: "weekly", group: "Gemini", usedPercent: 0, resetsAt: Date.parse(prodReset), minutes: 10080, scope: "gemini" });
      assert.deepEqual(
        prodApi.asked.map(({ url, body, headers }) => [url, body, headers["user-agent"]]),
        [["/v1internal:retrieveUserQuotaSummary", { project: "aicode-consumers" }, "antigravity/cli/1.5.15"]],
      );

      const directFromProd = await checkQuota(direct, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: splitLocationErr }, undefined, splitUrls, "zh");
      assert.deepEqual(directFromProd.windows.find((w) => w.scope === "gemini" && w.minutes === 10080), {
        label: "每周 · Gemini",
        kind: "weekly",
        group: "Gemini",
        usedPercent: 0,
        resetsAt: Date.parse(prodReset),
        minutes: 10080,
        scope: "gemini",
      });
      assert.equal(prodApi.asked.length, 2);
    } finally {
      await dailyApi.close();
      await prodApi.close();
    }

    // macOS: `agy` is kept to the profile's file (`AGY_FILE_TOKENS`, HOME its agy/), never the login keychain's one
    // item. A profile whose file `agy` had moved into that item takes it back when the item is its noted account; an
    // unsigned profile (even with `agy/sessions` linked by `linkTranscripts` and a cancelled `agy` home) and one whose
    // item is another account's spawn nothing.
    const keyringHome = temp("agy-quota-keyring");
    const keyringDump = join(keyringHome, "dump");
    mkdirSync(agyConversations(keyringHome), { recursive: true });
    writeFileSync(join(agyConversations(keyringHome), "conv.db"), "db");
    writeFileSync(agyAccountFile(keyringHome), JSON.stringify({ email: "me@gmail.com" }));
    const kept = JSON.stringify({ token: { access_token: "ya29.kept" }, auth_method: "consumer", id_token_email: "me@gmail.com" });
    const keyringProfile = hubConfig({ profiles: [{ id: "ag-k", home: keyringHome, runtime: "agy", access: { kind: "subscription" } }] }, "/x").profiles[0]!;
    const hadKeychain = platform.hasKeychain;
    const read = agyKeychain.read;
    platform.hasKeychain = true;
    agyKeychain.read = async () => `go-keyring-base64:${Buffer.from(kept).toString("base64")}`;
    try {
      const kq = await checkQuota(keyringProfile, { HOME: temp("agy-real-home"), PATH: fakePath, FAKE_DUMP: keyringDump }, undefined, URLS, "zh");
      assert.equal(kq.state, "ok");
      const kran = JSON.parse(readFileSync(keyringDump, "utf8").trim().split("\n")[0]!);
      assert.deepEqual([kran.home, kran.geminiDir, kran.fileTokens, kran.forceFileTokens], [agyHome(keyringHome), geminiDir(keyringHome), AGY_FILE_TOKENS.SSH_CLIENT, AGY_FILE_TOKENS.AGY_CLI_FORCE_FILE_TOKEN_STORAGE]);
      assert.equal(readFileSync(agyToken(keyringHome), "utf8"), kept);

      const otherHome = temp("agy-quota-other");
      const otherDump = join(otherHome, "dump");
      mkdirSync(agyHome(otherHome), { recursive: true });
      writeFileSync(agyAccountFile(otherHome), JSON.stringify({ email: "other@gmail.com" }));
      const otherProfile = hubConfig({ profiles: [{ id: "ag-o", home: otherHome, runtime: "agy", access: { kind: "subscription" } }] }, "/x").profiles[0]!;
      const oq = await checkQuota(otherProfile, { PATH: fakePath, FAKE_DUMP: otherDump }, undefined, URLS, "zh");
      assert.deepEqual([oq.state, oq.detail], ["unavailable", "登录已过期或失效"]);
      assert.equal(existsSync(otherDump), false, "another account's item is not taken");

      const unsignedHome = temp("agy-quota-unsigned");
      const unsignedDump = join(unsignedHome, "dump");
      mkdirSync(join(agyHome(unsignedHome), SESSIONS), { recursive: true });
      mkdirSync(join(unsignedHome, "agy", ".gemini", "antigravity-cli"), { recursive: true });
      const unsignedProfile = hubConfig({ profiles: [{ id: "ag-u", home: unsignedHome, runtime: "agy", access: { kind: "subscription" } }] }, "/x").profiles[0]!;
      const uq = await checkQuota(unsignedProfile, { PATH: fakePath, FAKE_DUMP: unsignedDump }, undefined, URLS, "zh");
      assert.deepEqual([uq.state, uq.signedOut, uq.detail], ["unavailable", undefined, "登录已过期或失效"]);
      assert.equal(existsSync(unsignedDump), false, "unsigned profile does not spawn agy");
    } finally {
      platform.hasKeychain = hadKeychain;
      agyKeychain.read = read;
    }

    // Expired sign-in prompting interactive OAuth marks signedOut without hanging 60s.
    const sq = await checkQuota(profile, { PATH: fakePath, FAKE_AGY_SIGNED_OUT: "1" }, undefined, URLS, "zh");
    assert.deepEqual([sq.state, sq.signedOut, sq.detail], ["unavailable", true, "登录已过期或失效"]);
    // What `agy -p /usage` left running (its updater) ends with it as it is ended: the probe is a group of its own,
    // ended whole (FB-152).
    const childFifo = join(home, "child.fifo");
    spawnSync("mkfifo", [childFifo]);
    const childGone = new Promise<void>((resolve, reject) => {
      const r = createReadStream(childFifo);
      r.on("data", () => {});
      r.once("end", () => resolve());
      r.once("error", reject);
    });
    const cq = await checkQuota(profile, { PATH: fakePath, FAKE_AGY_SIGNED_OUT: "1", FAKE_AGY_CHILD: childFifo }, undefined, URLS, "zh");
    assert.deepEqual([cq.state, cq.signedOut], ["unavailable", true]);
    await childGone;

    // Network failure (including whole-word EOF, but not substrings like `typeof`) marks unanswered so previous quota stands.
    const nq = await checkQuota(profile, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: "dial tcp 127.0.0.1:1: connect: connection refused" }, undefined, URLS, "zh");
    assert.deepEqual([nq.state, nq.unanswered, nq.detail], ["unavailable", true, "无法连接服务商，请检查此 station 的网络或代理"]);
    const eofQ = await checkQuota(profile, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: "Post https://cloudcode-pa.googleapis.com: unexpected EOF" }, undefined, URLS, "zh");
    assert.equal(eofQ.unanswered, true);
    for (const msg of ["TypeError: fetch failed", "read ECONNRESET", "socket hang up", "request timed out"]) {
      const transientQ = await checkQuota(profile, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: msg }, undefined, URLS, "zh");
      assert.equal(transientQ.unanswered, true, `expected unanswered for ${msg}`);
    }
    const blockedQ = await checkQuota(profile, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: "Your account has been suspended (typeof check)" }, undefined, URLS, "zh");
    assert.deepEqual([blockedQ.state, blockedQ.unanswered], ["blocked", undefined]);
    // Google holding the account until it is verified: blocked (the pool passes it over), with the page to verify it on,
    // which comes after the 300 characters other errors are cut to.
    const page = "https://accounts.google.com/v3/signin/continue?plt=AKgnsbvgpMGWUxHL-LdY6TaKwyqigcx13EZGzlKmZcGrDxrNDt57SPhlkbXKa1uIKydtd8wIqmUCw2x25ooo2v5G_JN2S8spn6C0rCAJWTFB47we5La_Ckx-UMLZpie3MBHPZkmLQIIq&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser";
    const verifyQ = await checkQuota(
      profile,
      {
        PATH: fakePath,
        FAKE_AGY_USAGE_ERROR: `Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue.\n\nAlternatively, try signing in with another personal Google account.\n\nPlease verify your account in your browser to continue:\n${page}`,
      },
      undefined,
      URLS,
      "zh",
    );
    assert.deepEqual([verifyQ.state, verifyQ.unanswered, verifyQ.detail], ["blocked", undefined, `Google 要求先验证这个账号才能用 Antigravity。用登录了这个 Google 账号的浏览器打开下面的链接完成验证，然后重新查询额度\n${page}`]);
    assert.equal(agyVerify("PERMISSION_DENIED (code 403): Verify your account to continue."), "");
    assert.equal(agyVerify("Your account has been suspended"), null);
    const locationErr = "Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.";
    assert.equal(agyVerify(locationErr), null);

    // Paid account whose free-tier is ineligible in the current location: `agy -p /usage` fails its eligibility check,
    // so `agyQuota` confirms an active tier via `loadCodeAssist` and falls back to `retrieveUserQuotaSummary` +
    // `fetchAvailableModels` to fill missing pools (e.g. Gemini).
    let paidTier = true;
    let geminiSpent = false;
    let dailyHasGeminiWeekly = false;
    let dailyHasGeminiFiveHour = false;
    const geminiReset = "2030-01-15T08:00:00Z";
    const thirdPartyReset = "2030-01-15T08:15:00Z";
    const agyApi = await provider((req) => {
      if (req.url.endsWith(":loadCodeAssist")) {
        return {
          status: 200,
          body: paidTier
            ? {
                currentTier: { id: "free-tier", name: "Free" },
                paidTier: { id: "g1-ultra-lite-tier", name: "Google AI Ultra" },
                cloudaicompanionProject: "aicode-consumers",
                ineligibleTiers: [{ tierId: "free-tier", reasonCode: "UNSUPPORTED_LOCATION" }],
              }
            : { ineligibleTiers: [{ tierId: "free-tier", reasonCode: "UNSUPPORTED_LOCATION" }] },
        };
      }
      if (req.url.endsWith(":retrieveUserQuotaSummary")) {
        const includeGemini = cliUserAgent.test(String(req.headers["user-agent"] ?? ""));
        const geminiBuckets = [
          ...(dailyHasGeminiWeekly ? [{ bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.68, resetTime: weeklyReset }] : []),
          ...(dailyHasGeminiFiveHour ? [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.96, resetTime: geminiReset }] : []),
        ];
        return {
          status: 200,
          body: {
            groups: [
              ...(includeGemini && geminiBuckets.length > 0 ? [{ displayName: "Gemini Models", buckets: geminiBuckets }] : []),
              {
                displayName: "Claude and GPT models",
                buckets: [
                  { bucketId: "3p-weekly", window: "weekly", remainingFraction: 1 },
                  { bucketId: "3p-5h", window: "5h", remainingFraction: 0.9, resetTime: thirdPartyReset },
                ],
              },
            ],
          },
        };
      }
      if (req.url.endsWith(":fetchAvailableModels")) {
        return {
          status: 200,
          body: {
            models: {
              "gemini-4-hydrogen-sonar": { quotaInfo: { remainingFraction: geminiSpent ? undefined : 0.92, resetTime: geminiReset } },
              "gemini-3.8-flash-tiered": { quotaInfo: { remainingFraction: geminiSpent ? undefined : 0.98, resetTime: geminiReset } },
              "claude-opus-5-5-high": { quotaInfo: { remainingFraction: 0.9, resetTime: thirdPartyReset } },
              tab_flash_lite_preview: { quotaInfo: { remainingFraction: 1 } },
            },
          },
        };
      }
      return { status: 404, body: {} };
    });
    try {
      // Not turned on (the default), nothing is asked of Google's API, and the CLI's location refusal is reported concisely.
      const refused = await checkQuota(profile, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: locationErr }, undefined, { ...URLS, agyQuota: agyApi.base }, "zh");
      assert.equal(refused.state, "unavailable");
      assert.equal(refused.detail, tr("zh", "station.quota.agyLocationUnavailable"));
      assert.ok(!refused.detail?.includes("https://") && !refused.detail?.includes("not currently available"));
      assert.equal(agyApi.asked.length, 0);

      const fallbackQ = await checkQuota(direct, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: locationErr }, undefined, { ...URLS, agyQuota: agyApi.base }, "zh");
      assert.equal(fallbackQ.state, "ok");
      assert.equal(fallbackQ.plan, "Ultra 5x");
      assert.deepEqual(fallbackQ.windows, [
        { label: "5 小时 · Gemini", kind: "rolling", group: "Gemini", usedPercent: 8, resetsAt: Date.parse(geminiReset), minutes: 300, scope: "gemini" },
        { label: "每周 · Claude / GPT", kind: "weekly", group: "Claude / GPT", usedPercent: 0, resetsAt: null, minutes: 10080, scope: "3p" },
        { label: "5 小时 · Claude / GPT", kind: "rolling", group: "Claude / GPT", usedPercent: 10, resetsAt: Date.parse(thirdPartyReset), minutes: 300, scope: "3p" },
      ]);

      // Google omits remainingFraction when the model pool is exhausted, but still gives its reset time.
      geminiSpent = true;
      const spentQ = await checkQuota(direct, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: locationErr }, undefined, { ...URLS, agyQuota: agyApi.base }, "zh");
      assert.equal(spentQ.state, "ok");
      assert.deepEqual(spentQ.windows, [
        { ...fallbackQ.windows[0]!, usedPercent: 100 },
        ...fallbackQ.windows.slice(1),
      ]);

      dailyHasGeminiWeekly = true;
      const beforeWeekly = agyApi.asked.length;
      const weeklyQ = await checkQuota(direct, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: locationErr }, undefined, { ...URLS, agyQuota: agyApi.base }, "zh");
      assert.deepEqual(weeklyQ.windows, [
        spentQ.windows[0],
        { label: "每周 · Gemini", kind: "weekly", group: "Gemini", usedPercent: 32, resetsAt: Date.parse(weeklyReset), minutes: 10080, scope: "gemini" },
        ...spentQ.windows.slice(1),
      ]);
      const weeklyAsked = agyApi.asked.slice(beforeWeekly);
      assert.ok(weeklyAsked.length > 0 && weeklyAsked.every((r) => r.headers["user-agent"] === "antigravity/cli/1.5.15"));

      // When daily retrieveUserQuotaSummary returns both Gemini buckets (weekly + 5h), the direct fallback keeps
      // all four windows without duplicating the 5-hour Gemini pool from fetchAvailableModels.
      dailyHasGeminiFiveHour = true;
      const fullDirectQ = await checkQuota(direct, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: locationErr }, undefined, { ...URLS, agyQuota: agyApi.base }, "zh");
      assert.deepEqual(fullDirectQ.windows, [
        { label: "每周 · Gemini", kind: "weekly", group: "Gemini", usedPercent: 32, resetsAt: Date.parse(weeklyReset), minutes: 10080, scope: "gemini" },
        { label: "5 小时 · Gemini", kind: "rolling", group: "Gemini", usedPercent: 4, resetsAt: Date.parse(geminiReset), minutes: 300, scope: "gemini" },
        ...spentQ.windows.slice(1),
      ]);
      dailyHasGeminiFiveHour = false;

      // Account with neither a paid nor a current tier: Google sees no plan on it, said as that and held, never the
      // location words nor a verification hold (#9040).
      paidTier = false;
      const trulyBlockedQ = await checkQuota(direct, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: locationErr }, undefined, { ...URLS, agyQuota: agyApi.base }, "zh");
      assert.equal(trulyBlockedQ.state, "blocked");
      assert.equal(trulyBlockedQ.detail, tr("zh", "station.quota.agyNoPlan"));
      // Another eligibility refusal (not the location's): Google's words as they are, never "no plan".
      const otherErr = "Eligibility check failed: Your current account is not eligible for Antigravity. Your administrator has turned it off.";
      const otherQ = await checkQuota(direct, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: otherErr }, undefined, { ...URLS, agyQuota: agyApi.base }, "zh");
      assert.equal(otherQ.state, "unavailable");
      assert.ok(otherQ.detail?.includes("Your administrator has turned it off"));
      const otherOffQ = await checkQuota(profile, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: otherErr }, undefined, { ...URLS, agyQuota: agyApi.base }, "zh");
      assert.ok(otherOffQ.detail?.includes("Your administrator has turned it off"));
      // Google's API not answering: fall back to the concise location refusal.
      const unreadQ = await checkQuota(direct, { PATH: fakePath, FAKE_AGY_USAGE_ERROR: locationErr }, undefined, { ...URLS, agyQuota: "http://127.0.0.1:9" }, "zh");
      assert.equal(unreadQ.detail, tr("zh", "station.quota.agyLocationUnavailable"));
    } finally {
      await agyApi.close();
    }
    assert.deepEqual(
      agyModelWindows({
        models: {
          "gemini-2.5-pro": { quotaInfo: { remainingFraction: 0.75, resetTime: geminiReset } },
          "gemini-3-flash": { quotaInfo: {} },
          "gemini-2.5-flash": { quotaInfo: { remainingFraction: "unknown", resetTime: geminiReset } },
          tab_jump_flash_lite_preview: { quotaInfo: { remainingFraction: 1 } },
        },
      }),
      [{ label: "5 小时 · Gemini", kind: "rolling", group: "Gemini", usedPercent: 25, resetsAt: Date.parse(geminiReset), minutes: 300, scope: "gemini" }],
    );

    // Another error a link is cut in: the link kept whole, which cut short opens a 400.
    assert.equal(clipKeepingLinks(`${"x".repeat(10)} ${page} after`, 30), `${"x".repeat(10)} ${page}`);
    assert.equal(clipKeepingLinks("x".repeat(40), 30), "x".repeat(30));

    // No windows: a person's account says it could not read them; a company's paying as it goes has none to show.
    const emptyQ = await checkQuota(profile, { PATH: fakePath, FAKE_AGY_USAGE_EMPTY: "1" }, undefined, URLS, "zh");
    assert.deepEqual([emptyQ.state, emptyQ.detail], ["unavailable", "Antigravity CLI 没有返回额度信息"]);
    writeFileSync(tokenPath, JSON.stringify({ token: { access_token: "ya29.ok", token_type: "Bearer", refresh_token: "1//refresh" }, auth_method: "gcp", id_token_email: "me@company.test", project_id: "company-project" }));
    const payGo = await checkQuota(profile, { PATH: fakePath, FAKE_AGY_USAGE_EMPTY: "1" }, undefined, URLS, "zh");
    assert.deepEqual([payGo.state, payGo.windows, payGo.detail], ["unsupported", [], "这个企业账号按用量计费，没有固定额度"]);

    assert.equal(agyScopeForModel("google/gemini-3.1-pro"), "gemini");
    assert.equal(agyScopeForModel("us.google.gemma-3-27b"), "gemini");
    assert.equal(agyScopeForModel("anthropic/claude-opus-4-6"), "3p");

    // Paid Pro accounts carry a separate weekly bucket for Gemini 4 Argon (`gemini-argon-wtu-weekly`), which goes into
    // `scoped` under `Argon` rather than duplicating `每周 · Gemini` in `windows`.
    const proAllowance = agyAllowance({
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 1, reset_time: "2026-11-23T04:49:34Z" },
                { id: "gemini-5h", window: "5h", remaining_fraction: 0.99, reset_time: "2026-11-16T09:49:34Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "2026-11-22T13:43:14Z" },
                { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "2026-11-16T09:58:00Z" },
              ],
            },
            {
              name: "Gemini 4 Argon",
              buckets: [
                { id: "gemini-argon-wtu-weekly", window: "weekly", remaining_fraction: 0.87, reset_time: "2026-11-23T04:25:54Z" },
              ],
            },
          ],
        },
      },
    });
    assert.deepEqual(
      proAllowance.windows.map((w) => [w.label, w.scope, w.usedPercent]),
      [
        ["每周 · Gemini", "gemini", 0],
        ["5 小时 · Gemini", "gemini", 1],
        ["每周 · Claude / GPT", "3p", 0],
        ["5 小时 · Claude / GPT", "3p", 0],
      ],
    );
    assert.deepEqual(proAllowance.scoped, [
      { label: "每周 · Argon", kind: "weekly", group: "Argon", usedPercent: 13, resetsAt: Date.parse("2026-11-23T04:25:54Z"), minutes: 10080, scope: "Argon" },
    ]);
  });

  test("a codex login's allowance is read with its auth.json's tokens", async () => {
    const dir = temp("codex-usage");
    const file = join(dir, "auth.json");
    writeFileSync(file, JSON.stringify({ tokens: { access_token: "at", account_id: "acc" } }));
    const body = {
      plan_type: "pro",
      rate_limit: {
        primary_window: { used_percent: 30, limit_window_seconds: 18_000, reset_at: 1_900_000_000 },
        secondary_window: { used_percent: 80, limit_window_seconds: 604_800, reset_at: 1_900_500_000 },
      },
    };
    const p = await provider(() => ({ status: 200, body }));
    const quota = await codexUsage(file, { ...URLS, chatgpt: p.base });
    assert.equal(quota!.plan, "pro");
    assert.deepEqual(quota!.windows, [
      { label: "5 小时", kind: "rolling", usedPercent: 30, resetsAt: 1_900_000_000_000, minutes: 300 },
      { label: "每周", kind: "weekly", usedPercent: 80, resetsAt: 1_900_500_000_000, minutes: 10080 },
    ]);
    assert.equal(p.asked[0]!.headers.authorization, "Bearer at");
    assert.equal(p.asked[0]!.headers["chatgpt-account-id"], "acc");
    assert.equal(p.asked[0]!.url, "/backend-api/wham/usage");
    // No file (the keychain keeps it): nothing to read.
    assert.equal(await codexUsage(join(dir, "none", "auth.json"), { ...URLS, chatgpt: p.base }), null);
    await p.close();
  });

  test("Codex's wrapped usage errors say what to do without exposing its RPC response", async () => {
    const profile = hubConfig({ profiles: [{ id: "cx", home: "homes/cx", runtime: "codex", access: { kind: "subscription" } }] }, "/x").profiles[0]!;
    const ask = (said: string, lang: "zh" | "en" = "zh") => checkQuota(profile, {}, async () => {
      throw new Error(`codex ${JSON.stringify({ code: -32603, message: said })}`);
    }, URLS, lang);
    const revoked = 'failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: 401 Unauthorized; content-type=text/plain; body={"error":{"message":"Encountered invalidated oauth token for user, failing request","code":"token_revoked"},"status":401}';
    const q = await ask(revoked);
    assert.deepEqual([q.state, q.signedOut, q.detail], ["unavailable", true, "ChatGPT 登录已失效，请重新登录"]);
    assert.equal((await ask(revoked, "en")).detail, "ChatGPT sign-in is no longer valid. Sign in again.");
    const network = await ask("failed to fetch codex rate limits: error sending request: connection refused");
    assert.deepEqual([network.state, network.signedOut, network.detail], ["unavailable", undefined, "无法连接服务商，请检查此 station 的网络或代理"]);
    // Not reached, or the provider in trouble itself: no answer about the allowance (the one read before stands a
    // while: Accounts). What it says of the account is an answer.
    assert.deepEqual([q.unanswered, network.unanswered], [undefined, true]);
    const busy = await ask("failed to fetch codex rate limits: GET /usage failed: 503 Service Unavailable; body=private");
    assert.deepEqual([busy.state, busy.signedOut, busy.detail], ["unavailable", undefined, "ChatGPT 暂时无法提供额度信息（HTTP 503）"]);
    assert.equal(busy.unanswered, true);
    const blocked = await ask("failed to fetch codex rate limits: GET /usage failed: 403 Forbidden; account has been suspended");
    assert.deepEqual([blocked.state, blocked.detail], ["blocked", "ChatGPT 账号已被停用"]);
    assert.equal(blocked.unanswered, undefined);
    const other = await ask("internal error: private diagnostics 401");
    assert.deepEqual([other.state, other.signedOut, other.detail], ["unavailable", undefined, "暂时无法查询 ChatGPT 额度，请稍后重试"]);
  });

  test("a provider the station cannot reach is said so, not as Node says it", async () => {
    const dir = temp("codex-unreached");
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ tokens: { access_token: "at" } }));
    // (port 1 is never bound by a test server: connection refused with no ephemeral-port reuse race)
    const quota = await machineUsage("codex", { CODEX_HOME: dir }, { ...URLS, chatgpt: "http://127.0.0.1:1" }, "zh");
    assert.deepEqual([quota!.state, quota!.detail], ["unavailable", "无法连接服务商，请检查此 station 的网络或代理"]);
    assert.equal(quota!.unanswered, true);
  });

  test("a provider in trouble itself gives no answer about the allowance; what it says of the account is one", async () => {
    const said: Record<number, boolean | undefined> = {};
    for (const status of [500, 503, 429, 401, 403, 404]) {
      const p = await provider(() => ({ status, body: {} }));
      said[status] = (await claudeUsage(p.base, "t", "zh")).unanswered;
      await p.close();
    }
    assert.deepEqual(said, { 500: true, 503: true, 429: true, 401: undefined, 403: undefined, 404: undefined });
  });

  test("codex credits and resets are independent of windows and preserve unknowns", () => {
    const q = codexQuota({ rateLimits: { credits: { hasCredits: true, unlimited: false, balance: "123.45" } }, rateLimitResetCredits: { availableCount: 2, credits: [] } });
    assert.equal(q.state, "ok");
    assert.deepEqual(q.windows, []);
    assert.equal(q.credits!.balance, "123.45");
    assert.equal(q.resetCount, 2);
    const old = codexQuota({ rateLimits: { primary: { usedPercent: 10 } } });
    assert.equal(old.credits, undefined);
    assert.equal(old.resetCount, undefined);
    assert.ok(codexQuota({ rateLimits: { credits: { hasCredits: true, unlimited: true, balance: null } } }).credits!.unlimited);
    const zero = codexQuota({ rateLimits: { credits: { hasCredits: false, unlimited: false, balance: "0" } }, rateLimitResetCredits: { availableCount: 0 } });
    assert.equal(zero.resetCount, 0);
    assert.equal(zero.credits!.balance, "0");

    // Overage / spend-control blocks mark `hasCredits: false` while retaining `balance` for display.
    const overageCapped = codexQuota({ rateLimits: { credits: { hasCredits: true, unlimited: false, overage_limit_reached: true, balance: "60822.82" } } });
    assert.deepEqual(overageCapped.credits, { hasCredits: false, unlimited: false, balance: "60822.82" });
    const spendCapped = codexQuota({ rateLimits: { spendControlReached: true, credits: { hasCredits: true, unlimited: false, balance: "60822.82" } } });
    assert.equal(spendCapped.credits!.hasCredits, false);
    const depletedType = codexQuota({ rateLimits: { rateLimitReachedType: "workspace_owner_credits_depleted", credits: { hasCredits: true, unlimited: false, balance: "60822.82" } } });
    assert.equal(depletedType.credits!.hasCredits, false);
  });

  test("available Codex reset credits retain each known expiry", () => {
    const q = codexQuota({ rateLimits: {}, rateLimitResetCredits: { availableCount: 4, credits: [
      { status: "available", expiresAt: 1_900_200_000 },
      { status: "redeemed", expiresAt: 1_800_000_000 },
      { status: "available", expiresAt: null },
      { status: "available", expiresAt: 1_900_000_000 },
      { status: "available", expiresAt: "bad" },
    ] } });
    assert.equal(q.resetCount, 4);
    assert.deepEqual(q.resetExpiries, [1_900_000_000_000, 1_900_200_000_000]);
    assert.equal(codexQuota({ rateLimitResetCredits: { availableCount: 2, credits: null } }).resetExpiries, undefined);
    assert.equal(codexQuota({ rateLimitResetCredits: { availableCount: 0, credits: [{ status: "available", expiresAt: 1_900_000_000 }] } }).resetExpiries, undefined);
  });

  test("a machine or borrowed Codex login reads reset details without losing usage when they fail", async () => {
    const dir = temp("codex-reset-details");
    const file = join(dir, "auth.json");
    writeFileSync(file, JSON.stringify({ tokens: { access_token: "at", account_id: "acc" } }));
    let detailsOk = true;
    const p = await provider((request) => request.url.endsWith("/usage")
      ? { status: 200, body: { rate_limit_reset_credits: { available_count: 2 }, rate_limit: { primary_window: { used_percent: 30 } } } }
      : detailsOk
        ? { status: 200, body: { credits: [{ status: "available", expires_at: "2030-03-17T00:00:00Z" }] } }
        : { status: 503, body: {} });
    const urls = { ...URLS, chatgpt: p.base };
    const got = await codexUsage(file, urls);
    assert.equal(got!.resetCount, 2);
    assert.deepEqual(got!.resetExpiries, [Date.parse("2030-03-17T00:00:00Z")]);
    assert.equal(p.asked[1]!.url, "/backend-api/wham/rate-limit-reset-credits");
    assert.equal(p.asked[1]!.headers.authorization, "Bearer at");
    assert.equal(p.asked[1]!.headers["chatgpt-account-id"], "acc");
    detailsOk = false;
    const fallback = await codexUsage(file, urls);
    assert.deepEqual([fallback!.state, fallback!.resetCount, fallback!.resetExpiries], ["ok", 2, undefined]);
    await p.close();
  });

  test("a Codex app-server's missing or partial reset details are read with the same profile's login", async () => {
    const data = temp("codex-app-server-reset-details");
    const home = join(data, "homes", "cx");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "at", account_id: "acc" } }));
    const profile = hubConfig({ profiles: [{ id: "cx", home: "homes/cx", runtime: "codex", access: { kind: "subscription" } }] }, data).profiles[0]!;
    const dates = ["2030-03-17T00:00:00Z", "2030-03-19T00:00:00Z"];
    let status = 200;
    let usageCount = 2;
    let detail: any = { available_count: 2, credits: dates.map((expires_at) => ({ status: "available", expires_at })) };
    const p = await provider((request) => request.url.endsWith("/usage")
      ? { status: 200, body: { rate_limit_reset_credits: { available_count: usageCount }, rate_limit: { primary_window: { used_percent: 35 } } } }
      : { status, body: detail });
    const urls = { ...URLS, chatgpt: p.base };
    const ask = (credits: any[], count: number) => checkQuota(profile, {}, async () => ({ rateLimits: { primary: { usedPercent: 30 } }, rateLimitResetCredits: { availableCount: count, credits } }), urls);
    const got = await ask([], 2);
    assert.deepEqual(got.resetExpiries, dates.map(Date.parse));
    assert.equal(got.windows[0]!.usedPercent, 35, "the dates and windows come from the same login");
    assert.equal(p.asked[0]!.url, "/backend-api/wham/usage");
    assert.equal(p.asked[0]!.headers.authorization, "Bearer at");
    assert.equal(p.asked[0]!.headers["chatgpt-account-id"], "acc");
    assert.equal(p.asked[1]!.url, "/backend-api/wham/rate-limit-reset-credits");
    // No extra request when the app-server already provided every date.
    const complete = dates.map((expiresAt) => ({ status: "available", expiresAt }));
    await ask(complete, 2);
    assert.equal(p.asked.length, 2);
    // An incomplete detail reply cannot erase dates already known from the app-server.
    usageCount = 3;
    detail = { available_count: 3, credits: complete.slice(0, 1) };
    assert.deepEqual((await ask(complete, 3)).resetExpiries, dates.map(Date.parse));
    // If the count changed during the requests, only the newer detail response's cards are shown.
    usageCount = 2;
    detail = { available_count: 0, credits: [] };
    const changed = await ask(complete.slice(0, 1), 2);
    assert.equal(changed.resetCount, 0);
    assert.equal(changed.resetExpiries, undefined);
    status = 503;
    const unavailable = await ask([], 2);
    assert.deepEqual([unavailable.state, unavailable.resetCount, unavailable.resetExpiries], ["ok", 2, undefined]);
    await p.close();
  });

  test("codex app-server limits and window names", () => {
    const limits = { rateLimits: { primary: { usedPercent: 12.4, windowDurationMins: 300, resetsAt: 1_900_000_000 }, secondary: null } };
    assert.deepEqual(codexWindows(limits), [{ label: "5 小时", kind: "rolling", usedPercent: 12, resetsAt: 1_900_000_000_000, minutes: 300 }]);
    // (a window of another length says its kind by it; one with none, its key's)
    assert.deepEqual(
      codexWindows({ primary: { usedPercent: 1, windowDurationMins: 43_200 }, secondary: { usedPercent: 2 } }).map((w) => [w.label, w.kind, w.minutes]),
      [["每月", "monthly", 43_200], ["每周", "weekly", 10_080]],
    );
    assert.equal(codexQuota({ rateLimits: { ...limits.rateLimits, planType: "ultra" } }).plan, "ultra");
    assert.equal(codexQuota(limits).plan, undefined);
    assert.equal(windowLabel(10080, "x"), "每周");
    assert.equal(windowLabel(43200, "x"), "每月");
    assert.equal(windowLabel(2880, "x"), "2 天");
    assert.equal(windowLabel(null, "每周"), "每周");
    // What a window is, by the same lengths as its label; its fallback where none is known.
    assert.deepEqual(
      [300, 360, 1440, 2880, 8640, 10080, 11520, 38880, 43200].map((m) => windowKind(m, "limit")),
      ["rolling", "rolling", "rolling", "rolling", "weekly", "weekly", "weekly", "monthly", "monthly"],
    );
    assert.deepEqual([windowKind(null, "weekly"), windowKind(undefined, "monthly"), windowKind(0, "limit"), windowKind(-5, "trial")], ["weekly", "monthly", "limit", "trial"]);
    assert.equal(at("2026-09-27T00:00:02.500Z"), Date.parse("2026-09-27T00:00:02.500Z"));
  });

  // ── renewing ──

  const credentials = (expires: number) => ({
    otherCredential: { keep: true },
    claudeAiOauth: { accessToken: "old", refreshToken: "refresh-old", expiresAt: expires, scopes: ["user:profile", "user:inference"], subscriptionType: "max", clientId: "test-client" },
  });

  /// The token endpoint (POST) answers `status` with new tokens; usage (GET) answers the new token 42%, others 401.
  const oauthProvider = (status: number) =>
    provider((asked) => {
      if (asked.method === "POST") {
        return { status, delayMs: 50, body: { access_token: "new", refresh_token: "refresh-new", expires_in: 28800, refresh_token_expires_in: 86400, scope: "user:profile user:inference" } };
      }
      if (asked.headers.authorization === "Bearer new") return { status: 200, body: { five_hour: { utilization: 42 } } };
      return { status: 401, body: { error: { message: "expired" } } };
    });

  test("an abandoned lock is taken over, and its old owner cannot remove the one that replaced it", async () => {
    const dir = temp("lock");
    const path = join(dir, ".oauth_refresh.lock");
    mkdirSync(path);
    const old = (Date.now() - 61_000) / 1000;
    utimesSync(path, old, old);
    const owner = await RefreshLock.acquire(path);
    rmdirSync(path);
    mkdirSync(path);
    await owner.release();
    assert.ok(existsSync(path));
  });

  test("parallel quota reads renew once without a claude process and keep what else the login holds", async () => {
    const home = temp("renew");
    const path = join(home, ".credentials.json");
    writeFileSync(path, JSON.stringify(credentials(1)));
    const p = await oauthProvider(200);
    const urls = { ...URLS, anthropic: p.base, claudeToken: p.base };
    const [a, b] = await Promise.all([claudeWithRefresh({}, home, urls), claudeWithRefresh({}, home, urls)]);
    for (const q of [a, b]) assert.equal(q.windows[0]!.usedPercent, 42);
    const posts = p.asked.filter((r) => r.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.body.refresh_token, "refresh-old");
    assert.equal(posts[0]!.body.client_id, "test-client");
    assert.equal(posts[0]!.body.scope, "user:profile user:inference");
    const stored = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(stored.claudeAiOauth.refreshToken, "refresh-new");
    assert.equal(stored.claudeAiOauth.subscriptionType, "max");
    assert.equal(stored.otherCredential.keep, true);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.ok(!existsSync(join(home, ".oauth_refresh.lock")));
    await p.close();
  });

  test("an early 401 renews and asks the allowance once more", async () => {
    const home = temp("early");
    writeFileSync(join(home, ".credentials.json"), JSON.stringify(credentials(Date.now() + 3_600_000)));
    const p = await oauthProvider(200);
    const got = await claudeWithRefresh({}, home, { ...URLS, anthropic: p.base, claudeToken: p.base });
    assert.equal(got.state, "ok");
    assert.deepEqual(p.asked.map((r) => r.method), ["GET", "POST", "GET"]);
    await p.close();
  });

  test("a failed renewal keeps the login as it was, and the next try renews", async () => {
    const home = temp("failed");
    const path = join(home, ".credentials.json");
    const original = JSON.stringify(credentials(1));
    writeFileSync(path, original);
    let p = await oauthProvider(503);
    const error = await claudeOAuthToken({}, home, null, p.base).then(
      () => "renewed",
      (e) => (e as Error).message,
    );
    assert.ok(error.includes("503") && !error.includes("refresh-old"), error);
    assert.equal(readFileSync(path, "utf8"), original);
    await p.close();
    p = await oauthProvider(200);
    assert.equal((await claudeOAuthToken({}, home, null, p.base))[0], "new");
    await p.close();
  });

  test("a login that can no longer be renewed is over: its allowance says so, for its profile to be checked again", async () => {
    const home = temp("over");
    const path = join(home, ".credentials.json");
    const profile = { ...hubConfig({ profiles: [{ id: "cc", home: "homes/cc", runtime: "claude", access: { kind: "subscription" } }] }, "/x").profiles[0]!, home };
    let p = await oauthProvider(400);
    const urls = { ...URLS, anthropic: p.base, claudeToken: p.base };
    // Run out with nothing to renew it with, or its refresh token refused.
    writeFileSync(path, JSON.stringify({ claudeAiOauth: { accessToken: "old", expiresAt: 1 } }));
    const none = await checkQuota(profile, {}, undefined, urls, "zh");
    assert.deepEqual([none.state, none.detail, none.signedOut], ["unavailable", "Claude 登录已过期且无法续期，请重新登录", true]);
    writeFileSync(path, JSON.stringify(credentials(1)));
    const refused = await checkQuota(profile, {}, undefined, urls, "zh");
    assert.deepEqual([refused.state, refused.signedOut], ["unavailable", true]);
    await p.close();
    // Not renewed for now: nothing is said of the login, but recheck is flagged so checkProfile can mark it failed.
    p = await oauthProvider(503);
    const later = await checkQuota(profile, {}, undefined, { ...urls, anthropic: p.base, claudeToken: p.base }, "zh");
    assert.deepEqual([later.state, later.signedOut, later.recheck], ["unavailable", undefined, true]);
    await p.close();
  });

  test("claudeWithRefresh marks signedOut when usage still returns 401 after renewal", async () => {
    const home = temp("still-401");
    writeFileSync(join(home, ".credentials.json"), JSON.stringify(credentials(Date.now() + 3_600_000)));
    const p = await provider((asked) =>
      asked.method === "POST"
        ? { status: 200, body: { access_token: "still-bad", refresh_token: "refresh-new", expires_in: 3600 } }
        : { status: 401, body: { error: "unauthorized" } },
    );
    const got = await claudeWithRefresh({}, home, { ...URLS, anthropic: p.base, claudeToken: p.base }, "zh");
    assert.deepEqual([got.state, got.signedOut], ["unavailable", true]);
    assert.deepEqual(p.asked.map((r) => r.method), ["GET", "POST", "GET"]);
    await p.close();
  });

  test("a token handed out is renewed while it still lasts the usual margin, and given as it is when that fails", async () => {
    const home = temp("handed");
    const path = join(home, ".credentials.json");
    writeFileSync(path, JSON.stringify(credentials(Date.now() + 1_800_000)));
    let p = await oauthProvider(503);
    const [kept] = await claudeOAuthToken({}, home, null, p.base, "en", 3_600_000);
    assert.notEqual(kept, "new", "renewing failed: the token lasting half an hour is given");
    assert.ok(p.asked.some((r) => r.method === "POST"), "it was renewed first");
    await p.close();
    p = await oauthProvider(200);
    assert.equal((await claudeOAuthToken({}, home, null, p.base, "en", 3_600_000))[0], "new");
    await p.close();
  });

  test("the CLI's legacy lock is waited for, and the token it saved is read again", async () => {
    const home = temp("legacy");
    const path = join(home, ".credentials.json");
    writeFileSync(path, JSON.stringify(credentials(1)));
    const lock = `${realpathSync(home)}.lock`;
    mkdirSync(lock);
    const renewed = claudeOAuthToken({}, home, null, "http://127.0.0.1:1");
    // Its own lock taken, it is waiting on the legacy one (taken in the same run of microtasks): the CLI saves and leaves.
    await until(() => existsSync(join(home, ".oauth_refresh.lock")), "its own lock taken");
    const data = credentials(Date.now() + 3_600_000);
    data.claudeAiOauth.accessToken = "cli-won";
    writeFileSync(path, JSON.stringify(data));
    rmdirSync(lock);
    const [token] = await renewed;
    assert.equal(token, "cli-won");
  });

  test("a keychain read failure never replays a stale file's refresh token", { skip: process.platform !== "darwin" }, async () => {
    const m = machine({ security: "exit 36" }); // errSecInteractionNotAllowed, not errSecItemNotFound (44)
    mkdirSync(join(m.home, ".claude"));
    const file = join(m.home, ".claude", ".credentials.json");
    const stale = JSON.stringify(credentials(1));
    writeFileSync(file, stale);
    const p = await oauthProvider(200);
    try {
      await assert.rejects(claudeOAuthToken(m.env, null, null, p.base, "en"), /keychain/i);
      assert.equal(p.asked.length, 0, "no stale refresh token leaves the machine");
      assert.equal(readFileSync(file, "utf8"), stale);
    } finally {
      await p.close();
    }
  });

  test("a keychain failure on the locked reread cannot switch to the file", { skip: process.platform !== "darwin" }, async () => {
    const m = machine({ security: `if [ -f "$HOME/read-once" ]; then exit 36; fi
: > "$HOME/read-once"
/bin/cat "$HOME/keychain"` });
    mkdirSync(join(m.home, ".claude"));
    const original = JSON.stringify(credentials(1));
    writeFileSync(join(m.home, "keychain"), original);
    const file = join(m.home, ".claude", ".credentials.json");
    writeFileSync(file, original);
    const p = await oauthProvider(200);
    try {
      await assert.rejects(claudeOAuthToken(m.env, null, null, p.base, "en"), /keychain/i);
      assert.equal(p.asked.length, 0);
      assert.equal(readFileSync(file, "utf8"), original);
      assert.equal(readFileSync(join(m.home, "keychain"), "utf8"), original);
      assert.equal(existsSync(join(m.home, ".claude", ".oauth_refresh.lock")), false);
      assert.equal(existsSync(`${realpathSync(join(m.home, ".claude"))}.lock`), false);
    } finally {
      await p.close();
    }
  });

  test("machine credential discovery does not fall back on keychain errors or malformed entries", { skip: process.platform !== "darwin" }, async () => {
    for (const security of ["exit 36", "printf 'not-json'", "printf '{}'", "kill -TERM $$", "missing-executable"]) {
      const m = machine({ security });
      if (security === "missing-executable") m.env.PATH = join(m.home, "missing-bin");
      mkdirSync(join(m.home, ".claude"));
      writeFileSync(join(m.home, ".claude", ".credentials.json"), JSON.stringify(credentials(Date.now() + 3_600_000)));
      assert.equal(await readClaudeCredentials(m.env), undefined, security);
    }
  });

  test("a missing keychain item still permits a file-only machine login", { skip: process.platform !== "darwin" }, async () => {
    const m = machine(); // security exits 44: item not found
    mkdirSync(join(m.home, ".claude"));
    const data = credentials(Date.now() + 3_600_000);
    writeFileSync(join(m.home, ".claude", ".credentials.json"), JSON.stringify(data));
    assert.equal((await readClaudeCredentials(m.env))?.token, "old");
    assert.equal((await claudeOAuthToken(m.env, null, null, "http://127.0.0.1:1"))[0], "old");
  });

  test("the machine's login renews in the keychain and never uses the stale file", { skip: process.platform !== "darwin" }, async () => {
    const home = temp("keychain");
    mkdirSync(join(home, ".claude"));
    const file = join(home, ".claude", ".credentials.json");
    writeFileSync(file, "stale file must not be read or replaced");
    const keychain = join(home, "keychain");
    writeFileSync(keychain, JSON.stringify(credentials(1)));
    // A stand-in `security` keeping its item in a file of the test's own (never the real keychain). Its PATH is only the
    // home: what it runs is named whole.
    script(
      join(home, "security"),
      `#!/bin/sh
p="$HOME/keychain"
if [ "$1" = "-i" ]; then
  command=$(/bin/cat)
  hex=\${command#* -X \\"}
  hex=\${hex%%\\"*}
  printf '%s' "$hex" | /usr/bin/xxd -r -p > "$p"
else
  /bin/cat "$p"
  echo
fi
`,
    );
    const p = await oauthProvider(200);
    const [token] = await claudeOAuthToken({ HOME: home, PATH: home }, null, null, p.base);
    assert.equal(token, "new");
    // What it was handed to keep is the whole login, as JSON.
    assert.equal(JSON.parse(readFileSync(keychain, "utf8")).claudeAiOauth.refreshToken, "refresh-new");
    assert.equal(readFileSync(file, "utf8"), "stale file must not be read or replaced");
    await p.close();
  });

  test("claudeOAuthToken, claudeWithRefresh, and machineUsage send claude-cli User-Agent only when claudeVersion is given", async () => {
    const ua = "claude-cli/2.1.100 (external, cli)";
    const home = temp("claude-ua");
    writeFileSync(join(home, ".credentials.json"), JSON.stringify(credentials(1)));
    const p = await oauthProvider(200);
    const urls = { ...URLS, anthropic: p.base, claudeToken: p.base };
    try {
      // 1. claudeOAuthToken with version sends claude-cli UA on POST refresh.
      const [tok] = await claudeOAuthToken({}, home, null, p.base, "zh", undefined, undefined, "2.1.100");
      assert.equal(tok, "new");
      assert.equal(p.asked.at(-1)!.method, "POST");
      assert.equal(p.asked.at(-1)!.headers["user-agent"], ua);

      // 2. claudeOAuthToken without version does not fabricate claude-cli UA.
      writeFileSync(join(home, ".credentials.json"), JSON.stringify(credentials(1)));
      await claudeOAuthToken({}, home, null, p.base, "zh");
      assert.equal(p.asked.at(-1)!.method, "POST");
      assert.ok(!String(p.asked.at(-1)!.headers["user-agent"] ?? "").startsWith("claude-cli/"));

      // 3. claudeWithRefresh forwards version to both refresh POST and usage GET.
      p.asked.length = 0;
      writeFileSync(join(home, ".credentials.json"), JSON.stringify(credentials(Date.now() + 3_600_000)));
      const refreshed = await claudeWithRefresh({}, home, urls, "zh", "2.1.100");
      assert.equal(refreshed.state, "ok");
      assert.deepEqual(p.asked.map((r) => [r.method, r.headers["user-agent"]]), [
        ["GET", ua],
        ["POST", ua],
        ["GET", ua],
      ]);

      // 4. machineUsage forwards claudeVersion to refresh POST and usage GET while keeping scoped stripped.
      const m = machine();
      mkdirSync(join(m.home, ".claude"));
      writeFileSync(join(m.home, ".claude", ".credentials.json"), JSON.stringify(credentials(1)));
      p.asked.length = 0;
      const offered = await machineUsage("claude", m.env, urls, "zh", "2.1.100");
      assert.equal(offered!.state, "ok");
      assert.equal("scoped" in offered!, false);
      assert.deepEqual(p.asked.map((r) => [r.method, r.headers["user-agent"]]), [
        ["POST", ua],
        ["GET", ua],
      ]);
    } finally {
      await p.close();
    }
  });

  test("Kiro subscription quota parses live GetUsageLimits response, free trial, bonuses, and auth_kv", () => {
    const live = parseKiroQuota(
      {
        daysUntilReset: 0,
        limits: [],
        nextDateReset: 1798761600.0,
        overageConfiguration: { overageLimit: null, overageStatus: "DISABLED" },
        subscriptionInfo: { subscriptionTitle: "KIRO STUDENT", type: "Q_DEVELOPER_STANDALONE_STUDENT" },
        usageBreakdownList: [
          {
            bonuses: [],
            currentUsage: 33,
            currentUsageWithPrecision: 33.54,
            freeTrialInfo: null,
            nextDateReset: 1798761600.0,
            resourceType: "CREDIT",
            usageLimit: 1000,
            usageLimitWithPrecision: 1000.0,
          },
        ],
      },
      "en",
    );
    assert.equal(live.state, "ok");
    assert.equal(live.plan, "Kiro Student");
    assert.deepEqual(live.windows, [{ label: "每月", kind: "monthly", usedPercent: 3, resetsAt: 1798761600000, minutes: 30 * 24 * 60 }]);
    assert.deepEqual(live.credits, { hasCredits: true, unlimited: false, balance: "966.46 / 1000" });

    // Free tier with active free trial + active bonus + overage enabled when credits exhausted.
    const trial = parseKiroQuota(
      {
        overageConfiguration: { overageStatus: "ENABLED" },
        subscriptionInfo: { subscriptionTitle: "KIRO FREE" },
        usageBreakdownList: [
          {
            resourceType: "CREDIT",
            usageLimit: 0,
            currentUsage: 0,
            freeTrialInfo: {
              freeTrialStatus: "ACTIVE",
              usageLimitWithPrecision: 500.0,
              currentUsageWithPrecision: 500.0,
              freeTrialExpiry: 1799999999.0,
            },
            bonuses: [
              { status: "ACTIVE", usageLimit: 100, currentUsage: 100 },
              { status: "EXPIRED", usageLimit: 999, currentUsage: 0 },
            ],
          },
        ],
      },
      "en",
    );
    assert.equal(trial.state, "ok");
    assert.equal(trial.plan, "Kiro Free");
    assert.deepEqual(trial.windows, [{ label: "试用", kind: "trial", usedPercent: 100, resetsAt: 1799999999000 }]);
    assert.deepEqual(trial.credits, { hasCredits: true, unlimited: false, balance: "0 / 600" });

    // OIDC token pulls profile ARN from state['api.codewhisperer.profile'] and region from ARN/device-registration.
    const oidc = kiroAuthFromKv(
      [
        ["kirocli:odic:token", JSON.stringify({ access_token: "oidc-tok" })],
        ["kirocli:odic:device-registration", JSON.stringify({ region: "eu-central-1" })],
      ],
      JSON.stringify({ arn: "arn:aws:codewhisperer:eu-central-1:111122223333:profile/TEST" }),
    );
    assert.deepEqual(oidc, {
      accessToken: "oidc-tok",
      expiresAt: null,
      region: "eu-central-1",
      profileArn: "arn:aws:codewhisperer:eu-central-1:111122223333:profile/TEST",
    });
    assert.equal(kiroAuthFromKv([["kirocli:social:token", "{broken"]]), null);
  });

  test("Kiro subscription checkQuota reads SQLite read-only, refreshes via kiro-cli on 401/expiry, handles refusals, and respects legacy macOS fallback", async (t) => {
    const dir = temp("kiro-quota");
    const makeKiroDb = (dbPath: string, token: string, expiresAt: string, profileArn = "arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK") => {
      mkdirSync(join(dbPath, ".."), { recursive: true });
      const db = new DatabaseSync(dbPath);
      db.exec("CREATE TABLE IF NOT EXISTS auth_kv (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value BLOB);");
      db.prepare("INSERT OR REPLACE INTO auth_kv (key, value) VALUES (?, ?)").run(
        "kirocli:social:token",
        JSON.stringify({ access_token: token, expires_at: expiresAt, profile_arn: profileArn }),
      );
      db.prepare("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)").run(
        "api.codewhisperer.profile",
        Buffer.from(JSON.stringify({ arn: profileArn }), "utf8"),
      );
      db.close();
    };

    const okBody = {
      daysUntilReset: 0,
      nextDateReset: 1798761600.0,
      overageConfiguration: { overageStatus: "DISABLED" },
      subscriptionInfo: { subscriptionTitle: "KIRO STUDENT" },
      usageBreakdownList: [
        { resourceType: "CREDIT", usageLimitWithPrecision: 1000.0, currentUsageWithPrecision: 33.54, nextDateReset: 1798761600.0, bonuses: [] },
      ],
    };
    let handler: (auth: string | undefined) => { status: number; body: unknown } = () => ({ status: 200, body: okBody });
    const p = await provider((req) => handler(req.headers.authorization as string | undefined));
    t.after(p.close);
    const urls = { ...URLS, kiroApi: p.base };

    // 1. Happy path through checkQuota() with isolated profile DB.
    const home = join(dir, "homes", "k1");
    const dbPath = join(kiroData(home), "kiro-cli", "data.sqlite3");
    const farFuture = "2099-01-01T00:00:00Z";
    makeKiroDb(dbPath, "tok-valid", farFuture);
    const profile = hubConfig({ profiles: [{ id: "k1", runtime: "kiro", home, access: { kind: "subscription" } }] }, dir).profiles[0]!;
    const ok = await checkQuota(profile, { HOME: join(dir, "real-home") }, undefined, urls, "en");
    assert.equal(ok.state, "ok");
    assert.equal(ok.plan, "Kiro Student");
    assert.equal(ok.credits?.balance, "966.46 / 1000");
    assert.equal(p.asked.at(-1)!.method, "GET");
    assert.equal(p.asked.at(-1)!.headers.authorization, "Bearer tok-valid");
    assert.ok(p.asked.at(-1)!.url.startsWith("/getUsageLimits?origin=AI_EDITOR&resourceType=CREDIT&isEmailRequired=true&profileArn="));

    // 2. HTTP 401 triggers one refresh via `kiro-cli whoami --format json`, re-reads SQLite, and succeeds.
    const fakeCli = join(dir, "fake-kiro-cli");
    script(
      fakeCli,
      `#!/usr/bin/env node\nconst { DatabaseSync } = require("node:sqlite");\nconst path = require("node:path");\nconst dbPath = path.join(process.env.KIRO_DATA_DIR, "data.sqlite3");\nconst db = new DatabaseSync(dbPath);\ndb.prepare("UPDATE auth_kv SET value = ? WHERE key = 'kirocli:social:token'").run(JSON.stringify({ access_token: "tok-refreshed", expires_at: ${JSON.stringify(farFuture)}, profile_arn: "arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK" }));\ndb.close();\nprocess.stdout.write(JSON.stringify({ email: "user@example.com" }) + "\\n");\n`,
    );
    makeKiroDb(dbPath, "tok-stale", farFuture);
    p.asked.length = 0;
    handler = (auth) => (auth === "Bearer tok-refreshed" ? { status: 200, body: okBody } : { status: 401, body: { message: "Token expired" } });
    const refreshed = await kiroQuota(profile, { HOME: join(dir, "real-home"), PATH: process.env.PATH ?? "" }, urls, "en", { command: fakeCli, os: "linux" });
    assert.equal(refreshed.state, "ok");
    assert.deepEqual(p.asked.map((r) => r.headers.authorization), ["Bearer tok-stale", "Bearer tok-refreshed"]);
    assert.equal(JSON.parse(readFileSync(kiroAccountFile(home), "utf8")).email, "user@example.com");

    // 3. Refused (403 suspended) -> blocked; 429 -> unanswered; missing DB -> signedOut.
    handler = () => ({ status: 403, body: { message: "Your account has been suspended" } });
    assert.equal((await kiroQuota(profile, { HOME: join(dir, "real-home") }, urls, "en", { command: fakeCli, os: "linux" })).state, "blocked");
    handler = () => ({ status: 429, body: { message: "Too many requests" } });
    const throttled = await kiroQuota(profile, { HOME: join(dir, "real-home") }, urls, "en", { command: fakeCli, os: "linux" });
    assert.equal(throttled.state, "unavailable");
    assert.equal(throttled.unanswered, true);
    const missingProfile = hubConfig({ profiles: [{ id: "empty", runtime: "kiro", home: join(dir, "homes", "empty"), access: { kind: "subscription" } }] }, dir).profiles[0]!;
    const signedOut = await kiroQuota(missingProfile, { HOME: join(dir, "real-home") }, urls, "en", { command: fakeCli, os: "linux" });
    assert.equal(signedOut.state, "unavailable");
    assert.equal(signedOut.signedOut, true);

    // 4. Legacy macOS profile (has account.json, no mac-home, no isolated DB) reads shared macOS DB; empty macOS profile does not leak it.
    const realHome = join(dir, "mac-user-home");
    makeKiroDb(join(realHome, "Library", "Application Support", "kiro-cli", "data.sqlite3"), "tok-mac-shared", farFuture);
    const legacyHome = join(dir, "homes", "mac-legacy");
    mkdirSync(join(legacyHome, "kiro"), { recursive: true });
    writeFileSync(kiroAccountFile(legacyHome), JSON.stringify({ email: "legacy@gmail.com", method: "google" }));
    const legacyProfile = hubConfig({ profiles: [{ id: "mac-legacy", runtime: "kiro", home: legacyHome, access: { kind: "subscription" } }] }, dir).profiles[0]!;
    handler = (auth) => (auth === "Bearer tok-mac-shared" ? { status: 200, body: okBody } : { status: 401, body: {} });
    const macLegacyRes = await kiroQuota(legacyProfile, { HOME: realHome }, urls, "en", { os: "macos", command: fakeCli });
    assert.equal(macLegacyRes.state, "ok");
    const macEmptyRes = await kiroQuota(missingProfile, { HOME: realHome }, urls, "en", { os: "macos", command: fakeCli });
    assert.equal(macEmptyRes.signedOut, true);

    // 5. Active bonuses with baseLimit == 0 and no active trial return ok with a bonus window (never unavailable).
    const bonusOnly = parseKiroQuota(
      {
        subscriptionInfo: { subscriptionTitle: "KIRO FREE" },
        usageBreakdownList: [
          {
            resourceType: "CREDIT",
            usageLimit: 0,
            currentUsage: 0,
            bonuses: [
              { status: "ACTIVE", usageLimit: 100, currentUsage: 25, expiresAt: 1799999999.0 },
              { status: "EXPIRED", usageLimit: 500, currentUsage: 0, expiresAt: 1700000000.0 },
            ],
          },
        ],
      },
      "en",
    );
    assert.equal(bonusOnly.state, "ok");
    assert.deepEqual(bonusOnly.windows, [{ label: "赠送", kind: "bonus", usedPercent: 25, resetsAt: 1799999999000 }]);
    assert.deepEqual(bonusOnly.credits, { hasCredits: true, unlimited: false, balance: "75 / 100" });

    // 6. Pre-refresh when token expires within 60s rotates before the first HTTP request.
    const nowMs = 1_800_000_000_000;
    const expiringSoon = new Date(nowMs + 30_000).toISOString();
    makeKiroDb(dbPath, "tok-expiring", expiringSoon);
    p.asked.length = 0;
    handler = (auth) => (auth === "Bearer tok-refreshed" ? { status: 200, body: okBody } : { status: 401, body: { message: "Token expired" } });
    const preRefreshed = await kiroQuota(profile, { HOME: join(dir, "real-home"), PATH: process.env.PATH ?? "" }, urls, "en", { command: fakeCli, os: "linux", now: () => nowMs });
    assert.equal(preRefreshed.state, "ok");
    assert.deepEqual(p.asked.map((r) => r.headers.authorization), ["Bearer tok-refreshed"]);

    // 7. Token-rejected 403 triggers refresh; if the refreshed token also receives a token-rejected 403 (or after pre-refresh),
    // it reports signedOut (never blocked).
    makeKiroDb(dbPath, "tok-stale-403", farFuture);
    p.asked.length = 0;
    handler = (auth) => (auth === "Bearer tok-refreshed" ? { status: 200, body: okBody } : { status: 403, body: { message: "Bearer token expired" } });
    const okAfter403 = await kiroQuota(profile, { HOME: join(dir, "real-home"), PATH: process.env.PATH ?? "" }, urls, "en", { command: fakeCli, os: "linux" });
    assert.equal(okAfter403.state, "ok");
    assert.deepEqual(p.asked.map((r) => r.headers.authorization), ["Bearer tok-stale-403", "Bearer tok-refreshed"]);

    makeKiroDb(dbPath, "tok-stale-403-twice", farFuture);
    p.asked.length = 0;
    handler = () => ({ status: 403, body: { message: "Invalid bearer token" } });
    const twice403 = await kiroQuota(profile, { HOME: join(dir, "real-home"), PATH: process.env.PATH ?? "" }, urls, "en", { command: fakeCli, os: "linux" });
    assert.equal(twice403.state, "unavailable");
    assert.equal(twice403.signedOut, true);
    assert.equal(twice403.unanswered, undefined);

    makeKiroDb(dbPath, "tok-pre-403", expiringSoon);
    const pre403 = await kiroQuota(profile, { HOME: join(dir, "real-home"), PATH: process.env.PATH ?? "" }, urls, "en", { command: fakeCli, os: "linux", now: () => nowMs });
    assert.equal(pre403.state, "unavailable");
    assert.equal(pre403.signedOut, true);

    // 8. Refresh that times out or fails transiently returns unanswered (preserving cached quota); refresh that exits 0 without rotating returns signedOut.
    const slowCli = join(dir, "slow-kiro-cli");
    script(slowCli, "#!/usr/bin/env node\nsetTimeout(() => {}, 10000);\n");
    makeKiroDb(dbPath, "tok-timeout", farFuture);
    handler = () => ({ status: 401, body: { message: "Token expired" } });
    const timedOut = await kiroQuota(profile, { HOME: join(dir, "real-home"), PATH: process.env.PATH ?? "" }, urls, "en", { command: slowCli, os: "linux", refreshTimeoutMs: 120 });
    assert.equal(timedOut.state, "unavailable");
    assert.equal(timedOut.unanswered, true);
    assert.equal(timedOut.signedOut, undefined);

    const noopCli = join(dir, "noop-kiro-cli");
    script(noopCli, "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ email: 'user@example.com' }) + '\\n');\n");
    makeKiroDb(dbPath, "tok-unrotated", farFuture);
    const unrotated = await kiroQuota(profile, { HOME: join(dir, "real-home"), PATH: process.env.PATH ?? "" }, urls, "en", { command: noopCli, os: "linux" });
    assert.equal(unrotated.state, "unavailable");
    assert.equal(unrotated.signedOut, true);
    assert.equal(unrotated.unanswered, undefined);

    // 9. Corrupt / busy SQLite DB reports unanswered (never signedOut), whereas an empty auth_kv table reports signedOut.
    const corruptHome = join(dir, "homes", "corrupt-db");
    const corruptDbPath = join(kiroData(corruptHome), "kiro-cli", "data.sqlite3");
    mkdirSync(join(kiroData(corruptHome), "kiro-cli"), { recursive: true });
    writeFileSync(corruptDbPath, "not-a-valid-sqlite-database");
    const corruptProfile = hubConfig({ profiles: [{ id: "corrupt", runtime: "kiro", home: corruptHome, access: { kind: "subscription" } }] }, dir).profiles[0]!;
    const corruptRes = await kiroQuota(corruptProfile, { HOME: join(dir, "real-home") }, urls, "en", { command: fakeCli, os: "linux" });
    assert.equal(corruptRes.state, "unavailable");
    assert.equal(corruptRes.unanswered, true);
    assert.equal(corruptRes.signedOut, undefined);

    const emptyKvHome = join(dir, "homes", "empty-kv");
    const emptyKvDb = join(kiroData(emptyKvHome), "kiro-cli", "data.sqlite3");
    mkdirSync(join(kiroData(emptyKvHome), "kiro-cli"), { recursive: true });
    const edb = new DatabaseSync(emptyKvDb);
    edb.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)");
    edb.close();
    const emptyKvProfile = hubConfig({ profiles: [{ id: "empty-kv", runtime: "kiro", home: emptyKvHome, access: { kind: "subscription" } }] }, dir).profiles[0]!;
    const emptyKvRes = await kiroQuota(emptyKvProfile, { HOME: join(dir, "real-home") }, urls, "en", { command: fakeCli, os: "linux" });
    assert.equal(emptyKvRes.state, "unavailable");
    assert.equal(emptyKvRes.signedOut, true);
    assert.equal(emptyKvRes.unanswered, undefined);

    // 10. Explicit profile.env.HOME on macOS reads `<explicitHome>/Library/Application Support/kiro-cli/data.sqlite3`
    // and forwards HOME=<explicitHome> to kiro-cli on refresh (never falling back to profile.home's isolated DB).
    const explicitProfileHome = join(dir, "homes", "mac-explicit");
    const explicitHome = join(dir, "custom-mac-home");
    const explicitDb = join(explicitHome, "Library", "Application Support", "kiro-cli", "data.sqlite3");
    const macExplicitCli = join(dir, "mac-explicit-kiro-cli");
    const seenHomeFile = join(dir, "mac-explicit-seen-home.txt");
    script(
      macExplicitCli,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
writeFileSync(${JSON.stringify(seenHomeFile)}, process.env.HOME ?? "");
const db = new DatabaseSync(join(process.env.HOME, "Library", "Application Support", "kiro-cli", "data.sqlite3"));
db.prepare("INSERT OR REPLACE INTO auth_kv (key, value) VALUES (?, ?)").run(
  "kirocli:social:token",
  JSON.stringify({ access_token: "tok-explicit-fresh", expires_at: ${JSON.stringify(farFuture)}, profile_arn: "arn:aws:codewhisperer:us-east-1:699475941385:profile/EHGA3GRVQMUK" }),
);
db.close();
process.stdout.write(JSON.stringify({ email: "explicit@example.com" }) + "\\n");
`,
    );
    makeKiroDb(explicitDb, "tok-explicit-stale", new Date(nowMs - 60_000).toISOString());
    makeKiroDb(join(kiroData(explicitProfileHome), "kiro-cli", "data.sqlite3"), "tok-wrong-isolated", farFuture);
    const explicitProfile = hubConfig(
      { profiles: [{ id: "mac-explicit", runtime: "kiro", home: explicitProfileHome, env: { HOME: explicitHome }, access: { kind: "subscription" } }] },
      dir,
    ).profiles[0]!;
    handler = (auth) =>
      auth === "Bearer tok-explicit-fresh"
        ? { status: 200, body: okBody }
        : { status: 401, body: { message: "Token expired" } };
    const explicitRes = await kiroQuota(explicitProfile, { HOME: join(dir, "real-home"), PATH: process.env.PATH ?? "" }, urls, "en", {
      command: macExplicitCli,
      os: "macos",
      now: () => nowMs,
    });
    assert.equal(explicitRes.state, "ok");
    assert.equal(readFileSync(seenHomeFile, "utf8"), explicitHome);
    // Missing DB under explicit HOME reports signedOut even when profile.home has an isolated DB.
    const emptyExplicitHome = join(dir, "empty-explicit-mac-home");
    mkdirSync(emptyExplicitHome, { recursive: true });
    const missingExplicitProfile = hubConfig(
      { profiles: [{ id: "mac-explicit-miss", runtime: "kiro", home: explicitProfileHome, env: { HOME: emptyExplicitHome }, access: { kind: "subscription" } }] },
      dir,
    ).profiles[0]!;
    const missRes = await kiroQuota(missingExplicitProfile, { HOME: join(dir, "real-home") }, urls, "en", { command: macExplicitCli, os: "macos" });
    assert.equal(missRes.state, "unavailable");
    assert.equal(missRes.signedOut, true);
  });
});

describe("what each window is and whose, beside its label for cores from before", () => {
  test("an Antigravity bucket says its kind by its window and its group where its label names one; one in its own words neither", () => {
    const { windows, scoped } = agyAllowance({
      groups: [
        { displayName: "Gemini Models", buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.5 }, { bucketId: "gemini-daily", remainingFraction: 1 }] },
        { displayName: "Claude / GPT", buckets: [{ bucketId: "3p-monthly", remainingFraction: 0.25 }] },
        { displayName: "Gemini 4 Argon", buckets: [{ bucketId: "gemini-argon-wtu-weekly", window: "weekly", remainingFraction: 0.9 }] },
      ],
    });
    assert.deepEqual(windows.map((w) => [w.label, w.kind, w.group, w.minutes, w.scope]), [
      ["5 小时 · Gemini", "rolling", "Gemini", 300, "gemini"],
      ["1 天 · Gemini", "rolling", "Gemini", 1440, "gemini"],
      ["每月 · Claude / GPT", "monthly", "Claude / GPT", 43_200, "3p"],
    ]);
    assert.deepEqual(scoped.map((w) => [w.label, w.kind, w.group, w.scope]), [["每周 · Argon", "weekly", "Argon", "Argon"]]);
    // One group, unnamed: no group; a window in the provider's own words no kind, one in none a plain limit.
    const own = agyAllowance({ groups: [{ buckets: [{ window: "per request", remainingFraction: 1 }, { remainingFraction: 0.5 }] }] });
    assert.deepEqual(own.windows, [
      { label: "per request", usedPercent: 0, resetsAt: null, minutes: null },
      { label: "限额", kind: "limit", usedPercent: 50, resetsAt: null, minutes: null },
    ]);
    // The models' 5-hour pools: each a few hours' of its pool.
    const pools = agyModelWindows({ models: { "gemini-3.5-pro": { quotaInfo: { remainingFraction: 0.6 } }, "claude-opus-5-5": { quotaInfo: { remainingFraction: 0.25 } } } });
    assert.deepEqual(pools.map((w) => [w.label, w.kind, w.group, w.minutes, w.scope]), [
      ["5 小时 · Gemini", "rolling", "Gemini", 300, "gemini"],
      ["5 小时 · Claude / GPT", "rolling", "Claude / GPT", 300, "3p"],
    ]);
  });

  test("Kimi's windows say their kind by their length, else a limit's or the week's", () => {
    const windows = kimiWindows({
      limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: 100, used: 10 } }, { detail: { limit: 10, used: 1 } }],
      usage: { limit: 100, used: 25 },
    });
    assert.deepEqual(windows.map((w) => [w.label, w.kind, w.minutes]), [["5 小时", "rolling", 300], ["限额", "limit", null], ["每周", "weekly", 10_080]]);
  });

  test("Grok's billing period says its kind by its length, else by its type", () => {
    const month = grokQuotaOf({ config: { creditUsagePercent: 12, currentPeriod: { type: "BILLING_PERIOD_TYPE_MONTHLY" } } }, "en");
    assert.deepEqual(month.windows.map((w) => [w.label, w.kind, w.minutes]), [["每月", "monthly", 43_200]]);
    const week = grokQuotaOf({ config: { creditUsagePercent: 3, currentPeriod: { type: "BILLING_PERIOD_TYPE_WEEKLY" } } }, "en");
    assert.deepEqual(week.windows.map((w) => [w.label, w.kind, w.minutes]), [["每周", "weekly", 10_080]]);
    const neither = grokQuotaOf({ config: { creditUsagePercent: 3, currentPeriod: {} } }, "en");
    assert.deepEqual(neither.windows.map((w) => [w.label, w.kind, w.minutes]), [["每月", "monthly", null]]);
  });

  test("Copilot's premium interactions report kind premium and plan/credits without failing when absent", () => {
    const body = {
      copilot_plan: "individual_pro",
      quota_reset_date: "2027-01-31",
      quota_snapshots: { premium_interactions: { percent_remaining: 72, quota_remaining: 216, entitlement: 300, unlimited: false } },
    };
    const zh = copilotQuotaOf(body, "zh");
    assert.equal(zh.state, "ok");
    assert.equal(zh.plan, "Copilot Pro");
    assert.deepEqual(zh.credits, { hasCredits: true, unlimited: false, balance: "216 / 300" });
    assert.deepEqual(zh.windows.map((w) => [w.label, w.kind, w.usedPercent]), [["高级请求", "premium", 28]]);
    const en = copilotQuotaOf(body, "en");
    assert.deepEqual(en.windows.map((w) => [w.label, w.kind, w.usedPercent]), [["Premium requests", "premium", 28]]);
    assert.equal(copilotQuotaOf({ quota_snapshots: {} }, "en").state, "unsupported");
  });

  test("Copilot's additional budget keeps a used-up premium window usable; without it the window stops the profile", () => {
    const spent = { percent_remaining: 0, quota_remaining: 0, entitlement: 300, unlimited: false };
    const on = copilotQuotaOf({ quota_snapshots: { premium_interactions: { ...spent, overage_permitted: true, overage_count: 12 } } }, "en");
    assert.deepEqual(on.credits, { hasCredits: true, unlimited: false, balance: "0 / 300", overage: true });
    assert.deepEqual(on.windows.map((w) => w.usedPercent), [100]);
    assert.equal(overageCredits(on), true);
    const off = copilotQuotaOf({ quota_snapshots: { premium_interactions: { ...spent, overage_permitted: false } } }, "en");
    assert.deepEqual(off.credits, { hasCredits: false, unlimited: false, balance: "0 / 300" });
    assert.equal(overageCredits(off), false);
  });

  test("going past the included requests on an additional budget is told as that, never as credits remaining", () => {
    assert.equal(formatOverageCreditsNotice("en", "Copilot", { unlimited: false, balance: "0 / 300", overage: true }), tr("en", "station.notice.overageBudget", { profile: "Copilot" }));
    assert.equal(formatOverageCreditsNotice("zh", "Copilot", { unlimited: false, balance: null, overage: true }), "账号「Copilot」月度额度已用完，开始使用额外预算");
    assert.equal(formatOverageCreditsNotice("en", "Codex", { unlimited: true, balance: null, overage: true }), tr("en", "station.notice.overageCreditsUnlimited", { profile: "Codex" }));
    assert.match(formatOverageCreditsNotice("en", "Codex", { unlimited: false, balance: "12.5" }), /12\.5/);
  });

  test("background quota poll suppresses onChange and redundant SQLite writes when only checkedAt changes, while recording hour crossings and manual refreshes", async () => {
    const data = temp("quota-dedup");
    writeFileSync(
      join(data, "config.json"),
      JSON.stringify({
        profiles: [
          { id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } },
          { id: "br", runtime: "claude", home: "homes/br", access: { kind: "subscription" }, share: { host: "ws/host", profile: "p-host", from: "lin@example.com" } },
        ],
        connects: [],
      }),
    );
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const store = Store.open(":memory:", null);
    const time = testClock();
    await time.adjust(1_800_000_000_000); // exact hour boundary (divisible by 3_600_000)
    let usedPercent = 40;
    let borrowedUsedPercent = 25;
    let changes = 0;
    let hubQuotaUpdates = 0;
    let keepWrites = 0;
    const origSetStatuses = store.setProfileStatuses.bind(store);
    store.setProfileStatuses = (...args) => {
      keepWrites++;
      return origSetStatuses(...args);
    };
    const origSetQuota = store.setProfileQuota.bind(store);
    store.setProfileQuota = (...args) => {
      keepWrites++;
      return origSetQuota(...args);
    };
    const accounts = new Accounts({
      data,
      store,
      config,
      machine: null,
      clock: time.clock,
      hub: {
        accounts: {
          changed() {},
          clearCreditCooldown() {},
        },
        quotaUpdated() {
          hubQuotaUpdates++;
        },
      } as any,
      quota: async () => ({
        state: "ok" as const,
        detail: null,
        checkedAt: time.clock.currentTimeMillisUnsafe(),
        plan: "Max",
        windows: [{ label: "5 小时", kind: "rolling", minutes: 300, usedPercent, resetsAt: 1_800_018_000_000 }],
      }),
      shared: {
        status: async () => ({
          check: { state: "ok", detail: "ok", models: null, checkedAt: time.clock.currentTimeMillisUnsafe() },
          quota: {
            state: "ok",
            checkedAt: time.clock.currentTimeMillisUnsafe() + 1000,
            plan: "Max",
            windows: [{ label: "5 小时", kind: "rolling", minutes: 300, usedPercent: borrowedUsedPercent, resetsAt: 1_800_018_000_000 }],
          },
        }),
      } as any,
    });
    accounts.onChange(() => {
      changes++;
    });
    try {
      // 1. First background poll establishes baseline -> triggers onChange + hub + SQLite write.
      await (accounts as any).askQuota("cc", true, false);
      (accounts as any).flushStatusWrites(true);
      assert.equal(changes, 1);
      assert.equal(hubQuotaUpdates, 1);
      assert.equal(keepWrites, 1);
      assert.equal((accounts as any).quotas.get("cc")?.checkedAt, 1_800_000_000_000);
      assert.equal(store.profileQuotaHours(0).filter((h) => h.profile === "cc").length, 1);

      // 2. Second background poll in the same hour with identical quota content -> updates in-memory checkedAt & persists fresh checkedAt to SQLite, while skipping onChange and hub.
      await time.adjust(10 * 60_000);
      await (accounts as any).askQuota("cc", true, false);
      (accounts as any).flushStatusWrites(true);
      assert.equal((accounts as any).quotas.get("cc")?.checkedAt, 1_800_000_600_000);
      assert.equal(changes, 1, "unchanged background poll must not emit onChange");
      assert.equal(hubQuotaUpdates, 1, "unchanged background poll must not notify hub");
      assert.equal(keepWrites, 2, "unchanged background poll persists fresh checkedAt for restart durability");

      // 3. Background poll across an hour boundary with identical quota content -> records new hour bucket and emits once to wake profilePace; next poll in the same hour stays silent.
      await time.adjust(60 * 60_000);
      await (accounts as any).askQuota("cc", true, false);
      (accounts as any).flushStatusWrites(true);
      assert.equal((accounts as any).quotas.get("cc")?.checkedAt, 1_800_004_200_000);
      assert.equal(changes, 2, "hour-crossing poll must emit onChange once to refresh profilePace");
      assert.equal(hubQuotaUpdates, 2, "hour-crossing poll notifies hub once");
      assert.equal(keepWrites, 3, "hour-crossing poll writes profile_quota_hours");
      assert.equal(store.profileQuotaHours(0).filter((h) => h.profile === "cc").length, 2, "new hour bucket recorded");

      await time.adjust(5 * 60_000);
      await (accounts as any).askQuota("cc", true, false);
      assert.equal(changes, 2, "next unchanged poll in the new hour stays silent");
      assert.equal(hubQuotaUpdates, 2, "next unchanged poll in the new hour skips hub");

      // 4. Manual refresh (manual=true) with identical content -> emits onChange & notifies hub.
      await time.adjust(60_000);
      await (accounts as any).askQuota("cc", true, true);
      assert.equal(changes, 3, "manual refresh must emit onChange");
      assert.equal(hubQuotaUpdates, 3, "manual refresh must notify hub");

      // 5. Background poll with changed usedPercent -> emits onChange & notifies hub.
      usedPercent = 55;
      await time.adjust(60_000);
      await (accounts as any).askQuota("cc", true, false);
      assert.equal(changes, 4, "changed quota must emit onChange");
      assert.equal(hubQuotaUpdates, 4, "changed quota must notify hub");

      // 6. Borrowed profile background checkBorrowed: baseline emits once; identical quota + new checkedAt does NOT emit.
      const changesBeforeBorrow = changes;
      const hubBeforeBorrow = hubQuotaUpdates;
      const brProfile = { id: "br", runtime: "claude", home: "homes/br", access: { kind: "subscription" }, share: { host: "ws/host", profile: "p-host", from: "lin@example.com" } };
      await (accounts as any).checkBorrowed(brProfile, "zh", true);
      assert.equal(changes, changesBeforeBorrow + 1, "initial borrowed check emits");
      assert.equal(hubQuotaUpdates, hubBeforeBorrow + 1);

      await time.adjust(10 * 60_000);
      await (accounts as any).checkBorrowed(brProfile, "zh", true);
      assert.equal(changes, changesBeforeBorrow + 1, "unchanged borrowed poll must not emit onChange");
      assert.equal(hubQuotaUpdates, hubBeforeBorrow + 1, "unchanged borrowed poll must not notify hub");

      borrowedUsedPercent = 30;
      await time.adjust(10 * 60_000);
      await (accounts as any).checkBorrowed(brProfile, "zh", true);
      assert.equal(changes, changesBeforeBorrow + 2, "changed borrowed quota emits onChange");
      assert.equal(hubQuotaUpdates, hubBeforeBorrow + 2);
    } finally {
      await accounts.close();
      store.close();
    }
  });

  test("same-hour unchanged quota persists checkedAt across real SQLite restart and preserves quota.checkedAt > check.checkedAt plan precedence flip", async () => {
    const data = temp("quota-restart");
    writeFileSync(
      join(data, "config.json"),
      JSON.stringify({
        profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }],
        connects: [],
      }),
    );
    const dbPath = join(data, "station.db");
    const baseMs = 1_800_000_000_000; // 10:00:00
    const time1 = testClock();
    await time1.adjust(baseMs);
    const config1 = new ConfigFile(data);
    config1.check = checkConfig;
    const store1 = Store.open(dbPath, null);
    let changes1 = 0;
    const accounts1 = new Accounts({
      data,
      store: store1,
      config: config1,
      machine: null,
      clock: time1.clock,
      quota: async () => ({
        state: "ok" as const,
        detail: null,
        checkedAt: time1.clock.currentTimeMillisUnsafe(),
        plan: "Max",
        windows: [{ label: "5 小时", kind: "rolling", minutes: 300, usedPercent: 40, resetsAt: baseMs + 18_000_000 }],
      }),
    });
    accounts1.onChange(() => {
      changes1++;
    });
    try {
      // 10:00 baseline ok.
      await (accounts1 as any).askQuota("cc", true, false);
      assert.equal(changes1, 1);

      // 10:55 same-hour unchanged background poll: must not emit onChange, must persist checkedAt=10:55.
      await time1.adjust(55 * 60_000);
      await (accounts1 as any).askQuota("cc", true, false);
      assert.equal(changes1, 1, "10:55 unchanged poll must not emit onChange");
    } finally {
      await accounts1.close();
      store1.close();
    }

    // 10:56 restart on the same SQLite DB; 10:57 upstream returns unanswered=true -> must keep 10:55 standing ok (< 30m).
    const time2 = testClock();
    await time2.adjust(baseMs + 57 * 60_000);
    const config2 = new ConfigFile(data);
    config2.check = checkConfig;
    const store2 = Store.open(dbPath, null);
    let mode: "unanswered" | "ok" = "unanswered";
    let changes2 = 0;
    const accounts2 = new Accounts({
      data,
      store: store2,
      config: config2,
      machine: null,
      clock: time2.clock,
      quota: async () =>
        mode === "unanswered"
          ? { state: "unavailable" as const, detail: "upstream timeout", unanswered: true, checkedAt: time2.clock.currentTimeMillisUnsafe(), windows: [] }
          : {
              state: "ok" as const,
              detail: null,
              checkedAt: time2.clock.currentTimeMillisUnsafe(),
              plan: "Max",
              windows: [{ label: "5 小时", kind: "rolling", minutes: 300, usedPercent: 40, resetsAt: baseMs + 18_000_000 }],
            },
    });
    accounts2.onChange(() => {
      changes2++;
    });
    try {
      const kept = await (accounts2 as any).askQuota("cc", true, false);
      assert.equal(kept?.state, "ok", "restarted station must retain 10:55 standing quota on 10:57 unanswered");
      assert.equal(kept?.checkedAt, baseMs + 55 * 60_000);

      // Plan precedence flip: check=Pro at t+10m (newer than 10:55 quota), then quota=Max at t+15m crosses check.checkedAt -> emits once, then t+20m stays silent.
      mode = "ok";
      (accounts2 as any).checks.set("cc", { state: "ok", detail: "ok", models: null, plan: "Pro", checkedAt: baseMs + 60 * 60_000 });
      const beforeFlip = changes2;
      await time2.adjust(5 * 60_000); // 11:02 > check@11:00
      await (accounts2 as any).askQuota("cc", true, false);
      assert.equal(changes2, beforeFlip + 1, "crossing quota.checkedAt > check.checkedAt must emit onChange");

      await time2.adjust(5 * 60_000); // 11:07 still > check@11:00
      await (accounts2 as any).askQuota("cc", true, false);
      assert.equal(changes2, beforeFlip + 1, "subsequent poll with unchanged precedence stays silent");
    } finally {
      await accounts2.close();
      store2.close();
    }
  });

  test("sameProfileQuota ignores sub-minute resetsAt and expiry jitter while emitting real shifts and null/0/positive transitions", async () => {
    const data = temp("quota-resets-jitter");
    writeFileSync(
      join(data, "config.json"),
      JSON.stringify({
        profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", access: { kind: "subscription" } }],
        connects: [],
      }),
    );
    const time = testClock();
    const baseMs = 1_800_000_000_000;
    await time.adjust(baseMs);
    const config = new ConfigFile(data);
    config.check = checkConfig;
    const store = Store.open(":memory:", null);

    let resetMs: number | null = 1_796_853_599_590;
    let expiryMs = 1_798_265_880_297;
    let changes = 0;
    let hubUpdates = 0;
    const accounts = new Accounts({
      data,
      store,
      config,
      machine: null,
      clock: time.clock,
      hub: {
        accounts: {
          changed() {},
          clearCreditCooldown() {},
        },
        quotaUpdated() {
          hubUpdates++;
        },
      } as any,
      quota: async () => ({
        state: "ok" as const,
        detail: null,
        checkedAt: time.clock.currentTimeMillisUnsafe(),
        windows: [{ label: "每周", kind: "weekly", minutes: 10080, usedPercent: 100, resetsAt: resetMs }],
        scoped: [{ label: "每周 · Fable", kind: "weekly", minutes: 10080, scope: "Fable", usedPercent: 100, resetsAt: resetMs }],
        resetCount: 1,
        resetExpiries: [expiryMs],
        resets: [{ id: "r1", kind: "weekly", left: 1, expiries: [expiryMs], usable: true }],
      }),
    });
    accounts.onChange(() => { changes++; });
    try {
      // 1. Baseline emits once.
      await (accounts as any).askQuota("cc", true, false);
      assert.equal(changes, 1);
      assert.equal(hubUpdates, 1);

      // 2. +/-500ms jitter across whole-minute boundary (1796853599590 -> 1796853600504) and expiry jitter stays silent while keeping raw ms.
      resetMs = 1_796_853_600_504;
      expiryMs = 1_798_265_879_810;
      await time.adjust(5 * 60_000);
      await (accounts as any).askQuota("cc", true, false);
      assert.equal(changes, 1, "sub-minute resetsAt/expiry jitter must not emit onChange");
      assert.equal(hubUpdates, 1, "sub-minute resetsAt/expiry jitter must not notify hub");
      assert.equal((accounts as any).quotas.get("cc")?.windows[0]?.resetsAt, 1_796_853_600_504, "raw resetsAt ms preserved");

      // 3. Real +1 minute shift emits onChange.
      resetMs = 1_796_853_660_000;
      await time.adjust(5 * 60_000);
      await (accounts as any).askQuota("cc", true, false);
      assert.equal(changes, 2, "real +1 minute resetsAt shift must emit onChange");
      assert.equal(hubUpdates, 2);

      // 4. Real +5 hour window reset emits onChange.
      resetMs = 1_796_871_600_000;
      await time.adjust(5 * 60_000);
      await (accounts as any).askQuota("cc", true, false);
      assert.equal(changes, 3, "real +5h resetsAt shift must emit onChange");

      // 5. Distinct sentinel transitions: positive -> null -> 0 -> small positive (1000ms) all emit.
      resetMs = null;
      await time.adjust(60_000);
      await (accounts as any).askQuota("cc", true, false);
      assert.equal(changes, 4, "positive -> null resetsAt must emit");

      resetMs = 0;
      await time.adjust(60_000);
      await (accounts as any).askQuota("cc", true, false);
      assert.equal(changes, 5, "null -> 0 resetsAt must emit");

      resetMs = 1000;
      await time.adjust(60_000);
      await (accounts as any).askQuota("cc", true, false);
      assert.equal(changes, 6, "0 -> small positive resetsAt must emit");

      // 6. Expiry-boundary crossing at fixed clock t: full window moving from t - 410ms (expired/usable) to t + 504ms
      // (exhausted) and from t - 29s to t + 29s within the same minute bucket MUST emit onChange and hub.quotaUpdated.
      const boundaryT = 1_800_001_200_000;
      await time.adjust(boundaryT - time.clock.currentTimeMillisUnsafe());
      assert.equal(time.clock.currentTimeMillisUnsafe(), boundaryT);
      resetMs = boundaryT - 410;
      await (accounts as any).askQuota("cc", true, false);
      const changesAtExpired = changes;
      const hubAtExpired = hubUpdates;

      resetMs = boundaryT + 504;
      await (accounts as any).askQuota("cc", true, false);
      assert.equal(changes, changesAtExpired + 1, "crossing now (t-410ms -> t+504ms) must emit onChange");
      assert.equal(hubUpdates, hubAtExpired + 1, "crossing now (t-410ms -> t+504ms) must notify hub.quotaUpdated");

      resetMs = boundaryT - 29_000;
      await (accounts as any).askQuota("cc", true, false);
      const changesAtMinus29 = changes;
      const hubAtMinus29 = hubUpdates;

      resetMs = boundaryT + 29_000;
      await (accounts as any).askQuota("cc", true, false);
      assert.equal(changes, changesAtMinus29 + 1, "crossing now (t-29s -> t+29s) must emit onChange");
      assert.equal(hubUpdates, hubAtMinus29 + 1, "crossing now (t-29s -> t+29s) must notify hub.quotaUpdated");
    } finally {
      await accounts.close();
      store.close();
    }
  });
});
