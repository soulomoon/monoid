// Multi-station live QUIC mesh E2E suite for `station/test/dirsync.test.ts` against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { Store } from "../../../../station/src/store/store.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, sha, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=lin", "-c", "user.email=lin@example.com", "-c", "init.defaultBranch=main", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

const stamp = (path: string) => {
  const st = lstatSync(path);
  return [st.mtimeMs, st.ino, st.size];
};

const hashStr = (s: string) => createHash("sha256").update(JSON.stringify(s)).digest("hex");

function mcpCall(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const req = request({ hostname: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (parsed.error) return reject(new Error(JSON.stringify(parsed.error)));
          resolve({ text: parsed.result.content[0].text, error: parsed.result.isError === true });
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function withPair(fn: (ctx: {
  a: ReturnType<typeof stationDir>;
  b: ReturnType<typeof stationDir>;
  work: string;
  door: number;
  portA: number;
  portB: number;
  grantKeys: ReturnType<typeof makeGrantKeysAndSigner>["grantKeys"];
  signMemberJwt: ReturnType<typeof makeGrantKeysAndSigner>["signMemberJwt"];
  room: string;
  mirror: (name: string) => string;
  use: (tool: string, args: Record<string, unknown>, tok?: string) => Promise<any>;
  useRaw: (tool: string, args: Record<string, unknown>, tok?: string) => Promise<{ text: string; error: boolean }>;
  run: (key: string, dir: string, command: string, more?: Record<string, unknown>) => Promise<{ prepared: any; started: any; sync: any; done: any }>;
  detail: () => string;
}) => Promise<void>) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const [a, b] = [stationDir({ language: "en" }), stationDir({ language: "en" })];
  const work = fresh("work");
  const peers = [{ id: a.id, name: "alpha", ips: [] as string[] }, { id: b.id, name: "beta", ips: [] as string[] }];
  const placeOf = (st: string) => ({ workspace: "w1", workspace_name: "Team", name: st === a.id ? "alpha" : "beta", peers, grant_keys: grantKeys });
  const p = await plane(placeOf);
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", relay_urls: [], revocations: [], ...placeOf(s.id) }));
  }
  const env = (name: string) => ({ PATH: binOf(`${name}-reply`), FAKE_OUT: fresh("out"), FAKE_STATION: name, STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const [sa, sb] = [await launch(a.data, a.app, env("alpha")), await launch(b.data, b.app, env("beta"))];
  const detail = () => `A: ${sa.err()}\nB: ${sb.err()}`;
  const store = Store.open(join(a.data, "stillfail.db"), join(a.data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
  try {
    const [portA, portB] = [await given("A mesh port", () => sa.meshPort(), detail), await given("B mesh port", () => sb.meshPort(), detail)];
    peers[0]!.ips = [`127.0.0.1:${portA}`];
    peers[1]!.ips = [`127.0.0.1:${portB}`];
    p.push();
    for (const s of [a, b]) await given("peer ips", () => readJson(join(s.data, "mesh", "cloud.json"))?.peers?.every((x: any) => x.ips.length === 1), detail);
    store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: work, token: "t1", createdAt: Date.now(), lastActiveAt: Date.now() });
    const useRaw = (tool: string, args: Record<string, unknown>, tok = "t1") => mcpCall(sa.door, tok, tool, tool === "station_list" ? args : { station: "beta", ...args });
    const use = async (tool: string, args: Record<string, unknown>, tok = "t1") => {
      const r = await useRaw(tool, args, tok);
      if (r.error) throw new Error(r.text);
      return JSON.parse(r.text);
    };
    await given("beta reachable via station_list", async () => {
      const r = await use("station_list", {});
      const stB = (r.stations ?? []).find((x: any) => x.id === b.id);
      return stB && !stB.offline && !stB.unanswered ? r : null;
    }, detail, 30_000);
    const room = join(b.data, "remote", "sessions", sha(JSON.stringify(["w1", a.id, "s1"])));
    const mirror = (name: string) => join(room, "work", name);
    const run = async (key: string, dir: string, command: string, more: Record<string, unknown> = {}) => {
      const prepared = await use("station_task", { key, action: "prepare", command, dir, ...more });
      const started = await given(`start ${key}`, async () => {
        const s = await use("station_task", { key, action: "start" });
        return s.syncing === true ? null : s;
      }, detail, 30_000);
      const done = await given(`finish ${key}`, async () => {
        const g = await use("station_task", { key, action: "get" });
        return g.job && g.job.state !== "running" && g.job.state !== "queued" ? g : null;
      }, detail, 30_000);
      await given(`mirror ${prepared.dir} idle after ${key}`, async () => {
        const ms = (await use("station_task", { action: "mirrors" })).mirrors ?? [];
        const found = ms.find((m: any) => m.name === prepared.dir);
        return found && found.busy === false ? found : null;
      }, detail, 30_000);
      return { prepared, started, sync: started.sync, done };
    };
    await fn({ a, b, work, door: sa.door, portA, portB, grantKeys, signMemberJwt, room, mirror, use, useRaw, run, detail });
  } finally {
    store.close();
    await sa.stop();
    await sb.stop();
  }
}

test("dirsync live QUIC mesh: git & non-git incremental sync, conflicts, mtime/legacy-manifest, back + patch, kind-reuse, and archive close_session", { skip, timeout: 120_000 }, async () => {
  await withPair(async (ctx) => {
    // 1. Git repo incremental sync, 3 MiB incompressible file, CRLF .gitattributes, exec bit, symlinks, ignored dirs.
    const repo = join(ctx.work, "app");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "node_modules/\ndist/\n");
    writeFileSync(join(repo, "src", "a.txt"), "alpha\n");
    writeFileSync(join(repo, "src", "b.txt"), "beta\n");
    writeFileSync(join(repo, "run.sh"), "#!/bin/sh\necho run\n");
    chmodSync(join(repo, "run.sh"), 0o755);
    const big = randomBytes(3 * 1024 * 1024 + 17);
    writeFileSync(join(repo, "big.bin"), big);
    writeFileSync(join(repo, ".gitattributes"), "*.bat text eol=crlf\n");
    writeFileSync(join(repo, "w.bat"), "@echo off\r\necho hi\r\n");
    symlinkSync("src/a.txt", join(repo, "inside"));
    symlinkSync("/etc/hosts", join(repo, "outside"));
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "first");
    writeFileSync(join(repo, "notes.txt"), "untracked\n");
    mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "dep", "index.js"), "ignored\n");
    mkdirSync(join(repo, "dist"));
    writeFileSync(join(repo, "dist", "out.js"), "ignored\n");

    const first = await ctx.run("k1", repo, "mkdir -p node_modules && echo warm > node_modules/keep.js && cat src/a.txt > made.txt");
    assert.equal(first.prepared.dir, "app");
    assert.equal(first.started.job.cwd, ctx.mirror("app"));
    assert.equal(first.done.job.exitCode, 0);
    assert.equal(first.sync.git, true);
    assert.equal(first.sync.files, 9);
    assert.deepEqual(first.sync.skipped, [{ path: "outside", why: "symbolic link leading out of the directory" }]);
    assert.equal(first.sync.sent.files, 9);
    assert.equal(first.sync.written, 9);
    assert.equal(first.sync.sent.requests, 1);
    const m = ctx.mirror("app");
    assert.equal(readFileSync(join(m, "src", "a.txt"), "utf8"), "alpha\n");
    assert.equal(readFileSync(join(m, "notes.txt"), "utf8"), "untracked\n");
    assert.equal(readFileSync(join(m, "w.bat"), "utf8"), "@echo off\r\necho hi\r\n");
    assert.ok(readFileSync(join(m, "big.bin")).equals(big));
    assert.ok(statSync(join(m, "run.sh")).mode & 0o100);
    assert.equal(statSync(join(m, "src", "a.txt")).mode & 0o111, 0);
    assert.equal(readlinkSync(join(m, "inside")), "src/a.txt");
    for (const gone of ["outside", "dist", join("node_modules", "dep"), ".git"]) assert.ok(!existsSync(join(m, gone)), gone);
    assert.equal(readFileSync(join(m, "made.txt"), "utf8"), "alpha\n");

    const kept = Object.fromEntries(["big.bin", "run.sh", "w.bat", "notes.txt", join("node_modules", "keep.js"), "made.txt"].map((f) => [f, stamp(join(m, f))]));
    writeFileSync(join(repo, "src", "a.txt"), "alpha, again\n");
    rmSync(join(repo, "src", "b.txt"));
    writeFileSync(join(repo, "src", "c.txt"), "gamma\n");
    const second = await ctx.run("k2", repo, "cat src/a.txt src/c.txt > made2.txt");
    assert.deepEqual([second.sync.files, second.sync.sent.files, second.sync.sent.bytes, second.sync.written, second.sync.removed, second.sync.sent.requests], [9, 2, 19, 2, 1, 1]);
    assert.equal(readFileSync(join(m, "src", "a.txt"), "utf8"), "alpha, again\n");
    assert.ok(!existsSync(join(m, "src", "b.txt")));
    assert.equal(readFileSync(join(m, "made2.txt"), "utf8"), "alpha, again\ngamma\n");
    for (const [file, was] of Object.entries(kept)) assert.deepEqual(stamp(join(m, file)), was, `${file} untouched`);

    const third = await ctx.run("k3", repo, "true");
    assert.deepEqual([third.sync.sent.files, third.sync.written, third.sync.removed, third.sync.sent.requests], [0, 0, 0, 0]);
    const fourth = await ctx.run("k4", repo, "echo local > src/a.txt");
    assert.equal(fourth.sync.sent.files, 0);
    const fifth = await ctx.run("k5", repo, "true");
    assert.deepEqual([fifth.sync.sent.files, fifth.sync.written], [0, 0]);
    assert.equal(readFileSync(join(m, "src", "a.txt"), "utf8"), "local\n");
    const again = await ctx.use("station_task", { key: "k5", action: "start" });
    assert.equal(again.job.id, fifth.started.job.id);
    assert.equal(again.sync, undefined);

    // 2. Conflict refusals: modified both sides, restored mtime + patched ctime, 5-element legacy manifest, new mirror result, and matching-change adoption.
    const cdir = join(ctx.work, "conflicts");
    mkdirSync(cdir);
    writeFileSync(join(cdir, "trace"), "original\n");
    await ctx.run("c-rec", cdir, "echo remote > trace");
    writeFileSync(join(cdir, "trace"), "local\n");
    await ctx.use("station_task", { key: "c-next", action: "prepare", command: "true", dir: cdir });
    await assert.rejects(ctx.use("station_task", { key: "c-next", action: "start" }), /conflict.*trace|trace.*conflict/i);
    assert.equal(readFileSync(join(ctx.mirror("conflicts"), "trace"), "utf8"), "remote\n");

    const mdir = join(ctx.work, "same-mtime");
    mkdirSync(mdir);
    writeFileSync(join(mdir, "trace"), "before\n");
    await ctx.run("mt-rec", mdir, "cp -p trace ../trace-stamp && printf 'remote\\n' > trace && touch -r ../trace-stamp trace");
    const mtManifestPath = join(ctx.room, "mirrors", "same-mtime.json");
    const mtManifest = readJson(mtManifestPath);
    const mtSt = statSync(join(ctx.mirror("same-mtime"), "trace"));
    mtManifest.files.trace[5] = mtSt.ctimeMs;
    writeFileSync(mtManifestPath, JSON.stringify(mtManifest));
    writeFileSync(join(mdir, "trace"), "source\n");
    await ctx.use("station_task", { key: "mt-next", action: "prepare", command: "true", dir: mdir });
    await assert.rejects(ctx.use("station_task", { key: "mt-next", action: "start" }), /conflict.*trace|trace.*conflict/i);
    assert.equal(readFileSync(join(ctx.mirror("same-mtime"), "trace"), "utf8"), "remote\n");
    assert.ok(existsSync(join(ctx.work, "station-back", "mt-rec", "changes.patch")), "changes.patch brought back on mtime-restored remote edit");

    const odir = join(ctx.work, "old-manifest");
    mkdirSync(odir);
    writeFileSync(join(odir, "input"), "input\n");
    writeFileSync(join(odir, "trace"), "before\n");
    await ctx.run("om-rec", odir, "cp -p trace ../old-stamp && printf 'remote\\n' > trace && touch -r ../old-stamp trace");
    const omPath = join(ctx.room, "mirrors", "old-manifest.json");
    const om = readJson(omPath);
    for (const entry of Object.values(om.files) as unknown[][]) entry.length = 5;
    writeFileSync(omPath, JSON.stringify(om));
    await ctx.run("om-again", odir, "true");
    assert.equal(readFileSync(join(ctx.mirror("old-manifest"), "trace"), "utf8"), "remote\n");
    assert.equal(readJson(omPath).files.input.length, 6);
    writeFileSync(join(odir, "trace"), "source\n");
    await ctx.use("station_task", { key: "om-next", action: "prepare", command: "true", dir: odir });
    await assert.rejects(ctx.use("station_task", { key: "om-next", action: "start" }), /conflict.*trace|trace.*conflict/i);

    const nrdir = join(ctx.work, "new-results");
    mkdirSync(nrdir);
    writeFileSync(join(nrdir, "input"), "input\n");
    await ctx.run("nr-rec", nrdir, "echo remote > trace");
    writeFileSync(join(nrdir, "trace"), "local\n");
    await ctx.use("station_task", { key: "nr-next", action: "prepare", command: "true", dir: nrdir });
    await assert.rejects(ctx.use("station_task", { key: "nr-next", action: "start" }), /conflict.*trace|trace.*conflict/i);

    const adir = join(ctx.work, "adopt");
    mkdirSync(adir);
    writeFileSync(join(adir, "trace"), "original\n");
    await ctx.run("ad-1", adir, "echo remote > trace");
    writeFileSync(join(adir, "trace"), "remote\n");
    const same = await ctx.run("ad-2", adir, "true");
    assert.equal(same.sync.written, 0);
    writeFileSync(join(adir, "trace"), "new local\n");
    await ctx.run("ad-3", adir, "true");
    assert.equal(readFileSync(join(ctx.mirror("adopt"), "trace"), "utf8"), "new local\n");

    // 3. Non-Git dedup & zero-upload rename.
    const pdir = join(fresh("plain-outer"), "plain");
    mkdirSync(join(pdir, "src", "node_modules", "x"), { recursive: true });
    mkdirSync(join(pdir, "target", "debug"), { recursive: true });
    writeFileSync(join(pdir, "src", "main.c"), "int main;\n");
    writeFileSync(join(pdir, "src", "node_modules", "x", "i.js"), "no\n");
    writeFileSync(join(pdir, "target", "debug", "app"), "no\n");
    writeFileSync(join(pdir, "same-1"), "twins\n");
    writeFileSync(join(pdir, "same-2"), "twins\n");
    const p1 = await ctx.run("p1", pdir, "true");
    assert.deepEqual([p1.sync.git, p1.sync.files, p1.sync.sent.files, p1.sync.written], [false, 3, 2, 3]);
    const pm = ctx.mirror("plain");
    assert.ok(!existsSync(join(pm, "target")) && !existsSync(join(pm, "src", "node_modules")));
    const beforeStamp = stamp(join(pm, "src", "main.c"));
    renameSync(join(pdir, "same-2"), join(pdir, "renamed"));
    const p2 = await ctx.run("p2", pdir, "true");
    assert.deepEqual([p2.sync.sent.files, p2.sync.written, p2.sync.removed], [0, 1, 1]);
    assert.equal(readFileSync(join(pm, "renamed"), "utf8"), "twins\n");
    assert.deepEqual(stamp(join(pm, "src", "main.c")), beforeStamp);

    // 4. `back` bring-back + `changes.patch` applies cleanly with `git apply`.
    const proj = join(ctx.work, "proj");
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "a.txt"), "one\n");
    writeFileSync(join(proj, "src", "gone.txt"), "bye\n");
    git(proj, "init", "-q");
    git(proj, "add", "-A");
    git(proj, "commit", "-q", "-m", "first");
    await ctx.run("bk1", proj, "mkdir -p out/sub && echo report > out/r.txt && printf 'bin' > out/sub/b.bin && echo two >> src/a.txt && rm src/gone.txt", { back: ["out", "missing.txt"] });
    const backDir = join(ctx.work, "station-back", "bk1");
    assert.equal(readFileSync(join(backDir, "out", "r.txt"), "utf8"), "report\n");
    assert.equal(readFileSync(join(backDir, "out", "sub", "b.bin"), "utf8"), "bin");
    const patchPath = join(backDir, "changes.patch");
    assert.ok(existsSync(patchPath), "changes.patch written");
    git(proj, "apply", "--check", patchPath);
    git(proj, "apply", patchPath);
    assert.equal(readFileSync(join(proj, "src", "a.txt"), "utf8"), "one\ntwo\n");
    assert.ok(!existsSync(join(proj, "src", "gone.txt")));

    // 5. Same-hash regular file vs symlink never cross-reuse; exec bit reuses regular file.
    const kr = join(fresh("kr-outer"), "reuse-kind");
    mkdirSync(kr);
    writeFileSync(join(kr, "target.txt"), "payload\n");
    writeFileSync(join(kr, "as-file"), "target.txt");
    const rk1 = await ctx.run("rk1", kr, "true");
    assert.equal(rk1.sync.sent.files, 2);
    const krm = ctx.mirror("reuse-kind");
    writeFileSync(join(kr, "as-exec-only"), "target.txt");
    chmodSync(join(kr, "as-exec-only"), 0o755);
    const rkExec = await ctx.run("rk1-exec", kr, "true");
    assert.equal(rkExec.sync.sent.files, 0);
    assert.ok((statSync(join(krm, "as-exec-only")).mode & 0o100) !== 0);
    symlinkSync("target.txt", join(kr, "as-link"));
    writeFileSync(join(kr, "as-exec"), "target.txt");
    chmodSync(join(kr, "as-exec"), 0o755);
    const rk2 = await ctx.run("rk2", kr, "true");
    assert.equal(rk2.sync.sent.files, 1);
    assert.ok(lstatSync(join(krm, "as-link")).isSymbolicLink());
    assert.equal(readlinkSync(join(krm, "as-link")), "target.txt");
    symlinkSync("target.txt", join(kr, "as-link-2"));
    const rk3 = await ctx.run("rk3", kr, "true");
    assert.equal(rk3.sync.sent.files, 0);
    rmSync(join(kr, "as-file"));
    rmSync(join(kr, "as-exec"));
    symlinkSync("target.txt", join(kr, "as-file"));
    rmSync(join(kr, "as-link"));
    rmSync(join(kr, "as-link-2"));
    writeFileSync(join(kr, "as-link"), "target.txt");
    chmodSync(join(kr, "as-link"), 0o755);
    const rk4 = await ctx.run("rk4", kr, "true");
    assert.ok(lstatSync(join(krm, "as-file")).isSymbolicLink());
    assert.ok(!lstatSync(join(krm, "as-link")).isSymbolicLink());
    assert.equal(rk4.sync.written, 2);

    // 6. Session archive removes `remote/prepared/<hash(session)>`, sends `session.close` to B (with `since = now`),
    //    stops running remote tasks on B, and removes B's remote session room.
    await ctx.use("station_task", { key: "arch-run", action: "prepare", command: "echo $$ > run.pid && exec sleep 60" });
    const archStarted = await ctx.use("station_task", { key: "arch-run", action: "start" });
    assert.equal(archStarted.job.state, "running");
    const ownPrep = join(ctx.a.data, "remote", "prepared", hashStr("s1"));
    assert.ok(existsSync(ownPrep) && readdirSync(ownPrep).length > 0, "prepared tasks directory exists before archive");
    assert.ok(existsSync(ctx.room), "B remote session room exists before archive");
    const pidFile = join(ctx.room, "work", "run.pid");
    const archPid = await given("arch-run pid written on B", () => {
      if (!existsSync(pidFile)) return null;
      const n = Number(readFileSync(pidFile, "utf8").trim());
      return Number.isInteger(n) && n > 1 ? n : null;
    }, ctx.detail, 15_000);
    process.kill(archPid, 0);
    const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
    const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    try {
      const bConn = await openAdminConn(ep, ctx.b.id, `127.0.0.1:${ctx.portB}`, ctx.signMemberJwt("w1", ep.id(), "owner", { sub: "u1", email: "lin@example.com" }));
      const beforeJob = await adminRaw(bConn.conn, "GET", `/jobs/${encodeURIComponent(archStarted.job.id)}`, {}, Buffer.alloc(0));
      assert.equal(beforeJob.status, 200, `B job must exist before archive: ${beforeJob.status} ${beforeJob.body.toString("utf8")}`);
      assert.equal(JSON.parse(beforeJob.body.toString("utf8")).state, "running", "B job must be running before archive");
      const conn = await openAdminConn(ep, ctx.a.id, `127.0.0.1:${ctx.portA}`, ctx.signMemberJwt("w1", ep.id(), "owner", { sub: "u1", email: "lin@example.com" }));
      const arch = await adminRaw(conn.conn, "POST", "/sessions/s1/archive", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ archived: true })));
      assert.equal(arch.status, 200, arch.body.toString("utf8"));
      await given("prepared dir removed on session archive", () => (!existsSync(ownPrep) ? true : null), ctx.detail, 15_000);
      await given("B remote session room removed via session.close", () => (!existsSync(ctx.room) ? true : null), ctx.detail, 15_000);
      await given("B remote task stopped by session.close", async () => {
        const jres = await adminRaw(bConn.conn, "GET", `/jobs/${encodeURIComponent(archStarted.job.id)}`, {}, Buffer.alloc(0));
        if (jres.status === 200) {
          const j = JSON.parse(jres.body.toString("utf8"));
          if (j.state === "stopped" || j.state === "exited" || j.state === "failed") return true;
          return null;
        }
        if (jres.status === 404) {
          try { process.kill(archPid, 0); return null; } catch (e: any) { return e?.code === "ESRCH" ? true : null; }
        }
        return null;
      }, ctx.detail, 15_000);
    } finally {
      await ep.close();
    }
  });
});

