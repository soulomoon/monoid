// The Rust core's format.rs, client/core-ts/src/shapes/model.ts, reasoning.rs and client/i18n tests, ported.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as f from "../src/format.ts";
import { fromLocale, holdLanguage, tr } from "../src/i18n.ts";
import { compareOrder, family, key, name, same, shortIfShorter, shortName } from "../src/shapes/model.ts";
import * as providers from "../src/shapes/providers.ts";
import { available, common, fallback } from "../src/shapes/reasoning.ts";

holdLanguage();
const MINUTE = 60_000;
const DAY = 86_400_000;

test("words_as_the_clients_had_them", () => {
  assert.deepEqual([f.bytes(0), f.bytes(812), f.bytes(83_968), f.bytes(1_468_006), f.bytes(3.2 * 1024 ** 3)], ["0 B", "812 B", "82 KB", "1.4 MB", "3.2 GB"]);
  assert.equal(f.compactNumber(950), "950");
  assert.equal(f.compactNumber(1200), "1.2K");
  assert.equal(f.compactNumber(70_600), "70.6K");
  assert.equal(f.compactNumber(3_000_000), "3M");
  assert.equal(f.compactNumber(2_413_900_000), "2.4B");
  assert.equal(f.decimal("62500.0000000000"), "62,500");
  assert.equal(f.decimal("0.0000000000"), "0");
  assert.equal(f.decimal("1234567.891"), "1,234,567.89");
  assert.equal(f.decimal("12.50"), "12.5");
  assert.equal(f.decimal("-0.001"), "0");
  assert.equal(f.decimal("lots"), "lots");
  assert.equal(f.duration(850), "850ms");
  assert.equal(f.duration(185_000), "3 分 5 秒");
  const now = 1_790_467_200_000;
  assert.equal(f.relativeTime(now - 10_000, now, 480), "刚刚");
  assert.equal(f.relativeTime(now - 3 * MINUTE, now, 480), "3 分钟前");
  assert.equal(f.relativeTime(now - 30 * 60 * MINUTE, now, 480), "昨天 02:00");
  // 40 hours back is two calendar days back, not yesterday.
  assert.equal(f.relativeTime(now - 40 * 60 * MINUTE, now, 480), "9月25日 16:00");
  assert.equal(f.relativeTime(now - 9 * 60 * MINUTE, now, 480), "9 小时前");
  assert.equal(f.dayLabel(now, now, 480), "今天");
  assert.equal(f.dayLabel(now - DAY, now, 480), "昨天");
  assert.equal(f.dayLabel(now - 20 * DAY, now, 480), "9月7日");
  assert.equal(f.timeUntil(now + 3 * 60 * MINUTE, now), "3 小时后");
  assert.equal(f.clock(now, 480), "08:00");
  assert.deepEqual(f.makerOf("gpt-6-astra"), ["openai", "OpenAI"]);
  assert.deepEqual(f.makerOf("deepseek-flash"), ["deepseek", "DeepSeek"]);
  assert.deepEqual(f.makerOf("o3"), ["openai", "OpenAI"]);
  assert.equal(f.makerOf("something"), null);
  assert.deepEqual(f.labMaker("zhipuai", "Zhipu AI"), ["zhipu", "智谱"]);
  assert.deepEqual(f.labMaker("tencent", null), ["tencent", "腾讯"]);
  assert.deepEqual(f.labMaker("sakana", "Sakana AI"), ["sakana", "Sakana AI"]);
  assert.deepEqual(f.labMaker("bytedance-seed", null), ["bytedance-seed", "Bytedance Seed"]);
  assert.equal(f.agentLabel("gpt-6-astra", "medium"), "GPT-6 Astra · medium");
  assert.equal(f.agentLabel("my-model", null), "my-model");
  assert.equal(f.cleanText("<@U1> hi   there"), "hi there");
  const plain = (s: string) => f.cleanText(f.plainText(s));
  assert.equal(plain("改成 `tsgo` 了，**快**很多 ~~慢~~ *真的*"), "改成 tsgo 了，快很多 慢 真的");
  assert.equal(plain("12~20 个，100~300 元"), "12~20 个，100~300 元");
  assert.equal(plain("看 [PR #12](https://github.com/a/b/pull/12) 和 https://x.dev/a?b=1"), "看 PR #12 和 [链接]");
  assert.equal(plain("<https://x.dev|文档> <https://y.dev> <#C1|ops> &lt;b&gt; &amp;"), "文档 [链接] #ops <b> &");
  assert.equal(plain("![](shot.png) [](/tmp/a.pdf) [报告](report.pdf)"), "[图片] [文件] 报告");
  assert.equal(plain("## 结论\n- 一\n1. 二\n> 三\n| a | b |\n|---|---|\n```ts\nlet x_y = 1\n```"), "结论 一 二 三 a b let x_y = 1");
  assert.equal(plain("`**不动**` snake_case_name 2*3*4"), "**不动** snake_case_name 2*3*4");
  // A mark around code still pairs.
  assert.equal(plain("1. **Perf-41（触控批处理 + `Chat` `on_sight` 优化）**：已跑通 `ui/view`"), "Perf-41（触控批处理 + Chat on_sight 优化）：已跑通 ui/view");
  assert.equal(plain("*`x`* __a `b` c__ ~~`d`~~ [`e`](https://x.dev)"), "x a b c d e");
  assert.equal(plain("\uE000 `c` \uE001"), "\uE000 c \uE001");
  assert.deepEqual(f.splitThread("C0OPS/1727.0001"), ["C0OPS", "1727.0001"]);
  assert.equal(f.splitThread("nope"), null);
  assert.equal(f.refillsIn(now + 185 * MINUTE, now), "3 小时 5 分钟后刷新");
  assert.equal(f.refillsIn(now + 48 * 60 * MINUTE, now), "2 天后刷新");
  assert.deepEqual(f.windowMark("5 hours"), ["5H", 0]);
  assert.deepEqual(f.windowMark("Weekly · Opus"), ["Opus", 2], "one model's, marked by the model: not a second W");
  assert.deepEqual(f.windowMark("每周 · Fable"), ["Fable", 2]);
});

