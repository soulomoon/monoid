// The Rust core's choose.rs tests, ported.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { Choose, frequentCombos, presetMeta, recordCombo, recordPresetUsage, resolve, usualTextSpan } from "../src/choose.ts";
import { conform } from "../src/conform.ts";
import { Data } from "../src/data.ts";
import { current as currentLang, holdLanguage, setCurrent as setLang } from "../src/i18n.ts";
import { Runner } from "../src/runtime.ts";
import { Store } from "../src/store.ts";
import { FakeHost } from "../src/testing.ts";
import { choices, machineMeta, models, quotaLine, runnableOn } from "../src/views/models.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

test("frequent_combos_rank_usage_break_ties_by_recency_and_never_substitute_unavailable_choices", () => {
  const options = [{ model: "astra", name: "Astra", ids: ["openai/astra"], runtimes: ["codex"], efforts: { codex: ["low", "medium", "high"] }, accounts: { codex: [] } }];
  const choice = (model: string, runtime: string, effort: string | null) => ({ model, runtime, effort });
  const medium = choice("astra", "codex", "medium");
  const current = resolve(options, medium);
  let history: J[] = [];
  [medium, medium, choice("astra", "codex", null), choice("astra", "codex", "high"), choice("astra", "codex", "ultra"), choice("astra", "claude", "medium"), choice("gone", "codex", null)].forEach((c, at) => {
    history = recordCombo(history, c, at);
  });
  const combos = frequentCombos(history, options, current);
  assert.equal(combos.length, 3);
  // (the effort as the model's picker says it)
  assert.equal(combos[0].label, "Astra · Medium");
  assert.equal(combos[0].name, "Astra");
  assert.equal(combos[0].effortText, "Medium");
  assert.equal(combos[0].runtimeText, undefined);
  assert.equal(combos[0].selected, true);
  assert.equal(combos[1].effort, "high");
  assert.equal(combos[2].label, "Astra · 默认深度");
  assert.equal(combos[2].effortText, "默认深度");
  assert.equal(combos[2].selected, false);
});

test("frequent_combos_name_the_runtime_only_where_the_model_runs_on_more_than_one", () => {
  const options = [{ model: "deepseek-v4-1-flash", name: "DeepSeek V4.1 Flash", ids: ["deepseek-v4-1-flash"], runtimes: ["claude", "dsh"], efforts: { claude: ["low", "high"], dsh: ["low", "high"] }, accounts: { claude: [], dsh: [] } }];
  const history = recordCombo([], { model: "deepseek-v4-1-flash", runtime: "dsh", effort: "high" }, 1);
  const [combo] = frequentCombos(history, options, resolve(options, {}));
  assert.equal(combo.label, "DeepSeek V4.1 Flash · DeepSeek Harness · High");
  assert.equal(combo.name, "DeepSeek V4.1 Flash");
  assert.equal(combo.runtimeText, "DeepSeek Harness");
  assert.equal(combo.effortText, "High");
  // after its name in the panel the runtime's short name; its own control says the full one (the user, 2026-11-10:
  // 「agent runtime 可以用缩写，比如 CC，DSH」)
  assert.equal(combo.text, "DSH · High");
});

test("frequent_combos_deduplicate_aliases_and_limit_visible_and_stored_history", () => {
  let history: J[] = [];
  let options: J[] = [];
  for (let i = 0; i < 70; i++) {
    history = recordCombo(history, { model: `m${i}`, runtime: "codex" }, i);
    options.push({ model: `m${i}`, name: `m${i}`, runtimes: ["codex"] });
  }
  assert.equal(history.length, 64);
  assert.equal(frequentCombos(history, options, resolve(options, {})).length, 4);
  options = [{ model: "astra", name: "Astra", ids: ["openai/astra"], runtimes: ["codex"] }];
  history = [];
  for (const m of ["astra", "openai/astra"]) history = recordCombo(history, { model: m, runtime: "codex" }, 1);
  assert.equal(frequentCombos(history, options, resolve(options, {})).length, 1);
});

test("frequent_combos_keep_speed_separate_and_restore_it_including_defaults", () => {
  const options = [{ model: "astra", name: "Astra", ids: ["openai/astra"], runtimes: ["codex"], efforts: { codex: ["high"] } }];
  const base = { model: "astra", runtime: "codex", effort: "high" };
  let history: J[] = [ { ...base, count: 2, last: 0 } ]; // history written before speed was kept
  for (const [at, fast] of [true, false, null, true].entries()) {
    history = recordCombo(history, { ...base, fast }, at + 1);
  }
  assert.equal(history.length, 3);
  assert.deepEqual(history.map((v) => [v.fast, v.count]), [[true, 2], [null, 3], [false, 1]]);
  for (const fast of [true, false, null]) {
    const combos = frequentCombos(history, options, resolve(options, { ...base, fast }));
    assert.deepEqual(combos.filter((c) => c.selected).map((c) => c.fast), [fast]);
    assert.equal(new Set(combos.map((c) => c.label)).size, 3);
    for (const combo of combos) assert.equal(resolve(options, { ...base, fast: !fast, ...combo }).fast, combo.fast);
    assert.equal(combos.find((c) => c.fast === true).speedText, "Fast");
    assert.equal(combos.find((c) => c.fast === null).speedText, undefined);
  }
  // Claude Code's speed is kept apart as Codex's is (an Anthropic key's Fast); one without Fast has none to keep.
  const claude = { ...base, runtime: "claude" };
  assert.equal(recordCombo(recordCombo([], { ...claude, fast: true }, 1), { ...claude, fast: false }, 2).length, 2);
  const other = { ...base, runtime: "dsh" };
  assert.equal(recordCombo(recordCombo([], { ...other, fast: true }, 1), { ...other, fast: false }, 2).length, 1);
});

// A combination used most is a configuration (the user, 2026-11-10: 「常用包括了思考深度和速度还有上下文长度」「是一种
// 配置」): its context is part of it, each counted on its own.
test("frequent_combos_are_configurations_each_context_and_effort_counted_on_its_own", () => {
  const options = [
    { model: "opus", name: "Opus", ids: ["opus"], runtimes: ["claude", "dsh"], efforts: { claude: ["low", "high"], dsh: ["high"] }, contexts: { claude: [500_000, 200_000], dsh: [] }, accounts: { claude: [], dsh: [] } },
    { model: "far", name: "Far", ids: ["far"], runtimes: ["claude"], efforts: { claude: ["high"] }, availability: "borrowable" },
  ];
  const opus = { model: "opus", runtime: "claude", effort: "high" };
  // (kept before context was: none, read as the whole window, counted with those of the whole window)
  let history: J[] = [{ ...opus, fast: null, count: 2, last: 0 }];
  const chats = [{ ...opus, context: null }, { ...opus, context: 200_000 }, { ...opus, context: 200_000 }, { ...opus, context: 200_000 }, { ...opus, effort: "low" }, { ...opus, context: 300_000 }, { model: "far", runtime: "claude", effort: "high" }, { ...opus, runtime: "dsh", context: null }];
  chats.forEach((c, at) => {
    history = recordCombo(history, c, at + 1);
  });
  assert.deepEqual(
    history.filter((v) => v.model === "opus" && v.runtime === "claude" && v.effort === "high").map((v) => [v.context, v.count]).sort((a, b) => b[1] - a[1]),
    [[200_000, 3], [null, 3], [300_000, 1]],
  );
  const current = resolve(options, { ...opus, context: 200_000 });
  const combos = frequentCombos(history, options, current);
  // (a context no longer offered, 300K, drops its entry; a model only another station has is left out)
  assert.deepEqual(combos.map((c) => [c.effort, c.runtime, c.context]), [["high", "claude", 200_000], ["high", "claude", null], ["high", "dsh", null], ["low", "claude", null]]);
  assert.deepEqual(combos.map((c) => c.text), ["CC · High · 200K", "CC · High", "DSH · High", "CC · Low"]);
  assert.deepEqual(combos.map((c) => c.selected), [true, false, false, false]);
  // fixed to one runtime: its own alone, the runtime not said
  const fixed = frequentCombos(history, options, current, "claude");
  assert.deepEqual(fixed.map((c) => c.runtime), ["claude", "claude", "claude"]);
  assert.deepEqual(fixed.map((c) => c.text), ["High · 200K", "High", "Low"]);
});

test("speed_choices_preserve_false_and_follow_the_runtime", () => {
  const options = [{ model: "gpt-6-astra", runtimes: ["codex", "claude", "dsh"], efforts: {}, accounts: {} }];
  for (const fast of [true, false, null]) {
    const r = resolve(options, { runtime: "codex", model: "gpt-6-astra", fast });
    assert.equal(r.fast, fast);
  }
  assert.equal(resolve(options, { runtime: "claude", fast: true }).fast, true);
  assert.deepEqual([resolve(options, { runtime: "dsh", fast: true }).runtime, resolve(options, { runtime: "dsh", fast: true }).fast], ["dsh", null]);
});

test("the_runtimes_a_chat_starts_on_are_offered_claude_codex_then_deepseek_harness", () => {
  const overview = {
    profiles: [
      { id: "ds", runtimes: ["dsh"], models: ["deepseek-v4"] },
      { id: "oc", runtimes: ["dsh", "codex", "claude"], models: ["glm-5"] },
    ],
  };
  const list = models(overview, 0);
  assert.deepEqual(list.find((m: J) => m.model === "glm-5").runtimes, ["claude", "codex", "dsh"]);
  const ds = list.find((m: J) => m.model === "deepseek-v4");
  assert.deepEqual([ds.runtimes, ds.efforts.dsh], [["dsh"], ["low", "medium", "high", "max"]]);
  assert.equal(machineMeta({ runtime: "dsh", cwd: "/tmp/x" }, 0).meta, "DeepSeek Harness · /tmp/x");
  // its parts apart: today's how long ago, an earlier day's its clock under that day's heading; still.fail's own
  const day = 86_400_000;
  const kept = machineMeta({ runtime: "codex", cwd: "/Users/me/Documents/GitHub/still.fail", updatedAt: 10 * day + 3_600_000 }, 10 * day + 4 * 3_600_000);
  assert.deepEqual([kept.where, kept.folder, kept.day, kept.when, kept.own], ["~/Documents/GitHub/still.fail", "still.fail", "今天", "3 小时前", false]);
  const old = machineMeta({ runtime: "codex", cwd: "/Users/me/.stillfail/sessions/ember/c-1/workspace", updatedAt: 9 * day + 13 * 3_600_000 + 5 * 60_000 }, 10 * day + 3_600_000);
  assert.deepEqual([old.folder, old.day, old.when, old.own], ["workspace", "昨天", "13:05", true]);
  const win = machineMeta({ runtime: "codex", cwd: "D:\\Work\\monoid\\" }, 10 * day);
  assert.deepEqual([win.folder, win.own], ["monoid", false]);
  const winOwn = machineMeta({ runtime: "codex", cwd: "C:\\Users\\alice\\.stillfail\\sessions\\ember\\c-1\\workspace" }, 10 * day);
  assert.deepEqual([winOwn.folder, winOwn.own], ["workspace", true]);
});

