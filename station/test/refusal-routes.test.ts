// What a refused file route answers, byte for byte, as the shared fixture (test/fixtures/refusal-routes.json) says: its
// `error` as before codes (but for a vanished file, which says the lookup miss's key) and its `errorCode` beside it.
// Pion's station-host reads the same fixture. The routes are the real ones (routes/sessions.ts, routes/hub.ts,
// api/admin.ts) over a real store and the real readers.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import fsModule from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { routes as copiesRoutes } from "../src/api/routes/copies.ts";
import { routes as diagnosticsRoutes } from "../src/api/routes/diagnostics.ts";
import { routes as driveRoutes } from "../src/api/routes/drive.ts";
import { Drive } from "../src/drive/drive.ts";
import { Refused } from "../src/mesh/bus.ts";
import type { Route } from "../src/api/admin.ts";
import type { Request } from "../src/api/request.ts";
import { routes as accountRoutes } from "../src/api/routes/accounts.ts";
import { routes as agentEnvRoutes } from "../src/api/routes/agent-env.ts";
import { routes as mcpServersRoutes } from "../src/api/routes/mcp-servers.ts";
import { routes as toolsRoutes } from "../src/api/routes/tools.ts";
import { routes as passwordRoutes } from "../src/api/routes/passwords.ts";
import { routes as signinRoutes } from "../src/api/routes/signins.ts";
import { routes as vaultRequestRoutes } from "../src/api/routes/vault-requests.ts";
import { routes as vaultRoutes } from "../src/api/routes/vault.ts";
import { routes as workspaceSettingRoutes } from "../src/api/routes/workspace-settings.ts";
import { routes as workspaceRoutes } from "../src/api/routes/workspaces.ts";
import { routes as xshareRoutes } from "../src/api/routes/xshare.ts";
import { Sharing } from "../src/share/index.ts";
import { gitIdentityRoutes } from "../src/git-identity/module.ts";
import { CodedRefusal, code } from "../src/ops/notice-code.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { validCode } from "../src/ops/notice-code.ts";
import { Readers } from "../src/read/pool.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Hub } from "../src/sessions/hub.ts";
import { InternalChat } from "../src/sessions/internal.ts";
import { Store } from "../src/store/store.ts";
import { FakeDriver } from "./hub-fakes.ts";

type Scenario = { id: string; name: string; route: string; status: number; lang?: string; body: string; before: string; same: boolean; pionBody?: string | null; pionStatus?: number; nodeOnly?: boolean; note?: string; pionOnly?: boolean };
const { scenarios } = JSON.parse(readFileSync(new URL("./fixtures/refusal-routes.json", import.meta.url), "utf8")) as { scenarios: Scenario[] };
const scenario = (name: string): Scenario => scenarios.find((s) => s.name === name) ?? assert.fail(`no scenario ${name}`);

const member = { sub: "u", email: "a@x", name: "A", role: "member", workspace: "w", device: "d" };
const viewer = { ...member, role: "viewer" };

function rig(parts?: { allRoutes: () => Route[] }) {
  const data = mkdtempSync(join(tmpdir(), "rr-"));
  const raw = { profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["opus"] }] };
  const config = hubConfig(raw, data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const hub = new Hub({ config: () => config, store, chats: () => undefined, drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: new InternalChat(), runners: () => [] });
  const jobs = new Jobs({ store, data, notify: () => {}, link: () => null });
  hub.setJobs(jobs);
  const readers = new Readers(data, 1);
  readers.processes = () => hub.readProcesses();
  // (`parts`: the routes of a Layer's part, copies and drive here, which Admin walks after its own as the station's parts)
  const admin = new Admin(readers, { store, agents: { hub, jobs } as any, ...(parts === undefined ? {} : { parts: { allRoutes: parts.allRoutes, mayView: () => false, cardChoiceOf: () => undefined } as any }) });
  /// The answer as it is: its status and its body's bytes.
  const ask = async (method: string, path: string, query: [string, string][] = [], body: Buffer = Buffer.alloc(0), who = member) => {
    const r: Request = { method, path, query, headers: {}, body, viewer: who, lang: "en" };
    const a = await admin.handle(r);
    return { status: a.status, body: String(a.body) };
  };
  const close = async () => {
    await hub.shutdown();
    await jobs.shutdown();
    readers.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  };
  return { data, store, readers, ask, close };
}