test("words_in_english", () => {
  const now = 1_790_467_200_000;
  assert.equal(f.durationIn("en", 185_000), "3m 5s");
  assert.equal(f.relativeTimeIn("en", now - 10_000, now, 480), "just now");
  assert.equal(f.relativeTimeIn("en", now - MINUTE, now, 480), "1 min ago");
  assert.equal(f.relativeTimeIn("en", now - 3 * 60 * MINUTE, now, 480), "3 hr ago");
  assert.equal(f.relativeTimeIn("en", now - 30 * 60 * MINUTE, now, 480), "yesterday 02:00");
  assert.equal(f.relativeTimeIn("en", now - 40 * 60 * MINUTE, now, 480), "Sep 25, 16:00");
  assert.equal(f.relativeTimeIn("en", now - 20 * DAY, now, 480), "Sep 7, 08:00");
  assert.equal(f.dayLabelIn("en", now - 3 * DAY, now, 480), "Thursday");
  assert.equal(f.dayLabelIn("en", now - 20 * DAY, now, 480), "Sep 7");
  assert.equal(f.timeUntilIn("en", now + 3 * 60 * MINUTE, now), "in 3 hr");
  assert.equal(f.refillsInLang("en", now + 185 * MINUTE, now), "Refills in 3 hr 5 min");
  assert.equal(f.refillsInLang("en", now + 25 * 60 * MINUTE, now), "Refills in 1 day 1 hr");
  // The station names quota windows in Chinese; they are said in the viewer's language, and still marked.
  assert.equal(f.windowName("5 小时", "en"), "5 hours");
  assert.equal(f.windowName("1 小时", "en"), "1 hour");
  assert.equal(f.windowName("3 天", "en"), "3 days");
  assert.equal(f.windowName("每周 · Opus", "en"), "Weekly · Opus");
  assert.equal(f.windowName("每月", "en"), "Monthly");
  assert.equal(f.windowName("试用", "en"), "Trial");
  assert.equal(f.windowName("试用", "zh"), "试用");
  assert.equal(f.windowName("试用", "zh-TW"), "試用");
  assert.equal(f.windowName("试用", "ja"), "トライアル");
  assert.equal(f.windowName("试用", "ko"), "체험");
  assert.equal(f.windowName("赠送", "en"), "Bonus");
  assert.equal(f.windowName("赠送", "zh"), "赠送");
  assert.equal(f.windowName("5 小时", "zh"), "5 小时");
  assert.equal(f.windowName("Spark", "en"), "Spark");
  assert.deepEqual(f.windowMark(f.windowName("3 天", "en")), ["3D", 1]);
});

