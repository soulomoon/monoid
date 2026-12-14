// FROZEN: the text-matching regexes and phrase tables here read only entries from before notice codes and from older
// stations. Add no new regex: every new station notice is coded (client/i18n/notice-code.ts) and rendered by
// notice-code.ts.
// still.fail's own notices in a chat, as the clients draw them (the web's Chat.tsx SystemNotice, the desktop's
// sfdesk/message.mbt): self-contained, for the web's demo core too.
import { tr, type Lang } from "./i18n.ts";

/** What a notice about a profile says to do, as the station words it now and before (station.json `station.notice.auth`,
 * `station.notice.refused`; before 2026-11-19 they ended in 在 Profile 中…, in the profile), and as a pill says it: what
 * went wrong, its profile named where it is known, then the action that opens that profile's page. */
const PROFILE_ACTIONS: { said: string[]; words: (name: string | null) => string; action: string }[] = [
  { said: ["账号认证失败：在 Profile 中重新登录", "账号认证失败：重新登录", "账号认证失败"], words: (name) => (name !== null ? `「${name}」认证失败` : "账号认证失败"), action: "重新登录" },
  { said: ["Sign-in failed: sign in again in the profile", "Sign-in failed: sign in again", "Sign-in failed"], words: (name) => (name !== null ? `${name} sign-in failed` : "Sign-in failed"), action: "Sign in again" },
  { said: ["模型服务不支持此 station 所在地区：在 Profile 中设置代理", "模型服务不支持此 station 所在地区：设置代理", "模型服务不支持此 station 所在地区"], words: () => "模型服务不支持此 station 所在地区", action: "设置代理" },
  { said: ["The provider doesn't serve this station's region: set a proxy in the profile", "The provider doesn't serve this station's region: set a proxy", "The provider doesn't serve this station's region"], words: () => "The provider doesn't serve this station's region", action: "Set proxy" },
];

