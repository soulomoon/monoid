// A station whose home workspace changes (src/share/memory.ts, sessions/agent-home.ts `workspaceAgentHomePath`): a
// workspace it joined takes over as its home one, so that workspace's memory is in the agents' home itself from now on
// instead of workspaces/<id>, where the old home workspace's MEMORY.md and skills still are. Neither workspace may take
// the other's files for edits of its own: nothing is deleted or overwritten in either, and the other stations keep all
// they had.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { MemorySync } from "../src/share/memory.ts";

const S = "a".repeat(64); // the station whose home changes
const T = "b".repeat(64); // a station of ws-2 alone
const U = "c".repeat(64); // a station of ws-1 alone

type St = { id: string; name: string; data: string; home: string; state: any; sync: MemorySync };

function world() {
  const all = new Map<string, St>();
  const roster = (ws: string) => (ws === "ws-1" ? [{ id: S, name: "station-s" }, { id: U, name: "station-u" }] : [{ id: S, name: "station-s" }, { id: T, name: "station-t" }]);
  const joined = (ws: string) => ({ workspace: ws, workspace_name: ws, name: "station-s", peers: roster(ws), revocations: [] });
  const cloudOf = (st: St) =>
    Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return st.state;
      },
      leftOut() {
        return null;
      },
      rosterOf() {
        return null;
      },
      listen() {
        return () => {};
      },
    })) as Cloud;
  const make = (st: St) =>
    new MemorySync({
      data: st.data,
      cloud: cloudOf(st),
      agentHome: () => st.home,
      still: true,
      ask: async (to, ws, request) => {
        const other = all.get(to);
        if (!other) throw new Error("peer unavailable");
        if (other.sync === undefined || other.state.workspace !== ws && !(other.state.joined ?? []).some((j: any) => j.workspace === ws)) throw new Error("peer unavailable");
        return JSON.parse(JSON.stringify(await other.sync.handle(st.id, request, ws)));
      },
    });
  const add = (id: string, name: string, state: any) => {
    const data = mkdtempSync(join(tmpdir(), "memory-home-"));
    const home = join(data, "agent");
    mkdirSync(join(home, "skills"), { recursive: true });
    const st: St = { id, name, data, home, state: { station: id, name, ...state }, sync: undefined as any };
    st.sync = make(st);
    all.set(id, st);
    return st;
  };
  return {
    all,
    joined,
    roster,
    add,
    async restart(st: St) {
      await st.sync.stop();
      st.sync = make(st);
    },
    async level(...order: St[]) {
      for (const st of order) await st.sync.levelNow();
    },
    async done() {
      for (const st of all.values()) {
        await st.sync.stop();
        rmSync(st.data, { recursive: true, force: true });
      }
    },
  };
}

