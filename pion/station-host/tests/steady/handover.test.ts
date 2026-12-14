import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Twins, until, type Station } from "../e2e/cross-engine-harness.ts";
import "./linux.ts";

function turns(s: Station, key: string) {
  const db = s.db();
  try {
    return db.prepare("SELECT id, ended_at, outcome, declared FROM turns WHERE session_key=? ORDER BY rowid").all(key);
  } finally { db.close(); }
}

type Frame = { method: string; name: string; pid: number; tid: string; turn: string };
function wire(s: Station): Frame[] {
  const path = join(s.out, "wire");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
}

function retired(log: string, pid: number) {
  return log.split("\n").filter(line => new RegExp(`\\b(?:Node|station) ${pid} handed over and `).test(line));
}

function assertRetired(log: string, pid: number) {
  const exits = retired(log, pid);
  assert.equal(exits.length, 1, log);
  assert.match(exits[0]!, /handed over and exited with 0(?:\s|$)/, log);
  assert.doesNotMatch(log, /still stopping after 20 s|handed over and exited with 1\b/);
  const settle = log.split("\n").filter(line => line.includes("stop step step=sessions settle"));
  assert.equal(settle.length, 1, log);
  const ms = Number(/step=sessions settle ms=(\d+)(?:\s|$)/.exec(settle[0]!)?.[1]);
  assert.ok(Number.isSafeInteger(ms) && ms < 2_000, settle[0]);
  return ms;
}

test("steady: retirement requires the old PID, a clean exit and a complete settle measurement", () => {
  const ok = "station: stop step step=sessions settle ms=1999\nNode 42 handed over and exited with 0\n";
  assert.equal(assertRetired(ok, 42), 1999);
  for (const bad of [ok.replace("42", "24"), ok.replace("with 0", "with 1"), ok.replace("1999", "2000"),
    ok.replace("ms=1999", ""), ok.split("\n")[1]!, ok + "still stopping after 20 s\n"]) {
    assert.throws(() => assertRetired(bad, 42), assert.AssertionError);
  }
});

async function takeover(twins: Twins, s: Station) {
  const n = s.takenOver().length, mesh = s.meshPorts().length, doors = s.memberDoorServing();
  const old = s.takenOver()[n - 1]!;
  assert.ok(Number.isSafeInteger(old) && old > 0);
  const offset = s.logs().length;
  const handover = () => s.logs().slice(offset);
  Twins.layOut(s.app, "pion");
  assert.ok(Number.isSafeInteger(s.child.pid) && s.child.pid! > 0);
  assert.ok(s.child.kill("SIGUSR2"));
  await until("new host", () => s.takenOver()[n], s.tail, 60_000, s.exited);
  await until("new mesh", () => s.meshPorts()[mesh], s.tail, 30_000, s.exited);
  await until("new member door", () => s.memberDoorServing() > doors, s.tail, 30_000, s.exited);
  await until("old host retired", () => retired(handover(), old).some(line => handover().includes(line + "\n")),
    handover, 30_000, s.exited);
  const settleMs = assertRetired(handover(), old);
  console.log(JSON.stringify({ retired: old, exit: 0, settleMs }));
  await twins.connect(s);
}

