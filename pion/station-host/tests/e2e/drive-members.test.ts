// The station's drive as members ask it over the member door (api/routes/drive.ts, routes/transfers.ts): a home
// workspace's member uploads a file of any bytes, lists it, reads it back whole with `stillfail-total` and its type;
// a read-only member reads but writes nothing (403); a member of the workspace the station joined has its own pinned
// folders alone, the home's refused (404 `not_a_root`), and pins none of the machine's. A folder zipped to download is
// made apart, never over a file beside it. Under scripts/native.ts run (mesh runner), as
// overview-workspaces.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { basename, dirname, join } from "node:path";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const json = (b: Buffer) => JSON.parse(b.toString("utf8"));

test("members' drive over the member door: upload, list, read whole with its headers; read-only and other workspaces refused", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const [homeRoot, joinedRoot, joinedNew] = [fresh("home-root"), fresh("joined-root"), fresh("joined-new")];
  const a = stationDir({
    language: "en", drive: { roots: [homeRoot], workspaces: { w2: [joinedRoot] } },
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const home = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id()));
    const looker = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer"));
    const joined = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "member"));
    assert.ok(home.helloReply.ok && looker.helloReply.ok && joined.helloReply.ok, JSON.stringify([home.helloReply, looker.helloReply, joined.helloReply]));
    const q = (o: Record<string, string>) => "?" + new URLSearchParams(o).toString();

    // What each may do, of its own workspace's folders.
    const view = json((await adminRaw(home.conn, "GET", "/drive")).body);
    assert.deepEqual(view.roots.map((r: any) => r.path), [homeRoot]);
    assert.equal(view.write, true);
    assert.equal(view.manage, true);
    assert.equal(view.watch, true, "a folder shown is followed over the member door (GET /drive/watch, members-copies-move-drive.test.ts)");
    const lookerView = json((await adminRaw(looker.conn, "GET", "/drive")).body);
    assert.equal(lookerView.write, false);
    assert.equal(lookerView.manage, false);
    const joinedView = json((await adminRaw(joined.conn, "GET", "/drive")).body);
    assert.deepEqual(joinedView.roots.map((r: any) => r.path), [joinedRoot], "the joined workspace's own folders alone");
    assert.equal(joinedView.manage, false);
    // (copies into the drive, from its own folders or another station's, are made here: routes/transfers.ts)
    for (const v of [view, lookerView, joinedView]) assert.equal(v.transfers, true);
    const overview = JSON.parse((await adminRaw(home.conn, "GET", "/overview")).body.toString());
    assert.deepEqual(overview.drive.roots, view.roots, "the overview's roots are GET /drive's");
    assert.equal(overview.drive.anywhere, true);
    assert.equal(overview.drive.home, view.home);
    assert.deepEqual(JSON.parse((await adminRaw(joined.conn, "GET", "/overview")).body.toString()).drive, { roots: joinedView.roots });

    // Uploaded (bytes that are no UTF-8, a NUL among them), listed, read whole with its headers.
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3]), randomBytes(300_000)]);
    const up = await adminRaw(home.conn, "PUT", "/drive/upload" + q({ root: homeRoot, path: "a b.bin", id: "u1", offset: "0", total: String(bytes.length) }), { "content-type": "application/octet-stream", "content-length": String(bytes.length) }, bytes);
    assert.equal(up.status, 200, up.body.toString());
    assert.equal(json(up.body).have, bytes.length);
    assert.deepEqual(readFileSync(join(homeRoot, "a b.bin")), bytes, "written as sent");
    const listed = await adminRaw(home.conn, "GET", "/drive/list" + q({ root: homeRoot, path: "" }));
    assert.equal(listed.status, 200, listed.body.toString());
    assert.ok(JSON.stringify(json(listed.body)).includes("a b.bin"), listed.body.toString());
    const read = await adminRaw(looker.conn, "GET", "/drive/read" + q({ root: homeRoot, path: "a b.bin", offset: "0", length: String(bytes.length) }));
    assert.equal(read.status, 200, read.body.toString().slice(0, 200));
    assert.equal(read.headers["stillfail-total"], String(bytes.length), JSON.stringify(read.headers));
    assert.match(read.headers["stillfail-mtime"] ?? "", /^[0-9]+$/);
    assert.equal(typeof read.headers["content-type"], "string");
    assert.equal(read.headers["cache-control"], "no-store");
    assert.ok(read.body.equals(bytes), `read back ${read.body.length} bytes, as uploaded`);
    // (every answer says the station keeps keyed writes to once, and its build, as admin.ts `handle`)
    assert.equal(read.headers["stillfail-idempotent"], "1");
    assert.equal(read.headers["stillfail-build"], "0.1.9400");

    const target = join(homeRoot, "existing.bin");
    const original = Buffer.from("original");
    writeFileSync(target, original);
    const part = (id: string, offset: string, total: string, body: string, length?: string) =>
      adminRaw(home.conn, "PUT", "/drive/upload" + q({ root: homeRoot, path: "existing.bin", id, offset, total, replace: "1" }),
        { "content-type": "application/octet-stream", ...(length === undefined ? {} : { "Content-Length": length }) }, Buffer.from(body));
    const invalid = [
      ["up-over-fixed", "0", "123456789012", "10"],
      ["up-over-stream", "0", "123456789012", undefined],
      ["up-over-offset", "6", "12345678", "8"],
      ["up-short-fixed", "0", "12345678", "10"],
    ] as const;
    for (const [id, offset, body, length] of invalid) {
      const refused = await part(id, offset, "10", body, length);
      assert.equal(refused.status, 400, id + ": " + refused.body.toString());
      assert.deepEqual(readFileSync(target), original, id);
    }
    assert.ok(readdirSync(homeRoot).every((name) => !name.startsWith(".stillfail-up-")));
    const short = await part("up-parts", "0", "10", "12345678", "8");
    assert.equal(short.status, 200, short.body.toString());
    assert.deepEqual(json(short.body), { have: 8, entry: null });
    assert.equal(readFileSync(join(homeRoot, ".stillfail-up-up-parts.part"), "utf8"), "12345678");
    assert.deepEqual(readFileSync(target), original);
    const badFinal = await part("up-parts", "8", "10", "901");
    assert.equal(badFinal.status, 400, badFinal.body.toString());
    assert.deepEqual(readFileSync(target), original);
    const final = await part("up-parts", "8", "10", "90", "2");
    assert.equal(final.status, 200, final.body.toString());
    assert.equal(json(final.body).entry.size, 10);
    assert.equal(readFileSync(target, "utf8"), "1234567890");
    assert.ok(readdirSync(homeRoot).every((name) => !name.startsWith(".stillfail-up-")));

    for (const [id, stage] of [["peer", ".stillfail-up-peer.part"], ["legacy", ".stillfail-up-legacy"]]) {
      writeFileSync(join(homeRoot, stage), "from-handoff");
      const resumed = await part(id!, "12", "13", "!", "1");
      assert.equal(resumed.status, 200, resumed.body.toString());
      assert.equal(readFileSync(target, "utf8"), "from-handoff!");
      assert.ok(readdirSync(homeRoot).every((name) => !name.startsWith(".stillfail-up-")));
    }

    // A keyed drive write is done once: its retry is given the first answer, its headers too, nothing made twice.
    const mk = () => adminRaw(home.conn, "POST", "/drive/mkdir", { "content-type": "application/json", "idempotency-key": "mk1" }, Buffer.from(JSON.stringify({ root: homeRoot, path: "made" })));
    const made = await mk();
    assert.equal(made.status, 200, made.body.toString());
    const again = await mk();
    assert.equal(again.status, 200, again.body.toString());
    assert.deepEqual(again.body, made.body);
    assert.equal(again.headers["content-type"], made.headers["content-type"]);
    assert.equal(again.headers["stillfail-idempotent"], "1");

    // A read-only member writes nothing.
    const refused = await adminRaw(looker.conn, "PUT", "/drive/upload" + q({ root: homeRoot, path: "x.bin", id: "u2", offset: "0", total: "1" }), {}, Buffer.from("x"));
    assert.equal(refused.status, 403, refused.body.toString());
    const unpinned = await adminRaw(looker.conn, "PUT", "/drive/roots", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ roots: [] })));
    assert.equal(unpinned.status, 403);

    // Another workspace's folders are none of the joined member's.
    for (const [m, path] of [["GET", "/drive/list" + q({ root: homeRoot, path: "" })], ["GET", "/drive/read" + q({ root: homeRoot, path: "a b.bin" })], ["PUT", "/drive/upload" + q({ root: homeRoot, path: "y.bin", id: "u3", offset: "0", total: "1" })]] as const) {
      const r = await adminRaw(joined.conn, m, path, {}, m === "PUT" ? Buffer.from("y") : undefined);
      assert.equal(r.status, 404, `${m} ${path}: ${r.body.toString()}`);
      assert.equal(json(r.body).code, "not_a_root");
    }
    // Every folder of the machine is browsed only by a home member who may write: a read-only one and a joined one are
    // refused (no folder of theirs listed).
    for (const conn of [looker.conn, joined.conn]) {
      const r = await adminRaw(conn, "GET", "/drive/folders" + q({ path: "/" }));
      assert.equal(r.status, 403, r.body.toString());
      assert.ok(!("entries" in json(r.body)), r.body.toString());
    }
    // The picker's first look (`path=`): the home, the way there and the places to start from (drive.ts `folders`).
    const picked = await adminRaw(home.conn, "GET", "/drive/folders" + q({ path: "" }));
    assert.equal(picked.status, 200, picked.body.toString());
    const folders = json(picked.body);
    assert.equal(folders.path, view.home);
    assert.equal(folders.home, view.home);
    assert.ok(Array.isArray(folders.entries) && Array.isArray(folders.folders), picked.body.toString());
    assert.equal(folders.crumbs[0].path, view.home);
    assert.equal(folders.places[0].path, view.home);
    assert.equal((await adminRaw(home.conn, "GET", "/drive/folders" + q({ path: homeRoot }))).status, 200);
    // Only a home member who may write pins folders: a joined one pins none of the machine's (config.json unchanged).
    const before = readFileSync(join(a.data, "config.json"), "utf8");
    const pinned = await adminRaw(joined.conn, "PUT", "/drive/roots", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ roots: [joinedRoot, joinedNew] })));
    assert.equal(pinned.status, 403, pinned.body.toString());
    assert.equal(readFileSync(join(a.data, "config.json"), "utf8"), before);
    // A home member pins through the station's one writer of config.json, the rest of it kept; the answer is the drive.
    const homeNew = fresh("home-new");
    const pinnedHome = await adminRaw(home.conn, "PUT", "/drive/roots", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ roots: [homeRoot, homeNew] })));
    assert.equal(pinnedHome.status, 200, pinnedHome.body.toString());
    assert.deepEqual(json(pinnedHome.body).roots.map((r: any) => r.path), [homeRoot, homeNew]);
    const cfg = JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    assert.deepEqual(cfg.drive, { roots: [homeRoot, homeNew], workspaces: { w2: [joinedRoot] } });
    assert.equal(cfg.language, "en");
    // A config.json that does not read is left as it is, nothing pinned.
    writeFileSync(join(a.data, "config.json"), "{ not json");
    const unread = await adminRaw(home.conn, "PUT", "/drive/roots", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ roots: [homeRoot] })));
    assert.equal(unread.status, 500, unread.body.toString());
    assert.equal(readFileSync(join(a.data, "config.json"), "utf8"), "{ not json");
    writeFileSync(join(a.data, "config.json"), JSON.stringify(cfg));
    // A folder zipped to download: made apart (its own `root`), read back whole; a `Report.zip` beside it untouched.
    mkdirSync(join(homeRoot, "Report"));
    writeFileSync(join(homeRoot, "Report", "a.txt"), "inside the report\n");
    const sentinel = Buffer.from("SENTINEL-not-a-zip");
    writeFileSync(join(homeRoot, "Report.zip"), sentinel);
    const zipped = await adminRaw(home.conn, "POST", "/drive/zip", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ root: homeRoot, path: "Report" })));
    assert.equal(zipped.status, 200, zipped.body.toString());
    const z = json(zipped.body);
    assert.equal(z.name, "Report.zip");
    assert.notEqual(z.root, homeRoot);
    const back = await adminRaw(home.conn, "GET", "/drive/read" + q({ root: z.root, path: z.path, offset: "0", length: String(z.size) }));
    assert.equal(back.status, 200, back.body.toString());
    assert.equal(back.body.length, z.size);
    assert.equal(back.body.readUInt32LE(0), 0x04034b50, "a zip");
    assert.ok(back.body.includes(Buffer.from("inside the report")));
    assert.deepEqual(readFileSync(join(homeRoot, "Report.zip")), sentinel, "the file beside it untouched");
    assert.equal((await adminRaw(looker.conn, "POST", "/drive/zip", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ root: homeRoot, path: "Report" })))).status, 403);

    // A drive's file, and a folder zipped, sent in a chat as the app sends them (composer.ts): staged where uploads wait,
    // then named by a message, which takes each into the chat's own uploads as it takes an upload.
    const opened = await adminRaw(home.conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ runtime: "claude", profile: "p" })));
    assert.equal(opened.status, 200, opened.body.toString());
    const chat = json(opened.body);
    const thread = chat.thread?.id ?? chat.thread?.thread?.id;
    assert.ok(Number.isInteger(thread), opened.body.toString());
    const stagedFile = await adminRaw(home.conn, "POST", "/drive/stage", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ root: homeRoot, path: "Report/a.txt" })));
    assert.equal(stagedFile.status, 200, stagedFile.body.toString());
    const stagedZip = await adminRaw(home.conn, "POST", "/drive/stage", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ root: homeRoot, path: "Report", zip: true })));
    assert.equal(stagedZip.status, 200, stagedZip.body.toString());
    const [sf, sz] = [json(stagedFile.body), json(stagedZip.body)];
    assert.equal(sf.name, "a.txt");
    assert.equal(sz.name, "Report.zip");
    for (const st of [sf, sz]) assert.equal(dirname(st.path), join(a.data, "uploads"), `${st.path}: waiting where uploads wait`);
    const zipBytes = readFileSync(sz.path);
    const rawBin = Buffer.concat([Buffer.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x50, 0x4b, 0x03, 0x04]), randomBytes(200_000)]);
    const roUp = await adminRaw(looker.conn, "POST", "/uploads" + q({ name: "nope.txt" }), { "content-type": "application/octet-stream" }, Buffer.from("no"));
    assert.equal(roUp.status, 403, roUp.body.toString());
    const upRaw = await adminRaw(home.conn, "POST", "/uploads" + q({ name: "raw.bin" }), { "content-type": "application/octet-stream" }, rawBin);
    assert.equal(upRaw.status, 200, upRaw.body.toString());
    const sr = json(upRaw.body);
    assert.equal(sr.name, "raw.bin");
    assert.equal(sr.size, rawBin.length);
    const sent = await adminRaw(home.conn, "POST", `/threads/${thread}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "from the drive", attachments: [sf, sz, sr] })));
    assert.equal(sent.status, 200, sent.body.toString());
    const sessionKey: string = chat.session?.key ?? chat.key;
    assert.ok(typeof sessionKey === "string" && sessionKey.length > 0, opened.body.toString());
    let shown: Array<{ name: string; path: string; size: number }> = [];
    let sessionWs = "";
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      shown = JSON.parse((db.prepare("SELECT attachments FROM entries WHERE thread=? AND text='from the drive'").get(thread) as any).attachments);
      assert.deepEqual(shown.map((x: any) => x.name), ["a.txt", "Report.zip", "raw.bin"]);
      assert.deepEqual(readFileSync(shown[0]!.path), Buffer.from("inside the report\n"), "the file read back from the chat as it was");
      assert.deepEqual(readFileSync(shown[1]!.path), zipBytes, "the zip read back from the chat whole");
      assert.equal(readFileSync(shown[1]!.path).readUInt32LE(0), 0x04034b50);
      assert.ok(readFileSync(shown[2]!.path).equals(rawBin), "the raw binary upload moved into chat uploads");
      sessionWs = (db.prepare("SELECT workspace FROM sessions WHERE key=?").get(sessionKey) as any).workspace;
    } finally {
      db.close();
    }

    // Second device (read-only viewer in the same workspace) reads back full files and segmented parts byte-for-byte.
    const baseA = basename(shown[0]!.path);
    const baseZip = basename(shown[1]!.path);
    const baseRaw = basename(shown[2]!.path);
    const encKey = encodeURIComponent(sessionKey);

    const gotA = await adminRaw(looker.conn, "GET", `/sessions/${encKey}/files` + q({ name: baseA }));
    assert.equal(gotA.status, 200, gotA.body.toString());
    assert.equal(gotA.headers["content-type"], "text/plain; charset=utf-8");
    assert.equal(gotA.headers["cache-control"], "private, max-age=3600");
    assert.deepEqual(gotA.body, Buffer.from("inside the report\n"));

    const gotZip = await adminRaw(looker.conn, "GET", `/sessions/${encKey}/files` + q({ name: baseZip }));
    assert.equal(gotZip.status, 200, gotZip.body.toString().slice(0, 200));
    assert.equal(gotZip.headers["content-type"], "application/zip");
    assert.equal(gotZip.headers["cache-control"], "private, max-age=3600");
    assert.ok(gotZip.body.equals(zipBytes), "read-only second device reads Report.zip byte-for-byte");

    const gotRaw = await adminRaw(looker.conn, "GET", `/sessions/${encKey}/files` + q({ name: baseRaw }));
    assert.equal(gotRaw.status, 200, gotRaw.body.toString().slice(0, 200));
    assert.equal(gotRaw.headers["content-type"], "application/octet-stream");
    assert.ok(gotRaw.body.equals(rawBin), "read-only second device reads raw NUL/non-UTF-8 binary byte-for-byte");

    // Segmented /parts download (3 parts) reassembles byte-for-byte with accurate stillfail-total.
    const p1 = await adminRaw(looker.conn, "GET", `/sessions/${encKey}/parts` + q({ name: baseRaw, offset: "0", length: "70000" }));
    const p2 = await adminRaw(looker.conn, "GET", `/sessions/${encKey}/parts` + q({ name: baseRaw, offset: "70000", length: "70000" }));
    const p3 = await adminRaw(looker.conn, "GET", `/sessions/${encKey}/parts` + q({ name: baseRaw, offset: "140000", length: "100000" }));
    for (const pr of [p1, p2, p3]) {
      assert.equal(pr.status, 200, pr.body.toString().slice(0, 200));
      assert.equal(pr.headers["stillfail-total"], String(rawBin.length));
      assert.equal(pr.headers["cache-control"], "private, max-age=3600");
      assert.equal(pr.headers["content-type"], "application/octet-stream");
    }
    assert.ok(Buffer.concat([p1.body, p2.body, p3.body]).equals(rawBin), "segmented /parts matches raw binary byte-for-byte");

    // Past-EOF /parts + thumb=2 fallback returns 200 empty body with stillfail-total and stillfail-preview: 0.
    const pastEof = await adminRaw(looker.conn, "GET", `/sessions/${encKey}/parts` + q({ name: baseZip, offset: String(zipBytes.length), length: "1024", thumb: "2" }));
    assert.equal(pastEof.status, 200, pastEof.body.toString());
    assert.equal(pastEof.body.length, 0);
    assert.equal(pastEof.headers["stillfail-total"], String(zipBytes.length));
    assert.equal(pastEof.headers["stillfail-preview"], "0");

    // Invalid offset/length returns 400.
    for (const badRange of [{ name: baseA, offset: "-1", length: "10" }, { name: baseA, offset: "0", length: "9000000" }]) {
      const r = await adminRaw(looker.conn, "GET", `/sessions/${encKey}/parts` + q(badRange));
      assert.equal(r.status, 400, r.body.toString());
    }

    // Other workspace member (w2) strictly receives 404 with 0 bytes leaked.
    for (const p of [`/sessions/${encKey}/files` + q({ name: baseA }), `/sessions/${encKey}/parts` + q({ name: baseZip, offset: "0", length: "64" })]) {
      const r = await adminRaw(joined.conn, "GET", p);
      assert.equal(r.status, 404, `${p}: ${r.body.toString()}`);
      assert.ok(!r.body.includes(Buffer.from("inside the report")), "no cross-workspace leak");
      assert.ok(!r.body.includes(zipBytes.subarray(0, 16)), "no cross-workspace binary leak");
    }

    // Symlink inside uploads/ pointing to a secret file outside uploads/ strictly returns 404, 0 bytes leaked.
    const secretDir = fresh("secret-outside");
    const secretFile = join(secretDir, "secret.txt");
    writeFileSync(secretFile, "OUTSIDE_SECRET_DO_NOT_LEAK");
    symlinkSync(secretFile, join(sessionWs, "uploads", "escape.txt"));
    for (const p of [`/sessions/${encKey}/files` + q({ name: "escape.txt" }), `/sessions/${encKey}/parts` + q({ name: "escape.txt", offset: "0", length: "64" })]) {
      const r = await adminRaw(looker.conn, "GET", p);
      assert.equal(r.status, 404, `${p}: ${r.body.toString()}`);
      assert.ok(!r.body.toString().includes("OUTSIDE_SECRET"), "symlink escape must leak 0 bytes");
    }

    // Archived workspace.tar.zst fallback: reads file and parts from archive when not on disk.
    const room = dirname(sessionWs);
    const archStage = fresh("arch-stage");
    mkdirSync(join(archStage, "uploads"), { recursive: true });
    const archContent = Buffer.from("archived-payload-0123456789\n");
    writeFileSync(join(archStage, "uploads", "archived.txt"), archContent);
    execFileSync("tar", ["--zstd", "-cf", join(room, "workspace.tar.zst"), "-C", archStage, "uploads/archived.txt"]);
    rmSync(join(sessionWs, "uploads", "archived.txt"), { force: true });
    const archWhole = await adminRaw(looker.conn, "GET", `/sessions/${encKey}/files` + q({ name: "archived.txt" }));
    assert.equal(archWhole.status, 200, archWhole.body.toString());
    assert.equal(archWhole.headers["content-type"], "text/plain; charset=utf-8");
    assert.deepEqual(archWhole.body, archContent);
    const archPart = await adminRaw(looker.conn, "GET", `/sessions/${encKey}/parts` + q({ name: "archived.txt", offset: "9", length: "7" }));
    assert.equal(archPart.status, 200, archPart.body.toString());
    assert.equal(archPart.headers["stillfail-total"], String(archContent.length));
    assert.deepEqual(archPart.body, Buffer.from("payload"));

    // Segmented upload (`POST /uploads/parts`): read-only member gets 403; traversal id (`../`) gets 400.
    const roPart = await adminRaw(looker.conn, "POST", "/uploads/parts" + q({ id: "ro_upload_parts_1", name: "no.bin", size: "4", offset: "0" }), { "content-type": "application/octet-stream" }, Buffer.from("nope"));
    assert.equal(roPart.status, 403, roPart.body.toString());
    const badPartId = await adminRaw(home.conn, "POST", "/uploads/parts" + q({ id: "../escape_01", name: "x.bin", size: "4", offset: "0" }), { "content-type": "application/octet-stream" }, Buffer.from("nope"));
    assert.equal(badPartId.status, 400, badPartId.body.toString());

    // Filenames containing `..` in query params (`a..b.txt`, `../../etc/x`) succeed on both `/uploads` and `/uploads/parts`
    // and land strictly inside `<data>/uploads` under their sanitized basename, while pathname `..` segments still 404.
    const dotPayload = Buffer.from("hello-dots-payload");
    const upDotsWhole = await adminRaw(home.conn, "POST", "/uploads" + q({ name: "a..b.txt" }), { "content-type": "application/octet-stream" }, dotPayload);
    assert.equal(upDotsWhole.status, 200, upDotsWhole.body.toString());
    const upDotsWholeJ = json(upDotsWhole.body);
    assert.equal(upDotsWholeJ.name, "a..b.txt");
    assert.equal(dirname(upDotsWholeJ.path), join(a.data, "uploads"));
    assert.deepEqual(readFileSync(upDotsWholeJ.path), dotPayload);

    const upDotsParts = await adminRaw(home.conn, "POST", "/uploads/parts" + q({ id: "e2e_dots_name_01", name: "a..b.txt", size: String(dotPayload.length), offset: "0" }), { "content-type": "application/octet-stream" }, dotPayload);
    assert.equal(upDotsParts.status, 200, upDotsParts.body.toString());
    const upDotsPartsJ = json(upDotsParts.body);
    assert.equal(upDotsPartsJ.file.name, "a..b.txt");
    assert.equal(dirname(upDotsPartsJ.file.path), join(a.data, "uploads"));
    assert.deepEqual(readFileSync(upDotsPartsJ.file.path), dotPayload);

    const travPayload = Buffer.from("safe-basename-only");
    const upTravParts = await adminRaw(home.conn, "POST", "/uploads/parts" + q({ id: "e2e_trav_name_01", name: "../../etc/x", size: String(travPayload.length), offset: "0" }), { "content-type": "application/octet-stream" }, travPayload);
    assert.equal(upTravParts.status, 200, upTravParts.body.toString());
    const upTravPartsJ = json(upTravParts.body);
    assert.equal(upTravPartsJ.file.name, "x");
    assert.equal(dirname(upTravPartsJ.file.path), join(a.data, "uploads"));
    assert.ok(basename(upTravPartsJ.file.path).endsWith("-x"), upTravPartsJ.file.path);
    assert.deepEqual(readFileSync(upTravPartsJ.file.path), travPayload);

    for (const badPath of ["/../overview", "/a/../b", "/%2e%2e/overview"]) {
      const r = await adminRaw(home.conn, "GET", badPath);
      assert.equal(r.status, 404, `pathname traversal ${badPath} must 404: ${r.body.toString()}`);
    }

    // 20 MiB random binary (> 16 MiB MEMBER_BODY) uploaded in 3 parts + 1 duplicate retry, attached to chat,
    // and read back on the second read-only device via GET /sessions/:key/parts with byte-for-byte SHA-256 match.
    const partSize = 8 * 1024 * 1024;
    const big20 = randomBytes(20 * 1024 * 1024);
    const big20Sha = createHash("sha256").update(big20).digest("hex");
    const upId = "e2e_parts_20mib_01";
    const u1 = await adminRaw(home.conn, "POST", "/uploads/parts" + q({ id: upId, name: "large-20m.bin", size: String(big20.length), offset: "0" }), { "content-type": "application/octet-stream" }, big20.subarray(0, partSize));
    assert.equal(u1.status, 200, u1.body.toString());
    assert.equal(json(u1.body).have, partSize);
    assert.equal(json(u1.body).file, undefined);
    const u2 = await adminRaw(home.conn, "POST", "/uploads/parts" + q({ id: upId, name: "large-20m.bin", size: String(big20.length), offset: String(partSize) }), { "content-type": "application/octet-stream" }, big20.subarray(partSize, partSize * 2));
    assert.equal(u2.status, 200, u2.body.toString());
    assert.equal(json(u2.body).have, partSize * 2);
    // Duplicate retry of part 2 is strictly idempotent.
    const u2Dup = await adminRaw(home.conn, "POST", "/uploads/parts" + q({ id: upId, name: "large-20m.bin", size: String(big20.length), offset: String(partSize) }), { "content-type": "application/octet-stream" }, big20.subarray(partSize, partSize * 2));
    assert.equal(u2Dup.status, 200, u2Dup.body.toString());
    assert.equal(json(u2Dup.body).have, partSize * 2);
    const u3 = await adminRaw(home.conn, "POST", "/uploads/parts" + q({ id: upId, name: "large-20m.bin", size: String(big20.length), offset: String(partSize * 2) }), { "content-type": "application/octet-stream" }, big20.subarray(partSize * 2));
    assert.equal(u3.status, 200, u3.body.toString());
    const u3j = json(u3.body);
    assert.equal(u3j.have, big20.length);
    assert.equal(u3j.file.name, "large-20m.bin");
    assert.equal(u3j.file.size, big20.length);

    const sentBig = await adminRaw(home.conn, "POST", `/threads/${thread}/messages`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ text: "big-20m", attachments: [u3j.file] })));
    assert.equal(sentBig.status, 200, sentBig.body.toString());
    let bigBase = "";
    const db2 = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const att = JSON.parse((db2.prepare("SELECT attachments FROM entries WHERE thread=? AND text='big-20m'").get(thread) as any).attachments);
      bigBase = basename(att[0].path);
    } finally {
      db2.close();
    }
    const dlChunks: Buffer[] = [];
    for (let off = 0; off < big20.length; off += partSize) {
      const r = await adminRaw(looker.conn, "GET", `/sessions/${encKey}/parts` + q({ name: bigBase, offset: String(off), length: String(partSize) }));
      assert.equal(r.status, 200, `part at ${off}: ${r.body.toString().slice(0, 200)}`);
      assert.equal(r.headers["stillfail-total"], String(big20.length));
      dlChunks.push(r.body);
    }
    const reassembled = Buffer.concat(dlChunks);
    assert.equal(reassembled.length, big20.length);
    assert.equal(createHash("sha256").update(reassembled).digest("hex"), big20Sha, "20 MiB round-trip SHA-256 must match byte-for-byte");

    // 30 MiB whole POST /uploads (> 16 MiB MEMBER_BODY) must return 413 cleanly in < 5s (never hang 240s),
    // and the same connection must stay healthy for subsequent 200 requests.
    const tooBig30 = Buffer.alloc(30 * 1024 * 1024, 0x5a);
    const t413 = Date.now();
    const res413 = await adminRaw(home.conn, "POST", "/uploads" + q({ name: "too-big-30m.bin" }), { "content-type": "application/octet-stream" }, tooBig30);
    const elapsed413 = Date.now() - t413;
    assert.equal(res413.status, 413, `expected 413, got ${res413.status}: ${res413.body.toString().slice(0, 200)}`);
    assert.ok(elapsed413 < 5000, `30 MiB 413 took ${elapsed413}ms (must be < 5000ms)`);
    assert.equal(typeof json(res413.body).error, "string");
    const after413 = await adminRaw(home.conn, "GET", "/overview");
    assert.equal(after413.status, 200, `same conn after 413 failed: ${after413.status}`);

    // Its transfers are its own: none yet.
    assert.deepEqual(json((await adminRaw(joined.conn, "GET", "/drive/transfers")).body), { transfers: [] });
    // A grant another station reads with (asked over the door by a member who may change the station: admin.ts
    // `readOnlyMay`), and a copy within this station, run apart and told as it ends: the asker's alone.
    const asJson = { "content-type": "application/json" };
    const granted = await adminRaw(home.conn, "POST", "/drive/grant", asJson, Buffer.from(JSON.stringify({ root: homeRoot, names: ["a b.bin"], move: true })));
    assert.equal(granted.status, 200, granted.body.toString());
    assert.match(json(granted.body).grant, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.equal((await adminRaw(looker.conn, "POST", "/drive/grant", asJson, Buffer.from(JSON.stringify({ root: homeRoot, names: ["a b.bin"] })))).status, 403);
    mkdirSync(join(homeRoot, "copied"), { recursive: true });
    const started = await adminRaw(home.conn, "POST", "/drive/transfers", asJson, Buffer.from(JSON.stringify({ from: { root: homeRoot, names: ["a b.bin"] }, to: { root: homeRoot, path: "copied" } })));
    assert.equal(started.status, 200, started.body.toString());
    const id = json(started.body).transfer.id;
    const done = await given("the copy done", async () => {
      const all = json((await adminRaw(home.conn, "GET", "/drive/transfers")).body).transfers;
      return all.find((t: any) => t.id === id && t.state === "done");
    });
    assert.equal(done.items, undefined, "listed without what it copies");
    assert.deepEqual(readFileSync(join(homeRoot, "copied", "a b.bin")), bytes, "copied byte for byte");
  } finally {
    for (const ep of eps) await ep.close();
    await station.stop();
  }
});
