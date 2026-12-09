import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { bindSingle, newSession, say } from "../src/sessions/lifecycle.ts";
import { CHOSEN_TIMEOUT_MS, chosenModel, inferSelectionIntent, IntentError, parseIntentAnswer } from "../src/sessions/selection-intent.ts";
import { newMessage } from "../src/store/store.ts";
import { FakeDriver, Rig, settle } from "./hub-fakes.ts";

test("parseIntentAnswer reads plain JSON, fenced JSON, and falls back to plain text", () => {
  assert.deepEqual(
    parseIntentAnswer('{"intent":"解释报错原因","reply":"这是因为端口被占用。"}'),
    { intent: "解释报错原因", reply: "这是因为端口被占用。" },
  );
  assert.deepEqual(
    parseIntentAnswer('```json\n{"intent":"Translate","reply":"Hello world"}\n```'),
    { intent: "Translate", reply: "Hello world" },
  );
  assert.deepEqual(
    parseIntentAnswer("直接回答：重启服务即可。"),
    { intent: "", reply: "直接回答：重启服务即可。" },
  );
  assert.equal(parseIntentAnswer("   "), null);
});

test("inferSelectionIntent uses haiku text-only Claude without disturbing a running chat agent", async () => {
  const r = new Rig();
  try {
    const [key, thread] = await newSession(r.hub, { runtime: "claude", createdBy: "a@x" });
    say(r.hub, thread.id, "a@x", "构建报错 EADDRINUSE 127.0.0.1:8787");
    await settle();
    const task = r.claude.last();
    const turn = r.store.lastTurn(key);
    assert.equal(task.busy(), true);

    const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], {
      selection: "EADDRINUSE 127.0.0.1:8787",
      messageTs: "1.1",
      author: "a@x",
      lang: "zh",
    });
    await settle();
    const helper = r.claude.last();
    assert.notEqual(helper, task);
    assert.equal(helper.options.textOnly, true);
    assert.equal(helper.options.model, "haiku");
    assert.equal(helper.options.effort, "low");
    assert.ok(helper.prompts[0]?.includes("EADDRINUSE 127.0.0.1:8787"));

    helper.says('{"intent":"解释端口占用错误","reply":"本地 8787 端口已有进程监听，先排查占用进程或更换端口。"}');
    helper.complete();

    const result = await pending;
    assert.equal(result.intent, "解释端口占用错误");
    assert.equal(result.reply, "本地 8787 端口已有进程监听，先排查占用进程或更换端口。");
    assert.equal(result.model, "haiku");
    assert.equal(result.effort, "low");
    assert.equal(result.tier, "small");
    assert.equal(helper.disposed, true);
    assert.equal(task.busy(), true);
    assert.equal(task.steers.length, 0);
    assert.deepEqual(r.store.lastTurn(key), turn);
  } finally {
    await r.close();
  }
});

test("Poke uses the chat model when the Claude profile lists no Haiku model", async () => {
  const r = new Rig();
  try {
    const model = "claude-sonnet-5";
    r.edit((raw) => { raw.profiles = [{ id: "cc", runtime: "claude", home: "homes/cc", models: [model] }]; });
    const [key, thread] = await newSession(r.hub, { runtime: "claude", model, createdBy: "a@x" });
    const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "port" });
    await settle();
    const helper = r.claude.last();
    helper.says("A network endpoint.");
    helper.complete();
    const result = await pending;
    assert.equal(result.model, model);
    assert.equal(result.tier, "fallback");
    assert.equal(result.effort, "low");
    assert.equal(helper.options.model, model);
  } finally {
    await r.close();
  }
});

test("inferSelectionIntent prefers a station Claude haiku profile even for a Codex chat", async () => {
  const r = new Rig();
  try {
    const [key, thread] = await newSession(r.hub, { runtime: "codex", createdBy: "a@x" });
    r.store.insertMessage(newMessage(thread.id, "1.1", "agent", "agent", "CAS mismatch on expected_card_seq"));

    const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], {
      selection: "expected_card_seq",
      lang: "en",
    });
    await settle();
    const helper = r.claude.last();
    assert.equal(helper.options.textOnly, true);
    assert.equal(helper.options.model, "haiku");
    helper.says('{"intent":"Explain expected_card_seq","reply":"It is the compare-and-swap sequence number guarding concurrent card updates."}');
    helper.complete();

    const result = await pending;
    assert.equal(result.intent, "Explain expected_card_seq");
    assert.equal(result.reply, "It is the compare-and-swap sequence number guarding concurrent card updates.");
    assert.equal(result.model, "haiku");
    assert.equal(helper.disposed, true);
  } finally {
    await r.close();
  }
});

