// Host isolation of CMFT `mcp_only` sessions (actor.ts `SessionDeps.hostIsolated`, comma/cmft.ts `hostIsolated`,
// tools/mcp.ts `HOST_CHAT_TOOLS`): such a session is told only where it runs and how its turn ends, then its owner's
// `extraInstructions`; never still.fail's chat rules, notes, workspace MEMORY.md or a person's memory. Its workspace's
// skills stay linked, and the station's own chat tools are neither declared to it nor callable. Every other session
// is told and declared what it was before.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isolatedSessionInstructions } from "../src/agents/instructions.ts";
import { latest as latestNote } from "../src/agents/migrations.ts";
import { handedWithChoices, linkSkills, openOptions, promptFor } from "../src/sessions/actor.ts";
import { HOST_CHAT_TOOLS, McpEndpoint, type SessionToolsSnapshot, type Tool } from "../src/tools/mcp.ts";

const ISOLATED = "channel:c:comma-1:cmft:worker:p1:a1";
const NORMAL = "ember:CHAT:1.0";
const OWNER_CONTRACT = "## CMFT runtime\nAnswer only through im_api.* tools.";

function agentHome(dir: string) {
  const home = join(dir, "agent");
  const memoryPath = join(home, "MEMORY.md");
  mkdirSync(join(home, "skills", "team-build"), { recursive: true });
  mkdirSync(join(home, "skills", "machines"), { recursive: true });
  mkdirSync(join(home, "skills", "people"), { recursive: true });
  writeFileSync(memoryPath, "- HOST_GLOBAL_RULE: never open subagents\n");
  writeFileSync(join(home, "skills", "team-build", "SKILL.md"), "---\nname: team-build\ndescription: build notes\n---\nTEAM_BUILD_SKILL\n");
  writeFileSync(join(home, "skills", "machines", "gt1.md"), "HOST_MACHINE_MEM\n");
  writeFileSync(join(home, "skills", "people", "alice@example.com.md"), "HOST_PERSON_MEM\n");
  return { home, memoryPath };
}

const profile = { id: "p", runtime: "claude", runtimes: ["claude"], home: "/h", models: [], named: [], name: "p", backgroundOnMessage: true, enabled: true } as never;

