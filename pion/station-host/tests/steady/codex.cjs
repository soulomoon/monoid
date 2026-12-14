// An app-server holding independent turns on a single stdio connection. The test
// observes exact thread/turn identities on the wire, including after takeover.
const fs = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const out = process.env.FAKE_OUT;
if (process.argv.includes("--version")) {
  console.log("9.9.9");
  process.exit(0);
}
const log = event => fs.appendFileSync(join(out, "wire"), JSON.stringify({ ...event, pid: process.pid }) + "\n");
const say = message => process.stdout.write(JSON.stringify(message) + "\n");
const threads = new Map();
let counter = 0;

function release(name) {
  return new Promise(resolve => {
    const check = () => {
      if (!fs.existsSync(join(out, "release-" + name))) return;
      watcher.close();
      resolve();
    };
    const watcher = fs.watch(out, check);
    check();
  });
}

async function call(cfg, name, args) {
  const r = await fetch(cfg["mcp_servers.stillfail.url"], {
    method: "POST", headers: { ...cfg["mcp_servers.stillfail.http_headers"], "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const answer = await r.json();
  if (!r.ok || !answer.result || answer.result.isError) throw new Error("fixture " + name + " failed");
}

createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) return;
  const reply = result => say({ id, result });
  if (method === "initialize") return reply({ userAgent: "stillfail/9.9.9 (Linux) fake" });
  if (method === "model/list") return reply({ data: [] });
  if (method === "thread/start" || method === "thread/resume") {
    const tid = params.threadId || "thread-" + process.pid + "-" + ++counter;
    threads.set(tid, { cfg: params.config });
    return reply({ thread: { id: tid } });
  }
  if (method !== "turn/start" && method !== "turn/steer") return reply({});
  const tid = params.threadId;
  const thread = threads.get(tid);
  const text = params.input.map(i => i.text || "").join("");
  const name = /do: ([a-z0-9-]+)/.exec(text)?.[1] ?? "nudge";
  if (method === "turn/steer") {
    log({ method, name, tid, turn: params.expectedTurnId });
    if (!thread.turn || params.expectedTurnId !== thread.turn) return say({ id, error: { code: -32602, message: "wrong turn" } });
    return reply({ turnId: thread.turn });
  }
  const turn = thread.turn = "turn-" + process.pid + "-" + ++counter;
  reply({ turn: { id: turn } });
  say({ method: "turn/started", params: { threadId: tid, turn: { id: turn } } });
  thread.to = [...text.matchAll(/thread=\\?"([^"\\]+)\\?"/g)].at(-1)?.[1] || thread.to;
  log({ method, name, tid, turn });
  if (name.startsWith("held-")) await release(name);
  await call(thread.cfg, "chat_post", { to: thread.to, text: "answered " + name, title: "Shared server" });
  await call(thread.cfg, "chat_state", { kind: "all_done", done: "answered the fixture in its original thread" });
  log({ method: "finish", name, tid, turn });
  thread.turn = null;
  say({ method: "turn/completed", params: { threadId: tid, turn: { id: turn, status: "completed" } } });
});