test("inferSelectionIntent uses a keyed chat-completions provider when no Claude profile is available", async () => {
  let seen: any;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    seen = { path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ message: { content: '{"intent":"说明概念","reply":"这是轻量模型直接给出的解释。"}' } }],
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const r = new Rig();
    try {
      r.edit((raw) => {
        for (const p of raw.profiles) p.enabled = false;
        raw.profiles.push({
          id: "local-small",
          runtime: "dsh",
          home: "homes/local-small",
          model: "deepseek-v4-flash",
          models: ["deepseek-v4-flash", "deepseek-v4-pro"],
          access: { kind: "api-provider", provider: "ollama", endpoint: `http://127.0.0.1:${port}/v1` },
        });
      });
      const [key, thread] = await newSession(r.hub, { runtime: "dsh", profile: "local-small", createdBy: "a@x" });
      r.store.insertMessage(newMessage(thread.id, "1.1", "person", "a@x", "测试一下选区推断"));
      const result = await inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "选区推断" });
      assert.equal(result.intent, "说明概念");
      assert.equal(result.reply, "这是轻量模型直接给出的解释。");
      assert.equal(result.model, "deepseek-v4-flash");
      assert.equal(result.effort, "");
      assert.equal(result.tier, "small");
      assert.equal(seen.path, "/v1/chat/completions");
      assert.equal(seen.body.model, "deepseek-v4-flash");
      assert.equal(seen.body.tools, undefined);

      // A chosen chat-completions model is asked first, as given, with no effort.
      const chosen = await inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "x", runtime: "dsh", model: "deepseek-v4-pro" });
      assert.equal(seen.body.model, "deepseek-v4-pro");
      assert.equal(chosen.model, "deepseek-v4-pro");
      assert.equal(chosen.effort, "");
      assert.equal(chosen.tier, "chosen");
    } finally {
      await r.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});

test("inferSelectionIntent falls back to Codex luna when no Claude profile is available", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => {
      for (const p of raw.profiles) {
        if (p.runtime === "claude") p.enabled = false;
        if (p.runtime === "codex") p.models = ["gpt-6", "gpt-6-luna"];
      }
    });
    const [key, thread] = await newSession(r.hub, { runtime: "codex", createdBy: "a@x" });
    r.store.insertMessage(newMessage(thread.id, "1.1", "agent", "agent", "WAL mode enabled"));

    const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], {
      selection: "WAL mode",
      lang: "zh",
    });
    await settle();
    const helper = r.codex.last();
    assert.equal(helper.options.textOnly, true);
    assert.equal(helper.options.model, "gpt-6-luna");
    helper.says("SQLite 的预写日志模式，允许读写并发。");
    helper.complete();

    const result = await pending;
    assert.equal(result.reply, "SQLite 的预写日志模式，允许读写并发。");
    assert.equal(result.model, "gpt-6-luna");
    assert.equal(helper.disposed, true);
  } finally {
    await r.close();
  }
});

test("inferSelectionIntent falls back to AGY hydrogen when no Claude or Codex profile is available", async () => {
  const r = new Rig();
  try {
    const agy = new FakeDriver("agy");
    r.hub.drivers.set("agy", agy);
    r.edit((raw) => {
      for (const p of raw.profiles) p.enabled = false;
      raw.profiles.push({
        id: "ag",
        runtime: "agy",
        home: "homes/ag",
        models: ["gemini-4-neon", "gemini-4-hydrogen"],
      });
    });
    const [key, thread] = await newSession(r.hub, { runtime: "agy", profile: "ag", createdBy: "a@x" });
    r.store.insertMessage(newMessage(thread.id, "1.1", "agent", "agent", "BEGIN IMMEDIATE avoids lock upgrade deadlock"));

    const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], {
      selection: "BEGIN IMMEDIATE",
      lang: "zh",
    });
    await settle();
    const helper = agy.last();
    assert.equal(helper.options.textOnly, true);
    assert.equal(helper.options.model, "gemini-4-hydrogen");
    helper.says("事务开始时就获取写锁，避免中途升级锁导致死锁。");
    helper.complete();

    const result = await pending;
    assert.equal(result.reply, "事务开始时就获取写锁，避免中途升级锁导致死锁。");
    assert.equal(result.model, "gemini-4-hydrogen");
    assert.equal(helper.disposed, true);
  } finally {
    await r.close();
  }
});