test("a models maker and series are the catalogs the station says, else known by its name", () => {
  const overview = {
    profiles: [{ id: "p", runtimes: ["claude"], models: ["muse-spark-1.3", "step-5-preview", "anthropic/claude-opus-5-5", "kimi-k3", "gemini-4-pro", "my-model"] }],
    modelMakers: {
      "muse-spark-1.3": { maker: "meta", makerName: "Meta", family: "Muse" },
      "step-5-preview": { maker: "stepfun", makerName: "StepFun" },
      "anthropic/claude-opus-5-5": { maker: "anthropic", makerName: "Anthropic", family: "Claude Opus" },
      // A lab models.dev names otherwise than the marks do: the marks'.
      "kimi-k3": { maker: "moonshotai", makerName: "Moonshot AI", family: "Kimi K3" },
      "gemini-4-pro": { maker: "google", makerName: "Google" },
    },
  };
  const said = Object.fromEntries(models(overview, 0).map((m: J) => [m.model, [m.maker?.id ?? null, m.maker?.name ?? null, m.family]]));
  assert.deepEqual(said, {
    "muse-spark-1.3": ["meta", "Meta", "Muse"],
    "step-5-preview": ["stepfun", "阶跃星辰", null],
    // Its series as still.fail names it.
    "anthropic/claude-opus-5-5": ["anthropic", "Anthropic", "Opus"],
    "kimi-k3": ["kimi", "Kimi", "Kimi"],
    "gemini-4-pro": ["gemini", "Google", "Gemini"],
    // None in the catalog: by its name, none known.
    "my-model": [null, null, null],
  });
  // A station older than the catalog's word: by the names alone.
  const old = models({ profiles: overview.profiles }, 0);
  assert.equal(old.find((m: J) => m.model === "muse-spark-1.3").maker, null);
  assert.equal(old.find((m: J) => m.model === "kimi-k3").maker.id, "kimi");
});

test("model_options_read_each_accounts_model_list_once_even_when_it_offers_many_models", () => {
  let reads = 0;
  const names = Array.from({ length: 48 }, (_, i) => `gpt-6-sol-${i}`);
  const first = { id: "one", runtimes: ["codex", "codex"], get models() { reads++; return [...names, `openai/${names[0]}`, names[0]]; } };
  const second = { id: "two", runtimes: ["codex", "claude"], get models() { reads++; return [`openai/${names[0]}`, names[1]]; } };
  const overview = { profiles: [first, second] };
  const all = models(overview, 1_000);
  assert.equal(reads, 2, "a station's model lists are not rescanned for each model and runtime");
  assert.equal(all.length, names.length);
  const one = all.find((m: J) => m.model === names[0]);
  assert.deepEqual(one.ids, [names[0], `openai/${names[0]}`]);
  assert.deepEqual(one.accounts.codex.map((p: J) => p.id), ["one", "two"]);
  assert.deepEqual(one.accounts.claude.map((p: J) => p.id), ["two"]);
  reads = 0;
  const own = choices(overview, { runtime: "codex", profile: "one" }, 1_000);
  assert.equal(reads, 2, "an agent's choices do not rescan every account's model list for each option");
  assert.deepEqual(own.find((m: J) => m.model === names[0]).accounts.codex.map((p: J) => [p.id, p.current]), [["one", true], ["two", false]]);
});

test("grok_build_is_offered_after_deepseek_harness_with_its_own_efforts_and_no_fast_mode", () => {
  const overview = {
    profiles: [
      { id: "super", runtimes: ["grok"], models: ["grok-5"], access: { kind: "subscription" } },
      { id: "xai", runtimes: ["grok", "dsh", "codex"], models: ["grok-5-fast"], access: { kind: "api-provider", provider: "xai" } },
    ],
  };
  const list = models(overview, 0);
  assert.deepEqual(list.find((m: J) => m.model === "grok-5-fast").runtimes, ["codex", "dsh", "grok"]);
  const grok = list.find((m: J) => m.model === "grok-5");
  assert.deepEqual([grok.runtimes, grok.efforts.grok], [["grok"], ["low", "medium", "high", "xhigh", "max"]]);
  assert.equal(grok.maker?.id, "xai");
  const options = [{ model: "grok-5", runtimes: ["grok"], efforts: { grok: ["low", "high"] }, accounts: {} }];
  const r = resolve(options, { runtime: "grok", model: "grok-5", fast: true, effort: "high" });
  assert.deepEqual([r.runtime, r.fast, r.effort], ["grok", null, "high"]);
  assert.equal(machineMeta({ runtime: "grok", cwd: "/tmp/x" }, 0).meta, "Grok Build · /tmp/x");
});

test("cursor_is_offered_last_and_sets_no_effort", () => {
  const overview = {
    profiles: [
      { id: "cur", runtimes: ["cursor"], models: ["composer-2", "gpt-5.5"], access: { kind: "subscription" }, check: { modelEfforts: { cursor: { "composer-2": [], "gpt-5.5": [] } } } },
      { id: "gpt", runtimes: ["codex"], models: ["gpt-5.5"], access: { kind: "subscription" } },
      { id: "old", runtimes: ["cursor"], models: ["auto"], access: { kind: "subscription" } },
    ],
  };
  const list = models(overview, 0);
  const gpt = list.find((m: J) => m.model === "gpt-5.5");
  assert.deepEqual([gpt.runtimes, gpt.efforts.cursor], [["codex", "cursor"], []]);
  const composer = list.find((m: J) => m.model === "composer-2");
  assert.deepEqual([composer.runtimes, composer.efforts.cursor, composer.maker], [["cursor"], [], { id: "cursor", name: "Cursor" }]);
  // None either where the station says nothing of its efforts.
  assert.deepEqual(list.find((m: J) => m.model === "auto").efforts.cursor, []);
  const options = [{ model: "composer-2", runtimes: ["cursor"], efforts: { cursor: [] }, accounts: {} }];
  const r = resolve(options, { runtime: "cursor", model: "composer-2", fast: true, effort: "high" });
  assert.deepEqual([r.runtime, r.fast, r.effort], ["cursor", null, null]);
  assert.equal(machineMeta({ runtime: "cursor", cwd: "/tmp/x" }, 0).meta, "Cursor · /tmp/x");
});

test("devin_is_offered_after_cursor_each_model_at_its_own_thinking_levels", () => {
  const overview = {
    profiles: [
      { id: "dev", runtimes: ["devin"], models: ["swe-2", "kimi-k2-6"], access: { kind: "subscription" }, check: { modelEfforts: { devin: { "swe-2": ["medium", "high", "max"], "kimi-k2-6": [] } } } },
      { id: "old", runtimes: ["devin"], models: ["claude-opus-5-5"], access: { kind: "subscription" } },
    ],
  };
  const list = models(overview, 0);
  const swe = list.find((m: J) => m.model === "swe-2");
  assert.deepEqual([swe.runtimes, swe.efforts.devin, swe.maker], [["devin"], ["medium", "high", "max"], { id: "devin", name: "Cognition" }]);
  assert.deepEqual(list.find((m: J) => m.model === "kimi-k2-6").efforts.devin, []);
  // Where the station says nothing of a model's levels, the runtime's.
  assert.deepEqual(list.find((m: J) => m.model === "claude-opus-5-5").efforts.devin, ["low", "medium", "high", "xhigh", "max"]);
  const options = [{ model: "swe-2", runtimes: ["devin"], efforts: { devin: ["medium", "high", "max"] }, accounts: {} }];
  const r = resolve(options, { runtime: "devin", model: "swe-2", fast: true, effort: "high" });
  assert.deepEqual([r.runtime, r.fast, r.effort], ["devin", null, "high"]);
  // A Devin Fusion sidekick combination resolves on the fly from its lead model's Devin option, keeping the lead's thinking levels.
  const fusionResolved = resolve(list, { runtime: "devin", model: "fusion-claude-opus-5-5-sidekick-swe-2-medium", effort: "high" });
  assert.deepEqual([fusionResolved.entry?.model, fusionResolved.entry?.name, fusionResolved.runtime, fusionResolved.effort], [
    "fusion-claude-opus-5-5-sidekick-swe-2-medium",
    "Opus 5.5 + SWE-2 (Medium)",
    "devin",
    "high",
  ]);
  const legacyFusion = resolve(list, { runtime: "devin", model: "fusion-claude-opus-5-5-max-sidekick-swe-2-medium" });
  assert.deepEqual([legacyFusion.entry?.model, legacyFusion.effort], [
    "fusion-claude-opus-5-5-sidekick-swe-2-medium",
    "max",
  ]);
  assert.equal(machineMeta({ runtime: "devin", cwd: "/tmp/x" }, 0).meta, "Devin · /tmp/x");
});

test("an_account_that_has_reported_no_levels_does_not_hold_back_those_that_have", () => {
  const levels = ["low", "medium", "high", "xhigh", "max", "ultra"];
  const said = { id: "said", runtimes: ["codex"], models: ["gpt-6.1-terra"], check: { modelEfforts: { codex: { "gpt-6.1-terra": levels } } } };
  const unknown = { id: "unknown", runtimes: ["codex"], models: ["gpt-6.1-terra"], check: {} };
  assert.deepEqual(models({ profiles: [said, unknown] }, 0)[0].efforts.codex, levels);
  assert.deepEqual(models({ profiles: [unknown] }, 0)[0].efforts.codex, ["minimal", "low", "medium", "high", "xhigh"], "none has said: the runtime's usual ones");
  const pinned = resolve(models({ profiles: [said, unknown] }, 0), { runtime: "codex", model: "gpt-6.1-terra", profile: "unknown", effort: "ultra" });
  assert.equal(pinned.effort, null, "kept to one account, its own levels");
});

