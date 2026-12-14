// A station's coded notice as the chat shows it (src/notice-code.ts): said in the reader's language from the code, the
// same notice its text gives where the reader's language is the station's, and its text read as before where the code
// is not valid whole.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { merge } from "../src/entries.ts";
import { holdLanguage, tr, type Lang } from "../src/i18n.ts";
import { isExternalFailure, noticeOf, softwareNoticeTarget } from "../src/notice.ts";
import { noticeClassOf, noticeFromCode, noticeShown, validCode, type NoticeArg, type NoticeCode } from "../src/notice-code.ts";

holdLanguage();

const TABLE: Record<string, { mark?: string }> = JSON.parse(readFileSync(new URL("../../i18n/notice-codes.json", import.meta.url), "utf8"));
const LANGS: Lang[] = ["zh", "zh-TW", "en", "ja", "ko"];

/// The station's own words of a code in `lang` (its twin of the renderer: station/src/ops/notice-code.ts `render`).
function render(code: NoticeCode, lang: Lang): string {
  const args: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(code.args ?? {})) args[k] = arg(v, lang);
  return tr(lang, code.key, args);
}
function arg(v: NoticeArg, lang: Lang): string | number {
  if (typeof v === "string" || typeof v === "number") return v;
  if ("list" in v) return v.list.join(tr(lang, "station.list.separator"));
  return render(v as NoticeCode, lang);
}

/// The text a station of `lang` writes beside `code`: ⚠️ for a failure, a relay's mark, words it quotes after a blank
/// line (`restAt` then where they begin), what failed said in a code block.
function stationText(code: NoticeCode, lang: Lang, quoted?: string, detail?: string): { text: string; code: NoticeCode } {
  let text = (code.failed ? "⚠️ " : "") + (TABLE[code.key]?.mark ?? "") + render(code, lang);
  let out = code;
  if (quoted !== undefined) {
    text += "\n\n";
    out = { ...code, restAt: text.length };
    text += quoted;
  }
  if (detail !== undefined) text += `\n\n\`\`\`\n${detail}\n\`\`\``;
  return { text, code: out };
}

const CAP_CHOICES = new Map([
  ["station.notice.accountCapChoice", "station.notice.accountCapPaused"],
  ["station.notice.accountCapProtectionChoice", "station.notice.accountCapProtectionPaused"],
]);

const why = (key: string, args?: Record<string, NoticeArg>): NoticeCode => (args ? { key, args } : { key });

/// A code of each key of the table with values like a station's, and the words it quotes after its own.
function samples(): { code: NoticeCode; quoted?: string }[] {
  const VALUES: Record<string, NoticeArg> = {
    model: "Opus 5.5", name: "Claude Code", runtime: "Claude Code", profile: "cc1", here: "s1", item: "job-1", there: "s2",
    active: 3, cap: 3, from: "parent chat", chat: "[Fix login](/c/9)", link: "/c/8", cwd: "/home/a/app", who: "Ann", place: "#dev",
    error: "channel_not_found",
  };
  const FAILED = new Set(["station.notice.stopped", "station.notice.retryCanceled", "station.notice.compacted", "station.notice.codexUpdating", "station.notice.afresh", "station.notice.afreshCold", "station.notice.afreshCompactions", "station.notice.afreshRefused", "station.notice.cleared", "station.notice.accountCapPaused", "station.notice.accountCapProtectionPaused", ...CAP_CHOICES.keys(), "station.notice.overageCredits", "station.notice.overageCreditsUnlimited", "station.notice.overageBudget", "station.session.handedToPerson", "station.session.adoptedByAgent", "station.session.opened", "station.session.openedForPerson", "station.session.imported", "station.session.continued", "station.relay.opening", "station.relay.relayed", "station.cc.said"]);
  const out: { code: NoticeCode; quoted?: string }[] = [];
  // (station.updates.codexMissingHostChat is a reason only: `why` of cannotStartWhy, below)
  for (const key of Object.keys(TABLE).filter((k) => k !== "station.updates.codexMissingHostChat")) {
    const names = [...tr("en", key).matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!);
    const args: Record<string, NoticeArg> = {};
    for (const n of names) args[n] = VALUES[n] ?? "x";
    if (key === "station.notice.failedWhy" || key === "station.notice.modelWhy") args.why = "429 Too Many Requests: slow down";
    if (key === "station.notice.compactFailed") args.why = why("station.failure.auth");
    if (key === "station.notice.cannotStartWhy") args.why = why("station.failure.refused");
    if (key === "station.notice.codexUpdateFailed") args.why = why("station.notice.codexVersionUnknown");
    if (key === "station.notice.overageCredits") args.credits = why("station.notice.creditsBalance", { balance: "12" });
    if (key === "station.relay.relayed") args.place = why("station.relay.threadIn", { place: "#dev" });
    const code: NoticeCode = { key, ...(names.length > 0 ? { args } : {}), ...(FAILED.has(key) ? {} : { failed: true as const }) };
    const quoted = key === "station.cc.said" || key === "station.relay.opening" ? "see the **plan** here" : key === "station.notice.noResultSaid" ? "I fixed the build." : undefined;
    out.push({ code, ...(quoted !== undefined ? { quoted } : {}) });
  }
  // nested reasons the text path knows of too
  for (const r of ["auth", "refused", "blocked", "denied", "rateLimit", "overloaded", "context", "network"]) {
    out.push({ code: { key: "station.notice.cannotStartWhy", args: { why: why(`station.failure.${r}`) }, failed: true } });
    out.push({ code: { key: "station.notice.compactFailed", args: { why: why(`station.failure.${r}`) }, failed: true } });
  }
  out.push({ code: { key: "station.notice.compactFailed", args: { why: why("station.context.tooShort") }, failed: true } });
  out.push({ code: { key: "station.notice.cannotStartWhy", args: { why: why("station.updates.codexMissingHostChat") }, failed: true } });
  out.push({ code: { key: "station.notice.cannotStartWhy", args: { why: why("station.claudeAuth.refreshFailed") }, failed: true } });
  out.push({ code: { key: "station.notice.codexUpdateFailed", args: { why: why("station.notice.codexNoNewVersion") }, failed: true } });
  out.push({ code: { key: "station.notice.overageCredits", args: { profile: "cc1", credits: "5 CU" } } });
  return out;
}