test("inferSelectionIntent rejects empty selection and failed helper turns cleanly", async () => {
  const r = new Rig();
  try {
    const [key, thread] = await newSession(r.hub, { runtime: "claude", createdBy: "a@x" });
    await assert.rejects(
      inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "   " }),
      (e: unknown) => e instanceof IntentError && e.problem === "empty",
    );
    const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "报错" });
    await settle();
    const helper = r.claude.last();
    helper.end({ kind: "failed", reason: "network", message: "down" });
    await assert.rejects(pending, (e: unknown) => e instanceof IntentError && e.problem === "failed");
    assert.equal(helper.disposed, true);
  } finally {
    await r.close();
  }
});

test("connects, running sessions, pinned sessions, and selection-intent refuse disabled models", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => {
      raw.profiles = [
        { id: "c1", runtime: "claude", home: "homes/c1", models: ["claude-opus-5-5", "claude-sonnet-5"] },
        { id: "c2", runtime: "claude", home: "homes/c2", models: ["claude-opus-5-5", "claude-sonnet-5"] },
      ];
      raw.connects = [
        { id: "slack-1", kind: "slack", enabled: true, mode: "single-session", bind: { runtime: "claude", model: "claude-sonnet-5" } },
      ];
    });

    // Running unpinned session moves to sibling profile when its model is disabled on current profile, then refuses when all disable it.
    const [key] = await newSession(r.hub, { runtime: "claude", model: "claude-sonnet-5", createdBy: "a@x" });
    const initial = r.hub.accounts.runOn(key).id;
    const sibling = initial === "c1" ? "c2" : "c1";
    r.edit((raw) => {
      const cur = raw.profiles.find((p: any) => p.id === initial);
      cur.disabledModels = ["claude-sonnet-5"];
    });
    assert.equal(r.hub.accounts.runOn(key).id, sibling);
    r.edit((raw) => {
      for (const p of raw.profiles) p.disabledModels = ["claude-sonnet-5"];
    });
    assert.throws(() => r.hub.accounts.runOn(key), /claude-sonnet-5/);

    // Connect bound to a disabled model refuses instead of falling back.
    await assert.rejects(() => bindSingle(r.hub, "slack-1", null, null, null), /claude-sonnet-5/);

    // Pinned session refuses when its pinned profile disables its model (or disables all models).
    r.edit((raw) => {
      for (const p of raw.profiles) p.disabledModels = [];
    });
    const [pinnedKey] = await newSession(r.hub, { runtime: "claude", profile: "c1", model: "claude-opus-5-5", createdBy: "a@x" });
    r.edit((raw) => {
      raw.profiles.find((p: any) => p.id === "c1").disabledModels = ["claude-opus-5-5"];
    });
    assert.throws(() => r.hub.accounts.runOn(pinnedKey), /claude-opus-5-5/);

    // Selection intent refuses when all models on every profile are disabled.
    const [intentKey, intentThread] = await newSession(r.hub, { runtime: "claude", profile: "c2", model: "claude-opus-5-5", createdBy: "a@x" });
    r.store.insertMessage(newMessage(intentThread.id, "1.1", "person", "a@x", "检查禁用模型"));
    r.edit((raw) => {
      for (const p of raw.profiles) p.disabledModels = ["claude-opus-5-5", "claude-sonnet-5"];
    });
    await assert.rejects(
      inferSelectionIntent(r.hub, intentThread.id, [r.session(intentKey)], { selection: "禁用模型" }),
      (e: unknown) => e instanceof IntentError && e.problem === "unsupported",
    );

    // With no disabledModels and row.model=null, fallback runtime keeps model undefined (CLI default).
    const codex = new FakeDriver("codex");
    r.hub.drivers.set("codex", codex);
    r.edit((raw) => {
      raw.profiles = [{ id: "cx", runtime: "codex", home: "homes/cx", models: ["gpt-6-astra"] }];
    });
    const [cxKey, cxThread] = await newSession(r.hub, { runtime: "codex", profile: "cx", createdBy: "a@x" });
    r.store.insertMessage(newMessage(cxThread.id, "2.1", "person", "a@x", "默认模型回归测试"));
    const pendingCx = inferSelectionIntent(r.hub, cxThread.id, [r.session(cxKey)], { selection: "回归测试" });
    await settle();
    const helperCx = codex.last();
    assert.equal(helperCx.options.model, undefined);
    helperCx.says('{"intent":"测试","reply":"ok"}');
    helperCx.complete();
    await pendingCx;
  } finally {
    await r.close();
  }
});

