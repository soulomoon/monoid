// Run with a debug build of tests/contract. All repositories and releases
// live under the temporary root, including the installer's TMPDIR.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { existsSync, watch } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { connect as tcpConnect, createServer as tcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test, { describe } from "node:test";

const exec = promisify(execFile);
const binary = resolve(process.argv[2]);
async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), "host-upkeep-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const exists = (path) => access(path).then(() => true, () => false);
// (zsh where this machine has it: its own case is run there alone)
const zsh = ["/bin/zsh","/usr/bin/zsh"].find((p) => existsSync(p)) ?? "";
// The contract binary's whole output once it ends by itself; past `timeout` ms it is killed and refused as timed out.
// Never execFile's `timeout`: as its deadline passes it destroys the output streams before reading what is left in
// them, so a run that exited 0 as the deadline fell due (the event loop held meanwhile, by a key generated beside it)
// is answered as a success with its last output gone.
const runBinary = (args, env, timeout) => new Promise((resolve, reject) => {
  const child = spawn(binary, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const out = [], err = [];
  child.stdout.on("data", (chunk) => out.push(chunk));
  child.stderr.on("data", (chunk) => err.push(chunk));
  const deadline = setTimeout(() => child.kill("SIGKILL"), timeout); // a deadline: a run that never ends fails
  child.on("error", (error) => { clearTimeout(deadline); reject(error); });
  child.on("close", (code, signal) => {
    clearTimeout(deadline);
    const stdout = Buffer.concat(out).toString(), stderr = Buffer.concat(err).toString();
    if (code === 0 && signal === null) return resolve({ stdout, stderr });
    const said = signal === "SIGKILL" ? `timed out after ${timeout} ms` : `failed (${signal ?? code})`;
    reject(Object.assign(new Error(`Command ${said}: ${binary} ${args.join(" ")}\n${stderr}`), { code, signal, stdout, stderr }));
  });
});
const run = (root, ...args) => runBinary(args, { ...process.env, TMPDIR: root }, 60000);

describe("host_upkeep integration", { concurrency: 3 }, () => {

test("the copies kept of other stations: heads only over what is here, files by hash, a corrupt head keeps every file", async (t) => {
  const root = await sandbox(t);
  await run(root, "copies", root);
});

test("live CopiesHandle actor: bounded export writes, DISK_LOW failover, offline catch-up/handover, clean stop, and 12k-message streaming RSS", async (t) => {
  const root = await sandbox(t);
  const { stderr } = await runBinary(["copies-live", root], { ...process.env, TMPDIR: root }, 90000);
  assert.doesNotMatch(stderr, /an export failed|the export not told/, "CopiesHandle::stop must suppress false export failure warnings");
});

// (station/test/chat-handover-let-be.test.ts's cases: a chat's letting be of its restart cut-off goes with it)
test("handover: a chat let be as a restart cut it off is let be there, of the same turn; a hand-over cut before it was counted takes it out there, or puts back the one there before", async (t) => {
  for (const name of ["let-be", "let-be-cut", "let-be-cut-before"]) {
    const root = await sandbox(t);
    await run(root, "handover", root, name);
  }
});

test("handover: share.borrow failure rollback, lent_undo reclaim, and 3-hop borrowed-profile guard", async (t) => {
  const root = await sandbox(t);
  await run(root, "handover", root, "lend-rollback-3hop");
});

test("a move's repositories, settings and sizes as the station taking them answers: what it lacks taken, its own kept, back as it was", async (t) => {
  const root = await sandbox(t);
  await run(root, "move-items", root);
});

test("a copy's chat read for another station's handoff: one reading at a time, three at most, one asked again sharing it, the last four kept", async (t) => {
  const root = await sandbox(t);
  await runBinary(["copies-chat", root], { ...process.env, TMPDIR: root, STILLFAIL_PION_READER: join(root, "reader.sh") }, 60000);
});

test("delivery journal, pressure gate and cancellable retry", async (t) => {
  const root = await sandbox(t);
  await run(root, root);
});

test("verified stale bundle and station-owned worktree cleanup", async (t) => {
  const data = await sandbox(t);
  const repo = join(data, "repos", "org", "project");
  const git = (...args) => exec("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args]);
  await mkdir(repo, { recursive: true });
  await git("init", "-q", "-b", "main");
  await git("commit", "--allow-empty", "-qm", "base");
  await git("update-ref", "refs/remotes/origin/main", "HEAD");
  await git("branch", "merged");
  await git("switch", "-qc", "unpushed");
  await writeFile(join(repo, "source"), "only in the bundle");
  await git("add", "source");
  await git("commit", "-qm", "work to preserve");
  const tip = (await git("rev-parse", "HEAD")).stdout.trim();
  await git("switch", "-q", "main");
  const live = join(data, "sessions", "live");
  const foreign = join(data, "foreign");
  await git("worktree", "add", "-qb", "checked-out", live);
  await git("worktree", "add", "-q", "--detach", foreign);
  await git("worktree", "lock", "--reason", "still.fail archived workspace: " + foreign, foreign);
  await rename(foreign, foreign + "-kept");
  // Discovery visits this malformed clone before org/project.
  await mkdir(join(data, "repos", "broken", ".git"), { recursive: true });
  const cleaned = await run(data, "repos", data);
  assert.match(cleaned.stderr, /broken/);
  assert.equal(cleaned.stdout.trim(), "3");
  assert.deepEqual((await git("for-each-ref", "--format=%(refname:short)", "refs/heads")).stdout.trim().split("\n"), ["checked-out", "main"]);
  assert.ok(!(await git("worktree", "list", "--porcelain")).stdout.includes("worktree " + foreign));
  const [folder] = await readdir(join(data, "repo-bundles"));
  const dir = join(data, "repo-bundles", folder);
  const bundle = join(dir, (await readdir(dir)).find((p) => p.endsWith(".bundle")));
  await git("fetch", bundle, "refs/heads/unpushed:refs/heads/restored");
  assert.equal((await git("rev-parse", "restored")).stdout.trim(), tip);
});

test("a malformed clone never reaches the repository the data directory lies in", async (t) => {
  const outer = await sandbox(t);
  const git = (...args) => exec("git", ["-C", outer, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args]);
  await git("init", "-q", "-b", "main");
  await git("commit", "--allow-empty", "-qm", "outer");
  await git("branch", "outer-side");
  const data = join(outer, "data");
  await mkdir(join(data, "repos", "broken", ".git"), { recursive: true });
  const cleaned = await run(outer, "repos", data);
  assert.match(cleaned.stderr, /broken/);
  assert.equal(cleaned.stdout.trim(), "0");
  assert.deepEqual((await git("for-each-ref", "--format=%(refname:short)", "refs/heads")).stdout.trim().split("\n"), ["main", "outer-side"]);
  assert.ok(!(await exists(join(data, "repo-bundles"))));
});

function waitFile(directory, name) {
  const target = join(directory, name);
  let stop = () => {};
  const result = new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      stop();
      if (err) reject(err);
      else resolve();
    };
    const check = async () => {
      if (!settled && await exists(target)) finish();
    };
    const watcher = watch(directory, () => { void check(); });
    const poll = setInterval(() => { void check(); }, 50);
    const timer = setTimeout(() => finish(Error("installer did not exit")), 10000);
    stop = () => {
      settled = true;
      watcher.close();
      clearInterval(poll);
      clearTimeout(timer);
    };
    void check();
  });
  return { result, stop };
}

test("only the selected signed older archive reaches the installer", async (t) => {
  const root = await sandbox(t);
  const app = join(root, "app");
  const runDir = join(root, "run");
  await mkdir(join(app,"bin"), { recursive:true });
  await mkdir(runDir);
  await writeFile(join(root,"config.json"),JSON.stringify({autoUpdate:true,other:"kept"}));
  await writeFile(join(app,"BUILD"), "3\n");
  await writeFile(join(app,"bin/install.en.sh"), 'set -eu\ntar -xzf "$STILLFAIL_ARCHIVE" -C "$STILLFAIL_DATA/app"\nrm "$STILLFAIL_ARCHIVE"\nrmdir "$(dirname "$STILLFAIL_ARCHIVE")"\n');
  await mkdir(join(root,"older"));
  await writeFile(join(root,"older/BUILD"), "2\n");
  await exec("tar", ["-czf",join(root,"older.tar.gz"),"-C",join(root,"older"),"BUILD"]);
  const archive = await readFile(join(root,"older.tar.gz"));
  const sha = createHash("sha256").update(archive).digest("hex");
  const keys = generateKeyPairSync("ed25519");
  const key = keys.publicKey.export({ type:"spki",format:"der" }).subarray(-32).toString("base64");
  const envelope = (build) => {
    const words = Buffer.from(JSON.stringify({ kind:"stillfail-station-release",build,version:"0.1."+build,builds:{ "linux-x64":{ size:archive.length,sha256:sha } } }));
    return { release:words.toString("base64"),signature:sign(null,words,keys.privateKey).toString("base64"),key:"test" };
  };
  const feed = { ...envelope(4), earlier:[envelope(2)] };
  let data = Buffer.from(archive);
  const requests = [];
  const server = createServer((req,res) => {
    requests.push(req.url);
    if (req.url === "/releases/station.json") res.end(JSON.stringify(feed));
    else if (req.url === "/releases/station/archive/stable/2-"+sha+"-linux-x64.tar.gz") res.end(data);
    else { res.statusCode=404; res.end(); }
  });
  await new Promise((resolve) => server.listen(0,"127.0.0.1",resolve));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const rollback = (version) => run(root,"release",root,origin,key,version);
  await assert.rejects(rollback("0.1.4"));
  assert.ok(requests.every((u) => u === "/releases/station.json"));
  data[0] ^= 1;
  await assert.rejects(rollback("0.1.2"));
  assert.equal(await readFile(join(app,"BUILD"),"utf8"),"3\n");
  assert.equal(await exists(join(runDir,"install.sh")),false);
  data = archive;
  await rollback("0.1.2");
  const wait = waitFile(runDir, "update.exit");
  try { await wait.result; } finally { wait.stop(); }
  assert.equal((await readFile(join(runDir,"update.exit"),"utf8")).trim(),"0");
  assert.equal(await readFile(join(app,"BUILD"),"utf8"),"2\n");
  assert.equal(JSON.parse(await readFile(join(runDir,"update.started"))).from,"0.1.3");
  assert.deepEqual(JSON.parse(await readFile(join(root,"config.json"))),{autoUpdate:false,autoUpdateAfter:"0.1.3",other:"kept"});
});

test("archive can be restored and idle cleanup preserves the checkout", async (t) => {
  const data = await sandbox(t);
  const room = join(data,"sessions","chat","one");
  const ws = join(room,"workspace");
  await mkdir(join(ws,"node_modules","pkg"), {recursive:true});
  await writeFile(join(ws,"package.json"),"{}");
  await writeFile(join(ws,"node_modules","pkg","built"),"rebuildable");
  await writeFile(join(ws,"source.txt"),"original\n");
  assert.equal((await run(data,"reclaim",data,ws)).stdout.trim(),"1");
  assert.equal(await exists(join(ws,"node_modules")),false);
  // (macOS checks an archive against an extracted copy in workspace.verify; GNU tar on Linux verifies in place)
  if (process.platform === "darwin") {
    await run(data,"pack-cancel-retry",data,ws);
    assert.equal(await exists(join(room,"workspace.verify")),false);
  } else {
    await run(data,"pack",data,ws);
  }
  assert.equal(await exists(join(ws,"source.txt")),false);
  const dest = join(data,"restored");
  await mkdir(dest);
  await exec("tar",["--zstd","-xf",join(room,"workspace.tar.zst"),"-C",dest]);
  assert.equal(await readFile(join(dest,"source.txt"),"utf8"),"original\n");
  assert.equal(await readFile(join(dest,"package.json"),"utf8"),"{}");
  await assert.rejects(run(data,"pack",data,dest));
});

test("sixteen concurrent handoffs change one row and restart recovers it", async (t) => {
  const data = await sandbox(t);
  await run(data,"actors",data);
});

// A chat handed between two data directories, each request through the receiving station's own entry for what the
// mesh admitted (host_upkeep handover_in.pion `answer_from`): shown there whole and once; cut in the middle or refused
// there for want of a writable inbox, nothing of it kept there and the chat in sight here; forged requests refused.
for (const [name, what] of [
  ["ok", "a chat handed over is shown there once, its files there, said gone and out of sight here"],
  ["replay", "a rows page asked again after its answer was lost is not put in twice"],
  ["rows-cut", "a hand-over cut while its rows go leaves nothing there and the chat here"],
  ["counts-cut", "a hand-over cut before it was counted there leaves nothing there and the chat here"],
  ["full", "a station that cannot write what comes in refuses it whole"],
  ["forged", "a hand-over request is admitted only for the station and workspace the mesh says"],
  ["exclusive", "a hand-over is its first asker's, and one chat comes in one hand-over at a time"],
  ["threads", "a hand-over brings only its own chats' threads, never another's or a platform's"],
  ["drop-kept", "a drop that cannot take everything out keeps its records and is not answered done"],
  ["settle-held", "a hand-over stopped before it went is dropped there as this station starts"],
  ["foreign-handed", "a chat of the same key handed away in another workspace is not merged into"],
  ["back-prune", "a chat moved back leaves out what was removed where it was and brings what was made there"],
  ["gone-came-back", "an old record of a chat having gone hides nothing once it came back"],
  ["node-drop", "a drop takes out what Node's process put in, and keeps a record it cannot read"],
  ["stopped-remigrate-held", "re-migrating a stopped chat keeps its hold continuously on failure and releases only after gone"],
  ["stopped-show-retry", "handover.show retry after DB commit and save_meta failure stays re-entrant and preserves stopped.log"],
  ["foreign-retired", "a retired chat of the same key is not merged into"],
  ["letter-race", "a letter that comes as a chat goes to a station taking none keeps it here, nothing of it there"],
  ["cloud-archived", "a chat in its cloud archive that this station cannot read is neither handed over nor started, nothing asked of the other"],
  ["tail-late", "a hand-over's last pages still go a day on, its record let go only once its sender says all came"],
  ["machine-login", "a chat on this machine's own login goes on that station's own login of the same tool, signed in as its CLI says"],
  ["env-key", "a login of an environment of its own is known by Node's key of it on both stations"],
  ["gone-answer-lost", "a chat said gone here whose show's answer was lost went: what was lent for it kept"],
  ["not-gone", "a chat whose hand-over was cut before it went has what was lent for it this turn taken back"],
  ["lend-checked-first", "a chat of another workspace, handed away, or on a login withheld there is refused before anything is lent"],
  ["lend-back", "a login lent is taken back only once nothing there runs on it, at once where first lent for what did not go"],
  ["lend-one-station", "a login lent to one station for a move is not lent to a second"],
  ["connect-move", "a connect moved goes with the threads of chats moved with it as the taker's own, gone here once taken there, the other stations told"],
  ["connect-elsewhere", "a connect with a thread on a third station or a Comma one is not taken, nor a single-session one whose chat is elsewhere unless that chat is awaited, then kept in Node's awaiting.json; nor moved anew while a move is unsettled"],
  ["connect-stale-there", "a connect refused the first time for another of its id there stays here; that one is never taken as holding it, nor one not stopped first"],
  ["connect-refused", "a connect whose move is refused there stays here, nothing of the move kept"],
  ["connect-unanswered", "a connect's move whose answer was lost is settled by asking whether the other holds it"],
  ["connect-directory", "the connect directory: Node's claim vectors; each add, edit, delete and add again a term past all seen; a move answered lost and moved on is not run again where it began; a takeover refused while its holder holds it, for another bot unless confirmed and where the directory changed meanwhile, a config.json not written leaving the directory as it was, its old holder yielding; nothing a task-only station holds or another pushes as its own merged; threads said of the workspace asked alone; directory and threads a page at a time"],
  ["connect-plugin-claim", "a connect plugin's claim: the first station to claim it holds it, one told of it yields; two that see each other claim it once before they exchange, one whose leader left claims it, two cut off from each other hold one between them once they exchanged"],
  ["connect-plugin-hand", "a connect plugin's connect given to another station or taken over: one station holds it at most at every step, and a holder that answers keeps it"],
  ["connect-feishu-threads", "a Feishu connect moved takes where its chats' words go with it, gone here once taken there, one term on each move; an unreadable file on either side or a login it lacks refuses it, never written over; one from before (or proving the hand-over without saying it takes the part) leaves it here"],
  ["lend-recover", "a lend begun as the station stopped is put right by what it changed; a chat's line taken off where the chat is here"],
  ["machine-login-shell", "a chat on this machine's own login goes on where its CLI is only on the PATH its user's shell sets"],
  ["machine-login-fnm", "a chat on this machine's own login goes on where its shell's PATH is a link gone once the shell ends"],
  ["machine-login-zsh", "a chat on this machine's own login goes on where zsh's PATH, not split on IFS, is a link gone once it ends"],
  ["move-accounts-machines", "a plan asking after both of this machine's logins is answered from one reading of both"],
  ["machine-logins-start", "the station's own reading of its logins is made at once, and a question before it ends waits for it"],
  ["machine-logins-parallel", "this machine's Claude Code and Codex are read at once, and their reading kept"],
  ["machine-signed-out", "a chat on this machine's own login is refused where that station's own CLI says it is signed out, a credentials file there or not"],
  ["recycle", "a hand-over whose sender never says all came keeps only what maps its late pages, let go once its chat is gone, never said done"],
  ["shared-runtime", "a runtime session another chat there goes on keeps its transcripts there"],
  ["done-lost", "a hand-over done there with its answer lost stays done, is not shown again nor dropped"],
  ["old-runtime", "a runtime session kept before runtimes were kept, of the runtime the chat began on, still carries its transcript"],
  ["same-stamp", "a file there of the same size and time but other bytes is replaced by the copy's"],
]) {
  test(`handover: ${what}`, { skip: name === "machine-login-zsh" && zsh === "" ? "no zsh here" : false }, async (t) => {
    // (as the station names it, links resolved: macOS's temporary directory is under a link, and Claude names a
    // project by the path it really is)
    const data = await realpath(await sandbox(t));
    if (name === "back-prune") {
      // (the chat's room a checkout, with a file git ignores: never carried, never taken away)
      const ws = join(data,"alpha","sessions","chat","c-1","workspace");
      await mkdir(ws,{recursive:true});
      const git = (...args) => exec("git",["-C",ws,"-c","user.name=Test","-c","user.email=test@example.com",...args]);
      await git("init","-q","-b","main");
      await writeFile(join(ws,".gitignore"),"local.env\n");
      await writeFile(join(ws,"local.env"),"SECRET=here\n");
      await git("add",".gitignore");
      await git("commit","-qm","base");
    }
    if (name === "same-stamp") {
      // (one file each side, seven bytes, the same time to the millisecond)
      const at = new Date(1700000000123);
      for (const [station, text] of [["alpha", "new-123"], ["beta", "old-123"]]) {
        const ws = join(data,station,"sessions","chat","c-1","workspace");
        await mkdir(ws,{recursive:true});
        await writeFile(join(ws,"same.txt"),text);
        await utimes(join(ws,"same.txt"),at,at);
      }
    }
    // (a home of its own: the machine's own logins read there, never the runner's)
    const home = join(data,"home");
    await mkdir(join(home,"bin"),{recursive:true});
    // (this machine's Claude Code on PATH, signed in or not as its `auth status` says, exiting non-zero when not)
    const env = { ...process.env, TMPDIR: data, HOME: home, PATH: `${join(home,"bin")}:${process.env.PATH}` };
    if (name === "machine-login" || name === "env-key" || name === "machine-signed-out") {
      const signedIn = name !== "machine-signed-out";
      await writeFile(join(home,"bin","claude"),`#!/bin/sh\n[ "$1 $2" = "auth status" ] || exit 2\necho '{"loggedIn":${signedIn}}'\nexit ${signedIn ? 0 : 1}\n`,{mode:0o755});
    }
    if (name === "machine-login-shell") {
      // (the station's own PATH bare, the CLI only on the PATH its user's interactive shell sets)
      await mkdir(join(home,"cli"),{recursive:true});
      await writeFile(join(home,"cli","claude"),`#!/bin/sh\n[ "$1 $2" = "auth status" ] || exit 2\necho '{"loggedIn":true}'\n`,{mode:0o755});
      await writeFile(join(home,".bashrc"),`export PATH="${join(home,"cli")}:$PATH"\n`);
      Object.assign(env, { PATH: "/usr/bin:/bin", SHELL: "/bin/bash" });
    }
    if (name === "machine-login-fnm") {
      // (as fnm does: the shell's PATH a link made for that shell alone, gone as the shell ends)
      await mkdir(join(home,"cli"),{recursive:true});
      await writeFile(join(home,"cli","claude"),`#!/bin/sh\n[ "$1 $2" = "auth status" ] || exit 2\necho '{"loggedIn":true}'\n`,{mode:0o755});
      await writeFile(join(home,".bashrc"),`link="${home}/fnm_multishell_$$"\nln -s "${join(home,"cli")}" "$link"\ntrap 'rm -f "$link"' EXIT\nexport PATH="$link:$PATH"\n`);
      Object.assign(env, { PATH: "/usr/bin:/bin", SHELL: "/bin/bash" });
    }
    if (name === "machine-login-zsh") {
      // (zsh, macOS's shell, which does not split a variable on IFS: the same per-shell link in its PATH)
      await mkdir(join(home,"cli"),{recursive:true});
      await writeFile(join(home,"cli","claude"),`#!/bin/sh\n[ "$1 $2" = "auth status" ] || exit 2\necho '{"loggedIn":true}'\n`,{mode:0o755});
      await writeFile(join(home,".zshrc"),`link="${home}/fnm_multishell_$$"\nln -s "${join(home,"cli")}" "$link"\ntrap 'rm -f "$link"' EXIT\nexport PATH="$link:/usr/local/bin:$PATH"\n`);
      Object.assign(env, { PATH: "/usr/bin:/bin", SHELL: zsh });
    }
    if (name === "machine-logins-parallel" || name === "machine-logins-start" || name === "move-accounts-machines") {
      // (each waits for the other to have begun, 5 s at most, counting its starts)
      for (const [me, other, said] of [["claude","codex",`echo '{"loggedIn":true}'`],["codex","claude","echo 'Logged in using ChatGPT'"]]) {
        await writeFile(join(home,"bin",me),`#!/bin/sh\ntouch "$HOME/${me}.began"\nn=0\nwhile [ ! -f "$HOME/${other}.began" ]; do n=$((n+1)); [ $n -gt 100 ] && exit 1; sleep 0.05; done\n${said}\n`,{mode:0o755});
      }
    }
    await runBinary(["handover",data,name], env, 60000);
  });
}

test("handover: history=without skips transcripts on both move and move.back while history=with carries them", async (t) => {
  const data = await realpath(await sandbox(t));
  await run(data, "handover", data, "w7b-handover-history");
});

test("handover: two-agent conversation moves together A -> B -> A preserving conv anchor and members_of", async (t) => {
  const data = await realpath(await sandbox(t));
  await run(data, "handover", data, "w7b-handover-conversation");
});

test("handover: placings flush before returning, flush failure rolls back cleanly, and mid-handover receiver reboot drops and retries whole", async (t) => {
  const data = await realpath(await sandbox(t));
  await run(data, "handover", data, "w7b-handover-flush");
});

test("handover: A->B->A file diffing, NULL-ts edits, live-key collision refusal, usage replay, and O(1) jobs.log append", async (t) => {
  const data = await realpath(await sandbox(t));
  await run(data, "handover", data, "w5-handover-parity");
});

test("handover: keptSends transfer, move_on=false refusal, handed-copy return, git:true, unflushed settle drop, and #mend/dropOwed", async (t) => {
  const data = await realpath(await sandbox(t));
  await run(data, "handover", data, "w18-handover-told-back-flush");
});

test("disk quota reminders persist and recovery keeps remote station limits", async (t) => {
  const data = await sandbox(t);
  const ws = join(data,"workspace");
  const limits = join(data,"workspace-limits");
  await mkdir(ws);
  await mkdir(limits);
  const file = join(limits,createHash("sha256").update("q").digest("hex")+".json");
  const remote = {other:{bytes:8000,over:false}};
  await writeFile(file,JSON.stringify({local:{bytes:8192,over:false},...remote}));
  await writeFile(join(ws,"payload"),Buffer.alloc(32768,2));
  await run(data,"quota",data,ws);
  assert.equal(await readFile(join(data,"warned"),"utf8"),"q\nq\n");
  assert.equal(JSON.parse(await readFile(file)).local.over,true);
  await rm(join(ws,"payload"));
  await run(data,"quota",data,ws);
  const current=JSON.parse(await readFile(file));
  assert.equal(current.local.over,false);
  assert.deepEqual(current.other,remote.other);
});

test("a lost last witness is recorded on disk before telling its host", async (t) => {
  const root=await sandbox(t);
  const sql=(stmt)=>exec("sqlite3",[join(root,"stillfail.db"),stmt]);
  await sql("CREATE TABLE sessions(key TEXT, archived_at INTEGER, profile TEXT); CREATE INDEX sessions_live_profile ON sessions(profile) WHERE archived_at IS NULL; CREATE TABLE handed_over(session TEXT); INSERT INTO sessions VALUES('s',NULL,'p')");
  await run(root,"profile",root);
  const file=join(root,"move","unused-owed.json");
  assert.equal(await exists(file),false);
  await sql("INSERT INTO handed_over VALUES('s')");
  await assert.rejects(run(root,"profile",root));
  assert.deepEqual(JSON.parse(await readFile(file)),["share\npeer"]);
  await mkdir(join(root,"peer-inbox"));
  await run(root,"profile",root);
  assert.equal(await readFile(join(root,"peer-inbox","peer"),"utf8"),"share");
  assert.deepEqual(JSON.parse(await readFile(file)),[]);
});

test("Colab reservations count across GPU types and reap abandoned starts", async (t) => {
  const root=await sandbox(t);
  const reserve=async (i)=> (await run(root,"reserve",root,"vm-"+i,i%2?"G4":"L4",String(process.pid))).stdout.trim();
  const results=await Promise.all(Array.from({length:12},(_,i)=>reserve(i)));
  const count=results.filter(s=>s==="reserved").length;
  assert.ok(count>0 && count<=3);
  for(let i=count;i<3;i++) assert.equal(await reserve(20+i),"reserved");
  assert.equal(await reserve(30),"full");
  const file=join(root,"colab","state.json");
  const state=JSON.parse(await readFile(file));
  assert.equal(Object.keys(state.vms).length,3);
  // A dead starter has no provider VM file. Leave a live holder beside it.
  const records=Object.values(state.vms);
  records[0].holder=2147483647;
  await writeFile(file,JSON.stringify(state));
  await run(root,"reap",root,resolve("station/assets/agents/colab-sandbox.mjs"));
  const after=JSON.parse(await readFile(file)).vms;
  assert.equal(Object.keys(after).length,2);
  assert.ok(Object.values(after).every(v=>v.holder===process.pid));
});

test("lock follower reconnects after a real peer closes the socket", async (t) => {
  const root=await sandbox(t);
  let connections=0;
  const server=tcpServer(socket=>socket.end(++connections===1?"":"current"));
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>server.close());
  await run(root,"follow",String(server.address().port));
  assert.equal(connections,2);
});