/// Notices no station sent before codes: notice.ts' text rules (frozen) never knew their words, so their class is their
/// code's alone (client/i18n/notice-codes.json).
const CODED_ONLY = new Set(["station.notice.networkRetrying", "station.notice.accountCapChoiceUnavailable"]);

test("queue choices keep the cap pill and expand to the station's offer in the reader's language", () => {
  const args = { profile: "Work", active: 8, cap: 8 };
  for (const [key, paused] of CAP_CHOICES) {
    const { text, code } = stationText({ key, args }, "en");
    for (const lang of LANGS) {
      const { words, short } = noticeFromCode({ key: paused, args }, text, false, null, lang)!;
      const line = render(code, lang).replace(/。$/u, "");
      assert.deepEqual(noticeFromCode(code, text, false, null, lang), { failed: false, words, short, lines: [line] });
      // An older core reads the station's text without the structured offer.
      assert.deepEqual(noticeOf(render(code, lang), false), { failed: false, words: line });
    }
  }
});

test("every coded notice reads as its text reads where the reader's language is the station's", () => {
  for (const lang of ["zh", "en"] as Lang[]) {
    for (const { code: c, quoted } of samples()) {
      for (const profiled of [false, true]) {
        const { text, code } = stationText(c, lang, quoted, c.failed ? "Error: boom\n  at x" : undefined);
        const what = `${lang} ${JSON.stringify(code)} profiled=${profiled}`;
        const coded = noticeFromCode(code, text, profiled, "Work", lang);
        const plain = noticeOf(text, profiled, "Work");
        // A choice only ever sent coded has a compact pill. Older cores show its expanded line instead.
        if (CAP_CHOICES.has(code.key)) assert.deepEqual(coded?.lines, [plain.words], what);
        else assert.deepEqual(coded, plain, what);
        const cls = noticeClassOf(code, profiled)!;
        const sw = !profiled && coded!.failed ? softwareNoticeTarget(coded!.words) : null;
        assert.deepEqual(cls.software, sw === null ? null : { runtime: sw.runtime, preferRepair: sw.preferRepair }, what);
        if (!coded!.failed) continue;
        // (coded: an update refused for another installation is the person's to fix; its text never said so)
        const differs = code.key === "station.notice.codexUpdateFailed" && (code.args?.why as NoticeCode).key === "station.notice.codexDifferentPath";
        // (a notice only ever sent coded, its words newer than notice.ts' frozen ones: its code alone says it)
        if (CODED_ONLY.has(code.key)) assert.equal(cls.external, true, what);
        else if (!differs) assert.equal(cls.external, isExternalFailure(coded!.words, coded!.profileAction), what);
      }
    }
  }
});