test("inferSelectionIntent skips an exhausted member profile and uses a healthy sibling", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => {
      raw.profiles = [
        { id: "c1", runtime: "claude", home: "homes/c1", access: { kind: "subscription" }, models: ["claude-haiku-5-5", "claude-opus-5-5"] },
        { id: "c2", runtime: "claude", home: "homes/c2", access: { kind: "subscription" }, models: ["claude-haiku-5-5", "claude-opus-5-5"] },
      ];
    });
    const [key, thread] = await newSession(r.hub, { runtime: "claude", profile: "c1", model: "claude-opus-5-5", createdBy: "a@x" });
    const healthMap: Record<string, any> = {
      c1: {
        check: { state: "ok", models: ["claude-haiku-5-5", "claude-opus-5-5"] },
        quota: { state: "ok", windows: [{ label: "weekly", usedPercent: 100 }] },
      },
      c2: {
        check: { state: "ok", models: ["claude-haiku-5-5", "claude-opus-5-5"] },
        quota: { state: "ok", windows: [{ label: "weekly", usedPercent: 40 }] },
      },
    };
    r.hub.accounts.setHealth((id) => healthMap[id] ?? {});
    r.store.insertMessage(newMessage(thread.id, "1.1", "agent", "agent", "ECONNRESET from peer"));

    const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "ECONNRESET" });
    await settle();
    const helper = r.claude.last();
    assert.equal(helper.options.profile.id, "c2");
    assert.equal(helper.options.model, "claude-haiku-5-5");
    helper.says("对端重置了 TCP 连接。");
    helper.complete();

    const result = await pending;
    assert.equal(result.reply, "对端重置了 TCP 连接。");
    assert.equal(result.model, "claude-haiku-5-5");
  } finally {
    await r.close();
  }
});

test("inferSelectionIntent evaluates AGY scoped Gemini quota instead of rejecting when 3P quota is full", async () => {
  const r = new Rig();
  try {
    const agy = new FakeDriver("agy");
    r.hub.drivers.set("agy", agy);
    r.edit((raw) => {
      raw.profiles = [
        { id: "c1", runtime: "claude", home: "homes/c1", access: { kind: "subscription" }, models: ["claude-haiku-5-5"] },
        { id: "ag1", runtime: "agy", home: "homes/ag1", access: { kind: "subscription" }, models: ["gemini-4-neon", "gemini-4-hydrogen"] },
      ];
    });
    const [key, thread] = await newSession(r.hub, { runtime: "claude", profile: "c1", createdBy: "a@x" });
    const healthMap: Record<string, any> = {
      c1: {
        check: { state: "ok", models: ["claude-haiku-5-5"] },
        quota: { state: "ok", windows: [{ label: "weekly", usedPercent: 100 }] },
      },
      ag1: {
        check: { state: "ok", models: ["gemini-4-neon", "gemini-4-hydrogen"] },
        quota: {
          state: "ok",
          windows: [
            { label: "weekly-gemini", scope: "gemini", usedPercent: 5 },
            { label: "weekly-3p", scope: "3p", usedPercent: 100 },
          ],
        },
      },
    };
    r.hub.accounts.setHealth((id) => healthMap[id] ?? {});
    r.store.insertMessage(newMessage(thread.id, "1.1", "agent", "agent", "scoped quota check"));

    const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "scoped quota" });
    await settle();
    const helper = agy.last();
    assert.equal(helper.options.profile.id, "ag1");
    assert.equal(helper.options.model, "gemini-4-hydrogen");
    helper.says("Gemini 与第三方模型额度分窗计算。");
    helper.complete();

    const result = await pending;
    assert.equal(result.reply, "Gemini 与第三方模型额度分窗计算。");
    assert.equal(result.model, "gemini-4-hydrogen");
  } finally {
    await r.close();
  }
});

