// Members' copies, move, retire and drive-watch routes over the member door, and station_retire and station_move's stop
// through the agents' door, on a real station process (api/routes/copies.ts, move/routes.ts, api/routes/drive.ts,
// drive/watch.ts, tools/retire.ts, tools/move.ts): the backup settings changed by an owner (written to config.json in
// Node's form, secrets never answered back) and refused to a viewer; an S3 target tried against a local S3 that takes
// one key and refuses another, a saved target's secrets used where the body leaves them out; the backup history read
// from `<data>/replica/history.json` as Node keeps it; nothing retiring here (called off at once, tried again refused
// in words); no move to stop; a folder followed as events (`changed` as a file is written there, the watch let go as
// the stream goes) and asked again and again by a device from before (`id`, a change between askings told at the
// next); a transfer that is not the member's refused. Under scripts/native.ts run (mesh runner), as drive-members.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { LineReader, adminRaw, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip, closers } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const json = (b: Buffer) => JSON.parse(b.toString("utf8"));
const body = (o: unknown) => Buffer.from(JSON.stringify(o));
const JSON_TYPE = { "content-type": "application/json" };

/// A local S3 answering ListObjectsV2: one access key taken, any other refused as S3 refuses it.
async function fakeS3(): Promise<{ endpoint: string; asked: string[] }> {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
    if ((req.headers.authorization ?? "").includes("Credential=AKGOOD/")) {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
    } else {
      res.writeHead(403, { "content-type": "application/xml" });
      res.end("<Error><Code>AccessDenied</Code><Message>Denied here</Message></Error>");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => server.close());
  return { endpoint: `http://127.0.0.1:${(server.address() as any).port}`, asked };
}