test("model_efforts_follow_the_account_and_survive_resolving_saved_choices", () => {
  const overview = {
    profiles: [
      { id: "full", runtimes: ["codex"], models: ["gpt-6-astra"], check: { modelEfforts: { codex: { "gpt-6-astra": ["low", "medium", "high", "xhigh", "max", "ultra"] } } } },
      { id: "limited", runtimes: ["codex"], models: ["openai/gpt-6-astra"], check: { modelEfforts: { codex: { "openai/gpt-6-astra": ["low", "medium", "high", "xhigh", "max"] } } } },
    ],
  };
  const options = models(overview, 0);
  const choice = (profile: J, effort: string) => ({ runtime: "codex", model: "gpt-6-astra", profile, effort });
  assert.equal(resolve(options, choice(null, "max")).effort, "max");
  assert.equal(resolve(options, choice(null, "ultra")).effort, null);
  const pinned = resolve(options, choice("full", "ultra"));
  assert.equal(pinned.effort, "ultra");
  assert.ok(!pinned.efforts.includes("minimal"));
  assert.equal(resolve(options, choice("limited", "ultra")).effort, null);
  assert.equal(resolve(options, choice("full", "")).effort, null);
});

test("a_machines_session_is_a_line_its_home_as_tilde", () => {
  const meta = (cwd: string, ago: number) => {
    let s: J = { runtime: "claude", cwd, updatedAt: 1_000_000_000 };
    s = machineMeta(s, 1_000_000_000 + ago);
    return s.meta;
  };
  assert.equal(meta("/Users/bob/src/x", 3_000), "Claude Code · ~/src/x · 刚刚");
  assert.equal(meta("/home/bob", 12_000), "Claude Code · ~ · 12 秒前");
  assert.equal(meta("/srv/x", 4 * 60_000), "Claude Code · /srv/x · 4 分钟前");
  assert.equal(meta("/Users/bob/x", 30 * 3_600_000), "Claude Code · ~/x · 1 天前");
  assert.equal(meta("/Users/bob/x", 3 * 86_400_000), "Claude Code · ~/x · 3 天前");
});

test("a_quota_in_a_line_names_only_the_window_running_low", () => {
  const q = (windows: J) => quotaLine({ state: "ok", windows });
  assert.deepEqual(q([{ label: "每周", usedPercent: 10 }, { label: "5 小时", usedPercent: 40 }]), { text: "5 小时 60% · 每周 90%" });
  assert.deepEqual(q([{ label: "每周", usedPercent: 95 }, { label: "5 小时", usedPercent: 75 }]), { text: "每周剩余 5%", level: "red" });
  assert.deepEqual(quotaLine({ state: "unavailable", windows: [], detail: "读不到" }), { text: "读不到" });
  assert.equal(quotaLine(null), null);
});

test("a_quota_in_a_line_names_its_windows_by_what_their_station_says_each_is_in_the_viewers_language", () => {
  const q = (windows: J) => quotaLine({ state: "ok", windows });
  const said = (weekUsed: number, hoursUsed: number) => [
    { label: "每周", kind: "weekly", minutes: 10_080, usedPercent: weekUsed },
    { label: "5 小时", kind: "rolling", minutes: 300, usedPercent: hoursUsed },
  ];
  for (const [lang, line, low] of [
    ["ja", "5 時間 60% · 毎週 90%", "毎週 残り 5%"],
    ["ko", "5시간 60% · 매주 90%", "매주: 5% 남음"],
    ["zh-TW", "5 小時 60% · 每週 90%", "每週剩餘 5%"],
    ["en", "5 hours 60% · Weekly 90%", "Weekly: 5% left"],
  ] as const) {
    setLang(lang);
    try {
      assert.deepEqual(q(said(10, 40)), { text: line }, lang);
      assert.deepEqual(q(said(95, 75)), { text: low, level: "red" }, lang);
    } finally {
      setLang("zh");
    }
  }
  // Copilot's premium requests and a plain limit: named in the viewer's language whatever the station's label says.
  setLang("ko");
  try {
    assert.deepEqual(q([{ label: "Premium requests", kind: "premium", usedPercent: 92 }]), { text: "프리미엄 요청: 8% 남음", level: "red" });
    assert.deepEqual(q([{ label: "限额", kind: "limit", minutes: null, usedPercent: 20 }]), { text: "한도 80%" });
  } finally {
    setLang("zh");
  }
});

test("a_model_can_be_kept_to_the_steps_under_its_window_on_a_runtime_that_takes_one", () => {
  const overview = {
    profiles: [
      { id: "cc", runtimes: ["claude"], models: ["claude-opus-5-5", "claude-haiku-4-5"] },
      { id: "ds", runtimes: ["dsh"], models: ["deepseek-v4"] },
    ],
    contextCaps: { runtimes: ["claude", "codex"], least: 100_000, windows: { "claude-opus-5-5": 1_000_000, "claude-haiku-4-5": 200_000, "deepseek-v4": 1_000_000 } },
  };
  const list = models(overview, 0);
  const opus = list.find((m: J) => m.model === "claude-opus-5-5");
  assert.deepEqual([opus.contexts.claude, opus.contextWindow], [[500_000, 400_000, 300_000, 200_000], 1_000_000]);
  // (a window no step is under; a runtime that cannot)
  assert.deepEqual(list.find((m: J) => m.model === "claude-haiku-4-5").contexts.claude, []);
  assert.deepEqual(list.find((m: J) => m.model === "deepseek-v4").contexts.dsh, []);
  // a step kept, another not offered given way to its whole window; as a client says it, in digits too
  assert.equal(resolve(list, { model: "claude-opus-5-5", runtime: "claude", context: 300_000 }).context, 300_000);
  assert.equal(resolve(list, { model: "claude-opus-5-5", runtime: "claude", context: "500000" }).context, 500_000);
  assert.equal(resolve(list, { model: "claude-opus-5-5", runtime: "claude", context: 450_000 }).context, null);
  assert.equal(resolve(list, { model: "claude-haiku-4-5", runtime: "claude", context: 300_000 }).context, null);
  // a station from before them offers none
  const before = models({ profiles: overview.profiles }, 0).find((m: J) => m.model === "claude-opus-5-5");
  assert.deepEqual([before.contexts.claude, before.contextWindow], [[], undefined]);
});

test("a_profile_default_most_context_offers_the_whole_window_as_a_step_and_says_the_default_for_none", () => {
  const overview = {
    profiles: [
      { id: "g1", runtimes: ["agy"], models: ["gemini-4-neon", "gemini-small"], contextDefault: 400_000 },
      { id: "g2", runtimes: ["agy"], models: ["gemini-4-neon"], contextDefault: 400_000 },
      { id: "cc", runtimes: ["claude"], models: ["claude-opus-5-5"] },
      { id: "cc2", runtimes: ["claude"], models: ["claude-opus-5-5"], contextDefault: 300_000 },
    ],
    contextCaps: { runtimes: ["claude", "codex", "agy"], least: 100_000, windows: { "gemini-4-neon": 1_000_000, "gemini-small": 300_000, "claude-opus-5-5": 1_000_000 } },
  };
  const list = models(overview, 0);
  const neon = list.find((m: J) => m.model === "gemini-4-neon");
  assert.deepEqual([neon.contexts.agy, neon.contextWindow, neon.contextDefaults], [[1_000_000, 500_000, 400_000, 300_000, 200_000], 1_000_000, { agy: 400_000 }]);
  // the whole window chosen is kept as a chat's own: the default does not keep it to less
  assert.equal(resolve(list, { model: "gemini-4-neon", runtime: "agy", context: 1_000_000 }).context, 1_000_000);
  // a window the default does not cut: as without one
  const small = list.find((m: J) => m.model === "gemini-small");
  assert.deepEqual([small.contexts.agy, small.contextDefaults], [[200_000], undefined]);
  // its profiles differing: said as a default of no one size
  const opus = list.find((m: J) => m.model === "claude-opus-5-5");
  assert.deepEqual([opus.contexts.claude[0], opus.contextDefaults], [1_000_000, { claude: 0 }]);
});


test("frequent configurations keep Ultrafast distinct from Fast and Standard", () => {
  const option = { model: "gpt-6-astra", name: "GPT-6 Astra", runtimes: ["codex"] };
  const base = { model: option.model, runtime: "codex" };
  let history: J[] = [];
  for (const [i, speed] of ["standard", "fast", "ultrafast"].entries()) history = recordCombo(history, { ...base, speed }, i);
  history = recordCombo(history, { ...base, fast: true }, 4);
  assert.equal(history.length, 3, "legacy Fast and the Fast tier are the same configuration");
  const combos = frequentCombos(history, [option], resolve([option], { ...base, speed: "ultrafast" }));
  assert.deepEqual(combos.filter((x) => x.selected).map((x) => x.speed), ["ultrafast"]);
  assert.equal(combos.find((x) => x.speed === "ultrafast").speedText, "Ultrafast");
});

test("frequent Claude configurations offer TUI only on stations that run it", () => {
  const option = { model: "claude-opus-5-5", name: "Opus", runtimes: ["claude"] };
  const base = { model: option.model, runtime: "claude" };
  const history = recordCombo(recordCombo([], base, 1), { ...base, tui: true }, 2);
  const current = resolve([option], { ...base, tui: true });
  const offered = frequentCombos(history, [option], current, null, false, undefined, true);
  assert.deepEqual(offered.map((x) => x.tui === true), [true, false]);
  assert.equal(offered[0].selected, true);
  assert.deepEqual(frequentCombos(history, [option], current).map((x) => x.tui === true), [false]);
});

test("presetMeta builds summary, maker, runtime, and first folder metadata", () => {
  const names = new Map([["ws1/st1", "Willow"], ["st1", "Willow"], ["st2", "Maple"]]);
  const full = presetMeta({
    model: { model: "claude-opus-5-5", runtime: "claude", effort: "high", fast: true },
    dirs: [
      { path: "/Users/me/projects/still.fail", repo: "github.com/AFK-surf/still.fail" },
      { path: "/Users/me/code/web-app", repo: "github.com/acme/web-app" },
      { path: "/Users/me/code/backend" },
    ],
    station: "ws1/st1",
    instructions: "先跑测试",
  }, names);
  assert.equal(full.summary, "Opus 5.5 High Fast · still.fail, web-app +1 · Willow · 含指令");
  assert.equal(full.runtime, "claude");
  assert.equal(full.maker?.id, "anthropic");
  assert.equal(full.dirName, "still.fail");
  assert.equal(full.dirRepo, "github.com/AFK-surf/still.fail");

  const auto = presetMeta({
    model: { model: "gpt-6-astra", runtime: "codex", effort: "high", speed: "ultrafast" },
    dirs: [],
    autoStation: true,
    instructions: "   ",
  }, names);
  assert.equal(auto.summary, "GPT-6 Astra High Ultrafast · 自动分配");
  assert.equal(auto.dirName, undefined);

  const multi = presetMeta({ dirs: [], stations: ["st1", "st2"], instructions: "" }, names);
  assert.equal(multi.summary, "2 台 station");
  assert.equal(multi.maker, undefined);

  const winDirs = presetMeta({ dirs: [{ path: "D:\\Work\\monoid\\" }, { path: "C:\\Code\\app" }], instructions: "" }, names);
  assert.equal(winDirs.dirName, "monoid");
  assert.equal(winDirs.summary, "monoid, app");
});