test("inferSelectionIntent fails over to the next healthy profile on rate_limit and skips unreachable borrowed profiles", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => {
      raw.profiles = [
        { id: "c-down", runtime: "claude", home: "homes/cd", access: { kind: "subscription" }, models: ["claude-haiku-5-5"] },
        { id: "c1", runtime: "claude", home: "homes/c1", access: { kind: "subscription" }, models: ["claude-haiku-5-5"] },
        { id: "c2", runtime: "claude", home: "homes/c2", access: { kind: "subscription" }, models: ["claude-haiku-5-5"] },
      ];
    });
    const [key, thread] = await newSession(r.hub, { runtime: "claude", profile: "c1", createdBy: "a@x" });
    const healthMap: Record<string, any> = {
      "c-down": {
        check: { state: "ok", models: ["claude-haiku-5-5"] },
        quota: { state: "ok", windows: [{ label: "weekly", usedPercent: 10 }] },
        hostUnreachable: true,
      },
      c1: {
        check: { state: "ok", models: ["claude-haiku-5-5"] },
        quota: { state: "ok", windows: [{ label: "weekly", usedPercent: 80 }] },
      },
      c2: {
        check: { state: "ok", models: ["claude-haiku-5-5"] },
        quota: { state: "ok", windows: [{ label: "weekly", usedPercent: 20 }] },
      },
    };
    r.hub.accounts.setHealth((id) => healthMap[id] ?? {});
    r.store.insertMessage(newMessage(thread.id, "1.1", "agent", "agent", "rate limit failover"));

    const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "failover" });
    await settle();
    const first = r.claude.last();
    assert.equal(first.options.profile.id, "c1");
    first.end({ kind: "failed", reason: "rate_limit", message: "hit limit" });

    await settle();
    assert.equal(first.disposed, true);
    const second = r.claude.last();
    assert.notEqual(second, first);
    assert.equal(second.options.profile.id, "c2");
    second.says("自动切到第二个可用账号完成回复。");
    second.complete();

    const result = await pending;
    assert.equal(result.reply, "自动切到第二个可用账号完成回复。");
    assert.equal(second.disposed, true);
  } finally {
    await r.close();
  }
});

test("Poke tries the chosen model first and says it was chosen", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => { raw.profiles.find((p: any) => p.id === "cx").models = ["gpt-6"]; });
    const [key, thread] = await newSession(r.hub, { runtime: "claude", createdBy: "a@x" });
    const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "port", runtime: "codex", model: "gpt-6" });
    await settle();
    const helper = r.codex.last();
    assert.equal(helper.options.textOnly, true);
    assert.equal(helper.options.model, "gpt-6");
    assert.equal(helper.options.effort, "low");
    helper.says("A network endpoint.");
    helper.complete();
    const result = await pending;
    assert.equal(result.model, "gpt-6");
    assert.equal(result.effort, "low");
    assert.equal(result.tier, "chosen");
  } finally {
    await r.close();
  }
});

test("Poke falls through to the automatic tiers when no profile runs the chosen model", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => { raw.profiles[0].models = ["claude-haiku-5", "claude-opus-9"]; raw.profiles[0].disabledModels = ["claude-opus-9"]; });
    const [key, thread] = await newSession(r.hub, { runtime: "claude", createdBy: "a@x" });
    for (const choice of [
      { runtime: "agy", model: "gemini-4-pro" },
      { runtime: "claude", model: "claude-opus-9" },
    ]) {
      const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "port", ...choice });
      await settle();
      const helper = r.claude.last();
      assert.equal(helper.options.model, "claude-haiku-5", JSON.stringify(choice));
      helper.says("A network endpoint.");
      helper.complete();
      const result = await pending;
      assert.equal(result.model, "claude-haiku-5");
      assert.equal(result.effort, "low");
      assert.equal(result.tier, "small");
    }
  } finally {
    await r.close();
  }
});