test("windows_named_and_marked_by_what_their_station_says_each_is_and_whose_in_every_language", () => {
  const LANGS = ["zh", "zh-TW", "en", "ja", "ko"] as const;
  // (each as a station tells it: its Chinese label beside, for cores from before `kind`)
  const W: Record<string, f.QuotaWindowInput> = {
    hour: { label: "1 小时", kind: "rolling", minutes: 60 },
    hours: { label: "5 小时", kind: "rolling", minutes: 300 },
    days: { label: "3 天", kind: "rolling", minutes: 3 * 1440 },
    weekly: { label: "每周", kind: "weekly", minutes: 10_080 },
    monthly: { label: "每月", kind: "monthly", minutes: 43_200 },
    trial: { label: "试用", kind: "trial" },
    bonus: { label: "赠送", kind: "bonus" },
    premium: { label: "Premium requests", kind: "premium" },
    limit: { label: "限额", kind: "limit", minutes: null },
  };
  // zh, zh-TW, en, ja, ko
  const NAMES: Record<string, string[]> = {
    hour: ["1 小时", "1 小時", "1 hour", "1 時間", "1시간"],
    hours: ["5 小时", "5 小時", "5 hours", "5 時間", "5시간"],
    days: ["3 天", "3 天", "3 days", "3 日", "3일"],
    weekly: ["每周", "每週", "Weekly", "毎週", "매주"],
    monthly: ["每月", "每月", "Monthly", "毎月", "매월"],
    trial: ["试用", "試用", "Trial", "トライアル", "체험"],
    bonus: ["赠送", "贈送", "Bonus", "ボーナス", "보너스"],
    premium: ["高级请求", "進階請求", "Premium requests", "プレミアムリクエスト", "프리미엄 요청"],
    limit: ["限额", "限額", "Limit", "上限", "한도"],
  };
  // (a window of a length marked by it in every language; the others by their name, among the days')
  const MARKS: Record<string, [string, number]> = { hour: ["1H", 0], hours: ["5H", 0], days: ["3D", 1], weekly: ["W", 2], monthly: ["M", 3] };
  LANGS.forEach((lang, i) => {
    for (const [k, w] of Object.entries(W)) {
      const name = NAMES[k]![i]!;
      const mark = MARKS[k] ?? [name, 1];
      assert.equal(f.windowNameFor(w, lang), name, `${lang} ${k}`);
      assert.deepEqual(f.windowMarkFor(w, lang), mark, `${lang} ${k} mark`);
      // One of a group: named after it, marked by it among the account's of its length.
      const g = { ...w, label: `${w.label} · Opus`, group: " Opus " };
      assert.equal(f.windowNameFor(g, lang), `${name} · Opus`, `${lang} ${k} of a group`);
      assert.deepEqual(f.windowMarkFor(g, lang), ["Opus", mark[1]], `${lang} ${k} of a group's mark`);
    }
  });
  // A station from before `kind`: its label says, as windowName and windowMark read it.
  for (const label of ["5 小时", "每周 · Opus", "每月", "3 天", "试用", "赠送", "Spark", ""]) {
    for (const lang of LANGS) {
      assert.equal(f.windowNameFor({ label }, lang), f.windowName(label, lang), `${lang} ${label}`);
      assert.deepEqual(f.windowMarkFor({ label }, lang), f.windowMark(label), `${lang} ${label} mark`);
    }
  }
  // A few hours' with no length, a kind this core does not know, a kind not a string: its label says too.
  assert.equal(f.windowNameFor({ label: "5 小时", kind: "rolling" }, "en"), "5 hours");
  assert.equal(f.windowNameFor({ label: "5 小时", kind: "rolling", minutes: 0 }, "ja"), "5 時間");
  assert.equal(f.windowNameFor({ label: "每周 · Opus", kind: "fortnightly", minutes: 20_160 }, "en"), "Weekly · Opus");
  assert.deepEqual(f.windowMarkFor({ label: "每周 · Opus", kind: 7 }, "en"), ["Opus", 2]);
  assert.equal(f.windowNameFor(null, "en"), "");
  assert.deepEqual(f.windowMarkFor(undefined, "en"), ["", 1]);
  // Of a kind said, a group is only what the station said: its label's suffix is not taken.
  assert.equal(f.windowNameFor({ label: "每周 · Opus", kind: "weekly", minutes: 10_080 }, "en"), "Weekly");
});

test("an_allowances_window_marks_by_what_each_is_tell_one_groups_apart_and_keep_pools_together", () => {
  const w = (label: string, kind: string, minutes: number | null, group?: string): f.QuotaWindowInput => ({ label, kind, minutes, ...(group !== undefined ? { group } : {}) });
  // An Antigravity allowance: every window a pool's (or a model's); each pool's together, the model's week after them.
  const agy = [
    w("5 小时 · Gemini", "rolling", 300, "Gemini"), w("每周 · Gemini", "weekly", 10_080, "Gemini"),
    w("5 小时 · Claude / GPT", "rolling", 300, "Claude / GPT"), w("每周 · Claude / GPT", "weekly", 10_080, "Claude / GPT"),
    w("每周 · Argon", "weekly", 10_080, "Argon"),
  ];
  const pools: [string, number][] = [["Gemini 5H", 0], ["Gemini W", 2], ["Claude / GPT 5H", 10], ["Claude / GPT W", 12], ["Argon W", 22]];
  for (const lang of ["zh", "zh-TW", "en", "ja", "ko"] as const) assert.deepEqual(f.windowMarksFor(agy, lang), pools, lang);
  // A Claude allowance: Opus's and Sonnet's weeks marked by their group, one each, after the account's 5H and W.
  const claude = [w("5 小时", "rolling", 300), w("每周", "weekly", 10_080), w("每周 · Opus", "weekly", 10_080, "Opus"), w("每周 · Sonnet", "weekly", 10_080, "Sonnet")];
  assert.deepEqual(f.windowMarksFor(claude, "ko"), [["5H", 0], ["W", 2], ["Opus", 2], ["Sonnet", 2]]);
  // Two of one group on an allowance not all of groups: those two told apart by their length alone.
  assert.deepEqual(f.windowMarksFor([w("5 小时", "rolling", 300), w("5 小时 · Gemini", "rolling", 300, "Gemini"), w("每周 · Gemini", "weekly", 10_080, "Gemini")], "ja"), [
    ["5H", 0], ["Gemini 5H", 0], ["Gemini W", 2],
  ]);
  // A station from before `kind`: as windowMarks of its labels, and with windows of a newer one beside.
  for (const labels of [
    ["5 小时", "每周", "每周 · Opus", "每周 · Sonnet"], ["5 小时 · Gemini", "每周 · Gemini", "5 小时 · Claude / GPT", "每周 · Claude / GPT", "每周 · Argon"],
    ["5 小时", "5 小时 · Gemini", "每周 · Gemini"], ["每月"], ["试用"], ["Spark", "限额"], [],
  ]) {
    assert.deepEqual(f.windowMarksFor(labels.map((label) => ({ label })), "en"), f.windowMarks(labels), labels.join(", "));
  }
  assert.deepEqual(f.windowMarksFor([{ label: "5 小时 · Gemini" }, w("每周 · Gemini", "weekly", 10_080, "Gemini")], "en"), [["Gemini 5H", 0], ["Gemini W", 2]]);
  assert.deepEqual(f.windowMarksFor([{ label: "5 小时 · Gemini" }, w("每周 · Claude / GPT", "weekly", 10_080, "Claude / GPT")], "en"), [
    ["Gemini", 0], ["Claude / GPT", 2],
  ]);
  assert.deepEqual(
    f.windowMarksFor([{ label: "5 小时 · Gemini" }, w("每周 · Gemini", "weekly", 10_080, "Gemini"), w("每周 · Claude / GPT", "weekly", 10_080, "Claude / GPT")], "en"),
    [["Gemini 5H", 0], ["Gemini W", 2], ["Claude / GPT W", 12]],
  );
});