test("native builder searches durable jobs only in the admitted workspace", async (t) => {
  const data=await sandbox(t);
  await run(data,"init",data);
  const room=join(data,"sessions","chat","local","workspace");
  await mkdir(room,{recursive:true});
  const sql=(stmt)=>exec("sqlite3",[join(data,"stillfail.db"),stmt]);
  for(const [key,ws,path,archived] of [["first","home",room,"NULL"],["second","other","/external", "NULL"],["third","home","/external","10"]]) {
    await sql(`INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws,archived_at) VALUES ('${key}','chat','chat','codex','profile','${path}','${key}',1,1,'${ws}',${archived}); INSERT INTO jobs(id,session_key,name,command,cwd,token,state,started_at,log) VALUES ('job-${key}','${key}','sample task ${key}','true','${path}','job-${key}','exited',1,'')`);
  }
  const preview=JSON.parse((await run(data,"retire",data,"home")).stdout);
  assert.deepEqual([preview.chats,preview.archived,preview.outside],[1,1,1]);
  const read=async(ws)=>JSON.parse((await run(data,"search",data,ws,"sample")).stdout);
  const group=(await read("home")).groups.find(g=>g.kind==="job");
  assert.deepEqual(group.hits.map(h=>h.job),["job-first","job-third"]);
  assert.equal(group.hits[0].link,"https://example.com/chat/first");
  assert.deepEqual((await read("other")).groups.find(g=>g.kind==="job").hits.map(h=>h.job),["job-second"]);
});