test("Poke ignores an invalid runtime, a model alone or a runtime alone", async () => {
  const r = new Rig();
  try {
    const [key, thread] = await newSession(r.hub, { runtime: "claude", createdBy: "a@x" });
    for (const choice of [
      { runtime: "devin", model: "gpt-6" },
      { model: "gpt-6" },
      { runtime: "codex" },
      ...["--foo", "-x", "a b", "\u6a21\u578bx", "a\u3000b", "a&b", 'a"b', "a%b", "x".repeat(201), ""].map((model) => ({ runtime: "codex", model })),
    ]) {
      const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "port", ...choice });
      await settle();
      const helper = r.claude.last();
      assert.equal(helper.options.model, "haiku", JSON.stringify(choice));
      helper.says("A network endpoint.");
      helper.complete();
      const result = await pending;
      assert.equal(result.tier, "small");
      assert.equal(result.effort, "low");
    }
  } finally {
    await r.close();
  }
});

test("a chosen model id is ASCII alone, never led by a dash, with no shell metacharacter", () => {
  for (const model of ["claude-opus-5-5[1m]", "openai/gpt-6-astra", "gpt-6:latest", "x".repeat(200)]) {
    assert.deepEqual(chosenModel({ runtime: "claude", model }), { runtime: "claude", model }, model);
  }
  for (const model of ["--foo", "-x", "a b", "\u6a21\u578bx", "a\u3000b", "a&b", 'a"b', "a%b", "x".repeat(201), ""]) {
    assert.equal(chosenModel({ runtime: "claude", model }), null, model);
  }
  assert.equal(chosenModel({ runtime: "devin", model: "gpt-6" }), null);
  assert.equal(chosenModel({ model: "gpt-6" }), null);
  assert.equal(chosenModel({ runtime: "codex" }), null);
});

/// Claude profiles running both Haiku and Opus; Poke asked for Opus.
async function chosenFails(profiles: string[], failure: { reason: any; message: string }) {
  const r = new Rig();
  r.edit((raw) => {
    raw.profiles = profiles.map((id) => ({ id, runtime: "claude", home: `homes/${id}`, access: { kind: "subscription" }, models: ["claude-haiku-5-5", "claude-opus-5-5"] }));
  });
  const [key, thread] = await newSession(r.hub, { runtime: "claude", profile: profiles[0], createdBy: "a@x" });
  const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "port", runtime: "claude", model: "claude-opus-5-5" });
  await settle();
  const chosen = r.claude.last();
  assert.equal(chosen.options.model, "claude-opus-5-5");
  assert.equal(chosen.options.profile.id, profiles[0]);
  chosen.end({ kind: "failed", ...failure });
  await settle();
  const auto = r.claude.last();
  assert.notEqual(auto, chosen);
  assert.equal(auto.options.model, "claude-haiku-5-5");
  auto.says("A network endpoint.");
  auto.complete();
  const result = await pending;
  const helpers = r.claude.sessions.filter((s) => s.options.textOnly);
  return { r, result, auto, helpers };
}

test("a chosen model that fails for its model leaves Poke to the small tier", async () => {
  const { r, result, auto, helpers } = await chosenFails(["c1"], { reason: "model", message: "no such model" });
  try {
    assert.equal(auto.options.profile.id, "c1");
    assert.equal(helpers.length, 2);
    assert.equal(result.model, "claude-haiku-5-5");
    assert.equal(result.tier, "small");
    assert.equal(result.effort, "low");
  } finally {
    await r.close();
  }
});

test("a chosen model is tried once whatever profiles run it, and a failure not retried still leaves the small tier", async () => {
  const { r, result, helpers } = await chosenFails(["c1", "c2", "c3"], { reason: "network", message: "down" });
  try {
    assert.deepEqual(helpers.map((h) => h.options.model), ["claude-opus-5-5", "claude-haiku-5-5"]);
    assert.equal(result.tier, "small");
  } finally {
    await r.close();
  }
});

test("a chosen model's failure that passes a profile over still leaves that profile's small tier", async () => {
  const { r, result, auto, helpers } = await chosenFails(["c1"], { reason: "exited", message: "exited 1" });
  try {
    assert.equal(auto.options.profile.id, "c1");
    assert.equal(helpers.length, 2);
    assert.equal(result.tier, "small");
  } finally {
    await r.close();
  }
});

