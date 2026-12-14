// The stations of station/test/vault-elsewhere.test.ts's black-box suites (blackbox-http-vault-elsewhere*.test.ts):
// two `stillfail-station-pion` stations of one workspace (cedar, where the chat is, and orchard) on loopback iroh,
// bob a member on cedar's member door with a chat there. The Node test's cases are split over several suite files so
// no one file starts every pair in turn (the runner gives each file 90 s).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { pair, toldAgent, type Launched } from "./fault-replica-retire-harness.ts";

export const TOKEN = "tok-elsewhere-0123456789abcdef";

function mcpCall(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const req = httpRequest({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(payload) } }, (res) => {
      let out = "";
      res.on("data", (d) => (out += d));
      res.on("end", () => {
        try {
          const r = JSON.parse(out).result;
          resolve({ text: (r?.content ?? []).map((c: any) => c.text ?? "").join("\n"), isError: r?.isError === true });
        } catch { reject(new Error(out)); }
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

export const profile = { id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] };

/// cedar and orchard in w1 (orchard's environment `orchardEnv`), bob a member on cedar's member door with a chat there.
export async function stations(orchardEnv: Record<string, string> = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const two = await pair(["cedar", "orchard"], [{ language: "zh", profiles: [profile], connects: [] }, { language: "zh", profiles: [profile], connects: [] }], [{}, orchardEnv], [false, false], grantKeys);
  const chat = await chatOn(two.stations[0], two.a.id, two.a.data, signMemberJwt, two.out);
  return { two, ...chat, close: async () => { await chat.close(); for (const s of two.stations) await s.stop().catch(() => {}); } };
}

/// bob, a member on the member door of `cedar` (station `id`, its data `data`, its agents' `FAKE_OUT` `out`), with a chat there.
export async function chatOn(cedar: Launched, id: string, data: string, signMemberJwt: ReturnType<typeof makeGrantKeysAndSigner>["signMemberJwt"], out?: string) {
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const bob = (await openAdminConn(ep, id, `127.0.0.1:${cedar.meshPort()}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u_bob", email: "bob@x.com" }))).conn;
  const call = async (conn: Connection, method: string, path: string, body?: unknown) => {
    const r = await adminCall(conn, method, path, body === undefined ? {} : { "content-type": "application/json" }, body === undefined ? undefined : Buffer.from(JSON.stringify(body)));
    return { status: r.status, body: r.body, json: (() => { try { return JSON.parse(r.body); } catch { return null; } })() };
  };
  const made = await call(bob, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Router" });
  assert.equal(made.status, 200, made.body);
  const key = made.json.key as string;
  const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
  const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token;
  const workspace = (db.prepare("SELECT workspace FROM sessions WHERE key = ?").get(key) as { workspace: string }).workspace;
  const mcp = (name: string, args: Record<string, unknown>) => mcpCall(cedar.door, token, name, args);
  const cardOf = (request: string) => db.prepare("SELECT text, card FROM entries WHERE card LIKE ? ORDER BY n DESC LIMIT 1").get(`%${request}%`) as { text: string; card: string } | undefined;
  // (what the agent was told as its station notice, secrets.ts `#settle`: hub.notify; never an entry of its chat)
  const told = (re: RegExp) => out === undefined ? null : toldAgent(out, re);
  const requestOf = (text: string) => /request (r_[0-9A-Z]+)/.exec(text)?.[1] ?? assert.fail(`no request in: ${text}`);
  const pending = async () => (await call(bob, "GET", "/vault/requests")).json.requests as any[];
  /// bob's token kept on cedar's plain library.
  const keepToken = async () => {
    const saved = await mcp("secret_save", { name: "Router", about: "the router", kind: "token", reason: "keep", value: TOKEN, env: "ROUTER_TOKEN" });
    assert.equal(saved.isError, false, saved.text);
    const kept = await call(bob, "POST", "/vault/plain/saves", { request: requestOf(saved.text) });
    assert.equal(kept.status, 200, kept.body);
  };
  /// A use asked (`args`), granted for an hour by bob (`timed`: one an idle hour ends): its request.
  const granted = async (args: Record<string, unknown>, timed = false) => {
    const asked = await mcp("secret_use", { item: "Router", reason: "read the router's counters", ...args });
    assert.equal(asked.isError, false, asked.text);
    const id = requestOf(asked.text);
    const grant = await call(bob, "POST", "/vault/plain/grants", { request: id, scope: "hour", ...(timed ? { timeout: { kind: "idle", seconds: 3600 } } : {}) });
    assert.equal(grant.status, 200, grant.body);
    return id;
  };
  const close = async () => {
    db.close();
    await ep.close();
  };
  return { bob, call, key, db, workspace, mcp, cardOf, told, requestOf, pending, keepToken, granted, close };
}