test("login creation reserves a private home before contacting the registered issuer", async (t) => {
  const data=await sandbox(t);
  const requests=[];
  const issuer=createServer(async(req,res)=>{
    let body="";
    for await(const part of req) body+=part;
    requests.push([req.method,req.url,body]);
    res.end(JSON.stringify({verification_uri:"https://example.com/verify",device_code:"local-test"}));
  });
  await new Promise(resolve=>issuer.listen(0,"127.0.0.1",resolve));
  t.after(()=>issuer.close());
  await writeFile(join(data,"issuer"),"http://127.0.0.1:"+issuer.address().port+"/device");
  await assert.rejects(run(data,"login",data,"unregistered"));
  const reply=JSON.parse((await run(data,"login",data,"local")).stdout);
  assert.match(reply.id,/^login-[0-9a-f]{8}$/);
  assert.deepEqual(reply.job,{id:reply.id,url:"https://example.com/verify"});
  const home=join(data,"homes",reply.id);
  assert.equal((await stat(home)).mode & 0o777,0o700);
  assert.equal(JSON.parse(await readFile(join(home,"response"))).device_code,"local-test");
  assert.deepEqual(requests,[["POST","/device","client_id=integration"]]);
});

test("archive cadence survives restart and orphan rooms honor incoming transfers and jobs", async (t)=>{
  const data=await sandbox(t);
  await run(data,"init",data);
  const sql=stmt=>exec("sqlite3",[join(data,"stillfail.db"),stmt]);
  const work=key=>join(data,"sessions","chat",key,"workspace");
  for(const key of ["archived","running","idle","leased-orphan","orphan","active-job"]) {
    await mkdir(join(work(key),"node_modules","pkg"),{recursive:true});
    await writeFile(join(work(key),"package.json"),"{}");
    await writeFile(join(work(key),"node_modules","pkg","cache"),"build output");
    await writeFile(join(work(key),"source"),key);
  }
  for(const [key,at,running] of [["archived","1",0],["running","1",1],["idle","NULL",0]]) {
    await sql(`INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,archived_at,running) VALUES('${key}','chat','chat','codex','p','${work(key)}','${key}',1,1,${at},${running})`);
  }
  await sql(`INSERT INTO jobs(id,session_key,name,command,cwd,token,state,port,started_at,log) VALUES('svc','running','service','true','${work("active-job")}','token','exited',1234,1,'')`);
  // A station-owned room with a missing workspace fails its idle measurement first.
  const missing = work("broken-idle");
  await mkdir(join(missing,".."), { recursive:true });
  await sql(`INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at) VALUES('broken-idle','chat','chat','codex','p','${missing}','broken-idle',0,0)`);
  await writeFile(join(data,"upkeep-state.json"),'{"other":"kept"}');
  assert.equal((await run(data,"round",data,"5000")).stdout.trim(),"0");
  const now=Date.now()+2*86400000;
  const round = await run(data,"round",data,String(now));
  assert.equal(round.stdout.trim(),"2");
  assert.match(round.stderr,/broken-idle/);
  assert.equal(await exists(join(work("archived"),"..","cold")),true);
  assert.equal(await exists(join(work("running"),"..","cold")),false);
  assert.equal(await exists(join(work("idle"),"node_modules")),false);
  const before=await readFile(join(data,"upkeep-state.json"),"utf8");
  assert.equal(JSON.parse(before).other,"kept");
  assert.deepEqual(JSON.parse(before).idleMeasured,{idle:1});
  assert.equal(JSON.parse(before).lastArchiveUpkeepAt,now);
  assert.equal((await run(data,"round",data,String(now+1))).stdout.trim(),"0");
  assert.equal(await readFile(join(data,"upkeep-state.json"),"utf8"),before);
  const incoming=join(data,"replica","handover","in");
  await mkdir(incoming,{recursive:true});
  await writeFile(join(incoming,"arrival.json"),'{"step":"coming"}');
  assert.equal((await run(data,"orphans",data,String(now))).stdout.trim(),"0");
  await rm(join(incoming,"arrival.json"));
  await sql(`CREATE TABLE contract_orphan_leases(room TEXT PRIMARY KEY); INSERT INTO contract_orphan_leases VALUES('${join(work("leased-orphan"),"..")}');`);
  const reclaimed = await run(data,"orphans",data,String(now));
  assert.equal(reclaimed.stdout.trim(),"1");
  assert.match(reclaimed.stderr,/leased-orphan.*UNIQUE constraint/i);
  assert.equal(await exists(join(work("leased-orphan"),"node_modules")),true);
  // (a day-old room no session or job names goes whole, as Node's pruneOrphanRooms lets it go)
  assert.equal(await exists(join(work("orphan"),"..")),false);
  assert.equal(await exists(join(work("active-job"),"node_modules")),true);
});