const SOFTWARE_NOTICES: { match: RegExp; runtime: string; preferRepair: boolean; words: (m: RegExpExecArray) => string }[] = [
  {
    match: /^无法启动 agent[:：]\s*Codex 缺少执行组件，无法使用工具(?:。请在这台 station 的软件设置中检查并修复 Codex 安装)?$/u,
    runtime: "codex",
    preferRepair: true,
    words: () => "无法启动 agent：Codex 缺少执行组件，无法使用工具",
  },
  {
    match: /^Couldn't start the agent:\s*Codex is missing a component its tools need(?:\.\s*Check and repair its installation in this station's software settings)?\.?$/u,
    runtime: "codex",
    preferRepair: true,
    words: () => "Couldn't start the agent: Codex is missing a component its tools need",
  },
  {
    match: /^Codex 更新后仍不支持此模型(?:，请在 station 的软件设置中检查 Codex)?$/u,
    runtime: "codex",
    preferRepair: false,
    words: () => "Codex 更新后仍不支持此模型",
  },
  {
    match: /^Codex still doesn't support this model after the update(?:\.\s*Check Codex in this station's software settings)?\.?$/u,
    runtime: "codex",
    preferRepair: false,
    words: () => "Codex still doesn't support this model after the update",
  },
  {
    match: /^无法确认更新后的 Codex 版本(?:，请在 station 的软件设置中检查)?$/u,
    runtime: "codex",
    preferRepair: false,
    words: () => "无法确认更新后的 Codex 版本",
  },
  {
    match: /^Couldn't verify the updated Codex version(?:\.\s*Check this station's software settings)?\.?$/u,
    runtime: "codex",
    preferRepair: false,
    words: () => "Couldn't verify the updated Codex version",
  },
  {
    match: /^没有可用的更新版本(?:，请在 station 的软件设置中检查 Codex)?$/u,
    runtime: "codex",
    preferRepair: false,
    words: () => "没有可用的更新版本",
  },
  {
    match: /^No newer Codex version is available(?:\.\s*Check this station's software settings)?\.?$/u,
    runtime: "codex",
    preferRepair: false,
    words: () => "No newer Codex version is available",
  },
  {
    match: /^Codex 更新失败(?:[:：]\s*(.+))?$/u,
    runtime: "codex",
    preferRepair: false,
    words: (m) => {
      const why = (m[1] ?? "").replace(/，请在 station 的软件设置中检查(?: Codex)?$/u, "").trim();
      return why !== "" ? `Codex 更新失败：${why}` : "Codex 更新失败";
    },
  },
  {
    match: /^Couldn't update Codex(?::\s*(.+))?$/u,
    runtime: "codex",
    preferRepair: false,
    words: (m) => {
      const why = (m[1] ?? "").replace(/\.\s*Check(?: Codex in)? this station's software settings\.?$/u, "").replace(/\.$/u, "").trim();
      return why !== "" ? `Couldn't update Codex: ${why}` : "Couldn't update Codex";
    },
  },
];

/** Recognises a failure notice about a runtime's installation or version (both current and legacy station copy),
 * returning the runtime id, whether repair is preferred over update, and the concise pill wording. */
export function softwareNoticeTarget(words: string): { runtime: string; preferRepair: boolean; words: string } | null {
  for (const entry of SOFTWARE_NOTICES) {
    const m = entry.match.exec(words);
    if (m !== null) return { runtime: entry.runtime, preferRepair: entry.preferRepair, words: entry.words(m) };
  }
  return null;
}

/** Exact failure-notice lines (after `⚠️ ` and trailing `。` are stripped) that are clearly external (quota, auth,
 * region/proxy, provider firewall/403, overload, network, context limit/refusal, or external Codex path) rather than a
 * still.fail bug. Covers all five catalog languages (`zh`, `en`, `zh-TW`, `ja`, `ko`) and legacy wording. */
const EXTERNAL_FAILURE_EXACT = new Set<string>([
  // rateLimit
  "额度已用完，恢复后自动继续",
  "Out of quota; continues when it refills",
  "額度已用完，恢復後自動繼續",
  "利用枠の上限に達しました。回復後に自動で続行します",
  "한도를 모두 사용했습니다. 초기화되면 자동으로 계속됩니다",
  // limitShownAccount
  "这个账号的额度已用完",
  "Account quota reached",
  "這個帳號的額度已用完",
  "このアカウントの利用枠に達しました",
  "계정 한도에 도달함",
  // auth (current and legacy)
  "账号认证失败：重新登录",
  "账号认证失败：在 Profile 中重新登录",
  "账号认证失败",
  "Sign-in failed: sign in again",
  "Sign-in failed: sign in again in the profile",
  "Sign-in failed",
  "帳號驗證失敗：重新登入",
  "認証に失敗しました：再度サインインしてください",
  "계정 인증 실패: 다시 로그인",
  // refused (current and legacy)
  "模型服务不支持此 station 所在地区：设置代理",
  "模型服务不支持此 station 所在地区：在 Profile 中设置代理",
  "模型服务不支持此 station 所在地区",
  "The provider doesn't serve this station's region: set a proxy",
  "The provider doesn't serve this station's region: set a proxy in the profile",
  "The provider doesn't serve this station's region",
  "模型服務不支援此 station 所在地區：設定代理伺服器",
  "モデルサービスがこの station の地域に対応していません：プロキシを設定してください",
  "모델 서비스가 이 station의 지역을 지원하지 않습니다: 프록시 설정",
  // blocked
  "模型服务的防火墙拦截了此 station 的网络出口，换一个出口后重试",
  "The provider's firewall blocked this station's network; retry from another one",
  "模型服務的防火牆攔截了此 station 的網路出口，請更換出口後重試",
  "モデルプロバイダーのファイアウォールがこの station のネットワークをブロックしました。別のネットワークから再試行してください",
  "모델 제공자의 방화벽이 이 station의 네트워크를 차단했습니다. 다른 네트워크로 변경한 후 다시 시도하세요",
  // denied
  "模型服务拒绝了请求（403），未说明原因",
  "The provider refused the request (403) without saying why",
  "模型服務拒絕了請求（403），未說明原因",
  "モデルプロバイダーが理由を示さずリクエストを拒否しました（403）",
  "모델 제공자가 이유 설명 없이 요청을 거부했습니다(403)",
  // overloaded
  "模型满载，自动重试，与额度无关",
  "Model busy; retrying (not quota)",
  "模型滿載，自動重試，與額度無關",
  "モデルが混雑しているため自動再試行します（利用枠とは無関係です）",
  "모델 과부하로 자동 재시도 중 (한도 무관)",
  // network
  "与模型服务的连接中断，回复即可重试",
  "Connection lost; reply to retry",
  "與模型服務的連線中斷，回覆即可重試",
  "モデルサービスとの接続が切断されました。返信すると再試行します",
  "모델 서비스와의 연결이 끊겼습니다. 답장하면 다시 시도합니다",
  // context
  "对话超出上下文上限，压缩后再试",
  "Over the context limit; compact, then retry",
  "對話超出上下文上限，請壓縮後再試",
  "コンテキストの上限を超えました。圧縮してから再試行してください",
  "대화가 컨텍스트 한도를 초과했습니다. 압축한 후 다시 시도하세요",
  // station.context.{busy,held,empty} (direct refusal notices on compact/clear)
  "当前任务运行中，停止后再试",
  "A task is running; stop it and try again",
  "目前任務執行中，請停止後再試",
  "タスクが実行中です。停止してからもう一度お試しください",
  "작업이 실행 중입니다. 중지한 후 다시 시도하세요",
  "此 station 当前无法运行 agent",
  "This station can't run agents right now",
  "此 station 目前無法執行 agent",
  "この station では現在 agent を実行できません",
  "현재 이 station에서 agent를 실행할 수 없습니다",
  "暂无上下文",
  "No context yet",
  "尚無上下文",
  "コンテキストはまだありません",
  "아직 컨텍스트 없음",
  // codexDifferentPath
  "此 Profile 使用的 Codex 与软件设置中的安装不同，无法在此更新",
  "This profile uses a different Codex installation from software settings, so it cannot be updated here",
  "此 Profile 使用的 Codex 與軟體設定中的安裝不同，無法在此更新",
  "この Profile はソフトウェア設定とは別の Codex インストールを使用しているため、ここでは更新できません",
  "이 Profile은 소프트웨어 설정과 다른 Codex 설치본을 사용하므로 여기서 업데이트할 수 없습니다",
]);

const EXTERNAL_FAILURE_PREFIXES = [
  // legacy SPENT_BEFORE
  "已达到额度或速率限制",
  "Hit a usage or rate limit",
  // legacy overloaded
  "模型暂时满载，与账号额度无关",
  "The model is at capacity right now",
  // reassignNone / reassignPinned
  "没有别的账号能接手，额度恢复后自动继续",
  "这个对话固定在这个账号上，没有换号，额度恢复后自动继续",
  "No other account can take it over; continues when the quota refills",
  "This chat is kept to its account, so it was not moved; continues when the quota refills",
  "沒有別的帳號能接手，額度恢復後自動繼續",
  "這個對話固定在這個帳號上，沒有換號，額度恢復後自動繼續",
  "引き継げる別のアカウントがないため、利用枠の回復後に自動で続行します",
  "このチャットはこのアカウントに固定されているため切り替えませんでした。利用枠の回復後に自動で続行します",
  "인계받을 다른 계정이 없어 한도가 회복되면 자동으로 계속됩니다",
  "이 대화는 현재 계정에 고정되어 있어 계정을 전환하지 않았으며, 한도가 회복되면 자동으로 계속됩니다",
];

const EXTERNAL_FAILURE_SUFFIXES = [
  // modelLimit
  " 自身限额已用完（非账号额度），恢复后自动继续",
  "'s limit is spent, not your quota; resumes on refill",
  " 自身限額已用完（非帳號額度），恢復後自動繼續",
  " 自体の制限に達しました（アカウントの利用枠ではありません）。回復後に自動で続行します",
  " 자체 한도를 모두 사용했습니다(계정 한도 아님). 초기화되면 자동으로 계속됩니다",
  // station.context.cannotCompact
  " 不支持压缩上下文",
  " can't compact its context",
  " 不支援壓縮上下文",
  " はコンテキストの圧縮に対応していません",
  "은(는) 컨텍스트 압축을 지원하지 않습니다",
];

const REPORTABLE_WRAPPED_PREFIXES = [
  // station.notice.failedWhy / modelWhy
  "本轮出错：",
  "This turn failed: ",
  "Turn failed: ",
  "本輪出錯：",
  "このターンでエラーが発生しました：",
  "이번 턴에 오류가 발생했습니다: ",
  "模型服务出错：",
  "The model failed: ",
  "模型服務發生錯誤：",
  "モデルサービスでエラーが発生しました：",
  "모델 서비스 오류: ",
];

const EXTERNAL_FAILURE_PATTERNS = [
  // limitShown (guard against wrapped colons so generic errors ending in "limit reached" stay reportable)
  /^这个账号的 .+ 额度已用完$/u,
  /^[^:：]+ limit reached$/u,
  /^這個帳號的 .+ 額度已用完$/u,
  /^このアカウントの .+ 利用枠に達しました$/u,
  /^[^:：]+ 한도에 도달함$/u,
  // profileLogin / profileRestricted
  /^账号 .+（.+）(?:登录已失效，请重新登录|已被服务商限制)/u,
  /^Account .+ \(.+\) (?:signed out; please sign in again|is restricted by the provider)/u,
  /^帳號 .+（.+）(?:登入已失效，請重新登入|已被服務商限制)/u,
  /^アカウント .+（.+）(?:はサインアウトされています|はプロバイダにより制限されています)/u,
  /^계정 .+ ?\(.+\)(?: 로그인이 만료되었습니다|이 서비스 제공자에 의해 제한되었습니다)/u,
  // station.move.stoppedChat / stoppedChatHere
  /^这个对话在「.+」上暂停了：它在等「.+」/u,
  /^This chat is stopped on 「.+」: it waits for 「.+」/u,
  /^這個對話在「.+」上暫停了：它在等「.+」/u,
  /^このチャットは「.+」で一時停止しています：/u,
  /^이 대화는 “.+”에서 일시 중지되었습니다: /u,
];

const CANNOT_START_PREFIXES = [
  "无法启动 agent：",
  "Couldn't start the agent: ",
  "無法啟動 agent：",
  "agent を起動できませんでした：",
  "agent를 시작할 수 없습니다: ",
];

const COMPACT_FAILED_PREFIXES = [
  "无法压缩上下文：",
  "Couldn't compact the context: ",
  "無法壓縮上下文：",
  "コンテキストを圧縮できませんでした：",
  "컨텍스트를 압축할 수 없습니다: ",
];

// External reasons that remain clearly external even when wrapped in `cannotStartWhy` (excludes `network`, because
// `runtime.ts` NETWORK matches local station startup timeouts / ECONNREFUSED / EPIPE).
const EXTERNAL_START_REASONS = new Set<string>([
  // station.failure.{auth,refused,blocked,denied,rateLimit,overloaded,context}
  "账号认证失败",
  "所在地区不受模型服务支持",
  "网络出口被模型服务拦截",
  "模型服务拒绝了请求",
  "已达到额度或速率限制",
  "模型繁忙",
  "对话超出模型的上下文上限",
  "Account authentication failed",
  "The provider doesn't serve this region",
  "Blocked by the provider's firewall",
  "The provider refused the request",
  "Hit a usage or rate limit",
  "The model is busy",
  "The conversation exceeds the model's context limit",
  "帳號驗證失敗",
  "所在地區不受模型服務支援",
  "網路出口遭模型服務攔截",
  "模型服務拒絕了請求",
  "已達到額度或速率限制",
  "模型忙碌中",
  "對話超出模型的上下文上限",
  "アカウント認証に失敗しました",
  "お使いの地域はモデルプロバイダーの対象外です",
  "モデルプロバイダーのファイアウォールによりブロックされました",
  "モデルプロバイダーがリクエストを拒否しました",
  "利用枠またはレート制限に達しました",
  "モデルが混雑しています",
  "チャットがモデルのコンテキスト上限を超えています",
  "계정 인증 실패",
  "모델 제공자가 지원하지 않는 지역입니다",
  "모델 제공자의 방화벽에 의해 차단됨",
  "모델 제공자가 요청을 거부함",
  "한도 또는 속도 제한에 도달함",
  "모델이 혼잡합니다",
  "대화가 모델의 컨텍스트 한도를 초과함",
]);

const EXTERNAL_COMPACT_REASONS = new Set<string>([
  ...EXTERNAL_START_REASONS,
  // station.context.tooShort (network stays reportable here too: `compactFailed` uses `failureOf`, which matches local timeouts)
  "对话内容太少",
  "there isn't enough in the conversation yet",
  "對話內容太少",
  "チャットの内容がまだ少なすぎます",
  "대화 내용이 아직 너무 적습니다",
]);

/** Whether a failure notice is clearly an external/account/quota/network/context issue rather than a still.fail bug,
 * so the chat should never offer `· 上报` on it. */
export function isExternalFailure(words: string, profileAction?: string | null): boolean {
  if (typeof profileAction === "string" && profileAction !== "") return true;
  if (REPORTABLE_WRAPPED_PREFIXES.some((p) => words.startsWith(p))) return false;
  for (const prefix of CANNOT_START_PREFIXES) {
    if (words.startsWith(prefix)) return EXTERNAL_START_REASONS.has(words.slice(prefix.length));
  }
  for (const prefix of COMPACT_FAILED_PREFIXES) {
    if (words.startsWith(prefix)) return EXTERNAL_COMPACT_REASONS.has(words.slice(prefix.length));
  }
  if (EXTERNAL_FAILURE_EXACT.has(words)) return true;
  if (EXTERNAL_FAILURE_PREFIXES.some((p) => words.startsWith(p))) return true;
  if (EXTERNAL_FAILURE_SUFFIXES.some((s) => words.endsWith(s))) return true;
  if (EXTERNAL_FAILURE_PATTERNS.some((re) => re.test(words))) return true;
  return false;
}

const OVERAGE_NOTICES: { match: RegExp; words: (m: RegExpExecArray) => string; short: (m: RegExpExecArray) => string }[] = [
  {
    match: /^账号「(.+)」已开始使用积分，当前剩余 (.+)$/u,
    words: (m) => `「${m[1]!}」已开始使用积分 · 剩余 ${m[2]!}`,
    short: (m) => `已开始使用积分 · 剩余 ${m[2]!}`,
  },
  {
    match: /^账号「(.+)」已开始使用积分（不限额）$/u,
    words: (m) => `「${m[1]!}」已开始使用积分（不限额）`,
    short: () => "已开始使用积分（不限额）",
  },
  {
    match: /^帳號「(.+)」已開始使用點數，目前剩餘 (.+)$/u,
    words: (m) => `「${m[1]!}」已開始使用點數 · 剩餘 ${m[2]!}`,
    short: (m) => `已開始使用點數 · 剩餘 ${m[2]!}`,
  },
  {
    match: /^帳號「(.+)」已開始使用點數（不限額）$/u,
    words: (m) => `「${m[1]!}」已開始使用點數（不限額）`,
    short: () => "已開始使用點數（不限額）",
  },
  {
    match: /^Account “(.+)” is now using credits \((.+) remaining\)$/u,
    words: (m) => `“${m[1]!}” · using credits (${m[2]!.replace(/\s+credits$/u, "")} left)`,
    short: (m) => `Using credits (${m[2]!.replace(/\s+credits$/u, "")} left)`,
  },
  {
    match: /^Account “(.+)” is now using credits \(unlimited\)$/u,
    words: (m) => `“${m[1]!}” · using credits (unlimited)`,
    short: () => "Using credits (unlimited)",
  },
  {
    match: /^アカウント「(.+)」でクレジットの使用を開始しました（残り (.+)）$/u,
    words: (m) => `「${m[1]!}」クレジット使用開始 · 残り ${m[2]!}`,
    short: (m) => `クレジット使用開始 · 残り ${m[2]!}`,
  },
  {
    match: /^アカウント「(.+)」でクレジットの使用を開始しました（無制限）$/u,
    words: (m) => `「${m[1]!}」クレジット使用開始（無制限）`,
    short: () => "クレジット使用開始（無制限）",
  },
  {
    match: /^계정 "(.+)"에서 크레딧 사용을 시작했습니다 \(잔액 (.+)\)$/u,
    words: (m) => `"${m[1]!}" 크레딧 사용 시작 · 잔액 ${m[2]!}`,
    short: (m) => `크레딧 사용 시작 · 잔액 ${m[2]!}`,
  },
  {
    match: /^계정 "(.+)"에서 크레딧 사용을 시작했습니다 \(무제한\)$/u,
    words: (m) => `"${m[1]!}" 크레딧 사용 시작 (무제한)`,
    short: () => "크레딧 사용 시작 (무제한)",
  },
];

function overageNoticeOf(words: string): { words: string; short: string; lines: string[] } | null {
  for (const entry of OVERAGE_NOTICES) {
    const m = entry.match.exec(words);
    if (m !== null) return { words: entry.words(m), short: entry.short(m), lines: [words] };
  }
  return null;
}

const ACCOUNT_CAP_NOTICES: { match: RegExp; lang: Lang; protection: boolean }[] = [
  // non-ui: input matcher for station account-cap notice (zh, current and legacy)
  { match: /^(?:⏳\s*)?(?:排队中|已进入排队)：(?:当前可用)?账号「(.+)」已达并发上限（(\d+)\/(\d+)(?: 个运行中会话)?）/u, lang: "zh", protection: false },
  // non-ui: input matcher for station account-cap notice (zh protection, current and legacy)
  { match: /^(?:⏳\s*)?(?:排队中|已进入排队)：(?:当前可用)?账号「(.+)」处于新号保护期（(\d+)\/(\d+)(?: 个运行中会话)?）/u, lang: "zh", protection: true },
  // non-ui: input matcher for station account-cap notice (zh-TW, current and legacy)
  { match: /^(?:⏳\s*)?(?:排隊中|已進入排隊)：(?:目前可用)?帳號「(.+)」已達並行上限（(\d+)\/(\d+)(?: 個執行中工作階段)?）/u, lang: "zh-TW", protection: false },
  // non-ui: input matcher for station account-cap notice (zh-TW protection, current and legacy)
  { match: /^(?:⏳\s*)?(?:排隊中|已進入排隊)：(?:目前可用)?帳號「(.+)」處於新帳號保護期（(\d+)\/(\d+)(?: 個執行中工作階段)?）/u, lang: "zh-TW", protection: true },
  { match: /^(?:⏳\s*)?Queued: (?:available )?account “(.+)” (?:hit|is at) its concurrency limit \((\d+)\/(\d+)(?: running sessions)?\)/u, lang: "en", protection: false },
  { match: /^(?:⏳\s*)?Queued: (?:available )?account “(.+)” is in new-account protection \((\d+)\/(\d+)(?: running sessions)?\)/u, lang: "en", protection: true },
  // non-ui: input matcher for station account-cap notice (ja, current and legacy)
  { match: /^(?:⏳\s*)?待機中：(?:利用可能な)?アカウント「(.+)」が同時実行(?:数の)?上限（(?:実行中セッション )?(\d+)\/(\d+)）/u, lang: "ja", protection: false },
  // non-ui: input matcher for station account-cap notice (ja protection, current and legacy)
  { match: /^(?:⏳\s*)?待機中：(?:利用可能な)?アカウント「(.+)」は新規アカウント保護(?:期間)?中です（(?:実行中セッション )?(\d+)\/(\d+)）/u, lang: "ja", protection: true },
  // non-ui: input matcher for station account-cap notice (ko, current and legacy)
  { match: /^(?:⏳\s*)?(?:대기 중|대기열 등록됨): (?:사용 가능한 )?계정 “(.+)”이\(가\) 동시 실행 한도\((\d+)\/(\d+)(?:개 세션 실행 중)?\)/u, lang: "ko", protection: false },
  // non-ui: input matcher for station account-cap notice (ko protection, current and legacy)
  { match: /^(?:⏳\s*)?(?:대기 중|대기열 등록됨): (?:사용 가능한 )?계정 “(.+)”이\(가\) 신규 계정 보호 (?:중|기간)\((\d+)\/(\d+)(?:개 세션 실행 중)?\)/u, lang: "ko", protection: true },
];

function accountCapNoticeOf(words: string): { words: string; short: string; lines: string[] } | null {
  for (const entry of ACCOUNT_CAP_NOTICES) {
    const m = entry.match.exec(words);
    if (m === null) continue;
    const args = { profile: m[1]!, active: m[2]!, cap: m[3]! };
    const wordsKey = entry.protection ? "core-views.notice.accountCapProtection" : "core-views.notice.accountCap";
    const shortKey = entry.protection ? "core-views.notice.accountCapProtectionShort" : "core-views.notice.accountCapShort";
    const fullKey = entry.protection ? "station.notice.accountCapProtectionPaused" : "station.notice.accountCapPaused";
    return {
      words: tr(entry.lang, wordsKey, args),
      short: tr(entry.lang, shortKey, args),
      lines: [tr(entry.lang, fullKey, args)],
    };
  }
  return null;
}

const OPENED_CHAT_PREFIXES = [
  "已创建对话：", // non-ui: legacy station input prefix
  "已为你创建对话：", // non-ui: legacy station input prefix
  "已建立對話：", // non-ui: legacy station input prefix
  "已為你建立對話：", // non-ui: legacy station input prefix
  "Opened a chat: ",
  "Opened a chat for you: ",
  "チャットを作成しました: ", // non-ui: legacy station input prefix
  "あなた向けにチャットを作成しました: ", // non-ui: legacy station input prefix
  "대화를 열었습니다: ", // non-ui: legacy station input prefix
  "대화를 열어 드렸습니다: ", // non-ui: legacy station input prefix
];

function isOpenedChatNotice(words: string): boolean {
  return OPENED_CHAT_PREFIXES.some((p) => words.startsWith(p));
}

/** still.fail's notice as a chat shows it: a line of the UI, not prose. The station begins its failures with ⚠️ (Slack
 * shows it so): `failed`, the mark left out of `words`; no 。 at its end (stations before 2026-09-30 wrote them as
 * sentences). One about a profile (`profiled`): one the station says what to do of (PROFILE_ACTIONS) says what went
 * wrong (its profile's name, `profileName`, in it where known) and that, `profileAction`, which opens the profile's
 * page; another, where what went wrong begins in `words`, after its ： (or ": "), which links to that page. A failure
 * the station says what failed said of under it (a code block after its first paragraph, 2026-11-03): that apart, as
 * `detail`, shown when the notice is opened. */
export function noticeOf(text: string, profiled: boolean, profileName?: string | null): { failed: boolean; words: string; short?: string; lines?: string[]; linkAt?: number; profileAction?: string; detail?: string; openedChat?: boolean } {
  const mark = /^⚠️\s*/u.exec(text);
  const all = mark ? text.slice(mark[0].length) : text;
  const block = /\n\n```\n([\s\S]*?)\n?```\s*$/u.exec(all);
  const words = (block ? all.slice(0, block.index) : all).replace(/。\s*$/u, "");
  const out: { failed: boolean; words: string; short?: string; lines?: string[]; linkAt?: number; profileAction?: string; detail?: string; openedChat?: boolean } = { failed: mark !== null, words };
  const compact = !out.failed ? (overageNoticeOf(words) ?? accountCapNoticeOf(words)) : null;
  const known = profiled && compact === null ? PROFILE_ACTIONS.find((a) => a.said.includes(words)) : undefined;
  if (compact !== null) {
    out.words = compact.words;
    out.short = compact.short;
    out.lines = compact.lines;
  } else if (known !== undefined) {
    out.words = known.words(profileName ? profileName : null);
    out.profileAction = known.action;
  } else if (profiled) {
    const zh = words.indexOf("：");
    const en = zh >= 0 ? -1 : words.indexOf(": ");
    if (zh >= 0) out.linkAt = zh + 1;
    else if (en >= 0) out.linkAt = en + 2;
  } else if (out.failed) {
    const sw = softwareNoticeTarget(words);
    if (sw !== null) out.words = sw.words;
  }
  if (block && block[1]!.trim() !== "") out.detail = block[1]!.trim();
  if (!out.failed && isOpenedChatNotice(out.words)) out.openedChat = true;
  return out;
}