test("a coded notice is said in the reader's language whatever the station's", () => {
  for (const { code: c, quoted } of samples()) {
    const { text, code } = stationText(c, "zh", quoted);
    for (const lang of LANGS) {
      const view = noticeFromCode(code, text, false, null, lang)!;
      const { text: own } = stationText(c, lang, quoted);
      assert.deepEqual(view, noticeFromCode(code.restAt === undefined ? code : { ...code, restAt: own.length - (quoted ?? "").length }, own, false, null, lang), `${lang} ${code.key}`);
      if ((lang === "en" || lang === "ko") && !/[一-鿿]/u.test(tr(lang, code.key))) assert.ok(!/[一-鿿]/u.test(view.words), `${lang} ${code.key}: ${view.words}`);
    }
  }
});

test("each family says its words, its nested reasons first, in en", () => {
  const en = (code: NoticeCode, text = "⚠️ 某某", profiled = false, name: string | null = null) => noticeFromCode(code, text, profiled, name, "en");
  assert.deepEqual(en({ key: "station.notice.rateLimit", failed: true }), { failed: true, words: "Out of quota; continues when it refills" });
  assert.deepEqual(en({ key: "station.notice.cannotStartWhy", args: { why: { key: "station.failure.auth" } }, failed: true }), { failed: true, words: "Couldn't start the agent: Account authentication failed" });
  // a reason two deep, a module's name in it
  assert.equal(en({ key: "station.notice.cannotStartWhy", args: { why: { key: "station.move.sched.noItem", args: { item: { key: "station.move.called", args: { what: { key: "station.move.module.jobs" }, label: "deploy" } } } } }, failed: true })!.words,
    `Couldn't start the agent: ${tr("en", "station.move.sched.noItem", { item: tr("en", "station.move.called", { what: tr("en", "station.move.module.jobs"), label: "deploy" }) })}`.replace(/。\s*$/u, ""));
  // a provider's first line stays as it said it
  assert.equal(en({ key: "station.notice.failedWhy", args: { why: "上游错误：配额" }, failed: true })!.words, "This turn failed: 上游错误：配额");
  // a list joined as the reader joins one
  assert.equal(noticeFromCode({ key: "station.move.why.cannotRead", args: { path: { list: ["a", "b", "c"] }, count: 3 } }, "x", false, null, "zh")!.words, tr("zh", "station.move.why.cannotRead", { path: "a、b、c", count: 3 }));
  assert.equal(en({ key: "station.move.why.cannotRead", args: { path: { list: ["a", "b"] }, count: 2 } })!.words, tr("en", "station.move.why.cannotRead", { path: "a, b", count: 2 }));
  // a profile's: what went wrong with its name, then what to do
  assert.deepEqual(en({ key: "station.notice.auth", failed: true }, "⚠️ 账号认证失败：重新登录", true, "Work"), { failed: true, words: "Work sign-in failed", profileAction: "Sign in again" });
  assert.deepEqual(noticeFromCode({ key: "station.notice.refused", failed: true }, "⚠️ x", true, null, "ja"), { failed: true, words: tr("ja", "core-views.notice.regionRefused"), profileAction: tr("ja", "core-views.notice.setProxy") });
  // software: the pill's words
  assert.deepEqual(en({ key: "station.notice.cannotStartWhy", args: { why: { key: "station.updates.codexMissingHostChat" } }, failed: true }), { failed: true, words: "Couldn't start the agent: Codex is missing a component its tools need" });
  assert.deepEqual(noticeClassOf({ key: "station.notice.cannotStartWhy", args: { why: { key: "station.updates.codexMissingHostChat" } }, failed: true }, false), { external: false, software: { runtime: "codex", preferRepair: true } });
  // (only a start failure takes its reason's pill: a compact's with the same reason reads as main's text path does)
  const compact: NoticeCode = { key: "station.notice.compactFailed", args: { why: { key: "station.updates.codexMissingHostChat" } }, failed: true };
  const compactEn = `⚠️ ${render(compact, "en")}`;
  assert.deepEqual(en(compact), noticeOf(compactEn, false));
  assert.match(en(compact)!.words, /^Couldn't compact the context: Codex is missing a component its tools need/u);
  assert.equal(softwareNoticeTarget(en(compact)!.words), null);
  assert.deepEqual(noticeClassOf(compact, false), { external: false, software: null });
  assert.equal(en({ key: "station.notice.codexUpdateFailed", args: { why: "npm ERR! EACCES" }, failed: true })!.words, "Couldn't update Codex: npm ERR! EACCES");
  assert.equal(en({ key: "station.notice.codexUpdateFailed", args: { why: "" }, failed: true })!.words, "Couldn't update Codex");
  assert.deepEqual(noticeClassOf({ key: "station.notice.codexUpdateFailed", args: { why: { key: "station.notice.codexDifferentPath" } }, failed: true }, false)!.external, true);
  // overage: the pill, its short words and the whole line
  assert.deepEqual(en({ key: "station.notice.overageCredits", args: { profile: "cc1", credits: { key: "station.notice.creditsBalance", args: { balance: "12" } } } }, "账号「cc1」已开始使用积分，当前剩余 12 积分"), {
    failed: false, words: "“cc1” · using credits (12 left)", short: "Using credits (12 left)", lines: ["Account “cc1” is now using credits (12 credits remaining)"],
  });
  // a relay's mark; a quote after the station's own words, as it is
  assert.equal(en({ key: "station.relay.relayed", args: { who: "Ann", place: { key: "station.relay.threadIn", args: { place: "#dev" } } } }, "x")!.words, "↗ Ann relayed this chat to a thread in #dev");
  const cc = "Ann 在 still.fail 说：\n\n看一下。";
  assert.equal(en({ key: "station.cc.said", args: { who: "Ann" }, restAt: cc.indexOf("看") }, cc)!.words, `${tr("en", "station.cc.said", { who: "Ann" })}\n\n看一下`);
  // what failed said, apart
  assert.deepEqual(en({ key: "station.notice.failed", failed: true }, "⚠️ 本轮出错，回复即可重试\n\n```\nexit 1\n```"), { failed: true, words: "This turn failed; reply to retry", detail: "exit 1" });
});

test("a restAt out of the text is not used, the code still is", () => {
  const text = "Ann 说：\n\nhi";
  for (const restAt of [0, -1, 1.5, text.length + 1, "3"]) {
    const view = noticeFromCode({ key: "station.cc.said", args: { who: "Ann" }, restAt } as unknown as NoticeCode, text, false, null, "en");
    assert.deepEqual(view, { failed: false, words: tr("en", "station.cc.said", { who: "Ann" }) }, String(restAt));
  }
});

test("a code not valid whole is not used: the text is read as before", () => {
  const text = "⚠️ 额度已用完，恢复后自动继续";
  // (n codes nested in each other)
  const deep = (n: number): NoticeCode => (n === 1 ? { key: "station.failure.auth" } : { key: "station.notice.cannotStartWhy", args: { why: deep(n - 1) } });
  const bad: unknown[] = [
    null, "station.notice.rateLimit", [], { key: 1 },
    { key: "station.notice.nope" },
    { key: "core-views.notice.authFailed" },
    { key: "station" },
    { key: "station.notice.rateLimit", failed: false },
    { key: "station.notice.rateLimit", args: [] },
    { key: "station.notice.modelLimit" },
    { key: "station.notice.modelLimit", args: {} },
    { key: "station.notice.modelLimit", args: { model: "x", extra: "y" } },
    { key: "station.notice.modelLimit", args: { modell: "x" } },
    { key: "station.notice.modelLimit", args: { model: null } },
    { key: "station.notice.modelLimit", args: { model: true } },
    { key: "station.notice.modelLimit", args: { model: Number.NaN } },
    { key: "station.notice.modelLimit", args: { model: Infinity } },
    { key: "station.notice.modelLimit", args: { model: "x".repeat(4001) } },
    { key: "station.notice.modelLimit", args: { model: { list: Array.from({ length: 101 }, () => "a") } } },
    { key: "station.notice.modelLimit", args: { model: { list: ["a", 1] } } },
    { key: "station.notice.modelLimit", args: { model: { list: ["a"], more: 1 } } },
    { key: "station.notice.modelLimit", args: { model: { key: "station.notice.nope" } } },
    { key: "station.notice.cannotStartWhy", args: { why: { key: "station.notice.modelLimit" } } },
    deep(5),
    deep(6),
    // only the top-level code may say it failed or where the station's words begin; nothing else is a member
    { key: "station.notice.cannotStartWhy", args: { why: { key: "station.failure.auth", failed: true } } },
    { key: "station.notice.cannotStartWhy", args: { why: { key: "station.failure.auth", restAt: 3 } } },
    { key: "station.notice.cannotStartWhy", args: { why: { key: "station.failure.auth", extra: 1 } } },
    { key: "station.notice.rateLimit", failed: true, extra: 1 },
  ];
  for (const code of bad) {
    assert.equal(validCode(code), false, JSON.stringify(code));
    assert.equal(noticeFromCode(code, text, false, null, "en"), null, JSON.stringify(code));
    assert.equal(noticeClassOf(code, false), null, JSON.stringify(code));
    assert.deepEqual(noticeShown(text, code, false), noticeOf(text, false), JSON.stringify(code));
  }
  assert.equal(validCode(deep(1)), true);
  assert.equal(validCode(deep(4)), true);
  assert.equal(validCode(deep(5)), false);
  assert.equal(validCode({ key: "station.notice.modelLimit", args: { model: "x".repeat(4000) } }), true);
  assert.equal(validCode({ key: "station.notice.modelLimit", args: { model: { list: Array.from({ length: 100 }, () => "a") } } }), true);
  assert.equal(validCode({ key: "station.notice.modelLimit", args: { model: 4 } }), true);
  // none: the text, as before
  assert.deepEqual(noticeShown(text, undefined, false), noticeOf(text, false));
});

test("a message keeps its entry's code while its words are the ones it came with", () => {
  const code = { key: "station.notice.rateLimit", failed: true };
  const said = { n: 1, kind: "message", thread: 7, authorKind: "ember", author: "ember", text: "⚠️ 额度已用完，恢复后自动继续", noticeCode: code };
  assert.equal(merge([said])[0]!.noticeCode, code);
  assert.equal(merge([said, { n: 2, kind: "edit", target: 1, text: "⚠️ 其他" }])[0]!.noticeCode, undefined);
  const again = { key: "station.notice.network", failed: true };
  assert.equal(merge([said, { n: 2, kind: "edit", target: 1, text: "⚠️ 与模型服务的连接中断，回复即可重试", noticeCode: again }])[0]!.noticeCode, again);
  assert.equal(merge([{ ...said, noticeCode: "station.notice.rateLimit" }])[0]!.noticeCode, undefined);
});

test("a restAt that splits a surrogate pair is not used, the code still is", () => {
  const text = "Ann 说：\n\n😀x";
  const at = text.indexOf("😀");
  const code = (restAt: number) => ({ key: "station.cc.said", args: { who: "Ann" }, restAt }) as NoticeCode;
  const bare = { failed: false, words: tr("en", "station.cc.said", { who: "Ann" }) };
  assert.deepEqual(noticeFromCode(code(at + 1), text, false, null, "en"), bare);
  assert.equal(noticeFromCode(code(at), text, false, null, "en")!.words, `${bare.words}\n\n😀x`);
  assert.equal(validCode(code(at + 1)), true);
});

test("an overage pill is not made of a failed code, as the text path does not", () => {
  const code = { key: "station.notice.overageCredits", args: { profile: "cc1", credits: "5 CU" } };
  const pill = noticeFromCode(code, "x", false, null, "en")!;
  assert.ok(pill.short !== undefined && pill.lines !== undefined);
  const failed = noticeFromCode({ ...code, failed: true }, "⚠️ x", false, null, "en")!;
  assert.equal(failed.failed, true);
  assert.equal(failed.short, undefined);
  assert.equal(failed.lines, undefined);
});

test("a code's validity is said once per object and stays correct", () => {
  const code = { key: "station.notice.rateLimit", failed: true };
  assert.equal(validCode(code), true);
  assert.equal(validCode(code), true);
  const bad = { key: "station.notice.nope" };
  assert.equal(validCode(bad), false);
  assert.equal(validCode(bad), false);
});

test("an empty args is no code's, as the stations have it: a key with no values leaves args out", () => {
  assert.equal(validCode({ key: "station.notice.stopped" }), true);
  assert.equal(validCode({ key: "station.notice.stopped", args: {} }), false);
});

test("opened-chat notices are marked openedChat in both coded and legacy paths", () => {
  assert.equal(noticeFromCode({ key: "station.session.opened", args: { chat: "[t](https://app.still.fail/o/w/s/c)" } }, "x", false, null, "zh")!.openedChat, true);
  assert.equal(noticeFromCode({ key: "station.session.openedForPerson", args: { chat: "[t](https://app.still.fail/o/w/s/c)" } }, "x", false, null, "en")!.openedChat, true);
  assert.equal(noticeFromCode({ key: "station.notice.rateLimit", failed: true }, "⚠️ x", false, null, "zh")!.openedChat, undefined);
  assert.equal(noticeOf("已创建对话：[子任务](https://app.still.fail/o/w/s/c)", false).openedChat, true);
  assert.equal(noticeOf("Opened a chat for you: [sub](https://app.still.fail/o/w/s/c)", false).openedChat, true);
  assert.equal(noticeOf("⚠️ 已创建对话：[子任务](https://app.still.fail/o/w/s/c)", false).openedChat, undefined);
  assert.equal(noticeOf("已压缩上下文", false).openedChat, undefined);
});
