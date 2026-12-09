// Per-member Git commit identity tests:
// storage/validation, real concurrent git commit isolation without touching ~/.gitconfig, Codex thread-level
// shell_environment_policy, MCP tool and admin routes, runtime driver envs (including Kiro), and local jobs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { agyEnv } from "../src/agents/agy.ts";
import { devinEnv } from "../src/agents/devin.ts";
import { grokEnv } from "../src/agents/grok.ts";
import { hermesEnv } from "../src/agents/hermes.ts";
import { kiroEnv } from "../src/agents/kiro.ts";
import { gitIdentityRoutes, gitIdentityTools } from "../src/git-identity/module.ts";
import { applyJobGitIdentity, Jobs } from "../src/jobs/jobs.ts";
import {
  applyGitIdentityEnv,
  codexGitIdentityConfig,
  deleteGitIdentity,
  getGitIdentity,
  listGitIdentities,
  normalizeMemberEmail,
  resolveMemberEmail,
  resolveSessionGitIdentity,
  setGitIdentity,
} from "../src/ops/git-identity.ts";
import { openOptions } from "../src/sessions/actor.ts";
import { Store } from "../src/store/store.ts";

function tempDir(prefix = "sf-git-id-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("email and Slack identity resolution", () => {
  assert.equal(normalizeMemberEmail("  Alice@Example.COM "), "alice@example.com");
  assert.equal(normalizeMemberEmail("local"), null);
  assert.equal(normalizeMemberEmail("slack:c1:U123"), null);

  assert.equal(resolveMemberEmail("Alice@Example.com"), "alice@example.com");
  assert.equal(
    resolveMemberEmail("slack:c1:U999", (u) => (u === "U999" ? "bob@example.com" : null)),
    "bob@example.com",
  );
  assert.equal(
    resolveMemberEmail("slack:c1:U888", (u) => (u === "slack:c1:U888" ? "carol@example.com" : null)),
    "carol@example.com",
  );
  assert.equal(resolveMemberEmail("slack:c1:U000", () => null), null);
});

