// A file sent as the app sends one (POST /admin-api/uploads, hub.ts `saveUpload`): taken whole past the 1 MiB of a
// JSON body, kept in the uploads under its name made safe (cut at whole characters), refused past 50 MiB; named in a
// message, moved into its chat's uploads, never into the station's own uploads where a chat's workspace is the data
// directory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";

const binary = process.argv[2];
const data = await mkdtemp(join(tmpdir(), "host-up-"));

const post = (port, path, body, type) => new Promise((resolve, reject) => {
  const req = request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-length": body.length, ...(type ? { "content-type": type } : {}) } }, (res) => {
    const parts = [];
    res.on("data", (d) => parts.push(d));
    res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString("utf8") }));
  });
  req.on("error", reject);
  req.end(body);
});

const listeners = [];
for (let i = 0; i < 2; i++) {
  const s = createServer();
  listeners.push(s);
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
}
await writeFile(join(data, "BUILD"), "");
const profiles = [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-uploads-test" }, models: ["claude-opus-5-5"] }];
await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", profiles, maxNudges: 0 }));
const child = spawn(binary, ["run", "--app", data, "--data", data, "--launcher-fds", "3,4,5"], {
  stdio: ["ignore", "ignore", "inherit", ...listeners.map((s) => s._handle.fd), "pipe"],
  // (no agent's runtime on its PATH: a message's turn ends at once)
  env: { ...process.env, PATH: "/usr/bin:/bin", STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_JOB_CGROUP: "0" },
});
for (const s of listeners) s.close();
const ended = once(child, "exit");
const control = child.stdio[5];
const lines = createInterface({ input: control })[Symbol.asyncIterator]();
try {
  let port = 0;
  while (port === 0) {
    const { value, done } = await lines.next();
    if (done) throw new Error("control channel ended before the agents' door opened");
    const m = JSON.parse(value);
    if (m.serving === "mcp") port = m.port;
  }
  const bytes = randomBytes(2 * 1024 * 1024);
  const up = await post(port, "/admin-api/uploads?name=..%2F.big%01.bin", bytes);
  assert.equal(up.status, 200, up.text);
  const said = JSON.parse(up.text);
  assert.equal(said.name, "big_.bin");
  assert.equal(said.size, bytes.length);
  assert.ok(said.path.startsWith(join(data, "uploads") + "/"), said.path);
  assert.deepEqual(await readFile(said.path), bytes);
  // (refused as its length is said, before any of it is read)
  const big = await new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/admin-api/uploads?name=huge.bin", method: "POST", headers: { "content-length": 50 * 1024 * 1024 + 1 } }, (res) => { res.resume(); resolve(res.statusCode); req.destroy(); });
    req.on("error", reject);
    req.flushHeaders();
  });
  assert.equal(big, 413);

  const json = (path, body) => post(port, path, Buffer.from(JSON.stringify(body)), "application/json");
  const made = await json("/admin-api/sessions", { runtime: "claude", profile: "cc" });
  assert.equal(made.status, 200, made.text);
  const session = JSON.parse(made.text);
  const thread = session.thread?.id ?? session.thread?.thread?.id;
  assert.ok(Number.isInteger(thread), made.text);
  // (names of 125, 244 and 141 bytes: kept on disk as at most 120 bytes of whole characters, so the stamp before it and
  // a part's prefix never pass a file name's 255 bytes; answered at 120 characters as hub.ts names them, and shown so)
  const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
  try {
    const ws = db.prepare("SELECT workspace FROM sessions WHERE key = ?").get(session.key).workspace;
    for (const [wide, safe] of [["a" + "文".repeat(40) + ".txt", "a" + "文".repeat(39)], ["文".repeat(80) + ".txt", "文".repeat(40)]]) {
      const upWide = await post(port, `/admin-api/uploads?name=${encodeURIComponent(wide)}`, Buffer.from(wide));
      assert.equal(upWide.status, 200, upWide.text);
      const saidWide = JSON.parse(upWide.text);
      assert.equal(saidWide.name, wide);
      assert.ok(saidWide.path.endsWith("-" + safe) && !saidWide.path.includes("\uFFFD"), saidWide.path);
      assert.ok(existsSync(saidWide.path), saidWide.path);
      const sentWide = await json(`/admin-api/threads/${thread}/messages`, { text: wide, attachments: [{ path: saidWide.path, name: wide }] });
      assert.ok(sentWide.status < 300, sentWide.text);
      const kept = join(ws, "uploads", basename(saidWide.path));
      assert.deepEqual(await readFile(kept), Buffer.from(wide));
      assert.equal(existsSync(saidWide.path), false, "moved out of the station's uploads");
      const shown = db.prepare("SELECT attachments FROM entries WHERE kind = 'message' AND text = ?").get(wide);
      assert.deepEqual(JSON.parse(shown.attachments).map((x) => [x.name, x.path]), [[wide, kept]]);
    }
    // (the answer sent back as it came, as the app sends it: a PDF of 47 Chinese characters keeps `.pdf` in the message,
    // its bytes moved whole)
    {
      const pdfName = "文".repeat(47) + ".pdf";
      const pdf = randomBytes(64 * 1024);
      const upPdf = await post(port, `/admin-api/uploads?name=${encodeURIComponent(pdfName)}`, pdf);
      assert.equal(upPdf.status, 200, upPdf.text);
      const saidPdf = JSON.parse(upPdf.text);
      assert.equal(saidPdf.name, pdfName);
      assert.ok(saidPdf.path.endsWith("-" + "文".repeat(40)), saidPdf.path);
      const sentPdf = await json(`/admin-api/threads/${thread}/messages`, { text: "the pdf", attachments: [saidPdf] });
      assert.ok(sentPdf.status < 300, sentPdf.text);
      const kept = join(ws, "uploads", basename(saidPdf.path));
      assert.deepEqual(await readFile(kept), pdf);
      const shown = JSON.parse(db.prepare("SELECT attachments FROM entries WHERE kind = 'message' AND text = ?").get("the pdf").attachments);
      assert.deepEqual(shown.map((x) => [x.name, x.path]), [[pdfName, kept]]);
      assert.ok(shown[0].name.endsWith(".pdf"), shown[0].name);
    }
    // (a chat whose workspace is the data directory: its uploads would be the station's own, refused, the file kept)
    db.prepare("UPDATE sessions SET workspace = ? WHERE key = ?").run(data, session.key);
  } finally {
    db.close();
  }
  // Foreground writes on the sessions actor (POST /admin-api/sessions) must wait out a brief
  // background SQLite writer (> 250 ms) via busy_timeout instead of returning 500 "database is locked".
  {
    const holder = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
    let locked = false;
    try {
      holder.exec("BEGIN IMMEDIATE");
      locked = true;
      const pending = json("/admin-api/sessions", { runtime: "claude", profile: "cc" });
      // timer: hold BEGIN IMMEDIATE past the former 250 ms busy_timeout so POST /admin-api/sessions exercises the 5000 ms wait
      await new Promise((r) => setTimeout(r, 400));
      holder.exec("COMMIT");
      locked = false;
      const waited = await pending;
      assert.equal(waited.status, 200, waited.text);
    } finally {
      if (locked) holder.exec("ROLLBACK");
      holder.close();
    }
  }
  const upSame = await post(port, "/admin-api/uploads?name=same.txt", Buffer.from("same\n"));
  assert.equal(upSame.status, 200, upSame.text);
  const saidSame = JSON.parse(upSame.text);
  const sentSame = await json(`/admin-api/threads/${thread}/messages`, { text: "into the station's uploads", attachments: [{ path: saidSame.path, name: "same.txt" }] });
  assert.equal(sentSame.status, 400, sentSame.text);
  assert.deepEqual(await readFile(saidSame.path), Buffer.from("same\n"));
  control.write(JSON.stringify({ op: "stop" }) + "\n");
  assert.deepEqual(await ended, [0, null]);
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await rm(data, { recursive: true, force: true });
}
