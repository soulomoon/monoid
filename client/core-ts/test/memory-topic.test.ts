// The agents' memory on a station (the `memory` topic): read each time a page shows it, what was read last shown
// meanwhile, the app opened again too; read again once a skill's sharing changes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { Core } from "../src/core.ts";
import { HostWire } from "../src/station/wire.ts";
import { apply, call, readsOf, subscribe, v } from "./helpers.ts";
import { run } from "./run.ts";
import { base, started, status } from "./station-fixture.ts";

const S = "ws/st";
const skill = { name: "deploy", description: "项目记忆：发布时", project: true, builtin: false, text: "---\nname: deploy\n---\n发布前先跑检查", files: [] };
const memory = (text: string) => ({ global: { path: "/m/MEMORY.md", text }, skills: [skill] });

test("the_memory_is_read_as_it_is_shown_and_shows_as_last_read_after_a_restart", async () => {
  const said = { ...base(), "GET /memory": memory("# 记忆\n## 合并\n- 绿了就合"), "POST /skills/deploy/share": { ok: true } };
  const first = await started(said);
  const reads = () => first.host.requests.flatMap(readsOf).filter((u) => u.endsWith("/admin/api/memory")).length;
  assert.equal(reads(), 0, "not read until a page shows it");
  const ui = first.core.connect();
  const values = new Map<number, unknown>();
  subscribe(first.core, ui, 1, { topic: "memory", station: S });
  await first.host.time.pass(500, 10);
  apply(first.host, values);
  assert.equal(reads(), 1);
  assert.deepEqual(v(values, 1).global.sections.map((s: { title: string }) => s.title), ["合并"]);
  assert.equal(v(values, 1).skills[0].group, "project");
  // A skill shared: read again, the page showing it as it is now.
  said["GET /memory"] = memory("# 记忆\n## 合并\n- 绿了就合\n## 部署\n- 先测");
  call(first.core, ui, 2, "skill.share", { station: S, name: "deploy", on: true });
  await first.host.time.pass(500, 10);
  apply(first.host, values);
  assert.equal(reads(), 2);
  assert.deepEqual(v(values, 1).global.sections.map((s: { title: string }) => s.title), ["合并", "部署"]);
  await first.host.time.pass(60_000, 1_000);
  await run(first.core.inner.data.written);
  first.core.close();
  // Opened again, nothing answering yet: as it was read last.
  const host = first.host;
  host.onFetch(() => new Promise(() => {}));
  host.onFetchStream(() => Effect.never);
  host.takeEmitted();
  const core = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
  const ui2 = core.connect();
  const again = new Map<number, unknown>();
  subscribe(core, ui2, 1, { topic: "memory", station: S });
  await host.time.pass(300, 10);
  apply(host, again);
  assert.deepEqual(v(again, 1).global.sections.map((s: { title: string }) => s.title), ["合并", "部署"]);
  core.close();
});

test("a_memory_never_read_says_why_once_its_station_cannot_be_asked", async () => {
  const { host, core } = await started({ ...base() });
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "memory", station: S });
  await host.time.pass(500, 10);
  const said = host.takeEmitted().map(([, m]) => m as Record<string, unknown>).filter((m) => m.id === 1);
  assert.ok(said.some((m) => "error" in m), JSON.stringify(said));
  assert.equal(values.size, 0);
  core.close();
});

test("a_file_of_the_memory_written_from_the_page_goes_as_PUT_and_the_memory_is_read_again", async () => {
  const said = { ...base(), "GET /memory": memory("# 记忆\n- 旧\n"), "PUT /memory": { ok: true, hash: "h", size: 4 } };
  const { host, core } = await started(said);
  const reads = () => host.requests.flatMap(readsOf).filter((u) => u.endsWith("/admin/api/memory")).length;
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "memory", station: S });
  await host.time.pass(500, 10);
  apply(host, values);
  assert.equal(reads(), 1);
  said["GET /memory"] = memory("# 记忆\n- 旧\n- 新\n");
  call(core, ui, 2, "memory.put", { station: S, path: "MEMORY.md", text: "# 记忆\n- 旧\n- 新\n", baseHash: "a".repeat(64) });
  await host.time.pass(500, 10);
  const put = host.requests.filter((r) => r.method === "PUT" && r.url.endsWith("/admin/api/memory"));
  assert.equal(put.length, 1);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(put[0]!.body!)), { path: "MEMORY.md", text: "# 记忆\n- 旧\n- 新\n", baseHash: "a".repeat(64) });
  apply(host, values);
  assert.equal(reads(), 2, "read again after the write");
  assert.equal(v(values, 1).global.text, "# 记忆\n- 旧\n- 新\n");
  core.close();
});

