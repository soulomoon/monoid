// Search-to-read behavior across stations, scoped to the requesting session's workspace.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { searchTools, type SearchDeps } from "../src/search/tool.ts";
import { Refused } from "../src/mesh/bus.ts";
import { formatSkillFromCatalog, type SkillCatalog, skillForPeer, SKILL_READ } from "../src/search/skills.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { memory } from "./reference/memory.ts";
import { readersOf } from "./reference.ts";
import { Store } from "../src/store/store.ts";

function fixture(t: { after(fn: () => void): void }) {
  const data = mkdtempSync(join(tmpdir(), "skill-read-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  for (const [dir, text] of [["agent", "home instructions"], ["agent/workspaces/W2", "joined instructions"]]) {
    const skill = join(data, dir!, "skills/mbui");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), text!);
    writeFileSync(join(skill, "render.md"), `${text}: offscreen reference`);
  }
  return data;
}

/// A workspace's catalog as GET /memory answered it before the readers did (test/reference/memory.ts).
const catalogOf = (data: string) => async (ws?: string): Promise<SkillCatalog> => memory(data, ws);

function deps(data: string, readCatalog = catalogOf(data)): SearchDeps {
  return {
    search: { query: async () => ({ groups: [], building: false }) } as unknown as SearchDeps["search"],
    readSkill: async (ws, name, file) => formatSkillFromCatalog(await readCatalog(ws), name, file),
    workspaceOf: () => ({ workspace: "W2", home: false }),
    link: () => undefined,
    stations: async () => [{ id: "local", name: "orchard", here: true }, { id: "remote", name: "cedar", here: false }],
    ask: async (_station, request) => request.method === SKILL_READ
      ? skillForPeer(readCatalog, request, String(request.workspace), "W1")
      : { groups: [{ kind: "skill", more: false, hits: [{ key: "k:W2:mbui", kind: "skill", skill: "mbui", title: "mbui", text: "offscreen", at: null }] }] },
  };
}

const tool = (d: SearchDeps, name: string) => searchTools(d).find((t) => t.name === name)!;

test("search gives a usable remote skill read call when station is named, carrying the session workspace", async (t) => {
  const d = deps(fixture(t));
  const calls: Record<string, unknown>[] = [];
  const ask = d.ask;
  d.ask = async (station, request) => { calls.push(request); return ask(station, request); };
  const result = await tool(d, "search").run("session", { query: "offscreen", kinds: ["skill"], station: "cedar" });
  const args = JSON.parse(result.match(/read with skill_read (\{[^\n]+\})/)![1]!);
  assert.deepEqual(args, { station: "remote", name: "mbui" });
  const read = await tool(d, "skill_read").run("session", args);
  assert.match(read, /joined instructions/);
  assert.doesNotMatch(read, /home instructions/);
  assert.ok(calls.every((c) => c.workspace === "W2"));
  assert.match(await tool(d, "skill_read").run("session", { ...args, file: "render.md" }), /offscreen reference/);
});