test("archiving a submodule under a data alias locks only its registered shared worktree", async (t) => {
  const root = await sandbox(t);
  const data = join(root, "data"), alias = join(root, "alias");
  const room = join(data, "sessions", "chat", "room");
  const ws = join(room, "workspace"), repo = join(data, "repos", "shared");
  const git = (dir, ...args) => exec("git", ["-C", dir, "-c", "user.name=Test",
    "-c", "user.email=test@example.com", "-c", "protocol.file.allow=always", ...args]);
  await mkdir(ws, { recursive: true });
  await mkdir(repo, { recursive: true });
  await symlink(data, alias);
  await git(repo, "init", "-q");
  await writeFile(join(repo, "source"), "submodule content");
  await git(repo, "add", "source");
  await git(repo, "commit", "-qm", "source");
  const tip = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
  await git(ws, "init", "-q");
  await git(ws, "submodule", "add", "-q", repo, "module");
  await git(repo, "worktree", "add", "-q", "--detach", join(ws, "checkout"));
  const admin = (await git(join(ws, "checkout"), "rev-parse", "--absolute-git-dir")).stdout.trim();
  const external = join(root, "external");
  await git(root, "clone", "-q", repo, external);
  await git(external, "worktree", "add", "-q", "--detach", join(ws, "foreign"));
  const foreignAdmin = (await git(join(ws, "foreign"), "rev-parse", "--absolute-git-dir")).stdout.trim();
  const reverse = join(admin, "gitdir"), backlink = await readFile(reverse, "utf8");
  await writeFile(reverse, join(ws, "module", ".git") + "\n");
  const aliasedWs = join(alias, "sessions", "chat", "room", "workspace");
  await assert.rejects(run(root, "pack", alias, aliasedWs), /does not belong to this checkout/);
  assert.equal(await exists(join(admin, "locked")), false);
  await writeFile(reverse, backlink);
  await run(root, "pack", alias, aliasedWs);
  assert.deepEqual(JSON.parse(await readFile(join(room, "workspace-locks.json"))), [join(admin, "locked")]);
  assert.equal(await readFile(join(admin, "locked"), "utf8"), "still.fail archived workspace: " + await realpath(room) + "\n");
  assert.equal(await exists(join(foreignAdmin, "locked")), false);
  await exec("tar", ["--zstd", "-xf", join(room, "workspace.tar.zst"), "-C", ws]);
  assert.equal((await git(join(ws, "module"), "rev-parse", "HEAD")).stdout.trim(), tip);
  assert.equal(await readFile(join(ws, "module", "source"), "utf8"), "submodule content");
});