test("a model no profile lists gets no chosen attempt: Poke answers from the small tier", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => { raw.profiles = [{ id: "c1", runtime: "claude", home: "homes/c1", models: ["claude-haiku-5-5"] }]; });
    const [key, thread] = await newSession(r.hub, { runtime: "claude", createdBy: "a@x" });
    const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "port", runtime: "claude", model: "claude-opus-5-5" });
    await settle();
    const helper = r.claude.last();
    assert.equal(helper.options.model, "claude-haiku-5-5");
    helper.says("A network endpoint.");
    helper.complete();
    const result = await pending;
    assert.equal(result.tier, "small");
    assert.equal(r.claude.sessions.filter((h) => h.options.textOnly).length, 1);
  } finally {
    await r.close();
  }
});

test("the chosen attempt goes to a profile that lists the model, not the chat's own that does not", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => {
      raw.profiles = [
        { id: "a", runtime: "claude", home: "homes/a", access: { kind: "subscription" }, models: ["claude-haiku-5-5"] },
        { id: "b", runtime: "claude", home: "homes/b", access: { kind: "subscription" }, models: ["claude-haiku-5-5", "claude-opus-5-5"] },
      ];
    });
    const [key, thread] = await newSession(r.hub, { runtime: "claude", profile: "a", createdBy: "a@x" });
    const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "port", runtime: "claude", model: "claude-opus-5-5" });
    await settle();
    const helper = r.claude.last();
    assert.equal(helper.options.profile.id, "b");
    assert.equal(helper.options.model, "claude-opus-5-5");
    helper.says("A network endpoint.");
    helper.complete();
    assert.equal((await pending).tier, "chosen");
  } finally {
    await r.close();
  }
});

/// Deadlines a test fires by hand, by how long they were set for.
function handTimers() {
  const set: { ms: number; f: () => void; off: boolean }[] = [];
  return {
    after: (ms: number, f: () => void) => {
      const t = { ms, f, off: false };
      set.push(t);
      return () => void (t.off = true);
    },
    fire(ms: number) {
      for (const t of set) if (t.ms === ms && !t.off) { t.off = true; t.f(); }
    },
  };
}

async function chosenStalls(timers: ReturnType<typeof handTimers>) {
  const r = new Rig();
  r.edit((raw) => {
    raw.profiles = [{ id: "c1", runtime: "claude", home: "homes/c1", access: { kind: "subscription" }, models: ["claude-haiku-5-5", "claude-opus-5-5"] }];
  });
  const [key, thread] = await newSession(r.hub, { runtime: "claude", profile: "c1", createdBy: "a@x" });
  const pending = inferSelectionIntent(r.hub, thread.id, [r.session(key)], { selection: "port", runtime: "claude", model: "claude-opus-5-5" }, timers.after);
  void pending.catch(() => {});
  await settle();
  const chosen = r.claude.last();
  assert.equal(chosen.options.model, "claude-opus-5-5");
  return { r, pending, chosen };
}

test("a chosen model that does not answer in its own time leaves the small tier the rest of the request's", async () => {
  const timers = handTimers();
  const { r, pending, chosen } = await chosenStalls(timers);
  try {
    timers.fire(CHOSEN_TIMEOUT_MS);
    await settle();
    const auto = r.claude.last();
    assert.notEqual(auto, chosen);
    assert.equal(auto.options.model, "claude-haiku-5-5");
    assert.equal(chosen.disposed, true);
    auto.says("A network endpoint.");
    auto.complete();
    const result = await pending;
    assert.equal(result.tier, "small");
    assert.equal(result.model, "claude-haiku-5-5");
  } finally {
    await r.close();
  }
});

test("the request's own deadline still ends Poke with a timeout", async () => {
  const timers = handTimers();
  const { r, pending, chosen } = await chosenStalls(timers);
  try {
    timers.fire(35_000);
    await assert.rejects(pending, (e: unknown) => e instanceof IntentError && e.problem === "timeout");
    await settle();
    assert.equal(chosen.disposed, true);
  } finally {
    await r.close();
  }
});