const put = (dir: string, path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const read = (dir: string, path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : null);
const skillsIn = (dir: string) => (existsSync(join(dir, "skills")) ? readdirSync(join(dir, "skills")).filter((n) => !n.startsWith("stillfail-")).sort() : []);
const kept = (st: St, ws: string) => JSON.parse(readFileSync(join(st.data, "share", "memory", `${ws}.json`), "utf8"));
const skill = (n: string, ws: string) => `---\nname: ${n}\ndescription: ${ws} ${n}\n---\n\n${ws} ${n} body\n`;

test("a joined workspace taking over as the station's home takes none of the old home's files for its own edits", async () => {
  const w = world();
  try {
    const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [w.joined("ws-2")] });
    const t = w.add(T, "station-t", { workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), revocations: [], joined: [] });
    const u = w.add(U, "station-u", { workspace: "ws-1", workspace_name: "ws-1", peers: w.roster("ws-1"), revocations: [], joined: [] });

    // ws-1 (S's home): its MEMORY.md and a few skills in S's agents' home, shared with U.
    put(s.home, "MEMORY.md", "# ws-1\n- ws-1 rule\n");
    const old = ["alpha", "beta", "gamma"];
    for (const n of old) put(s.home, `skills/${n}/SKILL.md`, skill(n, "ws-1"));
    // ws-2: its MEMORY.md and 210 skills, made on T, brought to S's workspaces/ws-2.
    put(t.home, "MEMORY.md", "# ws-2\n- ws-2 rule\n");
    const many = Array.from({ length: 210 }, (_, i) => `team-${String(i).padStart(3, "0")}`);
    for (const n of many) put(t.home, `skills/${n}/SKILL.md`, skill(n, "ws-2"));
    await w.level(t, s, u, s);
    const joinedDir = join(s.home, "workspaces", "ws-2");
    assert.deepEqual(skillsIn(joinedDir), many);
    assert.deepEqual(skillsIn(u.home), old);

    // ws-2 takes over as S's home (cloud/state.ts `succeed`, the old home kept as a joined one); S starts again.
    s.state = { ...s.state, workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), joined: [w.joined("ws-1")] };
    await w.restart(s);
    await w.level(s, t, u, s, t, u);

    // ws-2 everywhere as it was: no deletion made, no MEMORY.md of ws-1's.
    assert.deepEqual(skillsIn(t.home), many, "T keeps every skill of ws-2");
    assert.equal(read(t.home, "MEMORY.md"), "# ws-2\n- ws-2 rule\n");
    assert.deepEqual(skillsIn(s.home), many, "S's agents' home is ws-2's now");
    assert.equal(read(s.home, "MEMORY.md"), "# ws-2\n- ws-2 rule\n");
    for (const [path, r] of Object.entries<any>(kept(t, "ws-2").files)) assert.notEqual(r.hash, "", `${path} not deleted in ws-2`);
    for (const [path, r] of Object.entries<any>(kept(s, "ws-2").files)) assert.notEqual(r.hash, "", `${path} not deleted in ws-2 on S`);
    // ws-1 as it was too, on U and in S's workspaces/ws-1.
    assert.deepEqual(skillsIn(u.home), old, "U keeps every skill of ws-1");
    assert.equal(read(u.home, "MEMORY.md"), "# ws-1\n- ws-1 rule\n");
    assert.deepEqual(skillsIn(join(s.home, "workspaces", "ws-1")), old);
    assert.equal(read(join(s.home, "workspaces", "ws-1"), "MEMORY.md"), "# ws-1\n- ws-1 rule\n");
    for (const [path, r] of Object.entries<any>(kept(u, "ws-1").files)) assert.notEqual(r.hash, "", `${path} not deleted in ws-1`);
    // And an edit on S afterwards goes to ws-2 as one.
    put(s.home, "skills/team-000/SKILL.md", skill("team-000", "ws-2 edited"));
    await w.level(s);
    assert.equal(read(t.home, "skills/team-000/SKILL.md"), skill("team-000", "ws-2 edited"));
    assert.deepEqual(skillsIn(t.home), many);
  } finally {
    await w.done();
  }
});

test("a station entering a workspace with another workspace's files in its agents' home gives none of them to it", async () => {
  const w = world();
  try {
    const s = w.add(S, "station-s", { workspace: "ws-1", workspace_name: "ws-1", peers: [{ id: S, name: "station-s" }], revocations: [], joined: [] });
    const t = w.add(T, "station-t", { workspace: "ws-2", workspace_name: "ws-2", peers: [{ id: S, name: "station-s" }, { id: T, name: "station-t" }], revocations: [], joined: [] });
    put(s.home, "MEMORY.md", "# ws-1\n- ws-1 secret rule\n");
    put(s.home, "skills/private/SKILL.md", skill("private", "ws-1"));
    put(t.home, "MEMORY.md", "# ws-2\n- ws-2 rule\n");
    put(t.home, "skills/shared/SKILL.md", skill("shared", "ws-2"));
    await w.level(s, t);
    assert.ok(existsSync(join(s.data, "share", "memory", "ws-1.json")));

    // S is enrolled anew in ws-2 alone (ws-1 gone from it), its agents' home still holding ws-1's files.
    s.state = { ...s.state, workspace: "ws-2", workspace_name: "ws-2", peers: w.roster("ws-2"), joined: [] };
    await w.restart(s);
    await w.level(s, t, s, t);

    assert.deepEqual(skillsIn(t.home), ["shared"], "nothing of ws-1's reaches ws-2");
    assert.equal(read(t.home, "MEMORY.md"), "# ws-2\n- ws-2 rule\n");
    assert.deepEqual(skillsIn(s.home), ["shared"]);
    assert.equal(read(s.home, "MEMORY.md"), "# ws-2\n- ws-2 rule\n");
    // ws-1's files are kept aside on S, not lost.
    const aside = join(s.data, "share", "memory", "aside");
    const found = readdirSync(aside, { recursive: true }).map(String);
    assert.ok(found.some((p) => p.endsWith(join("private", "SKILL.md"))), `ws-1's skill kept aside: ${found.join(", ")}`);
    assert.ok(found.some((p) => p.endsWith("MEMORY.md")));
  } finally {
    await w.done();
  }
});
