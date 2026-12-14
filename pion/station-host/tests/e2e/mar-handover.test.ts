// Real launcher, both station engines, runner, monoid-rpc and Station MCP.
// Only inference is a loopback fixture. Its held responses mark handover boundaries.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, readdirSync, statSync, watch, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { Station, Twins, skip, withTimeout } from "./cross-engine-harness.ts";

async function switchTo(twins: Twins, s: Station, target: "pion" | "node") {
  const seen = s.takenOver().length;
  const ports = s.meshPorts().length;
  const doors = s.memberDoorServing();
  const ready = Promise.withResolvers<void>();
  const check = () => {
    if (s.takenOver().length > seen && s.meshPorts().length > ports &&
        (target === "node" || s.memberDoorServing() > doors)) ready.resolve();
  };
  const streams = [s.child.stdout!, s.child.stderr!];
  for (const stream of streams) stream.on("data", check);
  try {
    Twins.layOut(s.app, target);
    assert.ok(s.child.pid && s.child.pid > 0);
    s.child.kill("SIGUSR2");
    await withTimeout(ready.promise, 30000, target + " takeover");
    await twins.connect(s);
  } finally {
    for (const stream of streams) stream.off("data", check);
  }
}

function answer(res: ServerResponse, output: object[]) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const response = { output, usage: { input_tokens: 120, output_tokens: 9 } };
  if (!output.length) res.write("data: " + JSON.stringify({ type: "response.output_text.delta", delta: "private model text" }) + "\n\n");
  res.end("data: " + JSON.stringify({ type: "response.completed", response }) + "\n\n");
}

const mar = process.env.STILLFAIL_MAR_BIN;
for (const start of ["node", "pion"] as const) {
  const other = start === "node" ? "pion" : "node";
  test(`MAR keeps a busy runner ${start} → ${other} → ${start} and posts through the station MCP socket once`, {
    skip: skip || (!mar && "requires STILLFAIL_MAR_BIN"), timeout: 125000,
  }, async () => {
    const twins = new Twins();
    const requests = Array.from({ length: 3 }, () => Promise.withResolvers<{ res: ServerResponse; body: string }>());
    let seen = 0;
    const server = createServer(async (req, res) => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "sample" }] }));
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      if (!req.url?.endsWith("/responses") || seen >= requests.length) { res.writeHead(400).end(); return; }
      requests[seen++]!.resolve({ res, body });
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      twins.env = { STILLFAIL_MAR_BIN: mar! };
      await twins.start([]);
      twins.plane.catalog.models.sample = { context: 200000, output: 8192 };
      const s = await twins.station(start, { later: true });
      twins.stations.push(s);
      const access = { kind: "api-provider", provider: "custom", endpoint: "http://127.0.0.1:" + addr.port + "/v1", protocol: "responses" };
      const cfg = join(s.data, "config.json");
      const config = JSON.parse(readFileSync(cfg, "utf8"));
      config.profiles.push({ id: "local", name: "Local", home: "homes/local", model: "sample", access });
      writeFileSync(cfg, JSON.stringify(config));
      writeFileSync(join(s.data, "model-catalog.json"), JSON.stringify(twins.plane.catalog));
      await twins.launch(s);
      const checked = await s.ask("POST", "/profiles/local/check", {}, { "stillfail-runtimes": "codex,mar" });
      assert.equal(checked.status, 200, String(checked.status));
      const opened = await s.ask("POST", "/sessions", { runtime: "mar", profile: "local", model: "sample", title: "MAR" }, { "stillfail-runtimes": "codex,mar" });
      assert.equal(opened.status, 200, opened.status === 200 ? "" : opened.text);
      const key = opened.json.key;
      const to = opened.json.thread?.id ?? opened.json.thread?.thread?.id;
      const sent = await s.ask("POST", "/threads/" + to + "/messages", { text: "Check handover" });
      assert.ok(sent.status >= 200 && sent.status < 300, String(sent.status));
      const first = await withTimeout(requests[0]!.promise, 20000, "first inference");
      assert.ok(first.body.includes("stillfail.chat_post"));
      assert.ok(statSync(join(s.data, "run", "mcp.sock")).isSocket());
      const dir = join(s.data, "run", "runners");
      const pid = () => {
        const file = readdirSync(dir).find(f => /^mar-.*\.json$/.test(f));
        assert.ok(file);
        const meta = readFileSync(join(dir, file), "utf8");
        assert.doesNotMatch(meta, /authorization|bearer |"auth"|"token"/i);
        const id = JSON.parse(meta).runner;
        assert.ok(id > 0);
        return id;
      };
      const runner = pid();
      const call = (tool: string, args: object) => [{ type: "function_call", name: "call", call_id: "call_" + tool,
        arguments: JSON.stringify({ tool: "stillfail." + tool, action: "Report handover", arguments: args, wait: 60 }) }];
      await switchTo(twins, s, other);
      assert.equal(pid(), runner);
      const destination = [...first.body.matchAll(/thread=\\?"(CHAT\/[0-9.]+)\\?"/g)].at(-1)?.[1];
      assert.match(destination ?? "", /^CHAT\//);
      answer(first.res, call("chat_post", { to: destination, text: "MAR handover succeeded" }));
      const second = await withTimeout(requests[1]!.promise, 20000, "post result");
      assert.ok(second.body.includes("function_call_output"));
      await switchTo(twins, s, start);
      assert.equal(pid(), runner);
      answer(second.res, call("chat_state", { kind: "all_done", done: "Sent the handover result" }));
      const third = await withTimeout(requests[2]!.promise, 20000, "state result");
      const db = s.db();
      const done = Promise.withResolvers<void>();
      const changed = watch(s.data, () => {
        if (db.prepare("SELECT 1 FROM turns WHERE session_key=? AND ended_at IS NOT NULL").get(key)) done.resolve();
      });
      try {
        answer(third.res, []);
        await withTimeout(done.promise, 15000, "turn ended");
        const rows = db.prepare("SELECT outcome, declared FROM turns WHERE session_key=?").all(key);
        assert.equal(rows.length, 1);
        assert.deepEqual({ ...rows[0] }, { outcome: "completed", declared: "all_done" });
        assert.equal(db.prepare("SELECT 1 FROM entries WHERE text=?").all("MAR handover succeeded").length, 1);
        assert.equal(db.prepare("SELECT 1 FROM entries WHERE text LIKE '%private model text%'").all().length, 0);
        assert.equal(seen, 3);
      } finally {
        changed.close();
        db.close();
      }
    } catch (error) {
      for (const s of twins.stations) {
        console.error(s.tail().split("\n").filter(line => /mar|take.over|failed|turn|end(ed)?/i.test(line) && !/token|auth|header|bearer/i.test(line)).join("\n"));
      }
      throw error;
    } finally {
      server.closeAllConnections();
      server.close();
      await twins.stop();
    }
  });
}
