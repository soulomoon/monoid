import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const run = promisify(execFile);

export function farviewHandoverFixture(data, release) {
  const snapshots = new Map();
  const source = createServer((_, res) => res.writeHead(200, { "content-type": "text/html" })
    .end("<!doctype html><title>Handover</title><h1>Farview fixture</h1>"));
  const agent = join(release, "bin", "agent.exe");
  let key, token, tab;

  async function browser(origin, args) {
    const reply = await fetch(origin + "/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser", arguments: args } }) });
    assert.equal(reply.status, 200);
    const { result } = await reply.json();
    assert.equal(result.isError ?? false, false, result.content[0].text);
    return result.content[0].text;
  }

  async function snapshot(n) {
    const id = createHash("sha256").update(key).digest("hex").slice(0, 24);
    const record = join(data, "browser", "farview", id, "tabs", String(n), "host.json");
    const { pid, agent, frame } = JSON.parse(await readFile(record, "utf8"));
    assert.ok(pid > 1 && agent > 0 && frame > 0);
    return { pid, agent, frame };
  }

  async function page(...commands) {
    const { stdout } = await run(agent, ["127.0.0.1", String(snapshots.get(1).agent), ...commands], { timeout: 15000 });
    return stdout;
  }

  return {
    async open(origin) {
      source.listen(0, "127.0.0.1");
      await once(source, "listening");
      const reply = await fetch(origin + "/admin-api/sessions", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Farview handover fixture", profile: "local", runtime: "claude" }) });
      const body = await reply.text();
      assert.equal(reply.status, 200, body);
      ({ key } = JSON.parse(body));
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
      try { ({ token } = db.prepare("SELECT token FROM sessions WHERE key=?").get(key)); }
      finally { db.close(); }
      await browser(origin, { engine: "farview" });
      snapshots.set(0, await snapshot(0));
      const url = `http://127.0.0.1:${source.address().port}/fixture`;
      const opened = await browser(origin, { action: "open", url });
      tab = /fv_[a-f0-9]{24}_1/.exec(opened)?.[0];
      assert.ok(tab, opened);
      snapshots.set(1, await snapshot(1));
      assert.match(await page("go:" + url, "look", "eval:window.handoverState = 'same document'"), /Farview fixture/);
    },
    async adopted(origin) {
      assert.ok((await browser(origin, { action: "tabs" })).includes(tab));
      for (const [n, expected] of snapshots) assert.deepEqual(await snapshot(n), expected);
      assert.match(await page("eval:window.handoverState"), /same document/);
      console.log("Farview kept both host PIDs, screen IDs, ports and live document state across the launcher handover");
    },
    async nodeAdopted() {
      const { FarviewTabs } = await import("../../../station/src/browser/farview.ts");
      const node = new FarviewTabs({ dir: join(data, "browser", "farview"),
        config: () => ({ dir: dirname(dirname(agent)), host: join(dirname(agent), "host.exe"), agent, engine: "farview", sessions: [] }) });
      try {
        await node.resume();
        assert.ok(node.tabs(key).some(item => item.id === tab && item.agent === snapshots.get(1).agent));
        assert.match(await page("eval:window.handoverState"), /same document/);
        console.log("Node Farview took up the existing Pion tab and its live document state");
        await node.closeOf(key);
        snapshots.clear();
      } finally { node.close(); }
    },
    async close() {
      source.close();
      for (const { pid } of snapshots.values()) {
        try { process.kill(pid, "SIGKILL"); }
        catch (error) { if (error.code !== "ESRCH") throw error; }
      }
    },
  };
}