test("chat usage import rolls back every page and retry counts each call once", async (t) => {
  const root = await sandbox(t);
  const source = join(root, "a");
  const target = join(root, "b");
  const sql = (dir, text) => exec("sqlite3", [join(dir, "stillfail.db"), text]).then(r => r.stdout.trim());
  for (const dir of [source, target]) {
    await mkdir(dir);
    await run(root, "init", dir);
    await sql(dir, `INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws)
      VALUES('s','ember','s','claude','p','/work','test',1,1,'${dir === target ? "coming:ws" : "ws"}')`);
  }
  await sql(source, `WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<501)
    INSERT INTO usage(id,at,session,runtime,model,input,cache_read,cache_write,cache_write_long,output)
    SELECT printf('call-%04d',n),100,'s','claude','model',n,0,0,0,1 FROM ids;
    INSERT INTO usage_files(path,session,offset) VALUES('${source}/homes/p/file','s',97);
    INSERT INTO session_usage(session,usage) VALUES('s','{"modelCalls":501}')`);
  await sql(target, `INSERT INTO session_usage(session,usage) VALUES('s','{"modelCalls":0}');
    CREATE TRIGGER refuse_summary BEFORE INSERT ON session_usage BEGIN SELECT RAISE(ABORT,'disk write refused'); END;`);
  await assert.rejects(run(root, "move-usage", source, target), /disk write refused/);
  assert.equal(await sql(target, "SELECT count(*) FROM usage;SELECT count(*) FROM usage_totals;SELECT count(*) FROM usage_files;SELECT usage FROM session_usage"), '0\n0\n0\n{"modelCalls":0}');
  await sql(target, "DROP TRIGGER refuse_summary");
  for (let i = 0; i < 2; ++i) {
    await run(root, "move-usage", source, target);
    assert.equal(await sql(target, "SELECT count(*) FROM usage;SELECT calls FROM usage_totals;SELECT path||':'||offset FROM usage_files;SELECT usage FROM session_usage"), `501\n501\n${target}/homes/p/file:97\n{"modelCalls":501}`);
  }
});