test("preset usage ranks frequently and recently used presets first while keeping createdAt order without history", () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "s1" });
  Effect.runSync(data.open(["s1"]));
  const store = new Store(host, runner);
  let now = 1_000;
  const choose = new Choose({ store, data, now: () => now, agent: () => null });
  store.watch({ topic: "stations", scope: "ws1" }, () => {});
  store.set({ topic: "stations", scope: "ws1" }, {
    ok: [{ id: "st1", station: "ws1/st1", name: "Willow", online: true }],
  });
  data.put("presetRecords", "ws1", {
    before: [],
    records: {
      "p-a": { id: "p-a", name: "A", dirs: [], instructions: "", owner: "u1", createdBy: "u1@x", createdAt: 100, updatedAt: 100, rev: 1, home: "st1" },
      "p-b": { id: "p-b", name: "B", dirs: [], instructions: "", owner: "u1", createdBy: "u1@x", createdAt: 200, updatedAt: 200, rev: 1, home: "st1" },
      "p-c": { id: "p-c", name: "C", dirs: [], instructions: "", owner: "u1", createdBy: "u1@x", createdAt: 300, updatedAt: 300, rev: 1, home: "st1" },
    },
  }, false);

  const listIds = () => {
    const v = choose.compute({ topic: "newChat", scope: "ws1" });
    assert.ok(v !== undefined && "ok" in v);
    return ((v.ok as J).presets as J[]).map((p) => ({ id: p.id, used: p.used }));
  };

  // Without usage history: strictly createdAt asc
  assert.deepEqual(listIds(), [
    { id: "p-a", used: undefined },
    { id: "p-b", used: undefined },
    { id: "p-c", used: undefined },
  ]);

  // Pick p-c (count 1, last 1000) -> p-c moves to front
  choose.pickNew("ws1", { preset: "p-c", presetStation: "ws1/st1" });
  assert.deepEqual(listIds(), [
    { id: "p-c", used: true },
    { id: "p-a", used: undefined },
    { id: "p-b", used: undefined },
  ]);

  // Pick p-b later (count 1, last 2000) -> same count as p-c, more recent -> p-b first
  now = 2_000;
  choose.pickNew("ws1", { preset: "p-b", presetStation: "ws1/st1" });
  assert.deepEqual(listIds(), [
    { id: "p-b", used: true },
    { id: "p-c", used: true },
    { id: "p-a", used: undefined },
  ]);

  // Creating a chat while p-b is active adds weight 2 (count 3)
  now = 3_000;
  choose.used("ws1/st1", { model: "claude-opus-5-5", runtime: "claude" });
  now = 4_000;
  choose.pickNew("ws1", { preset: "p-c", presetStation: "ws1/st1" }); // p-c count 2, last 4000
  // p-b (count 3) still beats p-c (count 2) even though p-c was picked more recently
  assert.deepEqual(listIds(), [
    { id: "p-b", used: true },
    { id: "p-c", used: true },
    { id: "p-a", used: undefined },
  ]);

  // Cap at 50 entries
  let hist: { id: string; count: number; last: number }[] = [];
  for (let i = 0; i < 60; i++) hist = recordPresetUsage(hist, `p-${i}`, 1, i);
  assert.equal(hist.length, 50);
  assert.equal(hist[0]!.id, "p-59");
});

function makeAllowlistRig() {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "s1" });
  Effect.runSync(data.open(["s1"]));
  const store = new Store(host, runner);
  const choose = new Choose({ store, data, now: () => 1_000, agent: () => null });
  store.watch({ topic: "stations", scope: "ws1" }, () => {});
  const setStations = (rows: J[]) => {
    store.set({ topic: "stations", scope: "ws1" }, { ok: rows });
  };
  const setOverview = (id: string, profiles: J[]) => {
    const ov = { topic: "overview" as const, station: `ws1/${id}` };
    store.watch(ov, () => {});
    store.set(ov, { ok: { profiles } });
    const part = { topic: "stationPart" as const, scope: "ws1", station: `ws1/${id}`, part: "profiles" };
    store.watch(part, () => {});
    store.set(part, { ok: profiles });
  };
  const view = (): J => {
    const v = choose.compute({ topic: "newChat", scope: "ws1" });
    assert.ok(v !== undefined && "ok" in v);
    return v.ok;
  };
  return { choose, data, store, setStations, setOverview, view };
}

test("a Gemini subscription tier reaches the account picker and the current account", () => {
  const { choose, setStations, setOverview, view } = makeAllowlistRig();
  const station = "ws1/st1";
  const model = "gemini-3.1-pro-preview";
  const account = {
    id: "google", name: "google@example.test", runtime: "agy", runtimes: ["agy"], models: [model],
    access: { kind: "subscription" }, check: { state: "ok", plan: "Pro", checkedAt: 10 },
    quota: { state: "ok", plan: "Ultra 5x", checkedAt: 20, windows: [] },
  };
  const profiles = [account, { ...account, id: "unknown", name: "old@example.test", check: { state: "ok" }, quota: null }];
  setStations([{ id: "st1", station, name: "Willow", online: true }]);
  setOverview("st1", profiles);
  choose.pickNew("ws1", { station: "st1", model, runtime: "agy", profile: "google" });
  const closed = conform("NewChatPick", view().pick);
  assert.ok("ok" in closed, JSON.stringify(closed));
  assert.equal((closed.ok as J).account.text, "google@example.test · Ultra 5x");

  const panel = choose.compute({ topic: "pick", station, of: "new" });
  assert.ok(panel !== undefined && "ok" in panel);
  const shaped = conform("PickView", panel.ok);
  assert.ok("ok" in shaped, JSON.stringify(shaped));
  const offered = (shaped.ok as J).accounts;
  assert.equal((shaped.ok as J).who, "google · Ultra 5x");
  assert.equal(offered.find((p: J) => p.id === "google")?.planText, "Ultra 5x");
  assert.equal(offered.find((p: J) => p.id === "unknown")?.planText, undefined);

  const current = runnableOn({ profiles }, { profile: "google", model, runtime: "agy" }, 20).find((p) => p.current);
  const running = conform("RunnableProfile", current);
  assert.ok("ok" in running, JSON.stringify(running));
  assert.equal((running.ok as J).planText, "Ultra 5x");
});

test("auto station allowlist: only acceptAutoChats stations enter the load-balancing pool", () => {
  const { choose, setStations, view } = makeAllowlistRig();
  setStations([
    { id: "office", station: "ws1/office", name: "Office", online: true, acceptAutoChats: false, overview: { counts: { running: 0 } } },
    { id: "rig1", station: "ws1/rig1", name: "Rig", online: true, mode: "tasks", acceptAutoChats: true, overview: { counts: { running: 0 } } },
    { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, overview: { counts: { running: 3 } } },
    { id: "mm2", station: "ws1/mm2", name: "MM2", online: true, acceptAutoChats: true, overview: { counts: { running: 1 } } },
  ]);
  choose.pickNew("ws1", { autoStation: true });
  const v = view();
  assert.equal(v.autoStation, true);
  assert.equal(v.autoPoolCount, 2);
  // Even though office (running=0) and rig1 (tasks-only, running=0) are idler, only mm2 from the allowlist is picked.
  assert.equal(v.station.id, "mm2");
});

test("auto station allowlist: a station with fewer agents but its CPU full is passed over; when all are full the least busy is still picked", () => {
  const { setStations, view } = makeAllowlistRig();
  const cpu = (percent: number) => ({ identity: "", os: "", egressText: "", meters: [{ label: "CPU", short: "CPU", percent }, { label: "内存", short: "内存", percent: 10 }] });
  setStations([
    { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, host: cpu(96), overview: { counts: { running: 0 } } },
    { id: "mm2", station: "ws1/mm2", name: "MM2", online: true, acceptAutoChats: true, host: cpu(10), overview: { counts: { running: 2 } } },
  ]);
  assert.equal(view().station.id, "mm2");
  // mm1 at 5% weighs 0, mm2 (shown) two agents at 10% weighs 2: two steps, mm1.
  setStations([
    { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, host: cpu(5), overview: { counts: { running: 0 } } },
    { id: "mm2", station: "ws1/mm2", name: "MM2", online: true, acceptAutoChats: true, host: cpu(10), overview: { counts: { running: 2 } } },
  ]);
  assert.equal(view().station.id, "mm1");
  // Same agents, one 80% busy and one idle: the idle one.
  setStations([
    { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, host: cpu(80), overview: { counts: { running: 1 } } },
    { id: "mm2", station: "ws1/mm2", name: "MM2", online: true, acceptAutoChats: true, host: cpu(5), overview: { counts: { running: 1 } } },
  ]);
  assert.equal(view().station.id, "mm2");
  // Both full: not refused, the lighter one.
  setStations([
    { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, host: cpu(100), overview: { counts: { running: 3 } } },
    { id: "mm2", station: "ws1/mm2", name: "MM2", online: true, acceptAutoChats: true, host: cpu(95), overview: { counts: { running: 1 } } },
  ]);
  assert.equal(view().station.id, "mm2");
});

test("auto station allowlist: a CPU sample crossing a quarter does not swap the station shown; a whole step less busy does, and a used one rotates", () => {
  const { choose, setStations, view } = makeAllowlistRig();
  const cpu = (percent: number) => ({ identity: "", os: "", egressText: "", meters: [{ label: "CPU", short: "CPU", percent }] });
  const rows = (a: number, b: number) => [
    { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, host: cpu(a), overview: { counts: { running: 1 } } },
    { id: "mm2", station: "ws1/mm2", name: "MM2", online: true, acceptAutoChats: true, host: cpu(b), overview: { counts: { running: 1 } } },
  ];
  setStations(rows(10, 14));
  assert.equal(view().station.id, "mm1");
  // mm1 crosses 12.5% (weight 2), mm2 drops under it (weight 1): one step, mm1 stays.
  setStations(rows(14, 10));
  assert.equal(view().station.id, "mm1");
  setStations(rows(10, 14));
  assert.equal(view().station.id, "mm1");
  // mm1 at 40% (weight 3) against mm2 at 10% (weight 1): two steps, mm2.
  setStations(rows(40, 10));
  assert.equal(view().station.id, "mm2");
  // Equal again: mm2, shown, stays; once a chat is made there, the next goes to mm1.
  setStations(rows(10, 10));
  const v = view();
  assert.equal(v.station.id, "mm2");
  choose.used("ws1/mm2", choose.create("ws1/mm2"), v.next);
  assert.equal(view().station.id, "mm1");
});