test("dirsync live QUIC mesh: mirror concurrency exclusion, relative dir refusal, and remove edge cases", { skip, timeout: 120_000 }, async () => {
  await withPair(async (ctx) => {
    // 1. Relative `dir` refused; tasks without `dir` work.
    await assert.rejects(ctx.use("station_task", { key: "rel", action: "prepare", command: "true", dir: "relative" }), /absolute path/);
    const plain = await ctx.use("station_task", { key: "plain", action: "prepare", command: "true" });
    assert.deepEqual(plain, { key: "plain", prepared: true });

    // 2. One task at a time in a mirror; another dir runs concurrently; stop frees mirror.
    const busy = join(fresh("busy-outer"), "busy");
    mkdirSync(busy);
    writeFileSync(join(busy, "f"), "1\n");
    await ctx.use("station_task", { key: "long", action: "prepare", command: "sleep 60", dir: busy });
    const long = await given("long started", async () => {
      const r = await ctx.use("station_task", { key: "long", action: "start" });
      return r.syncing === true ? null : r;
    }, ctx.detail, 30_000);
    assert.equal(long.job.state, "running");
    await ctx.use("station_task", { key: "next", action: "prepare", command: "true", dir: busy });
    writeFileSync(join(busy, "f"), "2\n");
    await assert.rejects(ctx.use("station_task", { key: "next", action: "start" }), /nothing was started: task long is running in busy/);
    assert.equal(readFileSync(join(ctx.mirror("busy"), "f"), "utf8"), "1\n");
    assert.equal((await ctx.use("station_task", { key: "next", action: "get" })).job, null);

    const other = join(fresh("other-outer"), "other");
    mkdirSync(other);
    writeFileSync(join(other, "g"), "g\n");
    const free = await ctx.run("free", other, "cat g");
    assert.equal(free.sync.sent.files, 1);

    await ctx.use("station_task", { key: "long", action: "stop" });
    await given("long stopped and mirror idle", async () => {
      const ms = (await ctx.use("station_task", { action: "mirrors" })).mirrors ?? [];
      const found = ms.find((m: any) => m.name === "busy");
      return found && found.busy === false ? found : null;
    }, ctx.detail, 30_000);
    const next = await ctx.run("next", busy, "true");
    assert.equal(next.sync.sent.files, 1);
    assert.equal(readFileSync(join(ctx.mirror("busy"), "f"), "utf8"), "2\n");

    // 3. Concurrent dirsync + `station_file` upload complete cleanly over live QUIC mesh.
    const upLocal = join(ctx.work, "input.bin");
    writeFileSync(upLocal, randomBytes(400 * 1024));
    await ctx.use("station_task", { key: "up", action: "prepare", command: "wc -c input.bin" });
    writeFileSync(join(other, "g"), "g2\n");
    await ctx.use("station_task", { key: "conc-sync", action: "prepare", command: "true", dir: other });
    const [upRes, syncRes] = await Promise.all([
      ctx.use("station_file", { key: "up", direction: "upload", local: upLocal, path: "input.bin" }),
      given("conc-sync started", async () => {
        const r = await ctx.use("station_task", { key: "conc-sync", action: "start" });
        return r.syncing === true ? null : r;
      }, ctx.detail, 30_000),
    ]);
    assert.equal(upRes.bytes, 400 * 1024);
    assert.equal(syncRes.sync.sent.files, 1);

    // 4. `remove` edge cases: ENOENT, parent symlink escape, EACCES 0555/0000, ENOTDIR.
    const rdir = join(fresh("rm-outer"), "remove-edges");
    mkdirSync(join(rdir, "sub"), { recursive: true });
    mkdirSync(join(rdir, "esc"), { recursive: true });
    writeFileSync(join(rdir, "gone.txt"), "gone\n");
    writeFileSync(join(rdir, "sub", "locked.txt"), "locked\n");
    writeFileSync(join(rdir, "esc", "same.txt"), "identical\n");
    await ctx.run("rm1", rdir, "true");
    const rm = ctx.mirror("remove-edges");
    const manifestPath = join(ctx.room, "mirrors", "remove-edges.json");

    rmSync(join(rm, "gone.txt"));
    rmSync(join(rdir, "gone.txt"));
    await ctx.run("rm2", rdir, "true");
    assert.equal(readJson(manifestPath).files["gone.txt"], undefined);

    const outside = fresh("rm-out");
    writeFileSync(join(outside, "same.txt"), "identical\n");
    rmSync(join(rm, "esc"), { recursive: true });
    symlinkSync(outside, join(rm, "esc"));
    rmSync(join(rdir, "esc", "same.txt"));
    await ctx.use("station_task", { key: "rm3", action: "prepare", command: "true", dir: rdir });
    await assert.rejects(ctx.use("station_task", { key: "rm3", action: "start" }), /cannot remove esc\/same\.txt on the target:.*symbolic link/);
    assert.equal(readFileSync(join(outside, "same.txt"), "utf8"), "identical\n");
    assert.ok(readJson(manifestPath).files["esc/same.txt"] !== undefined);
    rmSync(join(rm, "esc"));
    mkdirSync(join(rm, "esc"));
    writeFileSync(join(rm, "esc", "same.txt"), "identical\n");
    const recEsc = await ctx.run("rm3-ok", rdir, "true");
    assert.equal(recEsc.sync.removed, 1);

    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      rmSync(join(rdir, "sub", "locked.txt"));
      chmodSync(join(rm, "sub"), 0o555);
      try {
        await ctx.use("station_task", { key: "rm4", action: "prepare", command: "true", dir: rdir });
        await assert.rejects(ctx.use("station_task", { key: "rm4", action: "start" }), /cannot remove sub\/locked\.txt on the target:.*check permissions or clean the mirror/);
        assert.ok(readJson(manifestPath).files["sub/locked.txt"] !== undefined);
      } finally {
        chmodSync(join(rm, "sub"), 0o755);
      }
      assert.equal((await ctx.run("rm5", rdir, "true")).sync.removed, 1);

      mkdirSync(join(rdir, "sub0"), { recursive: true });
      writeFileSync(join(rdir, "sub0", "hidden.txt"), "hidden\n");
      await ctx.run("rm6-setup", rdir, "true");
      rmSync(join(rdir, "sub0", "hidden.txt"));
      chmodSync(join(rm, "sub0"), 0o000);
      try {
        await ctx.use("station_task", { key: "rm6", action: "prepare", command: "true", dir: rdir });
        await assert.rejects(ctx.use("station_task", { key: "rm6", action: "start" }), /cannot remove sub0\/hidden\.txt on the target:.*check permissions or clean the mirror/);
        assert.ok(readJson(manifestPath).files["sub0/hidden.txt"] !== undefined);
      } finally {
        chmodSync(join(rm, "sub0"), 0o755);
      }
      assert.equal((await ctx.run("rm7", rdir, "true")).sync.removed, 1);
    }

    mkdirSync(join(rdir, "notdir"), { recursive: true });
    writeFileSync(join(rdir, "notdir", "leaf.txt"), "leaf\n");
    await ctx.run("rm8-setup", rdir, "true");
    rmSync(join(rdir, "notdir", "leaf.txt"));
    rmSync(join(rm, "notdir"), { recursive: true });
    writeFileSync(join(rm, "notdir"), "i am a regular file\n");
    await ctx.use("station_task", { key: "rm8", action: "prepare", command: "true", dir: rdir });
    await assert.rejects(ctx.use("station_task", { key: "rm8", action: "start" }), /cannot remove notdir\/leaf\.txt on the target:.*check permissions or clean the mirror/);
    rmSync(join(rm, "notdir"));
    mkdirSync(join(rm, "notdir"));
    writeFileSync(join(rm, "notdir", "leaf.txt"), "leaf\n");
    assert.equal((await ctx.run("rm9", rdir, "true")).sync.removed, 1);
  });
});