test("spellings_of_one_model_share_a_key", () => {
  for (const [id, want] of [
    ["gpt-6-astra", "gpt-6-astra"], ["openai/gpt-6-astra", "gpt-6-astra"], ["OpenAI/GPT-6-Astra", "gpt-6-astra"], ["anthropic/claude-opus-5-5", "claude-opus-5-5"],
    ["us.anthropic.claude-opus-5-5-v1:0", "claude-opus-5-5"], ["anthropic.claude-opus-5-5-v1:0", "claude-opus-5-5"], ["claude-opus-5-5@20260101", "claude-opus-5-5"],
    ["claude-haiku-4-5-20251001", "claude-haiku-4-5"], ["gpt-4o-2024-08-06", "gpt-4o"], ["gpt-5.1", "gpt-5.1"], ["gpt-5.1-codex", "gpt-5.1-codex"],
    ["claude-sonnet-5[1m]", "claude-sonnet-5[1m]"], ["openai/gpt-oss-20b:free", "gpt-oss-20b:free"], ["qwen3:32b", "qwen3:32b"], ["deepseek-v4-pro", "deepseek-v4-pro"],
    ["deepseek-v4", "deepseek-v4"], ["o3", "o3"], ["anthropic/claude-opus-5.5", "claude-opus-5-5"], ["anthropic/claude-sonnet-4.5", "claude-sonnet-4-5"],
  ]) assert.equal(key(id), want, id);
  // OpenRouter spells Claude's version with a dot: one model with Anthropic's (a session moves to it once its
  // subscriptions run out).
  assert.ok(same("anthropic/claude-opus-5.5", "claude-opus-5-5"));
  assert.ok(same("openai/gpt-6-astra", "gpt-6-astra"));
  assert.ok(!same("claude-sonnet-5[1m]", "claude-sonnet-5"));
  assert.ok(!same("gpt-5", "gpt-5.1"));
});

test("models_read_as_people_call_them", () => {
  for (const [id, want] of [
    ["claude-opus-5-5", "Opus 5.5"], ["claude-sonnet-5", "Sonnet 5"], ["claude-fable-5-1", "Fable 5.1"], ["claude-haiku-4-5-20251001", "Haiku 4.5"],
    ["us.anthropic.claude-opus-5-5-v1:0", "Opus 5.5"], ["claude-3-5-sonnet-latest", "Sonnet 3.5 Latest"], ["claude-sonnet-5[1m]", "Sonnet 5 1M"], ["opus", "Opus"],
    ["sonnet[1m]", "Sonnet 1M"], ["gpt-5", "GPT-5"], ["gpt-6-astra", "GPT-6 Astra"], ["openai/gpt-6-astra", "GPT-6 Astra"], ["gpt-5.1-codex-max", "GPT-5.1 Codex Max"],
    ["gpt-4o-mini", "GPT-4o Mini"], ["o3", "o3"], ["o4-mini", "o4 Mini"], ["deepseek-v4-pro", "DeepSeek V4 Pro"], ["deepseek-flash", "DeepSeek Flash"],
    ["qwen3-coder-plus", "Qwen3 Coder Plus"], ["glm-4.6", "GLM-4.6"], ["kimi-k2", "Kimi K2"], ["gemini-2.5-pro", "Gemini 2.5 Pro"], ["grok-4", "Grok 4"],
    ["minimax-m2", "MiniMax M2"], ["something-else", "something-else"], ["my-proxy/Custom-Model", "my-proxy/Custom-Model"],
    // Devin spells versions in parts.
    ["gpt-6-1-sol", "GPT-6.1 Sol"], ["gpt-5-6-luna", "GPT-5.6 Luna"], ["glm-5-3", "GLM-5.3"], ["gemini-3-8-flash", "Gemini 3.8 Flash"], ["kimi-k2-6", "Kimi K2.6"],
    ["deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash 1017"], ["deepseek-r1-0528", "DeepSeek R1 0528"], ["swe-2", "SWE-2"], ["swe-1-7", "SWE-1.7"], ["adaptive", "Adaptive"],
  ]) assert.equal(name(id), want, id);
});