test("auto station allowlist: new user with no last history picks least busy allowlisted station, never non-allowlisted online[0]", () => {
  const { setStations, view } = makeAllowlistRig();
  setStations([
    { id: "office", station: "ws1/office", name: "Office", online: true, acceptAutoChats: false, overview: { counts: { running: 0 } } },
    { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, overview: { counts: { running: 2 } } },
    { id: "mm2", station: "ws1/mm2", name: "MM2", online: true, acceptAutoChats: true, overview: { counts: { running: 1 } } },
  ]);
  const v = view();
  assert.equal(v.autoStation, true);
  assert.equal(v.autoPoolCount, 2);
  assert.equal(v.station.id, "mm2");
});

test("auto station allowlist: consecutive new chats rotate and spread across allowlisted stations without swapping mid-create", () => {
  const { choose, setStations, setOverview, view } = makeAllowlistRig();
  const profile = [{ id: "p1", runtimes: ["claude"], enabled: true, models: ["claude-opus-5-5"] }];
  setOverview("mm1", profile);
  setOverview("mm2", profile);
  setOverview("office", profile);
  setStations([
    { id: "office", station: "ws1/office", name: "Office", online: true, acceptAutoChats: false, overview: { counts: { running: 0 } } },
    { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, overview: { counts: { running: 1 } } },
    { id: "mm2", station: "ws1/mm2", name: "MM2", online: true, acceptAutoChats: true, overview: { counts: { running: 1 } } },
  ]);
  choose.pickNew("ws1", { autoStation: true });
  // First chat: tied at running=1 -> picks mm1.
  const firstView = view();
  assert.equal(firstView.autoStation, true);
  assert.equal(firstView.station.id, "mm1");
  // Non-allowlisted station is hard-refused in auto mode.
  assert.throws(() => choose.assertCreateStation("ws1/office"));
  choose.assertCreateStation("ws1/mm1");
  const ask1 = choose.create("ws1/mm1");
  choose.used("ws1/mm1", ask1, firstView.next);

  // Even before counts.running changes (still tied at 1 vs 1), the tie-breaker rotates the next view to mm2!
  const secondView = view();
  assert.equal(secondView.autoStation, true);
  assert.equal(secondView.station.id, "mm2");

  // And when mm2 gets busier (running=3 vs mm1 running=1), the view picks mm1 again, never office.
  setStations([
    { id: "office", station: "ws1/office", name: "Office", online: true, acceptAutoChats: false, overview: { counts: { running: 0 } } },
    { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, overview: { counts: { running: 1 } } },
    { id: "mm2", station: "ws1/mm2", name: "MM2", online: true, acceptAutoChats: true, overview: { counts: { running: 3 } } },
  ]);
  const thirdView = view();
  assert.equal(thirdView.autoStation, true);
  assert.equal(thirdView.station.id, "mm1");
});

test("auto station allowlist: picking a model-bound preset while in auto mode stays in allowlist and never pins non-allowlisted stations", () => {
  const { choose, data, setStations, setOverview, view } = makeAllowlistRig();
  setOverview("office", [{ id: "p-off", runtimes: ["codex"], enabled: true, models: ["gpt-6.2-sol"] }]);
  setOverview("mm1", [{ id: "p-m1", runtimes: ["claude"], enabled: true, models: ["claude-opus-5-5"] }]);
  setOverview("mm2", [{ id: "p-m2", runtimes: ["codex"], enabled: true, models: ["gpt-6.2-sol"] }]);
  setStations([
    { id: "office", station: "ws1/office", name: "Office", online: true, acceptAutoChats: false, overview: { counts: { running: 0 } } },
    { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, overview: { counts: { running: 0 } } },
    { id: "mm2", station: "ws1/mm2", name: "MM2", online: true, acceptAutoChats: true, overview: { counts: { running: 2 } } },
  ]);
  data.put("presetRecords", "ws1", {
    before: [],
    records: {
      "p-codex": { id: "p-codex", name: "Codex Preset", dirs: [], instructions: "", model: { runtime: "codex", model: "gpt-6.2-sol" }, owner: "u1", createdBy: "u1@x", createdAt: 100, updatedAt: 100, rev: 1, home: "mm2" },
    },
  }, false);
  choose.pickNew("ws1", { autoStation: true });
  choose.pickNew("ws1", { preset: "p-codex", presetStation: "ws1/mm2" });
  const v = view();
  assert.equal(v.autoStation, true);
  // office runs gpt-6.2-sol with running=0, but is NOT allowlisted; mm1 is allowlisted but lacks gpt-6.2-sol -> picks mm2.
  assert.equal(v.station.id, "mm2");
});

test("auto station allowlist: preset autoStation strictly uses allowlisted stations only", () => {
  const { choose, data, setStations, view } = makeAllowlistRig();
  setStations([
    { id: "office", station: "ws1/office", name: "Office", online: true, acceptAutoChats: false, overview: { counts: { running: 0 } } },
    { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, overview: { counts: { running: 4 } } },
  ]);
  data.put("presetRecords", "ws1", {
    before: [],
    records: {
      "p-auto": { id: "p-auto", name: "Auto Preset", dirs: [], instructions: "", autoStation: true, owner: "u1", createdBy: "u1@x", createdAt: 100, updatedAt: 100, rev: 1, home: "mm1" },
    },
  }, false);
  // User previously pinned office manually; picking an autoStation preset switches strictly to allowlist.
  choose.pickNew("ws1", { station: "office" });
  assert.equal(view().station.id, "office");
  choose.pickNew("ws1", { preset: "p-auto", presetStation: "ws1/mm1" });
  const v = view();
  assert.equal(v.autoStation, true);
  assert.equal(v.station.id, "mm1");
});

test("auto station allowlist: empty or all-offline allowlist never silently falls back to non-allowlisted stations", () => {
  const { choose, setStations, view } = makeAllowlistRig();
  setStations([
    { id: "office", station: "ws1/office", name: "Office", online: true, acceptAutoChats: false, overview: { counts: { running: 0 } } },
    { id: "mm1", station: "ws1/mm1", name: "MM1", online: false, acceptAutoChats: true, overview: { counts: { running: 0 } } },
  ]);
  choose.pickNew("ws1", { autoStation: true });
  const v = view();
  assert.equal(v.autoStation, true);
  assert.equal(v.autoPoolCount, 0);
  assert.equal(v.station, undefined);
  assert.equal(v.blocked, "auto_empty");
  assert.equal(typeof v.problem, "string");
  assert.throws(() => choose.assertCreateStation("ws1/office"));
});

test("spentUntil treats 100% subscription windows with usable overage credits as available", async () => {
  const { spentUntil } = await import("../src/views/models.ts");
  const fullWindow = [{ label: "每周", usedPercent: 100, resetsAt: 1_800_000_000_000 }];
  assert.equal(
    spentUntil({ state: "ok", windows: fullWindow, credits: { hasCredits: true, unlimited: false, balance: "60822.8163200000" } }),
    null,
  );
  assert.equal(
    spentUntil({ state: "ok", windows: fullWindow, credits: { hasCredits: true, unlimited: true, balance: null } }),
    null,
  );
  // (a Copilot account's additional budget: its included-request counter alone would not count)
  assert.equal(
    spentUntil({ state: "ok", windows: fullWindow, credits: { hasCredits: true, unlimited: false, balance: "0 / 300", overage: true } }),
    null,
  );
  assert.equal(
    spentUntil({ state: "ok", windows: fullWindow, credits: { hasCredits: false, unlimited: false, balance: "0 / 300" } }),
    1_800_000_000_000,
  );
  assert.equal(
    spentUntil({ state: "ok", windows: fullWindow, credits: { hasCredits: false, unlimited: false, balance: "60822.82" } }),
    1_800_000_000_000,
  );
  assert.equal(
    spentUntil({ state: "ok", windows: fullWindow, credits: { hasCredits: true, unlimited: false, balance: "0" } }),
    1_800_000_000_000,
  );
  // Copilot's `remaining / entitlement` counter is the included window itself, not overage credits.
  assert.equal(
    spentUntil({ state: "ok", windows: fullWindow, credits: { hasCredits: true, unlimited: false, balance: "5 / 300" } }),
    1_800_000_000_000,
  );
});

test("usualTextSpan orders proportional Latin and mixed strings by real 11pt glyph widths", () => {
  assert.ok(usualTextSpan("Medium") > usualTextSpan("Minimal"));
  assert.ok(usualTextSpan("TUI · Fast") > usualTextSpan("Ultrafast"));
  assert.ok(usualTextSpan("200K") > usualTextSpan("1.1M"));
  assert.ok(usualTextSpan("CC / Codex · High · TUI · Fast") > usualTextSpan("Codex / CC · High · Ultrafast"));
});