/// A chat with its workspace: `key` as a path segment, and the directory its uploads are in.
async function chat(r: ReturnType<typeof rig>) {
  const made = JSON.parse((await r.ask("POST", "/sessions", [], Buffer.from(JSON.stringify({ runtime: "claude" })))).body);
  const workspace = r.store.getSession(made.key)!.workspace;
  mkdirSync(join(workspace, "uploads"), { recursive: true });
  return { key: encodeURIComponent(made.key), workspace, uploads: join(workspace, "uploads") };
}

/// Checks an answer against its scenario: the status, the bytes of the body, and that its code is one clients take.
function same(got: { status: number; body: string }, s: Scenario) {
  assert.deepEqual([got.status, got.body], [s.status, s.body], s.name);
  const code = (JSON.parse(got.body) as { errorCode?: unknown }).errorCode;
  if (code !== undefined) assert.ok(validCode(code), `${s.name}: a code a client takes`);
}

/// Runs `f` with `fs/promises`'s `name` made to do `before(path)` first, once, for the file named `base`: the seam that
/// makes a file vanish between a route's lookup and its read, or fail as the disk says. (What hub-routes.test.ts does
/// to `rename`: the routes import the functions by name, so the live bindings are synced.)
async function seamed<T>(name: "readFile" | "open", base: string, before: () => void, f: () => Promise<T>): Promise<T> {
  const promises = fsModule.promises as any;
  const real = promises[name];
  let done = false;
  promises[name] = (async (path: any, ...rest: any[]) => {
    if (!done && typeof path === "string" && basename(path) === base) {
      done = true;
      before();
    }
    return real(path, ...rest);
  }) as any;
  syncBuiltinESMExports();
  try {
    const out = await f();
    assert.ok(done, `${name} of ${base} was reached`);
    return out;
  } finally {
    promises[name] = real;
    syncBuiltinESMExports();
  }
}

test("a file nobody sent answers the key of its lookup miss, with its code (S1)", async () => {
  const r = rig();
  try {
    const { key } = await chat(r);
    same(await r.ask("GET", `/sessions/${key}/files`, [["name", "nope"]]), scenario("files.lookupMiss"));
    // The same for the part's and the poster's lookup.
    const miss = scenario("files.lookupMiss");
    same(await r.ask("GET", `/sessions/${key}/parts`, [["name", "nope"]]), miss);
  } finally {
    await r.close();
  }
});

test("a file that is gone between its lookup and its read says the lookup miss's words, status 500 (S2, S3)", async () => {
  const r = rig();
  try {
    const { key, uploads, workspace } = await chat(r);
    const file = join(uploads, "gone.txt");
    writeFileSync(file, "x");
    same(await seamed("readFile", "gone.txt", () => unlinkSync(file), () => r.ask("GET", `/sessions/${key}/files`, [["name", "gone.txt"]])), scenario("files.vanished"));
    writeFileSync(file, "x");
    same(await seamed("open", "gone.txt", () => unlinkSync(file), () => r.ask("GET", `/sessions/${key}/parts`, [["name", "gone.txt"]])), scenario("parts.vanished"));
    // (an open of a file in the chat's folder: its read fails in the same words)
    const there = join(workspace, "v.txt");
    writeFileSync(there, "x");
    same(await seamed("readFile", "v.txt", () => unlinkSync(there), () => r.ask("GET", `/sessions/${key}/open`, [["path", "v.txt"]])), scenario("open.vanished"));
  } finally {
    await r.close();
  }
});

test("a file the disk will not read stays the OS's words beside the station-fault code (S4)", async () => {
  const r = rig();
  try {
    const { key, uploads } = await chat(r);
    writeFileSync(join(uploads, "locked.txt"), "x");
    const promises = fsModule.promises as any;
    const real = promises.readFile;
    promises.readFile = (async (path: any, ...rest: any[]) => {
      if (typeof path === "string" && basename(path) === "locked.txt") throw Object.assign(new Error("EACCES: permission denied, open"), { code: "EACCES", errno: -13 });
      return real(path, ...rest);
    }) as any;
    syncBuiltinESMExports();
    try {
      same(await r.ask("GET", `/sessions/${key}/files`, [["name", "locked.txt"]]), scenario("files.unreadable"));
    } finally {
      promises.readFile = real;
      syncBuiltinESMExports();
    }
  } finally {
    await r.close();
  }
});