test("a host-isolated session is told only where it runs and its owner's contract; any other session as before", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-host-isolated-"));
  try {
    const { home, memoryPath } = agentHome(dir);
    const deps = {
      mcpUrl: () => "http://127.0.0.1:1/mcp",
      reposDir: () => "/data/repos",
      memoryPath: () => memoryPath,
      ownName: () => "gt1",
      projectsOn: () => true,
      extraInstructions: (k: string) => (k === ISOLATED ? OWNER_CONTRACT : ""),
      hostIsolated: (k: string) => k === ISOLATED,
    };

    const isoWs = join(dir, "iso-ws");
    mkdirSync(isoWs, { recursive: true });
    const isoRow = { key: ISOLATED, workspace: isoWs, token: "t1", cwd: null };
    const isoMem = await linkSkills(isoRow, deps, "alice@example.com");
    assert.equal(isoMem, "", "no workspace MEMORY.md, station memory or person memory is read for it");
    assert.ok(existsSync(join(isoWs, ".claude", "skills", "team-build")), "its workspace's skills stay linked where it runs");
    const iso = await openOptions(isoRow, profile, deps, isoMem, "alice@example.com");
    assert.equal(iso.skills, join(home, "skills"), "its runtime still reads the workspace's skills");
    assert.equal(iso.instructions, `${isolatedSessionInstructions(isoWs, "/data/repos", "gt1", (await import("../src/platform/index.ts")).platform.os)}\n\n${OWNER_CONTRACT}`);
    for (const absent of ["HOST_GLOBAL_RULE", "HOST_MACHINE_MEM", "HOST_PERSON_MEM", "<memory", "Route memory into four layers", "Only chat_post reaches people", "options card", "project_manage", "chat_configure", "title"]) {
      assert.ok(!iso.instructions.includes(absent), `isolated instructions say nothing of ${absent}`);
    }
    for (const present of [`Session workspace: ${isoWs}`, "Shared repository cache: /data/repos", "Station: gt1", "skill_read", "chat_state", OWNER_CONTRACT]) {
      assert.ok(iso.instructions.includes(present), `isolated instructions say ${present}`);
    }
    assert.ok(iso.instructions.endsWith(OWNER_CONTRACT), "the owner's contract comes last");

    // An ordinary chat on the same station, even with the lookup installed: everything as before.
    const normalWs = join(dir, "normal-ws");
    mkdirSync(normalWs, { recursive: true });
    const normalRow = { key: NORMAL, workspace: normalWs, token: "t2", cwd: null };
    const normalMem = await linkSkills(normalRow, deps, "alice@example.com");
    for (const kept of ["HOST_GLOBAL_RULE", "HOST_MACHINE_MEM", "HOST_PERSON_MEM"]) assert.ok(normalMem.includes(kept), `normal memory keeps ${kept}`);
    const normal = await openOptions(normalRow, profile, deps, normalMem, "alice@example.com");
    const without = await openOptions(normalRow, profile, { ...deps, hostIsolated: undefined }, normalMem, "alice@example.com");
    assert.equal(normal.instructions, without.instructions, "the lookup changes nothing for a session it does not name");
    for (const kept of ["Only chat_post reaches people", "Route memory into four layers", "project_manage", "<memory path=", "HOST_GLOBAL_RULE", "HOST_PERSON_MEM"]) {
      assert.ok(normal.instructions.includes(kept), `normal instructions keep ${kept}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a host-isolated session is told no still.fail notes or workspace projects, and its notes are marked told", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-host-isolated-notes-"));
  try {
    const { memoryPath } = agentHome(dir);
    const rows = new Map<string, any>();
    const told = new Map<string, number>();
    for (const key of [ISOLATED, NORMAL]) {
      const ws = join(dir, key.replace(/[^a-z0-9]/gi, "_"));
      mkdirSync(ws, { recursive: true });
      rows.set(key, { key, workspace: ws, token: "t", cwd: null, createdBy: "alice@example.com" });
      told.set(key, 1);
    }
    let projectsMarked = 0;
    const store = {
      getSession: (k: string) => rows.get(k),
      hasTurns: () => true,
      toldNotes: (k: string) => told.get(k) ?? null,
      setToldNotes: (k: string, n: number) => void told.set(k, n),
      untoldMovedNote: () => null,
      untoldCardChoices: () => [],
      untoldWidgetModels: () => [],
    };
    const deps = {
      store,
      reposDir: () => "/data/repos",
      memoryPath: () => memoryPath,
      ownName: () => "gt1",
      projectsOn: () => true,
      linkSkills: (row: any, person?: string) => linkSkills(row, deps, person),
      hostIsolated: (k: string) => k === ISOLATED,
      untoldProjects: async () => ({ text: "<workspace-projects>Projects: \"A\"</workspace-projects>", markTold: () => void projectsMarked++ }),
    } as any;

    const isoPrompt = await promptFor(deps, ISOLATED, 0, "hello", false, null, null, false);
    assert.ok(!isoPrompt.includes("instructions file"), "no notes before its message");
    assert.equal(told.get(ISOLATED), latestNote({ projectsOn: true }), "its notes are marked told");
    assert.ok(!existsSync(join(rows.get(ISOLATED).workspace, ".stillfail-instructions.md")), "no still.fail instructions file is written for it");
    const [isoHanded] = await handedWithChoices(deps, ISOLATED, 0, "hello");
    assert.ok(!isoHanded.includes("workspace-projects"), "no workspace projects header");

    const normalPrompt = await promptFor(deps, NORMAL, 0, "hello", false, null, null, false);
    assert.ok(existsSync(join(rows.get(NORMAL).workspace, ".stillfail-instructions.md")), "an ordinary session still gets its instructions file");
    assert.ok(normalPrompt.includes(join(rows.get(NORMAL).workspace, ".stillfail-instructions.md")), "an ordinary session is still told its notes");
    const [normalHanded, markNormal] = await handedWithChoices(deps, NORMAL, 0, "hello");
    assert.ok(normalHanded.startsWith("<workspace-projects>"), "an ordinary session still gets the projects header");
    markNormal();
    assert.equal(projectsMarked, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const tool = (name: string): Tool => ({ name, description: `${name}.`, inputSchema: { type: "object", properties: {} }, run: async () => `ran ${name}` });

test("a host-isolated session is declared none of HOST_CHAT_TOOLS and cannot call them; chat_state and the rest stay", async () => {
  const names = ["chat_post", "chat_state", "chat_history", "chat_create", "session_send", "chat_configure", "project_manage", "chat_leave", "chat_archive", "skill_read", "job_start"];
  const tokens: Record<string, string> = { iso: ISOLATED, normal: NORMAL };
  const scoped = (session: string): SessionToolsSnapshot => (session === ISOLATED ? { tools: [], withheld: new Set(HOST_CHAT_TOOLS) } : { tools: [] });
  const ask = async (mcp: McpEndpoint, token: string, method: string, params: unknown = {}) => {
    const reply = await mcp.handle("POST", `Bearer ${token}`, JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
    return (reply.body as any);
  };
  for (const budget of [undefined, 1200]) {
    const mcp = new McpEndpoint((t) => tokens[t], names.map(tool), undefined, () => (budget === undefined ? undefined : { budget }), { sessionTools: scoped });
    const isoListed = (await ask(mcp, "iso", "tools/list")).result.tools.map((t: any) => t.name);
    for (const name of HOST_CHAT_TOOLS) assert.ok(!isoListed.includes(name), `${name} not declared (budget ${budget})`);
    for (const name of ["chat_state", "skill_read"]) assert.ok(isoListed.includes(name), `${name} declared (budget ${budget})`);
    const normalListed = (await ask(mcp, "normal", "tools/list")).result.tools.map((t: any) => t.name);
    for (const name of ["chat_post", "chat_state"]) assert.ok(normalListed.includes(name), `ordinary session keeps ${name} (budget ${budget})`);
    if (budget === undefined) assert.deepEqual(normalListed, names, "an ordinary session is declared every tool, as before");

    for (const name of HOST_CHAT_TOOLS) {
      const direct = await ask(mcp, "iso", "tools/call", { name, arguments: {} });
      assert.equal(direct.error?.message, `unknown tool ${name}`, `${name} refused when called directly`);
      const indirect = await ask(mcp, "iso", "tools/call", { name: "station_tool", arguments: { name, arguments: {} } });
      assert.equal(indirect.result.isError, true, `${name} refused through station_tool`);
    }
    for (const name of ["chat_state", "chat_create", "session_send"]) {
      const kept = await ask(mcp, "iso", "tools/call", { name, arguments: {} });
      assert.equal(kept.result.content[0].text, `ran ${name}`, `${name} still runs for it`);
    }
    const posted = await ask(mcp, "normal", "tools/call", { name: "chat_post", arguments: {} });
    assert.equal(posted.result.content[0].text, "ran chat_post", "an ordinary session still posts");
  }
});

test("isolatedSessionInstructions is byte for byte what the Pion station says", () => {
  // (the same literals as Pion `station_drivers_test.pion` `isolated_session_instructions`)
  assert.equal(isolatedSessionInstructions("/ws/1", "/repos", "gt1", "linux"), "You run on this machine for a session its owner drives through this station's MCP tools. The instructions after this section are your only contract for how you answer, whom you address and which tools you use.\n\nThis machine:\n- Station: gt1. OS: linux.\n- Session workspace: /ws/1: scratch files, clones and worktrees.\n- Shared repository cache: /repos: canonical clones; never edit them directly. To edit or build, create a CoW worktree with `stillfail -C /repos/<repo> worktree add --detach <workspace>/<name> origin/main`.\n- A repository's AGENTS.md (or CLAUDE.md) files are its rules: read them before you change code there.\n- This workspace's project and machine skills can be read here (skill_read, or search with kinds=[\"skill\"]). They are read-only for you: never write this workspace's memory or skills.\n- A station or MCP tool you expect but do not see in your tool list may only be undeclared: call station_tool with no name to list those it reaches, then call one through it.\n- End every turn with chat_state: kind all_done with done (what you finished), or waiting with for and seconds when work you started will bring you back. It only records how the turn ended and reaches nobody.");
  assert.equal(isolatedSessionInstructions("/ws/1", "/repos", "", "macos"), "You run on this machine for a session its owner drives through this station's MCP tools. The instructions after this section are your only contract for how you answer, whom you address and which tools you use.\n\nThis machine:\n- Station: (unnamed). OS: macos.\n- Session workspace: /ws/1: scratch files, clones and worktrees.\n- Shared repository cache: /repos: canonical clones; never edit them directly. To edit or build, create a CoW worktree with `stillfail -C /repos/<repo> worktree add --detach <workspace>/<name> origin/main`.\n- A repository's AGENTS.md (or CLAUDE.md) files are its rules: read them before you change code there.\n- This workspace's project and machine skills can be read here (skill_read, or search with kinds=[\"skill\"]). They are read-only for you: never write this workspace's memory or skills.\n- A station or MCP tool you expect but do not see in your tool list may only be undeclared: call station_tool with no name to list those it reaches, then call one through it.\n- End every turn with chat_state: kind all_done with done (what you finished), or waiting with for and seconds when work you started will bring you back. It only records how the turn ended and reaches nobody.");
});