test("search queries synced kinds (skill/memory) locally without remote fan-out when station is omitted", async (t) => {
  const d = deps(fixture(t));
  const localCalls: Record<string, unknown>[] = [];
  const remoteCalls: Record<string, unknown>[] = [];
  d.search = {
    query: async (_q: string, _a: unknown, opts: Record<string, unknown>) => {
      localCalls.push(opts);
      return {
        groups: [{ kind: "skill", more: false, hits: [{ key: "k:W2:mbui", kind: "skill", skill: "mbui", title: "mbui", text: "offscreen", at: null }] }],
        building: false,
      };
    },
  } as unknown as SearchDeps["search"];
  d.ask = async (_station, request) => {
    remoteCalls.push(request);
    return { groups: [] };
  };

  // Synced kinds only -> local station alone, zero peer RPCs.
  const onlySkill = await tool(d, "search").run("session", { query: "offscreen", kinds: ["skill"] });
  assert.match(onlySkill, /## orchard \(this station\)/);
  assert.doesNotMatch(onlySkill, /## cedar/);
  assert.equal(remoteCalls.length, 0);

  await tool(d, "search").run("session", { query: "offscreen", kinds: ["skill", "memory"] });
  assert.equal(remoteCalls.length, 0);

  // Mixed / all kinds -> local searches everything; remote peer strips synced kinds.
  await tool(d, "search").run("session", { query: "offscreen" });
  assert.equal(remoteCalls.length, 1);
  const peerKinds = remoteCalls[0]!.kinds as string[];
  assert.ok(peerKinds.includes("chat") && peerKinds.includes("message"));
  assert.equal(peerKinds.includes("skill"), false);
  assert.equal(peerKinds.includes("memory"), false);
  assert.ok((localCalls.at(-1)!.kinds as string[]).includes("skill"));
});

test("local and peer readers use only the selected workspace catalog and listed files", async (t) => {
  const data = fixture(t);
  const d = deps(data);
  const read = tool(d, "skill_read");
  assert.match(await read.run("session", { name: "mbui" }), /joined instructions/);
  assert.match(await read.run("session", { name: "mbui", station: "orchard" }), /joined instructions/);
  assert.match((await skillForPeer(catalogOf(data), { name: "mbui" }, "W1", "W1")).text, /home instructions/);
  await assert.rejects(skillForPeer(catalogOf(data), { name: "mbui" }, "W3", "W1"), /No skill/);
  for (const args of [{ name: "../mbui" }, { name: "mbui", file: "../MEMORY.md" }, { name: "mbui", file: "/etc/passwd" }, { name: "mbui", file: "missing.md" }]) {
    await assert.rejects(read.run("session", args), /No skill|No file/);
  }
  d.workspaceOf = () => null;
  await assert.rejects(read.run("unknown", { name: "mbui" }), /unknown session/);
});

test("skill_read finds a file named in another case or without .md, and a missing one is refused with the files there", () => {
  const catalog: SkillCatalog = { skills: [{ name: "machines", text: "index", files: [{ name: "office-host-2.md", text: "host notes" }, { name: "pvg-office-2.md", text: "pvg notes" }] }] };
  for (const file of ["office-host-2.md", "Office-Host-2.md", "office-host-2", "OFFICE-HOST-2"]) {
    assert.equal(formatSkillFromCatalog(catalog, "machines", file), 'Skill "machines", file "office-host-2.md"\nAvailable files: "SKILL.md", "office-host-2.md", "pvg-office-2.md"\n\nhost notes', file);
  }
  assert.match(formatSkillFromCatalog(catalog, "machines", "skill.md"), /file "SKILL.md"[^]*\n\nindex$/);
  assert.throws(() => formatSkillFromCatalog(catalog, "machines", "zuo@x.com.md"), (e: Error) =>
    e.message === 'No file "zuo@x.com.md" in skill "machines". Available files: "SKILL.md", "office-host-2.md", "pvg-office-2.md"');
  assert.throws(() => formatSkillFromCatalog(catalog, "people", "SKILL.md"), /No skill "people"/);
});

test("remote failures, old stations and ambiguous station names are explicit", async (t) => {
  const d = deps(fixture(t));
  const read = tool(d, "skill_read");
  await assert.rejects(read.run("s", { name: "mbui", station: "missing" }), /No such station/);
  d.ask = async () => ({ error: "unknown method" });
  await assert.rejects(read.run("s", { name: "mbui", station: "cedar" }), /may need an update/);
  d.ask = async () => { throw new Error("station offline"); };
  await assert.rejects(read.run("s", { name: "mbui", station: "cedar" }), /station offline/);
  d.stations = async () => [{ id: "a", name: "same", here: false }, { id: "b", name: "same", here: false }];
  await assert.rejects(read.run("s", { name: "mbui", station: "same" }), /ambiguous/);
});

test("skill_read and skill.read read the catalog through the readers, as the reference reads it", { skip: pionBinary() === null ? "the reader is not built here" : false }, async (t) => {
  const data = fixture(t);
  // (the readers open the station's database, as on a station)
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const readers = readersOf(data, pionBinary());
  t.after(() => (readers.close(), store.close()));
  // As search/module.ts reads it: GET /memory's op, of the workspace asked (none: the home one's).
  const program = async (ws?: string): Promise<SkillCatalog> => JSON.parse(await readers.read("memory", ws ? { workspace: ws } : {}, "zh"));
  const reference = catalogOf(data);
  const read = tool(deps(data, program), "skill_read");
  const before = tool(deps(data, reference), "skill_read");
  for (const args of [{ name: "mbui" }, { name: "mbui", file: "render.md" }, { name: "mbui", station: "cedar" }, { name: "mbui", station: "cedar", file: "render.md" }]) {
    const said = await read.run("session", args);
    assert.equal(said, await before.run("session", args));
    assert.match(said, /^Skill "mbui", file "(SKILL|render)\.md"\nAvailable files: "SKILL.md", "render.md"\n\njoined instructions/);
  }
  for (const [ws, home] of [["W1", "W1"], [null, "W1"], ["W2", "W1"]] as const)
    assert.deepEqual(await skillForPeer(program, { name: "mbui", file: "render.md" }, ws, home), await skillForPeer(reference, { name: "mbui", file: "render.md" }, ws, home));
  for (const args of [{ name: "missing" }, { name: "mbui", file: "missing.md" }]) {
    const why = await before.run("session", args).then(() => "", (e: Error) => e.message);
    await assert.rejects(read.run("session", args), { message: why });
  }
});

test("search fan-out cools down unreachable peers without skipping connected, refused, or explicitly named stations", async (t) => {
  const data = fixture(t);
  let clock = 1_000;
  let heardCb: ((peer: string) => void) | undefined;
  let connectedPeers = new Set<string>();
  const asked: string[] = [];
  let mode: "fail" | "refuse" | "ok" = "fail";

  const d: SearchDeps = {
    ...deps(data),
    now: () => clock,
    fanoutWaitMs: 2_000,
    waitMs: 20_000,
    unreachableCooldownMs: 60_000,
    connected: (id) => connectedPeers.has(id),
    onPeerHeard: (cb) => { heardCb = cb; },
    stations: async () => [
      { id: "local", name: "orchard", here: true },
      { id: "remote", name: "cedar", here: false },
    ],
    ask: async (station) => {
      asked.push(station);
      if (mode === "fail") throw new Error("peer unavailable");
      if (mode === "refuse") throw new Refused("workspace locked");
      return { groups: [{ kind: "chat", more: false, hits: [{ key: "c:1", kind: "chat", title: "Found", text: "needle", at: null }] }] };
    },
  };
  const search = tool(d, "search");

  // 1) First fan-out tries remote, fails with no live connection -> enters 60s cooldown.
  const first = await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.match(first, /## cedar\nNot searched: peer unavailable/);
  assert.equal(asked.length, 1);

  // 2) Second fan-out within cooldown skips remote immediately (0 RPCs).
  clock += 5_000;
  const second = await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.match(second, /## cedar\nNot searched: unreachable recently; ask this station alone to retry/);
  assert.equal(asked.length, 1);

  // 3) Explicit single-station search bypasses cooldown and clears it on success.
  mode = "ok";
  const direct = await search.run("session", { query: "needle", kinds: ["chat"], station: "cedar" });
  assert.match(direct, /## cedar\n### chat/);
  assert.equal(asked.length, 2);

  // 4) Next fan-out queries remote again because direct retry cleared cooldown.
  const third = await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.match(third, /## cedar\n### chat/);
  assert.equal(asked.length, 3);

  // 5) Connected peer that fails transiently is NOT put into cooldown.
  connectedPeers.add("remote");
  mode = "fail";
  await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.equal(asked.length, 4);
  await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.equal(asked.length, 5);

  // 6) Refused error on disconnected peer does NOT put it into cooldown.
  connectedPeers.clear();
  mode = "refuse";
  await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.equal(asked.length, 6);
  await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.equal(asked.length, 7);

  // 7) Inbound traffic via `onPeerHeard` clears cooldown immediately.
  mode = "fail";
  await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.equal(asked.length, 8);
  heardCb?.("remote");
  mode = "ok";
  const afterHeard = await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.match(afterHeard, /## cedar\n### chat/);
  assert.equal(asked.length, 9);

  // 8) Cooldown expires after `unreachableCooldownMs`.
  mode = "fail";
  await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.equal(asked.length, 10);
  clock += 60_000;
  mode = "ok";
  const afterExpiry = await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.match(afterExpiry, /## cedar\n### chat/);
  assert.equal(asked.length, 11);

  // 9) A refusal on an explicit single-station retry proves the peer reachable: the cooldown ends.
  mode = "fail";
  await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.equal(asked.length, 12);
  await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.equal(asked.length, 12);
  mode = "refuse";
  const refused = await search.run("session", { query: "needle", kinds: ["chat"], station: "cedar" });
  assert.match(refused, /## cedar\nNot searched: workspace locked/);
  assert.equal(asked.length, 13);
  mode = "ok";
  const afterRefused = await search.run("session", { query: "needle", kinds: ["chat"] });
  assert.match(afterRefused, /## cedar\n### chat/);
  assert.equal(asked.length, 14);
});