test("dirsync live QUIC mesh: pooled worktrees, CRLF handoff, slotGen upload guard, unmanaged files, file<->dir, pool6", { skip, timeout: 120_000 }, async () => {
  await withPair(async (ctx) => {
    // 1. Pooled git worktrees: 10 sequential branches reuse 1 warm slot, 3 concurrent expand to -s2/-s3.
    const base = join(ctx.work, "pool-repo");
    mkdirSync(join(base, "src"), { recursive: true });
    writeFileSync(join(base, ".gitignore"), "target/\nnode_modules/\n");
    writeFileSync(join(base, "src", "shared.txt"), "shared-content\n");
    writeFileSync(join(base, "src", "branch.txt"), "main\n");
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-q", "-m", "init");

    const wts: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const wt = join(ctx.work, `wt-${i}`);
      git(base, "worktree", "add", "-q", "-b", `feat-${i}`, wt, "HEAD");
      writeFileSync(join(wt, "src", "branch.txt"), `branch-${i}\n`);
      wts.push(wt);
    }

    const r1 = await ctx.run("seq-1", wts[0]!, "mkdir -p target node_modules/dep && echo obj > target/cache.o && echo dep > node_modules/dep/index.js");
    const slot1 = r1.prepared.dir;
    assert.equal(slot1, "pool-repo");
    const m1 = ctx.mirror(slot1);
    const sharedStamp = stamp(join(m1, "src", "shared.txt"));
    const cacheStamp = stamp(join(m1, "target", "cache.o"));

    for (let i = 1; i < 10; i++) {
      const r = await ctx.run(`seq-${i + 1}`, wts[i]!, "test -f target/cache.o && test -f node_modules/dep/index.js");
      assert.equal(r.prepared.dir, slot1);
      assert.equal(r.done.job.exitCode, 0);
      assert.equal(readFileSync(join(m1, "src", "branch.txt"), "utf8"), `branch-${i + 1}\n`);
      assert.deepEqual(stamp(join(m1, "src", "shared.txt")), sharedStamp);
      assert.deepEqual(stamp(join(m1, "target", "cache.o")), cacheStamp);
    }
    const listed = await ctx.use("station_task", { action: "mirrors" });
    const mInfo = listed.mirrors.find((x: any) => x.name === slot1);
    assert.ok(typeof mInfo.pool === "string" && mInfo.pool.length === 16);
    assert.equal(mInfo.dir, wts[9]);

    const c1p = await ctx.use("station_task", { key: "conc-1", action: "prepare", command: "sleep 60", dir: wts[0] });
    await ctx.use("station_task", { key: "conc-1", action: "start" });
    const c2p = await ctx.use("station_task", { key: "conc-2", action: "prepare", command: "sleep 60", dir: wts[1] });
    await ctx.use("station_task", { key: "conc-2", action: "start" });
    const c3p = await ctx.use("station_task", { key: "conc-3", action: "prepare", command: "sleep 60", dir: wts[2] });
    await ctx.use("station_task", { key: "conc-3", action: "start" });
    const slots = [c1p.dir, c2p.dir, c3p.dir];
    assert.equal(new Set(slots).size, 3);
    assert.ok(slots.includes("pool-repo") && slots.includes("pool-repo-s2") && slots.includes("pool-repo-s3"));
    const stopped: unknown[] = [];
    for (const k of ["conc-1", "conc-2", "conc-3"]) stopped.push(await ctx.use("station_task", { key: k, action: "stop" }));
    // (what holds a slot, when one is still held: what each stop answered, each task as the asker sees it, and B's and
    // A's records of it)
    const held = async () => {
      const records = (dir: string) => existsSync(dir) ? readdirSync(dir).map((f) => JSON.stringify(readJson(join(dir, f, "task.json")) ?? readJson(join(dir, f)))).filter((r) => r.includes('"key":"conc-')).join("\n") : "none";
      const tasks = await Promise.all(["conc-1", "conc-2", "conc-3"].map(async (k) => `${k}: ${JSON.stringify(await ctx.use("station_task", { key: k, action: "get" }).catch((e) => String(e)))}`));
      return `stops: ${JSON.stringify(stopped)}\nmirrors: ${JSON.stringify(await ctx.use("station_task", { action: "mirrors" }).catch((e) => String(e)))}\n${tasks.join("\n")}\nB incoming:\n${records(join(ctx.b.data, "remote", "incoming"))}\nA outgoing:\n${records(join(ctx.a.data, "remote", "outgoing"))}\n${ctx.detail()}`;
    };
    await given("all 3 pool slots idle", async () => {
      const ms = (await ctx.use("station_task", { action: "mirrors" })).mirrors ?? [];
      return slots.every((s) => ms.find((x: any) => x.name === s)?.busy === false) ? true : null;
    }, held, 30_000);

    // 2. CRLF vs LF handoff preserves unchanged mtime.
    const eolBase = join(ctx.work, "eol-repo");
    mkdirSync(eolBase, { recursive: true });
    writeFileSync(join(eolBase, "script.txt"), "line1\nline2\n");
    writeFileSync(join(eolBase, "keep.txt"), "unchanged\n");
    git(eolBase, "init", "-q");
    git(eolBase, "add", "-A");
    git(eolBase, "commit", "-q", "-m", "init");
    const wtLf = join(ctx.work, "wt-lf");
    const wtCrlf = join(ctx.work, "wt-crlf");
    git(eolBase, "worktree", "add", "-q", "-b", "lf", wtLf, "HEAD");
    git(eolBase, "worktree", "add", "-q", "-b", "crlf", wtCrlf, "HEAD");
    writeFileSync(join(wtCrlf, "script.txt"), "line1\r\nline2\r\n");
    const e1 = await ctx.run("eol-1", wtLf, "true");
    const em = ctx.mirror(e1.prepared.dir);
    const keepStamp = stamp(join(em, "keep.txt"));
    const e2 = await ctx.run("eol-2", wtCrlf, "true");
    assert.equal(e2.prepared.dir, e1.prepared.dir);
    assert.equal(readFileSync(join(em, "script.txt"), "utf8"), "line1\r\nline2\r\n");
    assert.deepEqual(stamp(join(em, "keep.txt")), keepStamp);

    // 3. `slotGen` upload guard, B's upload on handoff, physical eviction invalidation, and fresh cross-dir prepare claim.
    const upBase = join(ctx.work, "upload-repo");
    mkdirSync(upBase, { recursive: true });
    writeFileSync(join(upBase, "main.txt"), "base\n");
    git(upBase, "init", "-q");
    git(upBase, "add", "-A");
    git(upBase, "commit", "-q", "-m", "init");
    const upA = join(ctx.work, "up-a");
    const upB = join(ctx.work, "up-b");
    git(upBase, "worktree", "add", "-q", "-b", "ua", upA, "HEAD");
    git(upBase, "worktree", "add", "-q", "-b", "ub", upB, "HEAD");
    const warm = await ctx.run("warm-up", upA, "true");
    const slotName = warm.prepared.dir;
    const slotPath = join(ctx.room, "slots", `${slotName}.json`);

    await ctx.use("station_task", { key: "upA", action: "prepare", command: "test -f input.bin", dir: upA });
    const slotA = readJson(slotPath);
    writeFileSync(slotPath, JSON.stringify({ ...slotA, assignedAt: Date.now() - 15 * 60_000 }));
    const prepB = await ctx.use("station_task", { key: "upB", action: "prepare", command: "cat b-input.bin", dir: upB });
    assert.equal(prepB.dir, slotName);
    const slotB = readJson(slotPath);
    assert.ok(slotB.gen > slotA.gen);

    // Fresh cross-dir prepare claim respected by A.
    const prepA1 = await ctx.use("station_task", { key: "upA-fresh", action: "prepare", command: "true", dir: upA });
    assert.notEqual(prepA1.dir, slotName);
    assert.equal(readJson(slotPath).ownerKey, "upB");
    assert.equal(readJson(slotPath).gen, slotB.gen);

    const lateLocal = join(ctx.work, "late.bin");
    writeFileSync(lateLocal, "stale-payload");
    await assert.rejects(ctx.use("station_file", { key: "upA", direction: "upload", local: lateLocal, path: `${slotName}/late.bin` }), /reassigned|slot|another task/i);
    assert.ok(!existsSync(join(ctx.mirror(slotName), "late.bin")));

    const bLocal = join(ctx.work, "b-input.bin");
    writeFileSync(bLocal, "good-from-B\n");
    await ctx.use("station_file", { key: "upB", direction: "upload", local: bLocal, path: `${slotName}/b-input.bin` });
    const startB = await given("upB started", async () => {
      const s = await ctx.use("station_task", { key: "upB", action: "start" });
      return s.syncing === true ? null : s;
    }, ctx.detail, 30_000);
    assert.ok(startB.job.id);
    await given("upB done", async () => {
      const g = await ctx.use("station_task", { key: "upB", action: "get" });
      return g.job?.state === "exited" ? g : null;
    }, ctx.detail, 30_000);
    assert.equal(readFileSync(join(ctx.mirror(slotName), "b-input.bin"), "utf8"), "good-from-B\n");

    const prepCross = await ctx.use("station_task", { key: "crossA", action: "prepare", command: "true", dir: upA });
    assert.notEqual(prepCross.dir, slotName);
    const prepEv = await ctx.use("station_task", { key: "evictB", action: "prepare", command: "cat need.bin", dir: upB });
    assert.equal(prepEv.dir, slotName);
    const needLocal = join(ctx.work, "need.bin");
    writeFileSync(needLocal, "required-bytes\n");
    await ctx.use("station_file", { key: "evictB", direction: "upload", local: needLocal, path: `${slotName}/need.bin` });
    const slotEv = readJson(slotPath);
    writeFileSync(slotPath, JSON.stringify({ ...slotEv, assignedAt: Date.now() - 35 * 60_000, uploadAt: Date.now() - 35 * 60_000 }));
    // A removal answers pending after CLEAN_ANSWER_MS (1 s) while its lane is busy; asking again joins the same run.
    while ((await ctx.use("station_task", { action: "clean", mirror: slotName }))?.pending === true);
    assert.ok(!existsSync(ctx.mirror(slotName)));
    await assert.rejects(ctx.use("station_task", { key: "evictB", action: "start" }), /upload|re-upload|evict|invalidated/i);

    // 4. Nested unmanaged files, post-prepare stray file, bidirectional `file <-> dir/child`.
    const bBase = join(ctx.work, "boundary-repo");
    mkdirSync(join(bBase, "src"), { recursive: true });
    writeFileSync(join(bBase, "src", "main.ts"), "export const v = 1;\n");
    writeFileSync(join(bBase, "shape"), "i am a file\n");
    git(bBase, "init", "-q");
    git(bBase, "add", "-A");
    git(bBase, "commit", "-q", "-m", "init");
    const [bw1, bw2, bw3] = [join(ctx.work, "b-wt1"), join(ctx.work, "b-wt2"), join(ctx.work, "b-wt3")];
    git(bBase, "worktree", "add", "-q", "-b", "b1", bw1, "HEAD");
    git(bBase, "worktree", "add", "-q", "-b", "b2", bw2, "HEAD");
    git(bBase, "worktree", "add", "-q", "-b", "b3", bw3, "HEAD");
    const br1 = await ctx.run("b-k1", bw1, "mkdir -p .cargo && echo secret > src/local.conf && echo '[build]' > .cargo/config.toml");
    const br2 = await ctx.run("b-k2", bw2, "true");
    assert.notEqual(br2.prepared.dir, br1.prepared.dir);
    assert.equal(readFileSync(join(ctx.mirror(br1.prepared.dir), "src", "local.conf"), "utf8"), "secret\n");
    const cleanSlot = br2.prepared.dir;
    const prep3 = await ctx.use("station_task", { key: "b-k3", action: "prepare", command: "true", dir: bw3 });
    assert.equal(prep3.dir, cleanSlot);
    writeFileSync(join(ctx.mirror(cleanSlot), "src", "stray.conf"), "late-stray\n");
    await assert.rejects(ctx.use("station_task", { key: "b-k3", action: "start" }), /handoff|unmanaged/i);
    rmSync(join(ctx.mirror(cleanSlot), "src", "stray.conf"));
    rmSync(join(bw3, "shape"));
    mkdirSync(join(bw3, "shape"), { recursive: true });
    writeFileSync(join(bw3, "shape", "child.txt"), "now-a-dir\n");
    const br3 = await ctx.run("b-k4", bw3, "cat shape/child.txt");
    assert.equal(br3.prepared.dir, cleanSlot);
    assert.equal(readFileSync(join(ctx.mirror(cleanSlot), "shape", "child.txt"), "utf8"), "now-a-dir\n");
    const br4 = await ctx.run("b-k5", bw2, "cat shape");
    assert.equal(br4.prepared.dir, cleanSlot);
    assert.equal(readFileSync(join(ctx.mirror(cleanSlot), "shape"), "utf8"), "i am a file\n");

    // 5. Non-Git directories never pool; distinct Git repos sharing basename disambiguate with pool6.
    const ng1 = join(fresh("ng1"), "plain");
    const ng2 = join(fresh("ng2"), "plain");
    mkdirSync(ng1);
    mkdirSync(ng2);
    writeFileSync(join(ng1, "a.txt"), "1\n");
    writeFileSync(join(ng2, "b.txt"), "2\n");
    assert.notEqual((await ctx.run("ng-1", ng1, "true")).prepared.dir, (await ctx.run("ng-2", ng2, "true")).prepared.dir);
    const g1 = join(fresh("g1"), "dupapp");
    const g2 = join(fresh("g2"), "dupapp");
    mkdirSync(g1);
    mkdirSync(g2);
    writeFileSync(join(g1, "x.txt"), "repo1\n");
    writeFileSync(join(g2, "x.txt"), "repo2\n");
    git(g1, "init", "-q"); git(g1, "add", "-A"); git(g1, "commit", "-q", "-m", "r1");
    git(g2, "init", "-q"); git(g2, "add", "-A"); git(g2, "commit", "-q", "-m", "r2");
    const rg1 = await ctx.run("rg-1", g1, "true");
    const rg2 = await ctx.run("rg-2", g2, "true");
    assert.equal(rg1.prepared.dir, "dupapp");
    assert.match(rg2.prepared.dir, /^dupapp-[0-9a-f]{6}$/);
    assert.equal(readFileSync(join(ctx.mirror(rg1.prepared.dir), "x.txt"), "utf8"), "repo1\n");
    assert.equal(readFileSync(join(ctx.mirror(rg2.prepared.dir), "x.txt"), "utf8"), "repo2\n");
  });
});