test("member Git commit identity CRUD, per-workspace isolation, legacy ignore, and fingerprint stability", async () => {
  const data = tempDir();
  try {
    // Unconfigured member resolves to null (preserves existing machine-wide default).
    assert.equal(await resolveSessionGitIdentity(data, "ws_company", "alice@example.com"), null);
    assert.equal(await resolveSessionGitIdentity(data, null, "alice@example.com"), null);

    // Pre-workspace version 1 files without a workspace key are ignored.
    writeFileSync(
      join(data, "git-identities.json"),
      JSON.stringify({ version: 1, members: { "alice@example.com": { email: "alice@example.com", gitName: "Legacy", gitEmail: "legacy@example.com", updatedAt: 500 } } }),
    );
    assert.equal(await resolveSessionGitIdentity(data, "ws_company", "alice@example.com"), null);
    assert.deepEqual(await listGitIdentities(data, "ws_company"), []);

    await assert.rejects(() => setGitIdentity(data, { workspace: "", email: "alice@example.com", gitName: "X" }), /workspace is required/);
    await assert.rejects(() => setGitIdentity(data, { workspace: "ws_company", email: "not-an-email", gitName: "X" }), /invalid member email/);
    await assert.rejects(() => setGitIdentity(data, { workspace: "ws_company", email: "alice@example.com" }), /provide at least/);
    await assert.rejects(() => setGitIdentity(data, { workspace: "ws_company", email: "alice@example.com", gitName: "Line1\nLine2" }), /single line/);
    await assert.rejects(() => setGitIdentity(data, { workspace: "ws_company", email: "alice@example.com", gitEmail: "bad" }), /invalid gitEmail/);
    // (each carries its code, its words as before)
    const coded = async (input: Parameters<typeof setGitIdentity>[1]) => {
      try {
        await setGitIdentity(data, input);
      } catch (e) {
        return (e as { errorCode?: unknown }).errorCode;
      }
      return "none";
    };
    const who = { workspace: "ws_company", email: "alice@example.com" };
    assert.deepEqual(await coded(who), { key: "station.refused.git.nothing" });
    assert.deepEqual(await coded({ ...who, gitName: "  " }), { key: "station.refused.git.nameEmpty" });
    assert.deepEqual(await coded({ ...who, gitName: "Line1\nLine2" }), { key: "station.refused.git.nameLine", args: { limit: 256 } });
    assert.deepEqual(await coded({ ...who, gitEmail: "bad" }), { key: "station.refused.git.badEmail", args: { email: "bad" } });
    // (the other refusals of the call keep none)
    assert.equal(await coded({ ...who, email: "not-an-email", gitName: "X" }), undefined);

    // Same member in two workspaces on the same station keeps distinct identities.
    const savedCo = await setGitIdentity(data, {
      workspace: "ws_company",
      email: "Alice@Example.com",
      gitName: "Alice Acme",
      gitEmail: "alice@acme.com",
    }, 1000);
    const savedPersonal = await setGitIdentity(data, {
      workspace: "ws_personal",
      email: "alice@example.com",
      gitName: "Alice Personal",
      gitEmail: "alice@personal.dev",
    }, 1500);
    assert.equal(savedCo.email, "alice@example.com");
    assert.equal(savedPersonal.workspace, "ws_personal");
    assert.equal((await getGitIdentity(data, "ws_company", "alice@example.com"))?.gitEmail, "alice@acme.com");
    assert.equal((await getGitIdentity(data, "ws_personal", "alice@example.com"))?.gitEmail, "alice@personal.dev");
    assert.equal(await getGitIdentity(data, "ws_other", "alice@example.com"), null);

    const resolvedCo = await resolveSessionGitIdentity(data, "ws_company", "alice@example.com");
    const resolvedPersonal = await resolveSessionGitIdentity(data, "ws_personal", "alice@example.com");
    assert.ok(resolvedCo !== null && resolvedPersonal !== null);
    assert.equal(resolvedCo.gitEmail, "alice@acme.com");
    assert.equal(resolvedPersonal.gitEmail, "alice@personal.dev");
    assert.notEqual(resolvedCo.fingerprint, resolvedPersonal.fingerprint);

    await setGitIdentity(data, { workspace: "ws_company", email: "alice@example.com", gitName: "Alice Updated" }, 2000);
    const resolved2 = await resolveSessionGitIdentity(data, "ws_company", "alice@example.com");
    assert.ok(resolved2 !== null);
    assert.equal(resolved2.gitName, "Alice Updated");
    assert.equal(resolved2.gitEmail, "alice@acme.com");
    assert.notEqual(resolved2.fingerprint, resolvedCo.fingerprint);

    // Deleting in ws_company does not affect ws_personal.
    assert.equal((await listGitIdentities(data, "ws_company")).length, 1);
    assert.equal(await deleteGitIdentity(data, "ws_company", "alice@example.com"), true);
    assert.equal(await deleteGitIdentity(data, "ws_company", "alice@example.com"), false);
    assert.equal(await getGitIdentity(data, "ws_company", "alice@example.com"), null);
    assert.equal(await resolveSessionGitIdentity(data, "ws_company", "alice@example.com"), null);
    assert.equal((await resolveSessionGitIdentity(data, "ws_personal", "alice@example.com"))?.gitEmail, "alice@personal.dev");
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("two workspace members commit concurrently in the same repo without touching station gh auth or ~/.gitconfig", async () => {
  const data = tempDir("sf-git-data-");
  const repo = tempDir("sf-git-repo-");
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Station Default"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "default@station.local"], { cwd: repo });

    await setGitIdentity(data, { workspace: "ws1", email: "alice@example.com", gitName: "Alice Dev", gitEmail: "101+alice@users.noreply.github.com" });
    await setGitIdentity(data, { workspace: "ws1", email: "bob@example.com", gitName: "Bob Eng", gitEmail: "202+bob@users.noreply.github.com" });

    const aliceId = await resolveSessionGitIdentity(data, "ws1", "alice@example.com");
    const bobId = await resolveSessionGitIdentity(data, "ws1", "bob@example.com");

    // Simulate a station environment with bot GH_TOKEN, inherited GIT_AUTHOR_*, and existing GIT_CONFIG_COUNT=1.
    const baseEnv = (): Record<string, string> => ({
      ...(process.env as Record<string, string>),
      GH_TOKEN: "station-bot-token",
      GIT_AUTHOR_NAME: "Wrong Env Author",
      GIT_AUTHOR_EMAIL: "wrong@env.local",
      GIT_COMMITTER_NAME: "Wrong Env Committer",
      GIT_COMMITTER_EMAIL: "wrong-committer@env.local",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.autocrlf",
      GIT_CONFIG_VALUE_0: "false",
    });

    const envAlice = applyGitIdentityEnv(baseEnv(), aliceId);
    const envBob = applyGitIdentityEnv(baseEnv(), bobId);

    // Station auth stays untouched, author env vars are scrubbed, and existing GIT_CONFIG_KEY_0 is preserved.
    assert.equal(envAlice.GH_TOKEN, "station-bot-token");
    assert.equal(envAlice.GH_CONFIG_DIR, undefined);
    assert.equal(envAlice.GIT_AUTHOR_NAME, undefined);
    assert.equal(envAlice.GIT_CONFIG_KEY_0, "core.autocrlf");
    assert.equal(envAlice.GIT_CONFIG_VALUE_0, "false");
    assert.equal(envAlice.GIT_CONFIG_COUNT, "3");
    assert.equal(envAlice.STILLFAIL_GIT_MEMBER, "alice@example.com");
    assert.equal(envBob.STILLFAIL_GIT_MEMBER, "bob@example.com");

    // Alice commits.
    writeFileSync(join(repo, "alice.txt"), "hello from alice\n");
    execFileSync("git", ["add", "alice.txt"], { cwd: repo, env: envAlice });
    execFileSync("git", ["commit", "-q", "-m", "alice commit"], { cwd: repo, env: envAlice });

    // Bob commits in the same repo.
    writeFileSync(join(repo, "bob.txt"), "hello from bob\n");
    execFileSync("git", ["add", "bob.txt"], { cwd: repo, env: envBob });
    execFileSync("git", ["commit", "-q", "-m", "bob commit"], { cwd: repo, env: envBob });

    // Explicit --author still works when requested.
    writeFileSync(join(repo, "custom.txt"), "custom author\n");
    execFileSync("git", ["add", "custom.txt"], { cwd: repo, env: envAlice });
    execFileSync("git", ["commit", "-q", "--author=Guest <guest@example.com>", "-m", "guest commit"], { cwd: repo, env: envAlice });

    const logOut = execFileSync("git", ["log", "--reverse", "--format=%s | %an <%ae> | %cn <%ce>"], { cwd: repo, encoding: "utf8" }).trim().split("\n");
    assert.deepEqual(logOut, [
      "alice commit | Alice Dev <101+alice@users.noreply.github.com> | Alice Dev <101+alice@users.noreply.github.com>",
      "bob commit | Bob Eng <202+bob@users.noreply.github.com> | Bob Eng <202+bob@users.noreply.github.com>",
      "guest commit | Guest <guest@example.com> | Alice Dev <101+alice@users.noreply.github.com>",
    ]);

    // Repo local config remains completely untouched.
    assert.equal(execFileSync("git", ["config", "--local", "user.name"], { cwd: repo, encoding: "utf8" }).trim(), "Station Default");
  } finally {
    rmSync(data, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("codexGitIdentityConfig isolates shared app-server threads via shell_environment_policy", async () => {
  const data = tempDir();
  try {
    await setGitIdentity(data, { workspace: "ws1", email: "alice@example.com", gitName: "Alice Dev", gitEmail: "alice@example.com" });
    const identity = await resolveSessionGitIdentity(data, "ws1", "alice@example.com");

    const cfg = codexGitIdentityConfig(identity, {
      GH_TOKEN: "station-bot-token",
      GIT_AUTHOR_NAME: "Global Author",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
    });

    assert.equal(cfg["shell_environment_policy.set.GH_CONFIG_DIR"], undefined);
    assert.equal(cfg["shell_environment_policy.set.GH_TOKEN"], undefined);
    assert.equal(cfg["shell_environment_policy.set.GIT_AUTHOR_NAME"], "Alice Dev");
    assert.equal(cfg["shell_environment_policy.set.GIT_CONFIG_KEY_1"], "user.name");
    assert.equal(cfg["shell_environment_policy.set.GIT_CONFIG_VALUE_1"], "Alice Dev");
    assert.equal(cfg["shell_environment_policy.set.GIT_CONFIG_KEY_2"], "user.email");
    assert.equal(cfg["shell_environment_policy.set.GIT_CONFIG_VALUE_2"], "alice@example.com");
    assert.equal(cfg["shell_environment_policy.set.GIT_CONFIG_COUNT"], "3");
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("git_identity MCP tool and admin API routes isolate workspaces, enforce permissions, and notify on changes", async () => {
  const data = tempDir();
  try {
    const changed: string[] = [];
    const tools = gitIdentityTools({
      data,
      sessionMember: (s) => (s === "s1" || s === "s2" ? "alice@example.com" : null),
      sessionWorkspace: (s) => (s === "s1" ? "ws_company" : s === "s2" ? "ws_personal" : null),
      onChanged: (email, ws) => changed.push(`${ws}:${email}`),
    });
    const tool = tools[0]!;

    const setRes = JSON.parse(await tool.run("s1", { action: "set", gitName: "Alice Co", gitEmail: "alice@acme.com" }));
    assert.equal(setRes.workspace, "ws_company");
    assert.equal(setRes.updated.gitEmail, "alice@acme.com");
    assert.deepEqual(changed, ["ws_company:alice@example.com"]);

    // s2 is in ws_personal -> sees no identity from ws_company!
    const statusPersonal = JSON.parse(await tool.run("s2", { action: "status" }));
    assert.equal(statusPersonal.workspace, "ws_personal");
    assert.equal(statusPersonal.active, false);
    assert.equal(statusPersonal.gitEmail, null);

    const statusCompany = JSON.parse(await tool.run("s1", { action: "status" }));
    assert.equal(statusCompany.active, true);
    assert.equal(statusCompany.gitEmail, "alice@acme.com");

    const routes = gitIdentityRoutes(data, (email, ws) => changed.push(`api:${ws}:${email}`));
    const find = (method: string, path: string) => routes.find((r) => r.method === method && r.pattern.test(path))!;
    const req = (
      method: string,
      path: string,
      viewer: { email: string; role: string; workspace?: string },
      body?: unknown,
      query?: Record<string, string>,
    ) =>
      ({
        method,
        path,
        query: Object.entries(query ?? {}),
        headers: {},
        body: body !== undefined ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0),
        viewer: { sub: viewer.email, email: viewer.email, name: viewer.email, role: viewer.role, workspace: viewer.workspace ?? "ws_company", home: true },
        lang: "en",
      }) as any;

    // GET in ws_personal does not leak ws_company entries.
    const getPersonal = await find("GET", "/git-identities").handle(req("GET", "/git-identities", { email: "alice@example.com", role: "member", workspace: "ws_personal" }), []);
    assert.equal(getPersonal.status, 200);
    assert.equal(JSON.parse(getPersonal.body.toString()).me.gitEmail, null);

    // PUT in ws_personal sets a separate identity for the same email.
    const putPersonal = await find("PUT", "/git-identities").handle(
      req("PUT", "/git-identities", { email: "alice@example.com", role: "member", workspace: "ws_personal" }, { gitName: "Alice Home", gitEmail: "alice@home.dev" }),
      [],
    );
    assert.equal(putPersonal.status, 200);
    assert.equal((await getGitIdentity(data, "ws_company", "alice@example.com"))?.gitEmail, "alice@acme.com");
    assert.equal((await getGitIdentity(data, "ws_personal", "alice@example.com"))?.gitEmail, "alice@home.dev");

    // Read-only viewer cannot write.
    const ro = await find("PUT", "/git-identities").handle(req("PUT", "/git-identities", { email: "alice@example.com", role: "viewer" }, { gitName: "X" }), []);
    assert.equal(ro.status, 403);

    // Regular member cannot edit someone else's identity.
    const other = await find("PUT", "/git-identities").handle(req("PUT", "/git-identities", { email: "bob@example.com", role: "member" }, { email: "alice@example.com", gitName: "Hijack" }), []);
    assert.equal(other.status, 403);

    // Regular member can edit their own identity.
    const self = await find("PUT", "/git-identities").handle(req("PUT", "/git-identities", { email: "bob@example.com", role: "member" }, { gitName: "Bob", gitEmail: "bob@example.com" }), []);
    assert.equal(self.status, 200);
    assert.equal(changed.at(-1), "api:ws_company:bob@example.com");

    // Admin can delete another member's identity in that workspace.
    const del = await find("DELETE", "/git-identities").handle(req("DELETE", "/git-identities", { email: "owner@example.com", role: "owner" }, undefined, { email: "bob@example.com" }), []);
    assert.equal(del.status, 200);
    assert.equal(await getGitIdentity(data, "ws_company", "bob@example.com"), null);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("openOptions and runtime env helpers propagate per-workspace member gitIdentity", async () => {
  const data = tempDir();
  const ws = join(data, "ws");
  const agentHome = join(data, "agent-home");
  mkdirSync(ws, { recursive: true });
  mkdirSync(agentHome, { recursive: true });
  try {
    await setGitIdentity(data, { workspace: "ws_company", email: "alice@example.com", gitName: "Alice Dev", gitEmail: "alice@acme.com" });
    await setGitIdentity(data, { workspace: "ws_personal", email: "alice@example.com", gitName: "Alice Home", gitEmail: "alice@home.dev" });
    const identity = (await resolveSessionGitIdentity(data, "ws_company", "alice@example.com"))!;

    let seenKey: string | undefined;
    const opts = await openOptions(
      { key: "chat:c1", workspace: ws, token: "tok", model: null, effort: null, cwd: null },
      { id: "p1", runtime: "devin", home: join(data, "p1") },
      {
        mcpUrl: () => "http://127.0.0.1:9999/mcp",
        reposDir: () => join(data, "repos"),
        memoryPath: () => join(agentHome, "MEMORY.md"),
        gitIdentity: (_person, key) => {
          seenKey = key;
          return identity;
        },
      },
      "",
      "alice@example.com",
    );
    assert.equal(seenKey, "chat:c1");
    assert.deepEqual(opts.gitIdentity, identity);

    for (const env of [devinEnv(opts), grokEnv(opts), await hermesEnv(opts), agyEnv(opts), kiroEnv(opts, join(data, "kiro-steering"))]) {
      assert.equal(env.GH_CONFIG_DIR, undefined);
      assert.equal(env.STILLFAIL_GIT_MEMBER, "alice@example.com");
      assert.equal(env.GIT_CONFIG_COUNT, "2");
      assert.equal(env.GIT_CONFIG_KEY_0, "user.name");
      assert.equal(env.GIT_CONFIG_VALUE_0, "Alice Dev");
      assert.equal(env.GIT_CONFIG_KEY_1, "user.email");
      assert.equal(env.GIT_CONFIG_VALUE_1, "alice@acme.com");
    }
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("applyJobGitIdentity injects session workspace+member Git commit identity into spawned job env", async () => {
  const data = tempDir("sf-jobs-git-");
  const work = join(data, "work");
  mkdirSync(work, { recursive: true });
  const store = Store.open(join(data, "station.db"));
  try {
    await setGitIdentity(data, { workspace: "ws_company", email: "alice@example.com", gitName: "Alice Co Job", gitEmail: "alice@acme.com" });
    await setGitIdentity(data, { workspace: "ws_personal", email: "alice@example.com", gitName: "Alice Home Job", gitEmail: "alice@home.dev" });

    const now = Date.now();
    store.insertSession({
      key: "chat:alice-co",
      connect: "chat",
      scope: "thread",
      title: "alice co",
      createdBy: "alice@example.com",
      runtime: "claude",
      profile: "p1",
      model: null,
      effort: null,
      workspace: work,
      token: "tok-alice-co",
      createdAt: now,
      lastActiveAt: now,
      ws: "ws_company",
    });
    store.insertSession({
      key: "chat:alice-personal",
      connect: "chat",
      scope: "thread",
      title: "alice personal",
      createdBy: "alice@example.com",
      runtime: "claude",
      profile: "p1",
      model: null,
      effort: null,
      workspace: work,
      token: "tok-alice-personal",
      createdAt: now,
      lastActiveAt: now,
      ws: "ws_personal",
    });

    const envCo: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: work };
    await applyJobGitIdentity(data, store, "chat:alice-co", envCo);
    const outCo = execFileSync("sh", ["-c", 'printf "%s|%s" "$(git config user.name)" "$(git config user.email)"'], {
      cwd: work,
      env: envCo,
      encoding: "utf8",
    });
    assert.equal(outCo, "Alice Co Job|alice@acme.com");

    const envPersonal: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: work };
    await applyJobGitIdentity(data, store, "chat:alice-personal", envPersonal);
    const outPersonal = execFileSync("sh", ["-c", 'printf "%s|%s" "$(git config user.name)" "$(git config user.email)"'], {
      cwd: work,
      env: envPersonal,
      encoding: "utf8",
    });
    assert.equal(outPersonal, "Alice Home Job|alice@home.dev");

    // Home-workspace session row has no `ws` (`ws: null`): Jobs.spawn passes homeWorkspace so job_start gets the home identity.
    store.insertSession({
      key: "chat:alice-home",
      connect: "chat",
      scope: "thread",
      title: "alice home",
      createdBy: "alice@example.com",
      runtime: "claude",
      profile: "p1",
      model: null,
      effort: null,
      workspace: work,
      token: "tok-alice-home",
      createdAt: now,
      lastActiveAt: now,
    });
    const envHome: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: work };
    await applyJobGitIdentity(data, store, "chat:alice-home", envHome, "ws_personal");
    const outHome = execFileSync("sh", ["-c", 'printf "%s|%s" "$(git config user.name)" "$(git config user.email)"'], {
      cwd: work,
      env: envHome,
      encoding: "utf8",
    });
    assert.equal(outHome, "Alice Home Job|alice@home.dev");

    const jobs = new Jobs({
      store,
      data,
      notify: () => {},
      link: () => null,
      homeWorkspace: () => "ws_personal",
    });
    try {
      const started = await jobs.start(
        "chat:alice-home",
        "home-ws-git-id",
        'printf "%s|%s" "$(git config user.name)" "$(git config user.email)"',
        work,
        null,
        false,
      );
      while (store.getJob(started.id)?.state === "running") {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(store.getJob(started.id)?.state, "exited");
      assert.equal(readFileSync(started.log, "utf8").trim(), "Alice Home Job|alice@home.dev");
    } finally {
      await jobs.shutdown().catch(() => undefined);
    }
  } finally {
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