/// An agent's tool through the agents' door, as the session the bearer names: its text and whether it is an error.
function tool(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` } }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => {
        const r = JSON.parse(Buffer.concat(parts).toString("utf8"));
        resolve({ text: (r.result?.content ?? []).map((c: any) => c.text ?? "").join("\n"), error: r.result?.isError === true });
      });
    });
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }));
  });
}

test("members' copies, retire, move stop and drive watch over the member door; station_retire and station_move stop", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const homeRoot = fresh("watch-root");
  const s3 = await fakeS3();
  const a = stationDir({
    language: "en", drive: { roots: [homeRoot] },
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  // (what Node kept of the copies' history, in its form: read as it is, newest first)
  mkdirSync(join(a.data, "replica"), { recursive: true });
  const rec = (at: number, status: "ok" | "error", target: string) => ({
    id: `${at}-1`, at, kind: "sync", targetKind: "station", target, targetName: target.slice(0, 8), status,
    chats: status === "ok" ? 3 : 0, messages: status === "ok" ? 40 : 0, batches: status === "ok" ? 2 : 0, bytes: status === "ok" ? 1234 : 0,
    reason: status === "ok" ? null : "offline", error: status === "ok" ? null : "not reached",
  });
  writeFileSync(join(a.data, "replica", "history.json"), JSON.stringify({ v: 1, workspaces: { w1: [rec(3000, "ok", "b".repeat(64)), rec(2000, "error", "c".repeat(64)), { id: "", at: 1 }], w2: [rec(1000, "ok", "d".repeat(64))] } }));
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id()));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer"));
    // (a member who writes but does not manage the station)
    const member = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "member"));
    assert.ok(owner.helloReply.ok && viewer.helloReply.ok && member.helloReply.ok, JSON.stringify([owner.helloReply, viewer.helloReply, member.helloReply]));
    // (a read-only member changes nothing here, before any part is asked: admin.ts `readOnlyMay`)
    for (const [m, path] of [["PUT", "/copies/settings"], ["POST", "/copies/s3/test"], ["DELETE", "/retire"], ["POST", "/retire/again"], ["POST", "/move/stop"]] as const) {
      const r = await adminRaw(viewer.conn, m, path, JSON_TYPE, body({}));
      assert.equal(r.status, 403, `${m} ${path}`);
      assert.equal(json(r.body).error, "read-only members cannot change this station");
    }
    const q = (o: Record<string, string>) => "?" + new URLSearchParams(o).toString();

    // ── the copies' history: any member, of their workspace, newest first, `limit` as parseInt reads it ──
    const hist = json((await adminRaw(viewer.conn, "GET", "/copies/history")).body);
    assert.deepEqual(hist.records.map((r: any) => [r.at, r.status]), [[3000, "ok"], [2000, "error"]], "a record that does not read is left out; w2's are not w1's");
    assert.equal(hist.records[0].chats, 3);
    assert.equal(hist.records[1].reason, "offline");
    for (const [limit, n] of [["1", 1], ["1x", 1], ["-4", 1], ["", 2], ["abc", 2], ["999", 2]] as const) {
      const r = json((await adminRaw(viewer.conn, "GET", "/copies/history" + q({ limit }))).body);
      assert.equal(r.records.length, n, `limit=${limit}`);
    }

    // ── the backup settings: an owner's change written in Node's form, secrets kept there alone ──
    const put = (conn: any, b: unknown) => adminRaw(conn, "PUT", "/copies/settings", JSON_TYPE, typeof b === "string" ? Buffer.from(b) : body(b));
    const target = { id: "r2", name: "Bucket", endpoint: s3.endpoint, bucket: "my-bucket", accessKeyId: "AKGOOD", secretAccessKey: "very-secret" };
    const refused = await put(member.conn, { s3: [target] });
    assert.equal(refused.status, 403, refused.body.toString());
    assert.equal(json(refused.body).error, "only the workspace's owners and admins manage backup settings");
    assert.equal((await put(owner.conn, "{not json")).status, 400);
    const badMode = await put(owner.conn, { mode: "sometimes" });
    assert.equal(badMode.status, 400);
    assert.equal(json(badMode.body).error, 'mode must be "auto" or "manual"');
    const saved = await put(owner.conn, { s3: [target], acceptOthers: false, uploadMbps: 4 });
    assert.equal(saved.status, 200, saved.body.toString());
    const view = json(saved.body);
    assert.match(view.generatedKeys.r2, /^[0-9a-f]{64}$/, "a key made for a new target, said this once");
    assert.equal(view.acceptOthers, false);
    assert.equal(view.s3[0].id, "r2");
    assert.ok(!saved.body.toString().includes("very-secret"), "the secret never answered back");
    const cfg = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    assert.equal(cfg.language, "en", "the rest of config.json kept");
    assert.deepEqual(cfg.backup, {
      stations: "auto", acceptOthers: false,
      s3: [{ id: "r2", name: "Bucket", endpoint: s3.endpoint, region: "auto", bucket: "my-bucket", prefix: "stillfail-backup", forcePathStyle: true, accessKeyId: "AKGOOD", secretAccessKey: "very-secret", encryptionKey: view.generatedKeys.r2, includeTranscripts: true }],
      uploadMbps: 4,
    });
    // (changed again with the secrets left out: the ones kept stay, no key made twice)
    const again = await put(owner.conn, { s3: [{ ...target, secretAccessKey: "" }], stations: [] });
    assert.equal(again.status, 200, again.body.toString());
    assert.deepEqual(json(again.body).generatedKeys, {});
    const cfg2 = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    assert.equal(cfg2.backup.s3[0].secretAccessKey, "very-secret");
    assert.equal(cfg2.backup.s3[0].encryptionKey, view.generatedKeys.r2);
    assert.deepEqual(cfg2.backup.stations, [], "stations named: manual");
    const read = json((await adminRaw(owner.conn, "GET", "/copies/settings")).body);
    assert.equal(read.mode, "manual");
    assert.equal(read.s3[0].bucket, "my-bucket");

    // ── an S3 target tried: the saved one's secrets where the body leaves them out ──
    const test = (conn: any, b: unknown) => adminRaw(conn, "POST", "/copies/s3/test", JSON_TYPE, body(b));
    const notTested = await test(member.conn, { id: "r2" });
    assert.equal(notTested.status, 403);
    assert.equal(json(notTested.body).error, "only the workspace's owners and admins test backup targets");
    const ok = await test(owner.conn, { id: "r2" });
    assert.equal(ok.status, 200, ok.body.toString());
    assert.deepEqual(json(ok.body), { ok: true });
    assert.ok(s3.asked.some((x) => x.startsWith("GET /my-bucket?") && x.includes("list-type=2") && x.includes("max-keys=1") && x.includes("prefix=stillfail-backup%2F")), JSON.stringify(s3.asked));
    const denied = await test(owner.conn, { id: "r2", accessKeyId: "AKBAD" });
    assert.equal(denied.status, 200);
    assert.deepEqual(json(denied.body), { ok: false, error: "S3 403: AccessDenied Denied here" });
    const notOne = await test(owner.conn, { endpoint: "ftp://x", bucket: "b", accessKeyId: "a", secretAccessKey: "s" });
    assert.equal(notOne.status, 400, notOne.body.toString());

    // ── nothing retiring here: called off at once, tried again refused, both the owners' and admins' alone ──
    const notOff = await adminRaw(member.conn, "DELETE", "/retire");
    assert.equal(notOff.status, 403);
    assert.equal(json(notOff.body).error, "only the workspace's owners and admins retire a station");
    const off = await adminRaw(owner.conn, "DELETE", "/retire");
    assert.equal(off.status, 200, off.body.toString());
    assert.deepEqual(json(off.body), { ok: true });
    const tried = await adminRaw(owner.conn, "POST", "/retire/again");
    assert.equal(tried.status, 409);
    assert.equal(json(tried.body).error, "this station is not being retired from this workspace");
    assert.equal((await adminRaw(member.conn, "POST", "/retire/again")).status, 403);

    // ── no move to stop ──
    const stop = await adminRaw(owner.conn, "POST", "/move/stop");
    assert.equal(stop.status, 409, stop.body.toString());
    assert.equal(json(stop.body).error, "No move is under way on this station: there is nothing to stop.");
    const notStopped = await adminRaw(member.conn, "POST", "/move/stop");
    assert.equal(notStopped.status, 403);
    assert.equal(json(notStopped.body).error, "Only an owner or admin of the workspace moves this station's chats and items.");

    // ── a transfer that is not the member's ──
    const cancel = await adminRaw(owner.conn, "POST", "/drive/transfers/nosuch1/cancel");
    assert.equal(cancel.status, 404, cancel.body.toString());
    assert.equal(json(cancel.body).code, "not_found");
    assert.equal((await adminRaw(owner.conn, "POST", "/drive/transfers/nosuch1/retry")).status, 404);

    // ── a folder followed as events ──
    assert.equal(json((await adminRaw(viewer.conn, "GET", "/drive")).body).watch, true);
    // (the folder watches the station holds, where the system says them: Linux's inotify descriptors)
    const fdDir = `/proc/${station.child.pid}/fd`;
    const watching = () => readdirSync(fdDir).filter((fd) => { try { return readlinkSync(join(fdDir, fd)).includes("inotify"); } catch { return false; } }).length;
    const counted = existsSync(fdDir);
    const before = counted ? watching() : 0;
    const follower = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w1", eps[3]!.id()));
    const follow = await follower.conn.openBi();
    await writeLine(follow, { method: "GET", path: "/admin/api/drive/watch" + q({ root: homeRoot, path: "" }), headers: { accept: "text/event-stream" } });
    await follow.finish();
    const reader = new LineReader(follow);
    const head = await reader.line();
    assert.equal(head.status, 200, JSON.stringify(head));
    assert.equal(head.headers["content-type"], "text/event-stream");
    assert.equal(head.headers["cache-control"], "no-store");
    let told = "";
    const nextEvent = async () => {
      while (!told.includes("\n\n")) {
        const c = await reader.chunk();
        if (c === null) throw new Error("the watch ended: " + told);
        told += c.toString("utf8");
      }
      const at = told.indexOf("\n\n");
      const ev = told.slice(0, at + 2);
      told = told.slice(at + 2);
      // (a heartbeat is a comment, which a device skips)
      return ev.startsWith(":") ? nextEvent() : ev;
    };
    // (a burst of writes is told once)
    const waiting = nextEvent();
    for (let i = 0; i < 5; i++) writeFileSync(join(homeRoot, `burst-${i}.txt`), "x");
    assert.equal(await waiting, "event: changed\ndata: {}\n\n");
    writeFileSync(join(homeRoot, "later.txt"), "y");
    assert.equal(await nextEvent(), "event: changed\ndata: {}\n\n");
    // (a folder that is not of the member's workspace is not watched)
    const notRoot = await adminRaw(viewer.conn, "GET", "/drive/watch" + q({ root: fresh("elsewhere"), path: "" }), { accept: "text/event-stream" });
    assert.equal(notRoot.status, 404, notRoot.body.toString());
    assert.equal(json(notRoot.body).code, "not_a_root");
    if (counted) assert.equal(watching(), before + 1, "one watch while it is followed");
    // (its device gone, its watch let go as the plane says its stream went)
    follower.conn.close(0, "gone");
    if (counted) await given("the watch let go with its stream", () => watching() === before || null, station.err);

    // ── asked again and again by a device from before ──
    const ask = () => adminRaw(viewer.conn, "GET", "/drive/watch" + q({ root: homeRoot, path: "", id: "dev-1" }));
    const first = ask();
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(join(homeRoot, "polled.txt"), "z");
    const answered = await first;
    assert.equal(answered.status, 200, answered.body.toString());
    assert.deepEqual(json(answered.body), { changed: true });
    // (a change between askings, told at the next at once)
    writeFileSync(join(homeRoot, "between.txt"), "w");
    await new Promise((r) => setTimeout(r, 400));
    const t0 = Date.now();
    assert.deepEqual(json((await ask()).body), { changed: true });
    assert.ok(Date.now() - t0 < 5000, "told at once, not held");

    // ── station_retire and station_move's stop, through the agents' door ──
    const opened = await adminRaw(owner.conn, "POST", "/sessions", JSON_TYPE, body({ runtime: "claude", profile: "p" }));
    assert.equal(opened.status, 200, opened.body.toString());
    const key = json(opened.body).key as string;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token;
    db.close();
    const status = await tool(station.door, token, "station_retire", { action: "status" });
    assert.equal(status.error, false, status.text);
    const said = JSON.parse(status.text);
    assert.equal(said.station.id, a.id);
    assert.equal(said.status.retiring, null);
    assert.equal(said.say, "Station a is not being retired.");
    assert.ok(status.text.startsWith("{\n  \""), "said as Node says it, two spaces in");
    const start = await tool(station.door, token, "station_retire", { action: "start", to: "b".repeat(64) });
    assert.equal(start.error, true);
    assert.equal(start.text, "retiring a station is switched off for now: it is being fixed after its first use lost files; nothing was started");
    const againTool = await tool(station.door, token, "station_retire", { action: "again" });
    assert.equal(againTool.error, true);
    assert.equal(againTool.text, "this station is not being retired from this workspace");
    const other = await tool(station.door, token, "station_retire", { action: "status", station: "nobody" });
    assert.equal(other.error, true);
    assert.equal(other.text, "station nobody is no station of this workspace (station_list lists them)");
    const stopTool = await tool(station.door, token, "station_move", { action: "stop" });
    assert.equal(stopTool.error, true);
    assert.equal(stopTool.text, "No move is under way on this station: there is nothing to stop.");
  } finally {
    for (const ep of eps) await ep.close?.();
    await station.stop();
  }
});