test("a_write_refused_as_the_file_changed_meanwhile_reads_the_memory_again_so_the_page_has_the_newer_version", async () => {
  const said = { ...base(), "GET /memory": memory("# 记忆\n- 旧\n"), "PUT /memory": status(409, { error: "the file changed since it was read" }) };
  const { host, core } = await started(said);
  const reads = () => host.requests.flatMap(readsOf).filter((u) => u.endsWith("/admin/api/memory")).length;
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "memory", station: S });
  await host.time.pass(500, 10);
  apply(host, values);
  assert.equal(reads(), 1);
  // (an agent's line written meanwhile)
  said["GET /memory"] = memory("# 记忆\n- 旧\n- agent 的\n");
  call(core, ui, 2, "memory.put", { station: S, path: "MEMORY.md", text: "# 记忆\n- 我的\n", baseHash: "a".repeat(64) });
  await host.time.pass(500, 10);
  const emitted = host.takeEmitted();
  const answer = emitted.map(([, m]) => m as Record<string, unknown>).find((m) => m.id === 2);
  assert.ok(answer !== undefined && "error" in answer && (answer.error as { status?: number }).status === 409, JSON.stringify(answer));
  for (const e of emitted) host.emitted.push(e);
  apply(host, values);
  assert.equal(reads(), 2, "read again after the refusal");
  assert.equal(v(values, 1).global.text, "# 记忆\n- 旧\n- agent 的\n");
  core.close();
});

test("a_skill_made_and_one_deleted_from_the_page_go_as_POST_and_DELETE_and_the_memory_is_read_again", async () => {
  const said: Record<string, unknown> = { ...base(), "GET /memory": memory("# 记忆\n"), "POST /memory": { ok: true, path: "skills/release-notes/SKILL.md", hash: "h", size: 2 } };
  const { host, core } = await started(said);
  const reads = () => host.requests.flatMap(readsOf).filter((u) => u.endsWith("/admin/api/memory")).length;
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "memory", station: S });
  await host.time.pass(500, 10);
  apply(host, values);
  assert.equal(reads(), 1);
  call(core, ui, 2, "memory.create", { station: S, name: "release-notes", text: "x\n" });
  await host.time.pass(500, 10);
  const post = host.requests.filter((r) => r.method === "POST" && r.url.endsWith("/admin/api/memory"));
  assert.equal(post.length, 1);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(post[0]!.body!)), { name: "release-notes", text: "x\n" });
  assert.equal(reads(), 2, "read again after it was made");
  // A copy kept beside a skill dropped with the version read, its path and hash in the query.
  const deletes = (): string[] => host.requests.filter((r) => r.method === "DELETE").map((r) => r.url);
  call(core, ui, 3, "memory.delete", { station: S, path: "skills/release-notes/SKILL.conflict-laptop-studio.md", baseHash: "a".repeat(64) });
  call(core, ui, 4, "memory.delete", { station: S, path: "skills/release-notes" });
  await host.time.pass(500, 10);
  assert.deepEqual(deletes().map((u) => u.slice(u.indexOf("/admin/api/memory"))), [
    `/admin/api/memory?path=skills%2Frelease-notes%2FSKILL.conflict-laptop-studio.md&baseHash=${"a".repeat(64)}`,
    "/admin/api/memory?path=skills%2Frelease-notes",
  ]);
  core.close();
});
