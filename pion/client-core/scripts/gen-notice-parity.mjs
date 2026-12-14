// Writes pion/client-core/packages/views/src/notice_parity_test.pion: the TypeScript core's answers (`notice.ts`,
// `refLinks.ts`) to the same inputs, kept in the test so `pionc test` checks the Pion port against them. Run after
// either changes (`node pion/client-core/scripts/gen-notice-parity.mjs`; `--check` says whether the test is current).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const check = process.argv.includes("--check");
const { noticeOf, softwareNoticeTarget, isExternalFailure } = await import(path.join(root, "client/core-ts/src/notice.ts"));
const { linkTo, isChatLink } = await import(path.join(root, "client/core-ts/src/refLinks.ts"));
const langs = ["zh", "zh-TW", "en", "ja", "ko"];
const fillVals = { name: "Claude Code", model: "Opus 5.5", profile: "cc1", runtime: "Claude Code", station: "st1", here: "st1", there: "st2", item: "job-1", why: "unexpected EOF", active: "8", cap: "8", left: "60,822.81", account: "a@example.com" };
const fill = (tpl, vars = {}) => tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? fillVals[k] ?? "X1");
const texts = new Set();
for (const lang of langs) {
  const cat = JSON.parse(fs.readFileSync(path.join(root, `client/i18n/catalog/${lang}/station.json`), "utf8"));
  for (const [k, v] of Object.entries(cat)) {
    if (!/^station\.(notice|failure|context|move\.stopped)/.test(k)) continue;
    const t = fill(v);
    texts.add(`⚠️ ${t}`);
    if (lang === "zh" || lang === "en") texts.add(t);
  }
  for (const r of ["auth", "refused", "blocked", "denied", "rateLimit", "overloaded", "context", "network"]) {
    texts.add(`⚠️ ${fill(cat["station.notice.cannotStartWhy"], { why: cat[`station.failure.${r}`] })}`);
    texts.add(`⚠️ ${fill(cat["station.notice.compactFailed"], { why: cat[`station.failure.${r}`] })}`);
  }
  texts.add(`⚠️ ${fill(cat["station.notice.compactFailed"], { why: cat["station.context.tooShort"] })}`);
  for (const key of ["station.notice.accountCapPaused", "station.notice.accountCapProtectionPaused"]) {
    texts.add(fill(cat[key], { profile: "alice@example.com", active: "3", cap: "12" }));
    texts.add(`⚠️ ${fill(cat[key], { profile: "alice@example.com", active: "3", cap: "12" })}`);
  }
}
// notice.ts's own literals: each table's words as said, as words alone and wrapped
const src = fs.readFileSync(path.join(root, "client/core-ts/src/notice.ts"), "utf8");
for (const m of src.matchAll(/^\s+"([^"\n]+)",$/gm)) {
  texts.add(`⚠️ ${m[1]}`);
  if ([...m[1]].length <= 16) { texts.add(`⚠️ 无法启动 agent：${m[1]}`); texts.add(`⚠️ Couldn't compact the context: ${m[1]}`); }
}
const extra = [
  "⚠️ 运行失败：额度用完了。", "已切换模型", "⚠️ 登录 Work 失败：令牌过期。 ", "登录失败",
  "账号「lin@example.com」已开始使用积分，当前剩余 60,822.81 积分", "账号「a」已开始使用积分（不限额）",
  "帳號「a」已開始使用點數，目前剩餘 12 點", "帳號「a」已開始使用點數（不限額）",
  "Account “lin@example.com” is now using credits (60,822.81 credits remaining)", "Account “a” is now using credits (unlimited)",
  "アカウント「a」でクレジットの使用を開始しました（残り 5 クレジット）", "アカウント「a」でクレジットの使用を開始しました（無制限）",
  "계정 \"a\"에서 크레딧 사용을 시작했습니다 (잔액 5 크레딧)", "계정 \"a\"에서 크레딧 사용을 시작했습니다 (무제한)",
  "⏳ 已进入排队：当前可用账号「alice@example.com」已达并发上限（8/8 个运行中会话），有空位后将自动启动。点击「重试」或直接回复即可插队立即启动，也可在账号设置中调整并发上限。",
  "⏳ 已进入排队：当前可用账号「alice@example.com」处于新号保护期（8/8 个运行中会话）。为避免新接入的订阅账号初期高并发触发风控或封号，系统默认限制并发，有空位后将自动启动。点击「重试」或直接回复即可插队立即启动，也可在账号设置页一键关闭新号保护或调整上限。",
  "⏳ Queued: available account “alice@example.com” is at its concurrency limit (8/8 running sessions) and will start automatically when a slot opens. Tap Retry or reply to jump the queue and start now, or adjust the limit in account settings.",
  "⏳ 待機中：利用可能なアカウント「alice@example.com」が同時実行数の上限（実行中セッション 8/8）に達しているため、空き次第自動的に開始します。",
  "⏳ 대기열 등록됨: 사용 가능한 계정 “alice@example.com”이(가) 동시 실행 한도(8/8개 세션 실행 중)에 도달하여 자리가 나면 자동으로 시작됩니다.",
  "排队中：账号「a「b」c」已达并发上限（1/2）", "⚠️ 排队中：账号「a」已达并发上限（1/2）",
  "⚠️ 模型服务拒绝了请求（403），未说明原因\n\n```\nunexpected status 403 Forbidden: Unknown error\n```",
  "⚠️ 模型服务拒绝了请求（403），未说明原因\n\n```\n\n```", "⚠️ a\n\n```\nx\n\n```  \n", "⚠️ a\n\n```\none\n```\n\n```\ntwo\n```",
  "⚠️ a\n\n```\n```", "⚠️ a\n\n```x\n```", "a\n\n```\nb\n``` tail",
  "⚠️ Willow's codex sign-in expired: sign in again in Settings", "Sign-in failed", "⚠️ 账号认证失败：在 Profile 中重新登录",
  "⚠️ 😀登录：失败", "⚠️ 😀 x: y", "⚠️账号认证失败", "⚠ 账号认证失败", "⚠️　 账号认证失败。　", "⚠️ a。。", "⚠️ 。",
  "⚠️ Codex 更新失败：网络错误，请在 station 的软件设置中检查 Codex", "⚠️ Codex 更新失败：", "⚠️ Codex 更新失败",
  "⚠️ Couldn't update Codex: network down. Check Codex in this station's software settings.", "⚠️ Couldn't update Codex: x.", "⚠️ Couldn't update Codex",
  "⚠️ 无法启动 agent: Codex 缺少执行组件，无法使用工具", "⚠️ Couldn't start the agent:Codex is missing a component its tools need.",
  "⚠️ 本轮出错：额度已用完，恢复后自动继续", "⚠️ Turn failed: x limit reached", "⚠️ GPT limit reached", "⚠️ a: GPT limit reached",
  "⚠️ 这个账号的 Opus 额度已用完", "⚠️ 账号 cc1（Claude Code）登录已失效，请重新登录", "⚠️ 계정 cc1(Claude Code) 로그인이 만료되었습니다",
  "", "⚠️", "⚠️ ", "plain\nmulti line", "⚠️ x\r\ny",
];
for (const t of extra) texts.add(t);
const out = [];
for (const t of texts) {
  const said = /^(⚠️ )?(账号认证失败|Sign-in failed|模型服务不支持|The provider doesn't serve)/.test(t);
  const linked = (t.includes("：") || t.includes(": ")) && t.length < 60;
  for (const [p, n] of [[false, null], [true, null], [true, "Gemini-Pro"], [true, ""]]) {
    if (p && !said && !(linked && n === null)) continue;
    const nt = noticeOf(t, p, n);
    const sw = softwareNoticeTarget(nt.words);
    out.push([{ t, p, n }, { n: nt, e: isExternalFailure(nt.words, nt.profileAction), s: sw }]);
  }
}
const links = [
  "/w/ws/s/st/chats/7", "https://app.still.fail/w/ws/s/st/chats/7/?history=k2", "https://app.still.fail/o/ws/st/k1?history=k2",
  "https://app.still.fail/o/ws/st/k1?service=job_1", "https://app.still.fail/o/ws/st/k1?a=1&service=job%201", "https://app.still.fail/o/ws/st/k1?service=",
  "https://app.still.fail/o/ws/st/k1?services=x", "https://app.still.fail/o/ws/st/k1?service=%E0%A4%A", "/o/ws1/st1/c-1?service=job_1#x",
  "https://app.still.fail/o/ws/st", "https://example.com/chats/", "https://app.still.fail/o/ws1/st1/c-1?service=job_1",
  "https://app.still.fail/w/ws1/s/st1/screen/browser%3Atab1", "https://app.still.fail/w/ws1/s/st1/terminal/term-1", "/w/ws1/s/st1/adb",
  "/w/ws1/s/st1/adb/", "/w/ws%ZZ/s/st1/adb", "https://github.com/a/b/pull/12?x=1", "https://GitHub.com/a/b/Issues/3", "https://github.com/a/b/issues/3x",
  "https://github.com/a/b/actions/runs/123/attempts/2", "https://github.com/a/b/actions/runs/123/", "https://www.github.com/a/b/pull/1",
  "https://app.still.fail/w/ws/s/st/chats/7/screen/x", "https://x.com/w/ws/s/st/chats/7#frag", "https://example.com/a", "", "/chats/a b",
  "https://app.still.fail/o/w s/st/k", "https://app.still.fail/w/ws/s/st/screen/a%2Fb", "http://h/w/ws/s/st/terminal/t/",
  "https://app.stillfail/o/ws/st/k1", "https://accounts.google.com/o/oauth2/auth?x=1",
  "https://app.still.fail/O/ws/st/k1", "HTTPS://app.still.fail/o/ws/st/k1?service=preview",
  "HTTPS://APP.YOUDID.WTF/o/ws/st/k1", "https://app.still.fail/o/a?next=evil.com/b/c",
];
const lout = links.map((h) => [h, { to: linkTo(h), chat: isChatLink(h) }]);
const lit = (s) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t") + '"';
let pion = `// The TypeScript core's answers to the same inputs (\`client/core-ts/src/notice.ts\` \`noticeOf\`, \`softwareNoticeTarget\`,
// \`isExternalFailure\`; \`client/core-ts/src/refLinks.ts\` \`linkTo\`, \`isChatLink\`), as it gave them: every notice, failure and
// context line of the five station catalogs, each table's words of \`notice.ts\`, and the cases its tests name. Written by
// \`node pion/client-core/scripts/gen-notice-parity.mjs\`; never edit it.

import "base_codec"

fn np_must(ok : Bool, what : String) -> Unit {
  if !ok {
    panic(what)
  }
}

fn np_parse(s : String) -> base_codec::Json {
  match base_codec::json_parse(s) {
    base_codec::JsonParseResult::Ok(j) => j
    base_codec::JsonParseResult::Err(e) => panic("bad JSON: " + e)
  }
}

let NOTICE_PARITY : Array[(String, String)] = [
${out.map(([i, o]) => `  (${lit(JSON.stringify(i))}, ${lit(JSON.stringify(o))}),`).join("\n")}
]

let LINK_PARITY : Array[(String, String)] = [
${lout.map(([h, o]) => `  (${lit(h)}, ${lit(JSON.stringify(o))}),`).join("\n")}
]

test "notice_of, software_notice_target and is_external_failure say what notice.ts says, on every vector" {
  for v in NOTICE_PARITY {
    let i = np_parse(v.0)
    let name = match base_codec::json_get(i, "n") {
      Some(base_codec::Json::Str(s)) => Some(s)
      _ => None
    }
    let n = notice_of(j_str(i, "t"), j_bool(i, "p"), profile_name=name)
    let sw = match software_notice_target(j_str(n, "words")) {
      Some(t) => base_codec::json_obj([
        ("runtime", base_codec::json_str(t.runtime)),
        ("preferRepair", base_codec::json_bool(t.prefer_repair)),
        ("words", base_codec::json_str(t.words)),
      ])
      None => base_codec::json_null()
    }
    let got = base_codec::json_stringify(base_codec::json_obj([
      ("n", n),
      ("e", base_codec::json_bool(is_external_failure(j_str(n, "words"), profile_action=j_opt_str(n, "profileAction")))),
      ("s", sw),
    ]))
    let want = base_codec::json_stringify(np_parse(v.1))
    np_must(got == want, "notice " + v.0 + ": got " + got + ", TypeScript " + want)
  }
}

test "link_to and is_chat_link say what refLinks.ts says, a web service's link no chat's" {
  for v in LINK_PARITY {
    let to = match link_to(v.0) {
      Some(t) => t
      None => base_codec::json_null()
    }
    let got = base_codec::json_stringify(base_codec::json_obj([("to", to), ("chat", base_codec::json_bool(is_chat_link(v.0)))]))
    let want = base_codec::json_stringify(np_parse(v.1))
    np_must(got == want, "link " + v.0 + ": got " + got + ", TypeScript " + want)
  }
}
`;
const target = path.join(root, "pion/client-core/packages/views/src/notice_parity_test.pion");
if (check) {
  if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== pion) {
    console.error(`${path.relative(root, target)} is not what notice.ts and refLinks.ts say now: run node pion/client-core/scripts/gen-notice-parity.mjs`);
    process.exit(1);
  }
} else {
  fs.writeFileSync(target, pion);
}
console.log(`${out.length} notice vectors, ${lout.length} links${check ? ": current" : ""}`);