test("an unknown session is a chat that is gone (S5)", async () => {
  const r = rig();
  try {
    same(await r.ask("GET", "/sessions/nokey/files", [["name", "x"]]), scenario("files.unknownSession"));
  } finally {
    await r.close();
  }
});

test("opening a folder, or a file too big, says its own code (S6, S7)", async () => {
  const r = rig();
  try {
    const { key, workspace } = await chat(r);
    mkdirSync(join(workspace, "src"), { recursive: true });
    same(await r.ask("GET", `/sessions/${key}/open`, [["path", "src"]]), scenario("open.isFolder"));
    const big = join(workspace, "big.bin");
    writeFileSync(big, "");
    truncateSync(big, 16 * 1024 * 1024 + 1);
    same(await r.ask("GET", `/sessions/${key}/open`, [["path", "big.bin"]]), scenario("open.tooBig"));
  } finally {
    await r.close();
  }
});

test("a range that is not numbers is a bad request in a part and in an open (S8)", async () => {
  const r = rig();
  try {
    const { key, uploads, workspace } = await chat(r);
    writeFileSync(join(uploads, "a.txt"), "x");
    writeFileSync(join(workspace, "b.txt"), "x");
    const s = scenario("parts.badRange");
    same(await r.ask("GET", `/sessions/${key}/parts`, [["name", "a.txt"], ["offset", "x"]]), s);
    same(await r.ask("GET", `/sessions/${key}/open`, [["path", "b.txt"], ["raw", "1"], ["offset", "x"]]), s);
  } finally {
    await r.close();
  }
});

test("no route, a read-only member, a body that is not JSON and one too large (S9 to S12)", async () => {
  const r = rig();
  try {
    same(await r.ask("GET", "/nope"), scenario("noRoute"));
    // (a path under /sessions/:key that no action names: the route's own)
    const { key } = await chat(r);
    const own = await r.ask("GET", `/sessions/${key}/nope`);
    assert.deepEqual([own.status, own.body], [404, JSON.stringify({ error: `no route GET /sessions/${key}/nope`, errorCode: { key: "station.refused.noRoute", args: { method: "GET", path: `/sessions/${key}/nope` } } })]);
    same(await r.ask("POST", "/sessions", [], Buffer.from("{}"), viewer), scenario("readOnly"));
    same(await r.ask("PUT", "/progress", [], Buffer.from("{")), scenario("invalidJson"));
    same(await r.ask("PUT", "/progress", [], Buffer.alloc(1_000_001, 0x20)), scenario("tooLarge"));
    same(await r.ask("POST", "/changed/sessions", [], Buffer.from("{}")), scenario("changed.badHeld"));
    same(await r.ask("GET", "/threads/99"), scenario("thread.gone"));
    same(await r.ask("GET", "/threads/99/entries"), scenario("entries.gone"));
  } finally {
    await r.close();
  }
});

test("a project's refusals say their codes: a rename to itself, a name too long, too many tags (S49 to S51)", async () => {
  const r = rig();
  try {
    const json = (o: unknown) => Buffer.from(JSON.stringify(o));
    same(await r.ask("POST", "/projects/rename", [], json({ from: "a", to: "a" })), scenario("project.sameName"));
    same(await r.ask("PUT", "/threads/1/classification", [], json({ project: "x".repeat(81) })), scenario("project.nameTooLong"));
    same(await r.ask("PUT", "/threads/1/classification", [], json({ tags: ["a", "b", "c", "d"] })), scenario("project.tooManyTags"));
  } finally {
    await r.close();
  }
});