test("models_shorten_consistently_for_tight_spaces", () => {
  for (const [id, want, shorter] of [
    ["claude-opus-5-5", "Opus", "Opus"],
    ["claude-sonnet-5", "Sonnet", "Sonnet"],
    ["claude-fable-5-1", "Fable", "Fable"],
    ["claude-haiku-4-5-20251001", "Haiku", "Haiku"],
    ["claude-sonnet-5[1m]", "Sonnet", "Sonnet"],
    ["opus", "Opus", null],
    ["sonnet[1m]", "Sonnet", "Sonnet"],
    ["gemini-4-neon", "Neon", "Neon"],
    ["gemini-4.1-carbon", "Carbon", "Carbon"],
    ["gemini-4-argon", "Argon", "Argon"],
    ["gemini-4-hydrogen", "Hydrogen", "Hydrogen"],
    ["gemini-2.5-pro", "2.5 Pro", "2.5 Pro"],
    ["gemini-3-8-flash", "3.8 Flash", "3.8 Flash"],
    ["gemini-3-pro", "3 Pro", "3 Pro"],
    ["gemini-4", "Gemini 4", null],
    ["gpt-6-astra", "Astra", "Astra"],
    ["openai/gpt-6-astra:free", "Astra", "Astra"],
    ["gpt-6.1-sol", "Sol", "Sol"],
    ["gpt-6-1-sol", "Sol", "Sol"],
    ["gpt-6-luna", "Luna", "Luna"],
    ["gpt-6.1-terra", "Terra", "Terra"],
    ["gpt-5.1-codex-max", "Codex Max", "Codex Max"],
    ["gpt-5.1-codex", "Codex", "Codex"],
    ["gpt-4o-mini", "4o Mini", "4o Mini"],
    ["gpt-oss-120b", "OSS 120B", "OSS 120B"],
    ["gpt-5", "GPT-5", null],
    ["gpt-4o", "GPT-4o", null],
    ["deepseek-v4-1-flash", "V4.1 Flash", "V4.1 Flash"],
    ["deepseek-v4-1-flash-1017", "V4.1 Flash", "V4.1 Flash"],
    ["deepseek-v4-pro", "V4 Pro", "V4 Pro"],
    ["deepseek-r1-0528", "R1", "R1"],
    ["deepseek-flash", "Flash", "Flash"],
    ["kimi-k2-6", "K2.6", "K2.6"],
    ["kimi-k2", "K2", "K2"],
    ["kimi-for-coding", "Kimi", "Kimi"],
    ["qwen3-coder-plus", "Coder Plus", "Coder Plus"],
    ["qwen3:32b", "qwen3:32b", null],
    ["minimax-m2", "M2", "M2"],
    ["fusion-gpt-6-sol-sidekick-swe-2-medium", "Sol + SWE-2", "Sol + SWE-2"],
    ["glm-4.6", "GLM-4.6", null],
    ["grok-4", "Grok 4", null],
    ["swe-2", "SWE-2", null],
    ["o3", "o3", null],
    ["o4-mini", "o4 Mini", null],
    ["composer-2", "composer-2", null],
    ["adaptive", "Adaptive", null],
    ["something-else", "something-else", null],
  ] as [string, string, string | null][]) {
    assert.equal(shortName(id), want, id);
    assert.equal(shortIfShorter(id), shorter, `shortIfShorter(${id})`);
  }
});

test("models_list_by_series_newest_first", () => {
  for (const [id, want] of [["claude-opus-5-5", "Opus"], ["sonnet[1m]", "Sonnet"], ["gpt-5.1-codex", "GPT"], ["o4-mini", "o 系列"], ["qwen3-coder", "Qwen"], ["deepseek-v4-pro", "DeepSeek"], ["swe-2", "SWE"], ["glm-4.6", "GLM"], ["something", null]] as const) {
    assert.equal(family(id), want, id);
  }
  const ids = ["claude-sonnet-5", "claude-opus-4-8", "claude-haiku-4-5-20251001", "claude-opus-5-5", "claude-fable-5-1", "claude-opus-5", "claude-sonnet-4-6"];
  ids.sort(compareOrder);
  assert.deepEqual(ids, ["claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-sonnet-5", "claude-sonnet-4-6", "claude-haiku-4-5-20251001"]);
});

test("gpt_families_span_versions_and_provider_spellings", () => {
  for (const [id, want] of [["gpt-6.1-sol", "Sol"], ["gpt-5.6-sol", "Sol"], ["OpenAI/GPT-6-Astra", "Astra"], ["gpt-6-luna[1m]", "Luna"], ["gpt-6-sol-20261001", "Sol"], ["openai/gpt-6-astra:free", "Astra"], ["gpt-5.1-codex", "GPT"], ["gpt-4o-mini", "GPT"], ["gpt-6-solar", "GPT"]]) {
    assert.equal(family(id), want, id);
  }
  const ids = ["gpt-6-sol", "gpt-5.6-sol", "gpt-6-luna", "gpt-6.1-sol", "gpt-6-astra"];
  ids.sort(compareOrder);
  assert.deepEqual(ids, ["gpt-6-astra", "gpt-6-luna", "gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-sol"]);
});