for (const changed of [false, true]) {
  test("steady: shared Codex handover " + (changed ? "after profile changes runtime" : "with original profile"), { timeout: 210_000 }, async () => {
    const twins = new Twins();
    try {
      await twins.start([]);
      const s = await twins.station("pion", { later: true });
      const config = join(s.data, "config.json");
      const cfg = JSON.parse(readFileSync(config, "utf8"));
      const profile = { id: "shared", runtime: "codex", home: "homes/shared" };
      cfg.profiles.push(profile, { id: "next", runtime: "codex", home: "homes/next" });
      for (const id of ["shared", "next"]) mkdirSync(join(s.data, "homes", id), { recursive: true });
      writeFileSync(config, JSON.stringify(cfg));
      writeFileSync(join(s.bin, "codex"), "#!" + process.execPath + "\n" + readFileSync(new URL("./codex.cjs", import.meta.url), "utf8"), { mode: 0o755 });
      twins.stations.push(s);
      await twins.launch(s);
      const info = () => JSON.stringify(wire(s)) + "\n" + s.tail();
      const send = async (thread: string, name: string) => {
        const r = await s.ask("POST", "/threads/" + thread + "/messages", { text: "do: " + name });
        assert.ok(r.status >= 200 && r.status < 300, r.text);
      };
      const held = [];
      for (const name of ["held-a", "held-b"]) {
        const r = await s.ask("POST", "/sessions", { runtime: "codex", profile: profile.id });
        assert.equal(r.status, 200, r.text);
        const key = r.json.key, thread = r.json.thread.id ?? r.json.thread.thread.id;
        await send(thread, "first");
        await until("first turn settled", () => turns(s, key).at(-1)?.declared === "all_done", info, 30_000, s.exited);
        await send(thread, name);
        const start = await until("Codex holding " + name, () => wire(s).find(f => f.name === name && f.method === "turn/start"), info, 30_000, s.exited);
        const current = turns(s, key).at(-1)!;
        assert.equal(current.ended_at, null);
        held.push({ name, key, thread, id: current.id, start });
      }
      const [a, b] = held;
      assert.equal(a!.start.pid, b!.start.pid);
      assert.notEqual(a!.start.tid, b!.start.tid);
      if (changed) {
        // A real on-disk profile replacement while both old turns are still on the wire.
        // Changing a profile's runtime on disk retires it immediately and aborts active turns.
        profile.runtime = "claude";
        writeFileSync(config + ".next", JSON.stringify(cfg));
        renameSync(config + ".next", config);
        for (const h of held) {
          await until(
            "retired profile turn aborted",
            () => {
              const t = turns(s, h.key).find(row => row.id === h.id);
              return t && t.ended_at != null && t.outcome === "aborted";
            },
            info,
            30_000,
            s.exited,
          );
        }
        await takeover(twins, s);
        const after = held.map(h => turns(s, h.key).find(t => t.id === h.id));
        console.log(JSON.stringify({ changed, held, after }));
        assert.deepEqual(
          after.map(t => [t?.id, t?.ended_at != null, t?.outcome]),
          held.map(h => [h.id, true, "aborted"]),
          info(),
        );
        const pin = await s.ask("POST", "/sessions/" + a!.key + "/settings", { runtime: "codex", profile: "next" });
        assert.equal(pin.status, 200, pin.text);
        await send(a!.thread, "next-turn");
        const next = await until("new profile answers", () => wire(s).find(f => f.name === "next-turn" && f.method === "finish"), info, 30_000, s.exited);
        assert.notEqual(next.pid, a!.start.pid, "new work went to a draining server");
      } else {
        await takeover(twins, s);
        const after = held.map(h => turns(s, h.key).at(-1));
        console.log(JSON.stringify({ changed, held, after, handover: s.said.split("\n").filter(l => /not taken up|different runtime/.test(l)) }));
        assert.deepEqual(after.map(t => [t?.id, t?.ended_at]), held.map(h => [h.id, null]), info());
        await send(b!.thread, "steer-b");
        const steer = await until("steer reaches original turn", () => wire(s).find(f => f.method === "turn/steer" && f.name === "steer-b"), info, 10_000, s.exited);
        assert.deepEqual(steer, { ...b!.start, method: "turn/steer", name: "steer-b" });
        for (const h of held) {
          writeFileSync(join(s.out, "release-" + h.name), "");
          await until("original turn ended", () => turns(s, h.key).find(t => t.id === h.id)?.ended_at, info, 20_000, s.exited);
          const t = turns(s, h.key).at(-1)!;
          assert.deepEqual([t.id, t.outcome, t.declared], [h.id, "completed", "all_done"], info());
          assert.deepEqual(wire(s).filter(f => f.name === h.name), [h.start, { ...h.start, method: "finish" }]);
        }
      }
    } finally { await twins.stop(); }
  });
}