test("an agent's variables, the MCP servers and the device tools' access refused to who may not say their codes (S52 to S54)", async () => {
  const config = { raw: () => ({}), updateSoon: async () => {} } as any;
  same(await drive(agentEnvRoutes({ config }), "PUT", "/agent-env", { env: { "A-B": "x" } }, owner), scenario("env.badName"));
  same(await drive(mcpServersRoutes({ config, managedMcp: {} as any }), "PUT", "/mcp-servers", { servers: {} }), scenario("mcp.managersOnly"));
  same(await drive(toolsRoutes({ config }), "PUT", "/tools/access", { access: "off" }), scenario("tool.managersOnly"));
});

test("the fixture holds every scenario once, S1 to S17 and S2b, S18 to S62, each body with its code right after its error", () => {
  assert.deepEqual(scenarios.map((s) => s.id), [...Array.from({ length: 17 }, (_, i) => `S${i + 1}`), "S2b", ...Array.from({ length: 45 }, (_, i) => `S${i + 18}`)]);
  for (const s of scenarios) {
    const body = JSON.parse(s.body) as Record<string, unknown>;
    assert.equal(JSON.stringify(body), s.body, `${s.name}: body is compact JSON`);
    assert.equal(Object.keys(body)[0], "error", s.name);
    if ("errorCode" in body) assert.equal(Object.keys(body)[1], "errorCode", s.name);
    assert.equal(s.same || typeof s.pionBody === "string" || s.pionBody === null, true, `${s.name}: a difference names Pion's body`);
    assert.ok(!("errorCode" in (JSON.parse(s.before) as object)), `${s.name}: main had no code`);
  }
});

test("the diagnostics switch refused to a member says its code in the asker's words (S62)", async () => {
  const config = { raw: () => ({}), updateSoon: async () => {} } as any;
  same(await drive(diagnosticsRoutes({ config }), "PUT", "/diagnostics/settings", { logs: false }), scenario("diagnostics.managersOnly"));
});

test("a git place that cannot be read is no vanished file: a missing git binary stays uncoded (N1)", async () => {
  const r = rig();
  const readers = r.readers as any;
  const real = readers.readBytes;
  try {
    const { key } = await chat(r);
    const place = { path: "src/a.txt", name: "a.txt", dir: false, size: 3, mtime: 1, contentType: "text/plain", git: { repo: "/nonexistent-repo", ref: "origin/main", file: "src/a.txt" } };
    readers.readBytes = async (op: string, args: unknown, ...rest: unknown[]) => (op === "sessionPlace" ? Buffer.from(JSON.stringify(place)) : real.call(readers, op, args, ...rest));
    const path = process.env.PATH;
    process.env.PATH = "";
    try {
      for (const query of [[["path", "src/a.txt"], ["raw", "1"], ["offset", "0"]], [["path", "src/a.txt"], ["raw", "1"]]] as [string, string][][]) {
        const got = await r.ask("GET", `/sessions/${key}/open`, query);
        assert.equal(got.status, 500, got.body);
        assert.equal((JSON.parse(got.body) as { errorCode?: unknown }).errorCode, undefined, `${got.body}: no vanished-file code`);
      }
    } finally {
      process.env.PATH = path;
    }
  } finally {
    readers.readBytes = real;
    await r.close();
  }
});

/// A route of `routes` driven as the admin door does: the first whose method and path match, its status and body's bytes.
async function drive(routes: Route[], method: string, path: string, body: unknown = {}, who: typeof member & { home?: boolean } = member) {
  const route = routes.find((r) => r.method === method && r.pattern.test(path)) ?? assert.fail(`no route ${method} ${path}`);
  const r: Request = { method, path, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer: who, lang: "en" };
  const a = await route.handle(r, route.pattern.exec(path)!.slice(1));
  return { status: a.status, body: String(a.body) };
}
const owner = { ...member, role: "owner" };

test("a vault, a decision and a password decision on a station with no lock pinned say it with a code, the legacy code after it (S22 to S24)", async () => {
  const vaults = vaultRoutes({ vaults: {} as any, lock: () => null });
  same(await drive(vaults, "GET", "/vault/vaults"), scenario("vault.needsLock"));
  const decisions = vaultRequestRoutes({ secrets: {} as any, plain: {} as any, lock: () => null });
  same(await drive(decisions, "POST", "/vault/grants"), scenario("vault.decideNeedsLock"));
  same(await drive(passwordRoutes({ passwords: {} as any, lock: () => null }), "POST", "/passwords/grants"), scenario("password.needsLock"));
});