test("reported_levels_aliases_empty_and_legacy", () => {
  const catalog = { codex: { "gpt-6-astra": ["low", "medium", "high", "xhigh", "max", "ultra"], "gpt-6-luna": ["low", "medium", "high", "xhigh", "max"], "no-reasoning": [] } };
  const astra = available("codex", "openai/gpt-6-astra", catalog);
  assert.ok(astra.includes("max") && astra.includes("ultra"));
  assert.ok(!astra.includes("minimal"));
  assert.deepEqual(available("codex", "no-reasoning", catalog), []);
  assert.deepEqual(available("codex", "unknown", catalog), fallback("codex"));
  assert.deepEqual(available("claude", "gpt-6-astra", catalog), fallback("claude"));
  const limited = available("codex", "gpt-6-luna", catalog);
  assert.ok(!common([astra, limited], "codex").includes("ultra"));
});

test("deepseek_harness_is_named_thinks_at_its_own_levels_and_runs_on_any_endpoint", () => {
  assert.deepEqual(["claude", "codex", "dsh"].map(f.runtimeLabel), ["Claude Code", "Codex", "DeepSeek Harness"]);
  assert.deepEqual(f.RUNTIMES, ["claude", "codex", "dsh", "grok", "cursor", "devin", "hermes", "agy", "pi", "copilot", "kiro", "fx", "acp", "mar", "codebuddy"]);
  assert.deepEqual(fallback("dsh"), ["low", "medium", "high", "max"]);
  assert.deepEqual(available("dsh", "deepseek-v4", { codex: { "deepseek-v4": ["low"] } }), fallback("dsh"));
  const runs = (id: string, endpoint: string | null = null, protocol: string | null = null) => {
    const at = providers.endpoints(providers.find(id)!, endpoint, protocol);
    return at === null ? null : providers.runtimes(providers.uses(at, id));
  };
  // Pi runs wherever DeepSeek Harness does (a station offers either only where it lists it).
  assert.deepEqual(runs("opencode-go"), ["claude", "codex", "dsh", "pi", "mar"]);
  for (const id of ["command-code", "open-design"]) {
    const source = providers.find(id)!;
    assert.deepEqual([source.group, source.mark, source.auth, source.sessionHeader], ["gateways", id, "bearer", undefined]);
    assert.deepEqual(runs(id), ["claude", "codex", "dsh", "pi", "mar"]);
    assert.equal(providers.uses(providers.endpoints(source, null, null)!, id).decision, true, "chat completions: the automatic decisions too");
  }
  assert.deepEqual(runs("anthropic"), ["claude", "dsh", "pi", "mar"]);
  assert.deepEqual(runs("openai"), ["codex", "dsh", "pi", "mar"]);
  assert.deepEqual(runs("deepseek"), ["dsh", "pi", "mar"]);
  assert.deepEqual(runs("jev"), []);
  assert.deepEqual(runs("cloudflare-ai-gateway", "https://gateway.ai.cloudflare.com/v1/a/b/compat", "chat_completions"), ["dsh", "pi", "mar"]);
  // Anthropic's protocol at an address given with /v1: clients add /v1/messages to the root above it.
  assert.equal(providers.endpoints(providers.find("custom")!, "http://127.0.0.1:4000/v1/", "anthropic")!.anthropic, "http://127.0.0.1:4000");
  assert.equal(providers.endpoints(providers.find("custom")!, "http://127.0.0.1:4000", "anthropic")!.anthropic, "http://127.0.0.1:4000");
});