test("usualMost bounds every reachable non-current usualText across save-driven runtime, effort, TUI, speed, and context toggles", () => {
  const prevLang = currentLang();
  try {
    for (const lang of ["zh", "en"] as const) {
      setLang(lang);
      const { choose, store, setStations } = makeAllowlistRig();
      const station = "ws1/st1";
      const profiles = [
        {
          id: "agy-1", name: "a@example.test", runtime: "agy", runtimes: ["agy"],
          models: ["claude-opus-4-6", "claude-sonnet-4-6", "gemini-3.1-pro-preview", "multi-3-model"],
          efforts: ["low", "high"],
          access: { kind: "subscription" }, check: { state: "ok" },
        },
        {
          id: "claude-1", name: "c@example.test", runtime: "claude", runtimes: ["claude"],
          models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5", "multi-3-model"],
          efforts: ["low", "medium", "high", "max"],
          fast: false,
          access: { kind: "subscription" }, check: { state: "ok" },
        },
        {
          id: "codex-1", name: "x@example.test", runtime: "codex", runtimes: ["codex"],
          models: ["gpt-5.4", "multi-3-model"],
          efforts: ["low", "medium", "high", "xhigh"],
          fast: false,
          access: { kind: "subscription" }, check: { state: "ok" },
        },
      ];
      setStations([{ id: "st1", station, name: "Willow", online: true }]);
      const ov = { topic: "overview" as const, station };
      store.watch(ov, () => {});
      store.set(ov, {
        ok: {
          profiles,
          claudeTui: true,
          contextCaps: {
            runtimes: ["claude", "codex"],
            least: 200_000,
            windows: {
              "claude-opus-4-6": 1_000_000,
              "claude-sonnet-4-6": 1_000_000,
              "claude-haiku-4-5": 1_000_000,
              "multi-3-model": 1_000_000,
            },
          },
        },
      });
      const part = { topic: "stationPart" as const, scope: "ws1", station, part: "profiles" };
      store.watch(part, () => {});
      store.set(part, { ok: profiles });

      // History on both a non-current option (haiku) and the drafted option (opus) verifies history options stay tight.
      choose.used(station, { model: "claude-haiku-4-5", runtime: "claude", effort: "low", fast: false, tui: false, context: null });
      choose.used(station, { model: "claude-opus-4-6", runtime: "claude", effort: "low", fast: false, tui: false, context: null });
      // Draft starts on agy (no context, no TUI, no Fast) for multi-runtime ["agy", "claude"].
      choose.pickNew("ws1", { station: "st1", model: "claude-opus-4-6", runtime: "agy" });

      const readPanel = (): J => {
        const res = choose.compute({ topic: "pick", station, of: "new" });
        assert.ok(res !== undefined && "ok" in res);
        const shaped = conform("PickView", res.ok);
        assert.ok("ok" in shaped, JSON.stringify(shaped));
        return shaped.ok;
      };

      const initial = readPanel();
      const initialMost = new Map<string, string | null>(
        initial.options.map((opt: J) => [opt.model, opt.usualMost ?? null]),
      );

      // Starting on agy must already reserve Claude's target-runtime context (its widest step), TUI, Fast, and effort on unrun options.
      const sonnetMost = initialMost.get("claude-sonnet-4-6") ?? "";
      assert.ok(sonnetMost.includes("TUI"), `${lang}: expected TUI in ${sonnetMost}`);
      assert.ok(sonnetMost.includes("Fast"), `${lang}: expected Fast in ${sonnetMost}`);
      assert.ok(["300K", "400K", "500K"].some((k) => sonnetMost.includes(k)), `${lang}: expected a context step in ${sonnetMost}`);
      assert.ok(sonnetMost.includes("CC / AGY"), `${lang}: expected CC / AGY in ${sonnetMost}`);

      // History-backed options (both non-current and current) stay tight: fold TUI on new chat, not Fast or 500K.
      for (const mId of ["claude-haiku-4-5", "claude-opus-4-6"]) {
        const hm = initialMost.get(mId) ?? "";
        assert.ok(hm.includes("TUI"), `${lang}: expected TUI in ${mId} usualMost=${hm}`);
        assert.ok(!hm.includes("Fast"), `${lang}: history option ${mId} should stay tight: ${hm}`);
        assert.ok(!hm.includes("500K"), `${lang}: history option ${mId} should stay tight: ${hm}`);
      }

      // Drive the exact single-field `pick.save` path the UI uses (which populates `#hand` for unrun rows).
      const sawSonnet = new Set<string>();
      const patches: J[] = [
        { runtime: "claude" },
        { effort: "low" },
        { effort: "medium" },
        { effort: "high" },
        { effort: "max" },
        { tui: true },
        { fast: true },
        { context: 200_000 },
        { context: 500_000 },
        { tui: false },
        { fast: false },
        { context: null },
        { effort: null },
        { runtime: "agy" },
        { effort: "high" },
        { effort: null },
      ];
      for (const patch of patches) {
        choose.save(station, "new", patch);
        const now = readPanel();
        for (const opt of now.options) {
          if (opt.model === now.option) continue;
          if (opt.model === "claude-sonnet-4-6" && typeof opt.usualText === "string") sawSonnet.add(opt.usualText);
          const bound = initialMost.get(opt.model);
          assert.ok(
            usualTextSpan(opt.usualText ?? "") <= usualTextSpan(bound ?? ""),
            `${lang} patch=${JSON.stringify(patch)} model=${opt.model}: usualText="${opt.usualText}" wider than initial usualMost="${bound}"`,
          );
          assert.ok(
            usualTextSpan(opt.usualText ?? "") <= usualTextSpan(opt.usualMost ?? ""),
            `${lang} patch=${JSON.stringify(patch)} model=${opt.model}: usualText="${opt.usualText}" wider than current usualMost="${opt.usualMost}"`,
          );
        }
      }
      // Verify `#hand` actually mutated the unrun row all the way to CC / AGY + TUI + Fast + 500K.
      assert.ok(
        [...sawSonnet].some((s) => s.includes("CC / AGY") && s.includes("TUI") && s.includes("Fast") && s.includes("500K")),
        `${lang}: expected unrun sonnet usualText to reach full toggled text, saw ${JSON.stringify([...sawSonnet])}`,
      );
    }
  } finally {
    setLang(prevLang);
  }
});

test("usualMost covers newTui with zero Claude history, Ultrafast fallback, and account narrowing", () => {
  const prevLang = currentLang();
  try {
    for (const lang of ["zh", "en"] as const) {
      setLang(lang);
      const { choose, store, setStations } = makeAllowlistRig();
      const station = "ws1/st1";
      // Two Codex accounts: Pro offers Ultrafast + xhigh, Plus lacks Ultrafast and caps at high.
      const profiles = [
        {
          id: "codex-pro", name: "pro@example.test", runtime: "codex", runtimes: ["codex"],
          models: ["gpt-5.4", "gpt-5.4-mini", "gpt-5.4-hist"],
          efforts: ["low", "medium", "high", "xhigh"],
          fast: true,
          access: { kind: "subscription" },
          check: { state: "ok", plan: "Pro", codexUltrafastModels: ["gpt-5.4", "gpt-5.4-hist"], modelEfforts: { "gpt-5.4": ["low", "medium", "high", "xhigh"], "gpt-5.4-mini": ["low", "medium", "high", "xhigh"] } },
          quota: { state: "ok", plan: "Pro", windows: [] },
        },
        {
          id: "codex-plus", name: "plus@example.test", runtime: "codex", runtimes: ["codex"],
          models: ["gpt-5.4", "gpt-5.4-mini", "gpt-5.4-hist"],
          efforts: ["low", "medium", "high"],
          fast: true,
          access: { kind: "subscription" },
          check: { state: "ok", plan: "Plus", codexUltrafastModels: [], modelEfforts: { "gpt-5.4": ["low", "medium", "high"], "gpt-5.4-mini": ["low", "medium", "high"] } },
          quota: { state: "ok", plan: "Plus", windows: [] },
        },
        {
          id: "claude-1", name: "c@example.test", runtime: "claude", runtimes: ["claude"],
          models: ["claude-sonnet-4-6"],
          efforts: ["low", "medium", "high", "max"],
          fast: false,
          access: { kind: "subscription" }, check: { state: "ok" },
        },
      ];
      setStations([{ id: "st1", station, name: "Willow", online: true }]);
      const ov = { topic: "overview" as const, station };
      store.watch(ov, () => {});
      store.set(ov, { ok: { profiles, claudeTui: true, modelSpeeds: true } });
      const part = { topic: "stationPart" as const, scope: "ws1", station, part: "profiles" };
      store.watch(part, () => {});
      store.set(part, { ok: profiles });

      // History-backed Codex option ran with Ultrafast; zero Claude history; device default TUI enabled.
      choose.used(station, { model: "gpt-5.4-hist", runtime: "codex", effort: "high", fast: true, speed: "ultrafast", context: null });
      choose.setDefaultTui(true);
      choose.pickNew("ws1", { station: "st1", model: "gpt-5.4", runtime: "codex" });

      const readPanel = (): J => {
        const res = choose.compute({ topic: "pick", station, of: "new" });
        assert.ok(res !== undefined && "ok" in res);
        return res.ok;
      };

      const initial = readPanel();
      assert.equal(initial.ultrafastAvailable, true);
      const initialMost = new Map<string, string | null>(
        initial.options.map((opt: J) => [opt.model, opt.usualMost ?? null]),
      );
      const sonnetMost = initialMost.get("claude-sonnet-4-6") ?? "";
      assert.ok(sonnetMost.includes("TUI"), `${lang}: expected newTui reserved in ${sonnetMost}`);

      let sawFallbackOnMini = false;
      let sawFallbackOnHist = false;
      let sawTuiOnSonnet = false;
      for (const patch of [
        { effort: "high" },
        { speed: "ultrafast" },
        { profile: "codex-pro" },
        { effort: "xhigh" },
        { speed: "standard" },
        { profile: "codex-plus" },
        { profile: null },
        { speed: "fast" },
      ]) {
        choose.save(station, "new", patch);
        const now = readPanel();
        for (const opt of now.options) {
          if (opt.model === now.option) continue;
          const ut = opt.usualText ?? "";
          if (opt.model === "gpt-5.4-mini" && (ut.includes("Ultrafast 不可用") || ut.includes("Ultrafast unavailable"))) sawFallbackOnMini = true;
          if (opt.model === "gpt-5.4-hist" && (ut.includes("Ultrafast 不可用") || ut.includes("Ultrafast unavailable"))) sawFallbackOnHist = true;
          if (opt.model === "claude-sonnet-4-6" && ut.includes("TUI")) sawTuiOnSonnet = true;
          const bound = initialMost.get(opt.model);
          assert.ok(
            usualTextSpan(ut) <= usualTextSpan(bound ?? ""),
            `${lang} patch=${JSON.stringify(patch)} model=${opt.model}: usualText="${ut}" wider than initial usualMost="${bound}"`,
          );
        }
      }
      assert.ok(sawFallbackOnMini, `${lang}: expected unrun gpt-5.4-mini to show Ultrafast fallback via #hand`);
      assert.ok(sawFallbackOnHist, `${lang}: expected history gpt-5.4-hist to show Ultrafast fallback when narrowed to Plus`);
      assert.ok(sawTuiOnSonnet, `${lang}: expected unrun claude-sonnet-4-6 to show newTui via #hand`);
    }
  } finally {
    setLang(prevLang);
  }
});