test("a decision, a changed lock and a sign-in that is being filled say their codes from the words the station gave (vault.lockChanged, itemExists, request.expired, signin.filling)", async () => {
  const bytes = (key: string, error: string, legacy: string) => JSON.stringify({ error, errorCode: { key: `station.refused.${key}` }, code: legacy });
  // (the lock pinned when the read began and gone when it ends: the requests prepared for nothing)
  let reads = 0;
  const changed = vaultRequestRoutes({ secrets: { preparePending: async () => {} } as any, plain: {} as any, lock: () => (reads++ === 0 ? ({} as any) : null) });
  const lockChanged = await drive(changed, "GET", "/vault/requests");
  assert.deepEqual([lockChanged.status, lockChanged.body], [409, bytes("vault.lockChanged", "the workspace's security mode changed while the requests were prepared; try again", "lock_changed")]);
  const decisions = (savedPlain: () => unknown, grant: () => string | null) =>
    vaultRequestRoutes({ secrets: { savedPlain, grant } as any, plain: {} as any, lock: () => ({}) as any });
  const exists = await drive(decisions(() => "the item is there already", () => null), "POST", "/vault/plain/saves");
  assert.deepEqual([exists.status, exists.body], [409, bytes("vault.itemExists", "the item is there already", "vault_refused")]);
  const expired = await drive(decisions(() => "x", () => "the request is expired"), "POST", "/vault/grants");
  assert.deepEqual([expired.status, expired.body], [409, bytes("request.expired", "the request is expired", "vault_refused")]);
  const withdrawn = await drive(decisions(() => "x", () => "the request is withdrawn"), "POST", "/vault/grants");
  assert.deepEqual([withdrawn.status, withdrawn.body], [409, bytes("request.withdrawn", "the request is withdrawn", "vault_refused")]);
  const pending = await drive(decisions(() => "x", () => "the request is pending"), "POST", "/vault/grants");
  assert.deepEqual([pending.status, pending.body], [409, JSON.stringify({ error: "the request is pending", code: "vault_refused" })]);
  const filling = await drive(signinRoutes({ deny: () => "the sign-in is being filled" } as any), "POST", "/browser/sign-ins/x/deny");
  assert.deepEqual([filling.status, filling.body], [409, bytes("signin.filling", "the sign-in is being filled", "signin_refused")]);
});

test("a sign-in that is gone says its code between the error and the legacy code (S25)", async () => {
  const signIns = { deny: () => "no such sign-in" } as any;
  same(await drive(signinRoutes(signIns), "POST", "/browser/sign-ins/nope/deny"), scenario("signin.gone"));
});

test("a chat shared that no chat goes by says it with a code; an error that is not a refusal says text alone (S26, R2)", async () => {
  const r = rig();
  try {
    const routes = xshareRoutes({ xshare: {} as any, store: r.store });
    same(await drive(routes, "PUT", "/sessions/nokey/xshare"), scenario("xshare.noChat"));
    // (a plain Error thrown under it is a 400 of its words, never given a code of its own)
    const broken = { ...r.store, shareCandidates: () => { throw new Error("disk is full"); }, getSession: () => ({}) } as any;
    const got = await drive(xshareRoutes({ xshare: {} as any, store: broken }), "PUT", "/sessions/k/xshare");
    assert.deepEqual([got.status, got.body], [400, JSON.stringify({ error: "disk is full" })]);
  } finally {
    await r.close();
  }
});