test("grok_build_is_named_thinks_up_to_max_and_runs_on_xais_own_api_alone", () => {
  assert.equal(f.runtimeLabel("grok"), "Grok Build");
  assert.deepEqual(fallback("grok"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(available("grok", "grok-5", { codex: { "grok-5": ["low"] } }), fallback("grok"));
  assert.deepEqual(available("grok", "grok-5", { grok: { "grok-5": ["low", "high"] } }), ["low", "high"]);
  const runs = (id: string) => providers.runtimes(providers.uses(providers.endpoints(providers.find(id)!, null, null)!, id));
  assert.deepEqual(runs("xai"), ["codex", "dsh", "grok", "pi", "mar"]);
  // Another provider speaking the same protocol does not run it, nor xAI's endpoints said with no provider.
  assert.deepEqual(runs("openai"), ["codex", "dsh", "pi", "mar"]);
  assert.deepEqual(providers.runtimes(providers.uses(providers.endpoints(providers.find("xai")!, null, null)!)), ["codex", "dsh", "pi", "mar"]);
});

test("cursor_is_named_last_sets_no_effort_and_runs_on_no_providers_key", () => {
  assert.equal(f.runtimeLabel("cursor"), "Cursor");
  assert.deepEqual(f.RUNTIMES, ["claude", "codex", "dsh", "grok", "cursor", "devin", "hermes", "agy", "pi", "copilot", "kiro", "fx", "acp", "mar", "codebuddy"]);
  assert.deepEqual([f.efforts("cursor"), fallback("cursor")], [[], []]);
  assert.deepEqual(available("cursor", "composer-2", { codex: { "composer-2": ["low"] } }), []);
  assert.deepEqual(f.makerOf("composer-2"), ["cursor", "Cursor"]);
  for (const id of ["openai", "anthropic", "xai", "opencode-go"]) {
    assert.ok(!providers.runtimes(providers.uses(providers.endpoints(providers.find(id)!, null, null)!, id)).includes("cursor"), id);
  }
});

test("devin_is_named_after_cursor_its_models_at_their_own_thinking_levels_on_no_providers_key", () => {
  assert.equal(f.runtimeLabel("devin"), "Devin");
  assert.equal(f.RUNTIMES[f.RUNTIMES.indexOf("cursor") + 1], "devin");
  assert.deepEqual(fallback("devin"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(available("devin", "swe-2", { devin: { "swe-2": ["medium", "high", "max"] } }), ["medium", "high", "max"]);
  assert.deepEqual(available("devin", "kimi-k2-6", { devin: { "kimi-k2-6": [] } }), []);
  assert.deepEqual(available("devin", "fusion-gpt-6-sol-sidekick-swe-2-medium", {}), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(["swe-2", "swe-1-7", "claude-opus-5-5", "gpt-6-sol", "gemini-4-argon", "fusion-claude-opus-5-high-sidekick-swe-2", "fusion-gpt-6-sol-max-sidekick-claude-opus-5-5-medium"].map(f.makerOf), [
        // A Fusion pairing is its lead's.
    ["devin", "Cognition"], ["devin", "Cognition"], ["anthropic", "Anthropic"], ["openai", "OpenAI"], ["gemini", "Google"], ["anthropic", "Anthropic"], ["openai", "OpenAI"],
  ]);
  assert.equal(f.agentLabel("fusion-gpt-6-sol-sidekick-swe-2-medium", null), "GPT-6 Sol + SWE-2 (Medium)");
  assert.equal(f.agentLabel("gpt-oss-120b", null), "GPT-OSS 120B");
  assert.equal(f.agentLabel("gpt-4o", null), "GPT-4o");
  for (const id of ["openai", "anthropic", "xai", "opencode-go"]) {
    assert.ok(!providers.runtimes(providers.uses(providers.endpoints(providers.find(id)!, null, null)!, id)).includes("devin"), id);
  }
});

test("fills_and_counts", () => {
  assert.equal(tr("zh", "no.such.key", { a: 1 }), "no.such.key");
  assert.equal(fromLocale("zh-Hant-TW"), "zh-TW");
  assert.equal(fromLocale("zh-TW"), "zh-TW");
  assert.equal(fromLocale("zh-HK"), "zh-TW");
  assert.equal(fromLocale("zh-Hans-TW"), "zh");
  assert.equal(fromLocale("zh-CN"), "zh");
  assert.equal(fromLocale("ja-JP"), "ja");
  assert.equal(fromLocale("ko-KR"), "ko");
  assert.equal(fromLocale("en-GB"), "en");
  assert.equal(fromLocale(""), "zh");
  assert.equal(tr("en", "no.such.key"), "no.such.key");
});

 test("hermes uses its configured reasoning and has its own runtime label", () => {
  assert.equal(f.runtimeLabel("hermes"), "Hermes Agent");
  assert.deepEqual(fallback("hermes"), []);
  assert.equal(f.runtimeLabel("agy"), "Antigravity CLI");
  assert.deepEqual(fallback("agy"), []);
});

test("CodeBuddy has its own labels and supported reasoning levels", () => {
  assert.equal(f.runtimeLabel("codebuddy"), "CodeBuddy Code");
  assert.equal(f.runtimeShort("codebuddy"), "CodeBuddy");
  assert.ok(f.RUNTIMES.includes("codebuddy"));
  assert.deepEqual(f.efforts("codebuddy"), ["minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(available("codebuddy", "model", { codebuddy: { model: ["low", "high"] } }), ["low", "high"]);
});

test("pi_is_named_pi_everywhere_and_thinks_up_to_max_its_model_clamping_it", () => {
  assert.deepEqual([f.runtimeLabel("pi"), f.runtimeShort("pi")], ["Pi", "Pi"]);
  assert.ok(f.RUNTIMES.includes("pi"));
  assert.deepEqual(fallback("pi"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(f.efforts("pi"), fallback("pi"));
  assert.deepEqual(available("pi", "deepseek-v4", { dsh: { "deepseek-v4": ["low"] } }), fallback("pi"));
  assert.deepEqual(available("pi", "deepseek-v4", { pi: { "deepseek-v4": ["low", "high"] } }), ["low", "high"]);
});

test("telegram_thread_addresses_parse_consistently", () => {
  assert.equal(f.isTelegramChat("tg_987654321"), true);
  assert.equal(f.isTelegramChat("tg_-1001234567890"), true);
  assert.equal(f.isTelegramChat("tg_abc"), false);
  assert.equal(f.isTelegramChat("tg_"), false);
  assert.equal(f.isTelegramChat("tg_12.t3"), false);
  assert.deepEqual(f.splitThread("tg_987654321/tg_987654321"), ["tg_987654321", "tg_987654321"]);
  assert.deepEqual(f.splitThread("tg_-1001234567890/tg_-1001234567890.t42"), ["tg_-1001234567890", "tg_-1001234567890.t42"]);
  assert.equal(f.splitThread("tg_1/tg_2"), null);
  assert.equal(f.splitThread("tg_1/tg_1.tx"), null);
  assert.equal(f.splitThread("tg_1/tg_1.t"), null);
  assert.equal(f.splitThread("tg_1/1727.0001"), null);
  // The mark an app draws it with: by the connect's surface, else by the chat's id (never Slack's).
  assert.equal(f.placeKind("telegram:mybot", ""), "telegram");
  assert.equal(f.placeKind("", "tg_-1001234567890"), "telegram");
  assert.equal(f.placeKind("slack", "C0OPS"), "slack");
  assert.equal(f.placeName("telegram:mybot", "tg_5", "Ops group"), "Ops group");
  assert.equal(typeof f.placeName("telegram:mybot", "tg_5", ""), "string");
  assert.equal(f.connection({ state: "disconnected" }, "telegram")[1], "offline");
});

test("weixin_thread_addresses_parse_consistently", () => {
  assert.equal(f.isWeixinChat("o9cq80_abc@im.wechat"), true);
  assert.equal(f.isWeixinChat("wxid_abc123"), true);
  assert.equal(f.isWeixinChat("wx_legacy_bad"), false);
  assert.equal(f.isWeixinChat("bad user@im.wechat"), false);
  assert.deepEqual(f.splitThread("o9cq80_abc@im.wechat/o9cq80_abc@im.wechat"), ["o9cq80_abc@im.wechat", "o9cq80_abc@im.wechat"]);
  assert.deepEqual(f.splitThread("o9cq80_abc@im.wechat/o9cq80_abc@im.wechat.wxreg_abc"), ["o9cq80_abc@im.wechat", "o9cq80_abc@im.wechat.wxreg_abc"]);
  assert.deepEqual(f.splitThread("alice@im.wechat/alice@im.wechat.reg-1"), ["alice@im.wechat", "alice@im.wechat.reg-1"]);
  assert.deepEqual(f.splitThread("o9cq80_abc@im.wechat/msg.123"), ["o9cq80_abc@im.wechat", "msg.123"]);
  assert.deepEqual(f.splitThread("wxid_abc123/wxid_abc123"), ["wxid_abc123", "wxid_abc123"]);
  assert.deepEqual(f.splitThread("wxid_abc123/wxid_abc123.reg-1"), ["wxid_abc123", "wxid_abc123.reg-1"]);
  assert.equal(f.splitThread("o9cq80_abc@im.wechat/other@im.wechat"), null);
  assert.equal(f.splitThread("alice@im.wechat/bob@im.wechat.reg-1"), null);
  assert.equal(f.splitThread("alice@im.wechat/alice@im.wechat."), null);
  assert.equal(f.splitThread("wxid_abc123/wxid_other999"), null);
  assert.equal(f.splitThread("wx_legacy_bad/wx_legacy_bad"), null);
});

test("a projection looks no further than needed and retains both first matches", () => {
  const reads: number[] = [];
  const raw = [
    { channel: "A/B", threadTs: "C" }, { channel: "A", threadTs: "B/C" },
    { channel: "C", threadTs: "1.0", channelName: 1 }, { channel: "C", channelName: "" },
    { channel: "C", threadTs: "1.0", channelName: "later" }, { channel: "", threadTs: "" },
  ];
  const places = new f.ThreadPlaces(new Proxy(raw, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads.push(Number(key));
      return Reflect.get(target, key, receiver);
    },
  }), true);
  assert.equal(f.place(places, "bad", 0, new Map()), null);
  assert.deepEqual(reads, []);
  assert.equal(places.find("A/B", "C"), raw[0]);
  assert.deepEqual(reads, [0]);
  assert.equal(places.find("C"), raw[3]);
  assert.deepEqual(reads, [0, 1, 2, 3]);
  assert.equal(places.find("A", "B/C"), raw[1]);
  assert.equal(places.find("missing"), undefined);
  assert.equal(places.find("C", "1.0"), raw[2]);
  assert.equal(places.find("C"), raw[3]);
  assert.equal(places.find("", ""), raw[5]);
  assert.equal(places.find("C", ""), undefined);
  assert.deepEqual(reads, [0, 1, 2, 3, 4, 5]);
});

test("a first channel lookup includes rows that exact lookups passed", () => {
  let reads = 0;
  const first = { channel: "C", get channelName() { reads++; return ""; } };
  const last = { channel: "C", threadTs: "2.0", channelName: "later" };
  const tail = { channel: "D", channelName: "tail" };
  const places = new f.ThreadPlaces([{ channel: "C", channelName: 1 }, first, last, tail]);
  assert.equal(places.find("C", "2.0"), last);
  assert.equal(reads, 0);
  assert.equal(places.find("C"), first);
  assert.equal(places.find("D"), tail);
  assert.equal(places.find("missing"), undefined);
  assert.equal(places.find("C"), first);
  assert.equal(places.find("C", "2.0"), last);
  assert.equal(reads, 1);
});