test("usualMost sweeps leadOption capabilities when drafted on a Devin Fusion sidekick", () => {
  const { choose, store, setStations } = makeAllowlistRig();
  const station = "ws1/st1";
  const profiles = [
    {
      id: "devin-1", name: "d@example.test", runtime: "devin", runtimes: ["devin"],
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      efforts: ["low", "high"],
      access: { kind: "subscription" }, check: { state: "ok" },
    },
    {
      id: "claude-1", name: "c@example.test", runtime: "claude", runtimes: ["claude"],
      models: ["claude-opus-4-6", "claude-sonnet-4-6"],
      efforts: ["low", "medium", "high", "max"],
      fast: false,
      access: { kind: "subscription" }, check: { state: "ok" },
    },
  ];
  setStations([{ id: "st1", station, name: "Willow", online: true }]);
  const ov = { topic: "overview" as const, station };
  store.watch(ov, () => {});
  store.set(ov, {
    ok: {
      profiles,
      claudeTui: true,
      contextCaps: {
        runtimes: ["claude"],
        least: 200_000,
        windows: { "claude-opus-4-6": 1_000_000, "claude-sonnet-4-6": 1_000_000 },
      },
    },
  });
  const part = { topic: "stationPart" as const, scope: "ws1", station, part: "profiles" };
  store.watch(part, () => {});
  store.set(part, { ok: profiles });

  // Draft starts on a Devin Fusion sidekick; switching runtime to claude exposes Claude's max/TUI/Fast/500K.
  choose.pickNew("ws1", { station: "st1", model: "fusion-claude-opus-4-6-sidekick-gpt-5-4", runtime: "devin" });
  const readPanel = (): J => {
    const res = choose.compute({ topic: "pick", station, of: "new" });
    assert.ok(res !== undefined && "ok" in res);
    return res.ok;
  };
  const initial = readPanel();
  const initialMost = new Map<string, string | null>(
    initial.options.map((opt: J) => [opt.model, opt.usualMost ?? null]),
  );
  const sonnetMost = initialMost.get("claude-sonnet-4-6") ?? "";
  assert.ok(sonnetMost.includes("TUI") && sonnetMost.includes("Fast") && ["300K", "400K", "500K"].some((k) => sonnetMost.includes(k)), `fusion draft should reserve leadOption claude toggles: ${sonnetMost}`);

  let reachedFull = false;
  for (const patch of [{ runtime: "claude" }, { effort: "max" }, { tui: true }, { fast: true }, { context: 500_000 }]) {
    choose.save(station, "new", patch);
    const now = readPanel();
    for (const opt of now.options) {
      if (opt.model === now.option) continue;
      const ut = opt.usualText ?? "";
      if (opt.model === "claude-sonnet-4-6" && ut.includes("TUI") && ut.includes("Fast") && ut.includes("500K")) reachedFull = true;
      const bound = initialMost.get(opt.model);
      assert.ok(
        usualTextSpan(ut) <= usualTextSpan(bound ?? ""),
        `fusion patch=${JSON.stringify(patch)} model=${opt.model}: usualText="${ut}" wider than initial usualMost="${bound}"`,
      );
    }
  }
  assert.ok(reachedFull, "expected unrun sonnet to reach full claude toggled usualText after leaving fusion");
});

test("auto station allowlist: skips allowlisted stations where the resolved runtime is not installed", () => {
  const { choose, data, store, setStations, view } = makeAllowlistRig();
  const claudeProfile = {
    id: "c1", name: "alice@example.com", runtime: "claude", runtimes: ["claude"], models: ["claude-opus-5-5"],
    access: { kind: "subscription" }, check: { state: "ok" }, quota: null,
  };
  const setFullOverview = (id: string, updates: J[]) => {
    const ov = { topic: "overview" as const, station: `ws1/${id}` };
    store.watch(ov, () => {});
    store.set(ov, { ok: { profiles: [claudeProfile], updates } });
    const part = { topic: "stationPart" as const, scope: "ws1", station: `ws1/${id}`, part: "profiles" };
    store.watch(part, () => {});
    store.set(part, { ok: [claudeProfile] });
  };
  setStations([
    { id: "prover", station: "ws1/prover", name: "Prover", online: true, acceptAutoChats: true, overview: { counts: { running: 0 } } },
    { id: "worker", station: "ws1/worker", name: "Worker", online: true, acceptAutoChats: true, overview: { counts: { running: 2 } } },
  ]);
  setFullOverview("prover", [{ id: "claude", installed: false }, { id: "agy", installed: true }]);
  setFullOverview("worker", [{ id: "claude", installed: true }, { id: "agy", installed: true }]);

  // Plain auto mode: prover is idler (running=0), but claude is not installed there -> picks worker.
  choose.pickNew("ws1", { autoStation: true });
  assert.equal(view().station.id, "worker");

  // Preset bound to claude model: #runsBound excludes prover -> picks worker.
  data.put("local", "ws:ws1:presets", {
    records: {
      "p-claude": { id: "p-claude", name: "Claude Preset", dirs: [], instructions: "", model: { runtime: "claude", model: "claude-opus-5-5" }, owner: "u1", createdBy: "alice@example.com", createdAt: 100, updatedAt: 100, rev: 1, home: "worker" },
    },
  }, false);
  choose.pickNew("ws1", { preset: "p-claude", presetStation: "ws1/worker" });
  assert.equal(view().station.id, "worker");

  // When no allowlisted station has claude installed, plain auto mode falls back cleanly to the least busy station.
  choose.pickNew("ws1", { preset: "" });
  setFullOverview("worker", [{ id: "claude", installed: false }]);
  assert.equal(view().station.id, "prover");
});

test("the runtime can be set whichever model is picked, and its models are then the ones listed", () => {
  const { choose, setStations, setOverview, view } = makeAllowlistRig();
  const station = "ws1/st1";
  const account = (id: string, runtime: string, models: string[]) => ({ id, name: `${id}@example.test`, runtime, runtimes: [runtime], models, efforts: ["low", "high"], access: { kind: "subscription" }, check: { state: "ok" } });
  setStations([{ id: "st1", station, name: "Willow", online: true }]);
  setOverview("st1", [
    account("claude-1", "claude", ["claude-opus-5-5", "claude-sonnet-4-6", "claude-haiku-4-5"]),
    account("codex-1", "codex", ["gpt-5.4"]),
    account("kiro-1", "kiro", ["claude-sonnet-4-6", "claude-opus-5-5", "kiro-auto"]),
  ]);
  const panel = (): J => {
    const res = choose.compute({ topic: "pick", station, of: "new" });
    assert.ok(res !== undefined && "ok" in res);
    const shaped = conform("PickView", res.ok);
    assert.ok("ok" in shaped, JSON.stringify(shaped));
    return shaped.ok;
  };
  const listed = () => panel().options.map((o: J) => o.model).sort();
  const row = (id: string): J => panel().options.find((o: J) => o.model === id);
  // (what pressing a model's row asks: the model as it would run, `usual`)
  const press = (id: string) => choose.save(station, "new", { model: id, ...row(id).usual });
  const picked = () => [view().pick.value.model, view().pick.value.runtime];

  // Sonnet last ran on Claude Code here; a model of one runtime is the one picked.
  choose.used(station, { model: "claude-sonnet-4-6", runtime: "claude", effort: "high" });
  choose.pickNew("ws1", { station: "st1", model: "gpt-5.4", runtime: "codex" });
  choose.set(station, "new", { open: true });
  assert.deepEqual(panel().runtimes, ["claude", "codex", "kiro"], "every runtime of the station, though the model picked runs on one");
  assert.equal(listed().length, 5);
  assert.equal(row("claude-sonnet-4-6").usual.runtime, "claude");

  // A runtime the model picked does not run on: its first model, and its models alone listed.
  choose.save(station, "new", { runtime: "kiro" });
  assert.deepEqual([panel().draft.model, panel().draft.runtime], ["claude-opus-5-5", "kiro"]);
  assert.deepEqual(picked(), ["claude-opus-5-5", "kiro"]);
  assert.deepEqual(listed(), ["claude-opus-5-5", "claude-sonnet-4-6", "kiro-auto"]);
  assert.deepEqual(panel().runtimes, ["claude", "codex", "kiro"]);

  // A model pressed keeps the runtime set by hand, though it last ran on another.
  assert.equal(row("claude-sonnet-4-6").usual.runtime, "kiro");
  press("claude-sonnet-4-6");
  assert.deepEqual(picked(), ["claude-sonnet-4-6", "kiro"]);

  // A runtime the model picked runs on too: the model kept.
  choose.save(station, "new", { runtime: "claude" });
  assert.deepEqual(picked(), ["claude-sonnet-4-6", "claude"]);
  assert.deepEqual(listed(), ["claude-haiku-4-5", "claude-opus-5-5", "claude-sonnet-4-6"]);

  // Opened again, every model; a runtime set then goes to the model a new chat last started on with it.
  choose.used(station, { model: "kiro-auto", runtime: "kiro", effort: null });
  choose.set(station, "new", { open: true });
  assert.equal(listed().length, 5);
  press("claude-haiku-4-5");
  choose.set(station, "new", { open: true });
  choose.save(station, "new", { runtime: "kiro" });
  assert.deepEqual(picked(), ["kiro-auto", "kiro"]);
});

test("a station of one runtime offers no runtime to set", () => {
  const { choose, setStations, setOverview } = makeAllowlistRig();
  const station = "ws1/st1";
  setStations([{ id: "st1", station, name: "Willow", online: true }]);
  setOverview("st1", [{ id: "claude-1", name: "c@example.test", runtime: "claude", runtimes: ["claude"], models: ["claude-opus-5-5", "claude-haiku-4-5"], access: { kind: "subscription" }, check: { state: "ok" } }]);
  choose.pickNew("ws1", { station: "st1", model: "claude-opus-5-5", runtime: "claude" });
  const res = choose.compute({ topic: "pick", station, of: "new" });
  assert.ok(res !== undefined && "ok" in res);
  assert.deepEqual([(res.ok as J).runtimes, (res.ok as J).runtimeFixed], [[], false]);
});