test("a git identity refusal says its code: nothing to set, a bad email, another member's, an email too long (S29 to S31, S61)", async () => {
  const data = mkdtempSync(join(tmpdir(), "rr-git-"));
  try {
    const routes = gitIdentityRoutes(data, () => {}, () => "w");
    const me = { ...member, email: "a@example.com" };
    same(await drive(routes, "PUT", "/git-identities", {}, me), scenario("git.nothing"));
    same(await drive(routes, "PUT", "/git-identities", { gitEmail: "nope" }, me), scenario("git.badEmail"));
    same(await drive(routes, "PUT", "/git-identities", { email: "b@example.com", gitName: "x" }, me), scenario("git.managersOnly"));
    same(await drive(routes, "PUT", "/git-identities", { gitEmail: `${"a".repeat(253)}@b.c` }, me), scenario("git.emailLine"));
    // (a line break is the same refusal; a short one in a bad shape is badEmail, as Pion tells them apart too)
    assert.deepEqual(JSON.parse((await drive(routes, "PUT", "/git-identities", { gitEmail: "a@b.c\nd" }, me)).body).errorCode, { key: "station.refused.git.emailLine", args: { limit: 256 } });
    // (the other words of the same route keep none: a line too long carries its own, a read-only member's has none)
    const long = await drive(routes, "PUT", "/git-identities", { gitName: "n".repeat(300) }, me);
    assert.deepEqual(JSON.parse(long.body).errorCode, { key: "station.refused.git.nameLine", args: { limit: 256 } });
    const readOnly = await drive(routes, "PUT", "/git-identities", { gitName: "x" }, { ...me, role: "viewer" });
    assert.equal((JSON.parse(readOnly.body) as { errorCode?: unknown }).errorCode, undefined);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("a workspace's settings and joining refused to a member say their codes (S32, S33)", async () => {
  same(await drive(workspaceSettingRoutes({ kept: {} as any }), "PUT", "/workspace-settings"), scenario("workspace.managersOnly"));
  same(await drive(workspaceRoutes({ cloud: {} as any, data: "" } as any), "POST", "/workspaces/join", { token: "t" }), scenario("workspace.joinManagersOnly"));
});

test("a skill's share says its code only where the error brought one; any other error keeps text alone, and a profile's share passes the code its refusal carries too (S34, R2)", async () => {
  const sharing = (fail: Error) => ({ shareSkill: async () => { throw fail; }, shareProfile: async () => { throw fail; } }) as any;
  const routes = (fail: Error) => accountRoutes({ accounts: {} as any, sharing: sharing(fail), overview: () => ({}) });
  const skill = "/skills/deploy/share";
  same(await drive(routes(new CodedRefusal("no SKILL.md in that skill", { errorCode: code("station.refused.share.noSkillMd") })), "POST", skill, {}, owner), scenario("share.noSkillMd"));
  const enoent = await drive(routes(Object.assign(new Error("ENOENT: no such file or directory, lstat 'x'"), { code: "ENOENT" })), "POST", skill, {}, owner);
  assert.deepEqual([enoent.status, enoent.body], [409, JSON.stringify({ error: "ENOENT: no such file or directory, lstat 'x'" })]);
  // (a profile's share passes the code a refusal carries, as a skill's does)
  const profile = await drive(routes(new CodedRefusal("a model server this station runs serves this station's sessions alone", { errorCode: code("station.refused.share.servedStays") })), "POST", "/profiles/p/share", {}, owner);
  assert.deepEqual([profile.status, JSON.parse(profile.body).errorCode], [409, { key: "station.refused.share.servedStays" }], profile.body);
  const plain = await drive(routes(new Error("this profile is another station's")), "POST", "/profiles/p/share", {}, owner);
  assert.equal((JSON.parse(plain.body) as { errorCode?: unknown }).errorCode, undefined, plain.body);
});

test("a skill's share and a profile's share, the words the station itself throws: the skill's two carry their codes, the profile's words no key names stay text alone (share.skillBorrowed, share.noSkillMd)", async () => {
  const data = mkdtempSync(join(tmpdir(), "rr-skill-"));
  try {
    mkdirSync(join(data, "bare"));
    mkdirSync(join(data, "target"));
    fsModule.symlinkSync(join(data, "target"), join(data, "borrowed"));
    // (the real `Sharing.shareSkill`, on the few members it reads before it refuses)
    const station = { sharedSkills: () => ({}), skillsDir: () => data, readSkill: async () => ({ hasSkillMd: false }) };
    const sharing = {
      shareSkill: (name: string, on: boolean, allow: string[] | null) => (Sharing.prototype as any).shareSkill.call(station, name, on, allow),
      shareProfile: async () => { throw new Error("this profile is another station's"); },
    } as any;
    const routes = accountRoutes({ accounts: {} as any, sharing, overview: () => ({}) });
    const body = (error: string, key?: string) => JSON.stringify(key === undefined ? { error } : { error, errorCode: { key: `station.refused.share.${key}` } });
    const borrowed = await drive(routes, "POST", "/skills/borrowed/share", {}, owner);
    assert.deepEqual([borrowed.status, borrowed.body], [409, body("this skill is another station's", "skillBorrowed")]);
    const bare = await drive(routes, "POST", "/skills/bare/share", {}, owner);
    assert.deepEqual([bare.status, bare.body], [409, body("no SKILL.md in that skill", "noSkillMd")]);
    // (the same kind of words of a profile's share, which no key names: text alone)
    const profile = await drive(routes, "POST", "/profiles/p/share", {}, owner);
    assert.deepEqual([profile.status, profile.body], [409, body("this profile is another station's")]);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

const admin = { ...member, role: "admin" };

test("a copies setting, a restore and a retire refused say their codes through the admin door (S35 to S40, R2)", async () => {
  const notEmpty = "this station has chats of its own: a copy is taken back only into a new one";
  const notUnderway = "this station is not being retired from this workspace";
  let refuse: (() => never) | null = null;
  const copies = { restore: () => { throw new Error(notEmpty); } } as any;
  const retire = { again: async () => { if (refuse !== null) refuse(); } } as any;
  const config = { raw: () => ({}), updateSoon: async (fn: (raw: Record<string, unknown>) => void) => { fn({}); } } as any;
  const r = rig({ allRoutes: () => copiesRoutes({ copies, retire, starts: true, config }) });
  const json = (o: unknown) => Buffer.from(JSON.stringify(o));
  const target = { id: "a", name: "a", bucket: "bkt", accessKeyId: "k", secretAccessKey: "s", encryptionKey: "ab".repeat(32) };
  try {
    same(await r.ask("PUT", "/copies/settings", [], json({}), member), scenario("copies.settingsManagersOnly"));
    same(await r.ask("PUT", "/copies/settings", [], json({ s3: [target] }), owner), scenario("copies.endpointRequired"));
    same(await r.ask("POST", "/copies/restore", [], json({}), member), scenario("copies.restoreManagersOnly"));
    same(await r.ask("POST", "/copies/restore", [], json({ station: "st", gen: "g", from: { station: "st" } }), owner), scenario("copies.notEmpty"));
    same(await r.ask("POST", "/retire/again", [], json({}), member), scenario("retire.managersOnly"));
    refuse = () => { throw new Refused(notUnderway); };
    same(await r.ask("POST", "/retire/again", [], json({}), owner), scenario("retire.notUnderway"));
    // (R2: the words the tables do not know say text alone, the status as before)
    refuse = () => { throw new Refused("a hand-over is under way"); };
    const other = await r.ask("POST", "/retire/again", [], json({}), owner);
    assert.deepEqual([other.status, other.body], [409, JSON.stringify({ error: "a hand-over is under way" })]);
    const mode = await r.ask("PUT", "/copies/settings", [], json({ mode: "sometimes" }), owner);
    assert.equal(mode.status, 400);
    assert.equal((JSON.parse(mode.body) as { errorCode?: unknown }).errorCode, undefined, mode.body);
  } finally {
    await r.close();
  }
});

test("pinned folders refused say their codes through the admin door: a path that is not absolute, too many of them (S46, S47, R2)", async () => {
  const data = mkdtempSync(join(tmpdir(), "rr-drive-"));
  const config = { raw: () => ({}), updateSoon: async () => {} } as any;
  const drive = new Drive({ config: () => ({}), protect: () => [data] });
  const r = rig({ allRoutes: () => driveRoutes({ drive, config, home: data }) });
  try {
    const put = (roots: unknown[]) => r.ask("PUT", "/drive/roots", [], Buffer.from(JSON.stringify({ roots })), admin);
    same(await put(["relative"]), scenario("drive.rootNotAbsolute"));
    same(await put(Array.from({ length: 33 }, (_, i) => join(data, `r${i}`))), scenario("drive.tooManyRoots"));
    // (a list that holds no paths says no code)
    assert.equal((JSON.parse((await put([1])).body) as { errorCode?: unknown }).errorCode, undefined);
  } finally {
    await r.close();
    rmSync(data, { recursive: true, force: true });
  }
});