// A cloud entry raced as station/src/cloud/transport.ts dials one (download.c `upkeep_cloud_perform`): the direct route
// first, the entry a second later or at once when the direct one fails, the request sent once over the first TLS up.
// The servers' certificate is for localhost and 127.0.0.1, issued by a test CA trusted through SSL_CERT_FILE; both
// routes dial 127.0.0.1, so neither waits on name resolution or tries ::1, where the servers do not listen.
const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIBiTCCATCgAwIBAgIUMjl+0B8/999gyhEnrXdpzaE7ZT0wCgYIKoZIzj0EAwIw
IjEgMB4GA1UEAwwXc3RpbGxmYWlsIHRlc3QgY2xvdWQgQ0EwIBcNMjYxMjEzMTIz
MzM3WhgPMjEyNjExMTkxMjMzMzdaMCIxIDAeBgNVBAMMF3N0aWxsZmFpbCB0ZXN0
IGNsb3VkIENBMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEwYnasKlx2NHIibbP
gryU4z1fS6N/UnQm3Y2Z5nJepgiAgT2V6b4IFJkoKH1qo8YudwG2lvEnpC7FOV8B
tV1WcaNCMEAwHQYDVR0OBBYEFLIrTGtvdJ6wiN+HIGnR9IdUebiGMA8GA1UdEwEB
/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgIEMAoGCCqGSM49BAMCA0cAMEQCIGXCIuD2
oGJkkdiOvxzeLzIHjkG/3ioeu6oKvFeLjIVmAiApkmWh/mdu3nmX2jRNZTkHXiGV
+fWV16HwrTsW5xSaBw==
-----END CERTIFICATE-----`;
const TEST_LEAF = `-----BEGIN CERTIFICATE-----
MIIBuTCCAV6gAwIBAgIUftU4i3+1oLPTg4UPF0eQH+H+ikUwCgYIKoZIzj0EAwIw
IjEgMB4GA1UEAwwXc3RpbGxmYWlsIHRlc3QgY2xvdWQgQ0EwIBcNMjYxMjEzMTIz
MzM3WhgPMjEyNjExMTkxMjMzMzdaMBQxEjAQBgNVBAMMCWxvY2FsaG9zdDBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABFgQU3KsjI1W5pRtSCyTIB8tv3Lk8p3K6muD
yQpedRge2K5t/E7S8t7/g1Fp5Dn8xP6qH1DY5wzyD/1qSaAWRyejfjB8MBoGA1Ud
EQQTMBGCCWxvY2FsaG9zdIcEfwAAATAJBgNVHRMEAjAAMBMGA1UdJQQMMAoGCCsG
AQUFBwMBMB0GA1UdDgQWBBSTGLPmXtKOegZj9izP/BDR+0+wzzAfBgNVHSMEGDAW
gBSyK0xrb3SesIjfhyBp0fSHVHm4hjAKBggqhkjOPQQDAgNJADBGAiEA8s6DTfgc
KAPQMCOHPuDcg0JQuR2nCSFoAbgorJiVis4CIQCM6JQhBKMyzADOUViNfj9yzBhp
HxiVu27ntQHutrZvoQ==
-----END CERTIFICATE-----`;
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgCxEf30b4LdeJvgxH
CbE2wrYRHdZu/oArZFi3DZ1MEZChRANCAARYEFNyrIyNVuaUbUgskyAfLb9y5PKd
yuprg8kKXnUYHtiubfxO0vLe/4NRaeQ5/MT+qh9Q2OcM8g/9akmgFkcn
-----END PRIVATE KEY-----`;
test("a cloud entry dialed a second after the direct route, or at once when it fails, the request sent once", async (t) => {
  const root = await sandbox(t);
  const ca = join(root, "ca.pem");
  await writeFile(ca, TEST_CA + "\n");
  const heard = [];
  const tls = (name) => httpsServer({ cert: TEST_LEAF, key: TEST_KEY }, (req, res) => {
    heard.push(name);
    res.end(name);
  });
  // (one that takes the connection and never answers its handshake)
  const hang = tcpServer((socket) => { heard.push("hang"); t.after(() => socket.destroy()); });
  const servers = { direct: tls("direct"), entry: tls("entry"), slowTls: tls("slow"), hang };
  const port = {};
  for (const [name, s] of Object.entries(servers)) {
    await new Promise((ok) => s.listen(0, "127.0.0.1", ok));
    port[name] = s.address().port;
    t.after(() => s.close());
  }
  // (a direct route whose connection is taken 1.5 s late: its bytes held, then carried to a TLS server as they come)
  const slow = tcpServer((socket) => {
    socket.pause();
    const held = setTimeout(() => {
      const up = tcpConnect(port.slowTls, "127.0.0.1");
      socket.pipe(up);
      up.pipe(socket);
      socket.resume();
      up.on("error", () => socket.destroy());
      socket.on("error", () => up.destroy());
    }, 1500);
    socket.on("close", () => clearTimeout(held));
  });
  await new Promise((ok) => slow.listen(0, "127.0.0.1", ok));
  port.slow = slow.address().port;
  t.after(() => slow.close());
  // Reserved privileged port 1 on 127.0.0.1 always refuses without TOCTOU ephemeral-port reuse under concurrent tests.
  const closed = 1;
  const fetch = async (direct, entry, ms = 5000) => {
    heard.length = 0;
    const url = `https://127.0.0.1:${direct}/releases/station.json`;
    const to = entry === null ? "" : `127.0.0.1:${direct}:127.0.0.1:${entry}`;
    const file = join(root, `got-${direct}-${entry}`);
    try {
      const { stdout } = await runBinary(["cloud-fetch", url, to, file, String(ms)], { ...process.env, SSL_CERT_FILE: ca }, 20000);
      return { body: await readFile(file, "utf8"), ms: Number(stdout.trim()), heard: [...heard] };
    } catch (e) {
      return { body: null, error: String(e.stderr ?? e.message), heard: [...heard] };
    }
  };
  let got = await fetch(port.direct, port.entry);
  assert.equal(got.body, "direct");
  assert.deepEqual(got.heard, ["direct"], "the entry is not dialed while the direct route comes up within its second");
  got = await fetch(port.hang, port.entry);
  assert.equal(got.body, "entry");
  assert.ok(got.ms >= 900, `the entry dialed a second after the direct route: ${got.ms} ms`);
  got = await fetch(closed, port.entry);
  assert.equal(got.body, "entry");
  assert.ok(got.ms < 900, `a refused direct route dials the entry at once: ${got.ms} ms`);
  got = await fetch(port.slow, port.hang);
  assert.equal(got.body, "slow", "an entry that never answers leaves the direct route to carry the request");
  assert.ok(got.heard.includes("hang"), `the entry dialed a second in while the direct route was slow: ${got.heard}`);
  assert.deepEqual(got.heard.filter((h) => h !== "hang"), ["slow"], "the request sent once");
  assert.ok(got.ms >= 1400, `carried once the direct route came up: ${got.ms} ms`);
  got = await fetch(port.slow, closed);
  assert.equal(got.body, "slow", "an entry refused leaves the direct route to carry the request");
  assert.deepEqual(got.heard, ["slow"], "the request sent once");
  assert.ok(got.ms >= 1400, `carried once the direct route came up: ${got.ms} ms`);
  got = await fetch(port.hang, port.hang, 2000);
  assert.equal(got.body, null, "neither route answering fails, within its budget");
  assert.match(got.error, /release download failed/);
  got = await fetch(port.direct, null);
  assert.equal(got.body, "direct", "no entry: the direct route alone");
});