test("in an existing session, pressing a runtime narrows the list and holds the draft until a model row is pressed (and respects sessionRuntimeChange)", () => {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "s1" });
  Effect.runSync(data.open(["s1"]));
  const store = new Store(host, runner);
  const station = "ws1/st1";
  const account = (id: string, runtime: string, models: string[]) => ({
    id, name: `${id}@example.test`, runtime, runtimes: [runtime], models, efforts: ["low", "high"], access: { kind: "subscription" }, check: { state: "ok" },
  });
  const profiles = [
    account("claude-1", "claude", ["claude-opus-5-5", "claude-sonnet-4-6"]),
    account("codex-1", "codex", ["gpt-5.4"]),
    account("kiro-1", "kiro", ["claude-opus-5-5", "claude-sonnet-4-6", "kiro-auto"]),
    account("kiro-2", "kiro", ["claude-opus-5-5", "claude-sonnet-4-6", "kiro-auto"]),
    account("kiro-3", "kiro", ["claude-opus-5-5", "claude-sonnet-4-6", "kiro-auto"]),
  ];
  let agent: J = {
    session: { key: "chat:c-1", runtime: "codex", model: "gpt-5.4", effort: null, profile: "codex-1", profilePinned: true },
    account: { id: "codex-1", name: "codex-1@example.test" },
    profiles: [profiles[1]],
    choices: models({ profiles: [profiles[1]] }, 1_000),
  };
  const choose = new Choose({ store, data, now: () => 1_000, agent: (_st, k) => (k === "chat:c-1" ? agent : null) });
  store.watch({ topic: "stations", scope: "ws1" }, () => {});
  store.set({ topic: "stations", scope: "ws1" }, { ok: [{ id: "st1", station, name: "Willow", online: true }] });
  const ovTopic = { topic: "overview" as const, station };
  store.watch(ovTopic, () => {});
  store.set(ovTopic, { ok: { profiles, sessionRuntimeChange: true, accountSubsets: true } });
  const partTopic = { topic: "stationPart" as const, scope: "ws1", station, part: "profiles" };
  store.watch(partTopic, () => {});
  store.set(partTopic, { ok: profiles });

  const sessionOf = "session:chat:c-1";
  const panel = (): J => {
    const res = choose.compute({ topic: "pick", station, of: sessionOf });
    assert.ok(res !== undefined && "ok" in res);
    const shaped = conform("PickView", res.ok);
    assert.ok("ok" in shaped, JSON.stringify(shaped));
    return shaped.ok;
  };
  const listed = () => panel().options.map((o: J) => o.model).sort();
  const row = (id: string): J => panel().options.find((o: J) => o.model === id);

  // 1. sessionRuntimeChange: true — pressing a runtime narrows the list and holds the draft, sending NO session.settings op.
  choose.set(station, sessionOf, { open: true });
  assert.deepEqual(panel().runtimes, ["claude", "codex", "kiro"]);
  assert.equal(panel().runtimeFixed, false);
  const rtPick = choose.save(station, sessionOf, { runtime: "kiro" });
  assert.ok("done" in rtPick && rtPick.done.saved === false, "pressing a runtime in an existing session must not send session.settings");
  assert.deepEqual([panel().value.model, panel().value.runtime], ["gpt-5.4", "codex"]);
  assert.deepEqual([panel().draft.model, panel().draft.runtime], ["claude-opus-5-5", "kiro"]);
  assert.equal(panel().changed, true);
  assert.deepEqual(listed(), ["claude-opus-5-5", "claude-sonnet-4-6", "kiro-auto"]);

  // Picking an account subset on the narrowed runtime also stays in the held draft until a model row is pressed.
  const subsetPick = choose.save(station, sessionOf, { profiles: ["kiro-1", "kiro-2"] });
  assert.ok("done" in subsetPick && subsetPick.done.saved === false, "account subset while switching session runtime must stay drafted until a model is pressed");
  assert.deepEqual(panel().draft.profiles, ["kiro-1", "kiro-2"]);

  // Pressing a model row commits session.settings with the chosen runtime and account subset.
  const committed = choose.save(station, sessionOf, { model: "claude-sonnet-4-6", ...row("claude-sonnet-4-6").usual });
  assert.ok("op" in committed, "pressing a model row commits session.settings");
  assert.equal(committed.op.path, "/sessions/chat%3Ac-1/settings");
  const body = committed.op.body as J;
  assert.deepEqual([body.model, body.runtime, body.profiles], ["claude-sonnet-4-6", "kiro", ["kiro-1", "kiro-2"]]);
  choose.settled(station, sessionOf);

  // Closing the panel without pressing a model drops the uncommitted runtime draft.
  agent = {
    session: { key: "chat:c-1", runtime: "claude", model: "claude-sonnet-4-6", effort: null, profile: "claude-1", profilePinned: true },
    account: { id: "claude-1", name: "claude-1@example.test" },
    profiles: [profiles[0]],
    choices: models({ profiles: [profiles[0]] }, 1_000),
  };
  choose.set(station, sessionOf, { open: true });
  const sameModelRt = choose.save(station, sessionOf, { runtime: "kiro" });
  assert.ok("done" in sameModelRt && sameModelRt.done.saved === false);
  assert.deepEqual([panel().value.runtime, panel().draft.runtime, panel().option], ["claude", "kiro", "claude-sonnet-4-6"]);
  choose.set(station, sessionOf, { open: false });
  assert.deepEqual([panel().draft.runtime, panel().changed], ["claude", false]);

  // 2. sessionRuntimeChange: false — no runtime chips offered, and a runtime press sends nothing.
  store.set(ovTopic, { ok: { profiles, sessionRuntimeChange: false, accountSubsets: true } });
  choose.set(station, sessionOf, { open: true });
  assert.deepEqual([panel().runtimes, panel().runtimeFixed], [[], true]);
  const blockedRt = choose.save(station, sessionOf, { runtime: "kiro" });
  assert.ok("done" in blockedRt && blockedRt.done.saved === false);
  assert.equal(panel().draft.runtime, "claude");
});

test("runtime move drops an incompatible draft or borrowed model (including Devin Fusion) and supports account subsets and legacy tiered history", () => {
  const { choose, data, store, setStations, view } = makeAllowlistRig();
  const station = "ws1/st1";
  const other = "ws1/st2";
  const account = (id: string, runtimes: string[], models: string[]) => ({
    id, name: `${id}@example.test`, runtime: runtimes[0], runtimes, models, efforts: ["low", "medium", "high"], access: { kind: "subscription" }, check: { state: "ok" },
  });
  const st1Profiles = [
    account("shared-1", ["claude", "kiro"], ["claude-opus-5-5", "claude-sonnet-4-6"]),
    account("shared-2", ["claude", "kiro"], ["claude-opus-5-5", "claude-sonnet-4-6"]),
    account("claude-only", ["claude"], ["claude-opus-5-5"]),
    account("kiro-only", ["kiro"], ["claude-opus-5-5", "claude-sonnet-4-6"]),
    account("codex-1", ["codex"], ["gpt-5.4"]),
    account("devin-1", ["devin"], ["claude-opus-5-5", "swe-2"]),
    account("agy-1", ["agy"], ["gemini-3.5-pro", "gemini-3.5-flash"]),
  ];
  const st2Profiles = [
    account("far-codex", ["codex"], ["gpt-6-far"]),
  ];
  setStations([
    { id: "st1", station, name: "Willow", online: true },
    { id: "st2", station: other, name: "Office", online: true },
  ]);
  const setFull = (st: string, profiles: J[]) => {
    const ov = { topic: "overview" as const, station: st };
    store.watch(ov, () => {});
    store.set(ov, { ok: { profiles, accountSubsets: true } });
    const part = { topic: "stationPart" as const, scope: "ws1", station: st, part: "profiles" };
    store.watch(part, () => {});
    store.set(part, { ok: profiles });
  };
  setFull(station, st1Profiles);
  setFull(other, st2Profiles);
  const panel = (): J => {
    const res = choose.compute({ topic: "pick", station, of: "new" });
    assert.ok(res !== undefined && "ok" in res);
    const shaped = conform("PickView", res.ok);
    assert.ok("ok" in shaped, JSON.stringify(shaped));
    return shaped.ok;
  };
  const listed = () => panel().options.map((o: J) => o.model).sort();

  // 1. Borrowed model drafted in panel, then runtime pressed: drops borrowable draft and switches cleanly without throwing borrow.first.
  choose.pickNew("ws1", { station: "st1", model: "claude-opus-5-5", runtime: "claude" });
  choose.set(station, "new", { open: true, otherStations: true });
  choose.set(station, "new", { model: "gpt-6-far" });
  assert.ok(panel().borrow !== null, "borrowed model drafted before runtime switch");
  choose.save(station, "new", { runtime: "kiro" });
  assert.equal(panel().borrow ?? null, null);
  assert.deepEqual([view().pick.value.model, view().pick.value.runtime], ["claude-opus-5-5", "kiro"]);
  assert.deepEqual(listed(), ["claude-opus-5-5", "claude-sonnet-4-6"]);

  // 2. Devin Fusion sidekick drafted in panel, then Codex pressed: drops incompatible Fusion draft and narrows to Codex.
  choose.set(station, "new", { open: true });
  choose.set(station, "new", { model: "fusion-claude-opus-5-5-sidekick-swe-2-medium", runtime: "devin" });
  choose.save(station, "new", { runtime: "codex" });
  assert.deepEqual([view().pick.value.model, view().pick.value.runtime], ["gpt-5.4", "codex"]);
  assert.deepEqual(listed(), ["gpt-5.4"]);

  // 3. Account subsets combined with a runtime choice: shared subset survives compatible runtime move, incompatible accounts drop cleanly.
  choose.set(station, "new", { open: true });
  choose.save(station, "new", { model: "claude-opus-5-5", runtime: "claude" });
  choose.save(station, "new", { profiles: ["shared-1", "shared-2"] });
  assert.deepEqual(view().pick.value.profiles, ["shared-1", "shared-2"]);
  choose.save(station, "new", { runtime: "kiro" });
  assert.deepEqual([view().pick.value.runtime, view().pick.value.profiles], ["kiro", ["shared-1", "shared-2"]]);
  choose.save(station, "new", { runtime: "codex" });
  assert.deepEqual([view().pick.value.runtime, view().pick.value.profile, view().pick.value.profiles], ["codex", null, undefined]);

  // 4. modelOn matches older tiered agy/devin IDs in frequent history (not falling back to runs[0]).
  data.put("choice", "ws:ws1:frequent", [
    { model: "gemini-3.5-flash-high", runtime: "agy", effort: null, count: 2, last: 500 },
    { model: "fusion-claude-opus-5-5-max-sidekick-swe-2-medium", runtime: "devin", effort: null, count: 2, last: 600 },
  ], false);
  choose.set(station, "new", { open: true });
  choose.save(station, "new", { runtime: "agy" });
  assert.deepEqual([view().pick.value.model, view().pick.value.runtime], ["gemini-3.5-flash", "agy"]);
  choose.set(station, "new", { open: true });
  choose.save(station, "new", { runtime: "devin" });
  assert.deepEqual([view().pick.value.model, view().pick.value.runtime], ["fusion-claude-opus-5-5-sidekick-swe-2-medium", "devin"]);
});
