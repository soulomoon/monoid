// What agents' transcripts say of Slack, made at random for the TS-vs-Pion Slack suites (`schema-chat-tag.test.mjs`,
// `parity-l3.test.mjs`): calls that post to Slack threads and channels or still.fail's own, their results, and the
// messages given from Slack (with files listed after them, mrkdwn, letters of another chat's agent, bots).

export function makeRng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)), pick: (xs) => xs[Math.floor(next() * xs.length)] };
}

const WORDS = [
  "hello", "*bold* word", "~gone~ now", "a*b*c", "* not bold*", "x *y*z", "**", "• item\n  • nested", "<https://a.example/x|the link>",
  "<https://a.example/y>", "<mailto:lin@example.com|mail>", "<#C0OPS|ops> said", "&lt;tag&gt; &amp; more", "`code *x* &lt;`",
  "```\nblock *x*\n&amp;\n```", "line one\n*two*\n~three~", "中文 *粗体* 文字", "emoji 😀 *ok*", "", "   ", "_under_ *a*~b~",
  "*a\nb*", "~x~y", "(*p*)", "<@U0BOT1> hi", "\r\n*cr*", "tail *",
];

const FILES = [
  "\n\nAttached files:\n- /ws/a/uploads/F1-shot.png (shot*1*.png, 1234 bytes)",
  "\n\nAttached files:\n- /ws/b/uploads/F2-report.pdf (report.pdf, 99 bytes)\n- /ws/a/uploads/F3-x.txt (x ~y~.txt, 0 bytes)",
  "\n\nUnfetched files:\n- id=F9 (big.mov, 60000000 bytes, over 50 MB limit)",
  '\n\nUnfetched files (call chat_history with to="C0OPS/1727000000.000100" and fetch=["<id>"] to download what you need):\n- id=F8 (notes.md)\n- id=F7/x (a\\b.txt, 12 bytes)',
  "\n\nUnfetched files:\n- id=F6 (" + "n".repeat(230) + ".tar.gz, 5 bytes)",
  "\n\nUnfetched files:\n- id=" + "Z".repeat(60) + " (" + "长".repeat(80) + ".png, 7 bytes)",
  "\n\nAttached files:\n- not a path (x, 1 bytes)",
  "\nAttached files:\n- /ws/c/f (f, 2 bytes)",
];

const THREADS = ["C0OPS/1727000000.000100", "C0OPS/1727000000.000200", "D0DM/1727000001.000100", "oc_feishu1/om_1", "CHAT/1727000002.000100", "C0OPS"];
const PEOPLE = [["Alice", "U0ALICE1"], ["Bob", "U0BOB22"], ["", "U0NONAME"], ["Bot", "<@U0BOT1>"]];

function iso(rng) {
  const ms = 1795442000000 + rng.int(0, 9_000_000) * 1000 + rng.pick([0, 0, 123, 999]);
  return new Date(ms).toISOString();
}

function words(rng) {
  const w = rng.pick(WORDS);
  return rng.next() < 0.3 ? `${w}${rng.pick(FILES)}` : w;
}

function message(rng) {
  const [name, id] = rng.pick(PEOPLE);
  const from = name === "" ? id : `${name} (${id})`;
  const via = rng.pick(["slack", "slack", "feishu", "web", "station"]);
  const ts = rng.pick(["1727000003.000400", "1727000004.5", "", "0", "abc", " 1727000005 "]);
  const thread = rng.next() < 0.8 ? ` thread="${rng.pick(THREADS)}"` : "";
  const bot = rng.next() < 0.2 ? " bot" : "";
  let text = words(rng);
  if (bot && rng.next() < 0.6) text = `${rng.pick(["来自 [T](https://s.example/c/1)：", "From [T](https://s.example/c/2):", "由 [T](https://s.example/c/3) 开的 chat：", "Opened by <https://s.example/c/4|T &amp; U>:"])}\n\n${text}`;
  return `<message from="${from}" via="${via}" ts="${ts}"${thread}${bot}>\n${text}\n</message>`;
}

/// One transcript item at random, of the call ids given (results refer back to them).
export function slackItem(rng, calls) {
  const at = rng.next() < 0.9 ? { at: iso(rng) } : {};
  const sub = rng.next() < 0.05 ? { subagent: true } : {};
  const r = rng.next();
  if (r < 0.35) {
    const callId = rng.next() < 0.8 ? `call-${rng.int(1, 6)}` : undefined;
    if (callId) calls.push(callId);
    const tool = rng.pick(["mcp__stillfail__chat_post", "chat_post", "mcp__stillfail__slack_api", "slack_api", "Bash"]);
    let text;
    if (tool.endsWith("chat_post")) text = JSON.stringify({ to: rng.pick(THREADS), text: words(rng) });
    else if (tool.endsWith("slack_api")) text = JSON.stringify({ method: rng.pick(["chat.postMessage", "chat.scheduleMessage", "users.info"]), params: { channel: rng.pick(["C0OPS", "D0DM"]), text: words(rng), ...(rng.next() < 0.5 ? { thread_ts: "1727000000.000100" } : {}) } });
    else text = "ls";
    if (rng.next() < 0.1) text = text.slice(0, Math.max(1, text.length - 7));
    return { kind: "tool_call", tool, text, ...(callId ? { callId } : {}), ...at, ...sub };
  }
  if (r < 0.55) {
    const callId = rng.next() < 0.7 && calls.length > 0 ? rng.pick(calls) : undefined;
    const text = rng.pick(['{"ok":true,"ts":"1727000009.000900"}', '{"ok":false,"error":"channel_not_found"}', "sent", '{"ok":true}', "[1]", "null"]);
    return { kind: "tool_result", text, ...(rng.next() < 0.15 ? { ok: false } : {}), ...(callId ? { callId } : {}), ...at, ...sub };
  }
  if (r < 0.95) {
    const parts = [];
    for (let i = rng.int(1, 3); i > 0; i--) parts.push(message(rng));
    if (rng.next() < 0.3) parts.push(`<slack user="${rng.pick(PEOPLE)[1]}" ts="1727000006.1"${rng.next() < 0.3 ? " bot" : ""}>\n${words(rng)}\n</slack>`);
    return { kind: "user", text: parts.join("\n"), ...at, ...sub };
  }
  return { kind: "assistant", text: "thinking", ...at };
}