test("stdio managed MCP server reaps exit code and stderr on EPIPE instead of reporting cannot write", async (t) => {
  const root = await sandbox(t);
  await run(root, "mcp-stdio-epipe", root);
});

test("legacy HTTP+SSE managed MCP server handshake, tool calls, header refresh, errors, and drop", async (t) => {
  const root = await sandbox(t);
  await run(root, "mcp-sse", root);
});

test("ManagedMcp real-World reconcile/view/reload guards static servers and catalog against unreadable or corrupt config.json", async (t) => {
  const root = await sandbox(t);
  await run(root, "mcp-config-guard", root);
});

test("update_config serializes concurrent durable edits, runs on_fail on error, and refuses corrupt config.json", async (t) => {
  const root = await sandbox(t);
  await run(root, "config-durable", root);
});

test("S3 multipart upload, abort on part failure, and Pace streaming rate limit over local HTTP", async (t) => {
  const root = await sandbox(t);
  const { createServer } = await import("node:http");
  let nextUploadId = 0;
  const uploads = new Map();
  const objects = new Map();
  const completedUploads = [];
  const abortedUploads = [];
  const pacedReqs = new Map();

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, "http://127.0.0.1");
      const key = u.pathname.replace(/^\/bkt\//, "");
      if (req.method === "POST" && u.searchParams.has("uploads")) {
        const uid = `up-${++nextUploadId}`;
        uploads.set(uid, { key, parts: new Map() });
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(`<InitiateMultipartUploadResult><UploadId>${uid}</UploadId></InitiateMultipartUploadResult>`);
        return;
      }
      if (req.method === "PUT" && u.searchParams.has("uploadId") && u.searchParams.has("partNumber")) {
        const uid = u.searchParams.get("uploadId");
        const pn = Number(u.searchParams.get("partNumber"));
        if (key === "p/fail.bin" && pn === 2) {
          res.writeHead(500, { "content-type": "application/xml" });
          res.end("<Error><Code>InternalError</Code><Message>part 2 injected failure</Message></Error>");
          return;
        }
        const st = uploads.get(uid);
        if (!st) {
          res.writeHead(404);
          res.end();
          return;
        }
        const etag = `"etag-${pn}"`;
        st.parts.set(pn, { etag, body });
        res.writeHead(200, { etag });
        res.end();
        return;
      }
      if (req.method === "POST" && u.searchParams.has("uploadId")) {
        const uid = u.searchParams.get("uploadId");
        const st = uploads.get(uid);
        if (!st) {
          res.writeHead(404);
          res.end();
          return;
        }
        const xml = body.toString("utf8");
        const ordered = [];
        for (const m of xml.matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g)) {
          const pn = Number(m[1]);
          const etag = m[2];
          const p = st.parts.get(pn);
          if (!p || p.etag !== etag) {
            res.writeHead(400);
            res.end("<Error><Code>InvalidPart</Code></Error>");
            return;
          }
          ordered.push(p.body);
        }
        objects.set(st.key, Buffer.concat(ordered));
        uploads.delete(uid);
        completedUploads.push(uid);
        res.writeHead(200, { "content-type": "application/xml" });
        res.end("<CompleteMultipartUploadResult/>");
        return;
      }
      if (req.method === "DELETE" && u.searchParams.has("uploadId")) {
        const uid = u.searchParams.get("uploadId");
        uploads.delete(uid);
        abortedUploads.push(uid);
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "PUT") {
        if (key.startsWith("p/paced")) {
          pacedReqs.set(key, {
            contentLength: req.headers["content-length"],
            transferEncoding: req.headers["transfer-encoding"],
            bytes: body,
          });
        }
        objects.set(key, body);
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}`;

  await run(root, "s3-multipart-pace", endpoint);

  assert.equal(completedUploads.length, 1, "exactly 1 multipart upload completed");
  assert.equal(abortedUploads.length, 2, "both failed and cancelled multipart uploads triggered AbortMultipartUpload");
  assert.equal(uploads.size, 0, "no orphan in-flight multipart uploads left");
  const expectedBig = Buffer.alloc(2300);
  for (let i = 0; i < 2300; i++) expectedBig[i] = (i * 17 + 3) & 0xff;
  assert.deepEqual(objects.get("p/big.bin"), expectedBig, "reassembled multipart bytes match");
  assert.equal(objects.has("p/fail.bin"), false, "aborted multipart object was not committed");
  assert.equal(objects.has("p/cancel.bin"), false, "cancelled multipart object was not committed");
  const pacedReqMeta = pacedReqs.get("p/paced.bin") ?? null;
  assert.ok(pacedReqMeta !== null, "paced PUT reached local HTTP server");
  assert.equal(pacedReqMeta.contentLength, String(65536 * 5 + 7), "paced PUT sent exact Content-Length");
  assert.equal(pacedReqMeta.transferEncoding, undefined, "paced PUT was not chunked");
  assert.deepEqual(pacedReqMeta.bytes, Buffer.alloc(65536 * 5 + 7, 7), "paced PUT bytes intact");
  const ledbatBase = pacedReqs.get("p/paced-ledbat-base.bin") ?? null;
  assert.ok(ledbatBase !== null, "LEDBAT baseline PUT reached local HTTP server");
  assert.equal(ledbatBase.contentLength, String(65536 * 5 + 7), "LEDBAT baseline PUT sent exact Content-Length");
  assert.equal(ledbatBase.transferEncoding, undefined, "LEDBAT baseline PUT was not chunked");
  assert.deepEqual(ledbatBase.bytes, Buffer.alloc(65536 * 5 + 7, 7), "LEDBAT baseline PUT bytes intact");
  const ledbatHigh = pacedReqs.get("p/paced-ledbat-high.bin") ?? null;
  assert.ok(ledbatHigh !== null, "LEDBAT high-RTT PUT reached local HTTP server");
  assert.equal(ledbatHigh.contentLength, String(65536 * 3 + 7), "LEDBAT high-RTT PUT sent exact Content-Length");
  assert.equal(ledbatHigh.transferEncoding, undefined, "LEDBAT high-RTT PUT was not chunked");
  assert.deepEqual(ledbatHigh.bytes, Buffer.alloc(65536 * 3 + 7, 9), "LEDBAT high-RTT PUT bytes intact");
});

test("log-export blocks disabled leaks and cancels an 8s slow collector within the 5s shutdown budget", async (t) => {
  const root = await sandbox(t);
  await run(root, "log-export-shutdown", root);
});

test("start_forewarn_patrol periodically emits relay conflict warnings and sweeps dead orphan runners", async (t) => {
  const root = await sandbox(t);
  await run(root, "forewarn-patrol", root);
});

test("run_archive_upkeep_if_due sweeps superseded runtime_sessions segments via runtime_sessions_page", async (t) => {
  const root = await sandbox(t);
  await run(root, "archive-upkeep-left-segments", root);
});

test("handover-wave7: usage-synced.json checkpoint/paged sync/forwarding and 30 vs 300 bounded A->B->A", async (t) => {
  await runBinary(["w7-handover-usage", await sandbox(t)], { ...process.env, TMPDIR: await sandbox(t) }, 60000);
  await runBinary(["w7-handover-bounded", await sandbox(t)], { ...process.env, TMPDIR: await sandbox(t) }, 60000);
});
});
