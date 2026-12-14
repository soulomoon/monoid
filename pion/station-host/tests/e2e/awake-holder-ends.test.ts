// The machine is held awake while agents work for as long as the station's process lives, never longer
// (station/src/platform/unix.ts `holdAwake`): a station stopped lets it go as it stops, and one that ends without its
// stop (SIGKILL here; a crash, the actor watch or the launcher's kill alike) lets it go too, although an agent it started
// is still running. A fake systemd-inhibit stands in for logind's: it runs the command it is given, as the real one
// does, so it holds for as long as that command does.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { binOf, closers, cloudJson, fresh, given, http, launch, plane, setupRetireHarness, skip as harnessSkip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const skip = harnessSkip || (process.platform !== "linux" ? "systemd-inhibit is Linux's (macOS: caffeinate -w)" : false);

/// A PATH whose Claude Code begins a turn and goes on with it (a process the station started, there until killed), and
/// whose systemd-inhibit says its pid and arguments in `out`, then runs its command.
function pathOf(out: string): string {
  const dir = binOf("awake");
  writeFileSync(join(dir, "claude"), `#!/bin/sh
sid=""
while [ $# -gt 0 ]; do case "$1" in --session-id|--resume) sid="$2"; shift ;; esac; shift; done
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  printf '%s' "$$" > "${out}/agent"
  exec /bin/sleep 600
done
`);
  writeFileSync(join(dir, "systemd-inhibit"), `#!/bin/sh
printf '%s %s\\n' "$$" "$*" > "${out}/inhibit.tmp" && /bin/mv "${out}/inhibit.tmp" "${out}/inhibit"
while [ $# -gt 0 ]; do case "$1" in --*) shift ;; *) break ;; esac; done
exec "$@"
`);
  for (const f of ["claude", "systemd-inhibit"]) chmodSync(join(dir, f), 0o755);
  return dir;
}

/// Whether `pid` runs (a zombie is not running: it ended, its parent has not yet said so).
function running(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return false;
  }
}

async function holding(how: "stop" | "kill") {
  const out = fresh("out");
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const p = await plane(() => ({ workspace: "w1", workspace_name: "团队", name: "a", peers }));
  cloudJson(a.data, { origin: p.origin, id: a.id, name: "a", peers });
  const station = await launch(a.data, a.app, { PATH: pathOf(out), STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const made = await http(station.door, "/admin-api/sessions", { body: { runtime: "claude", profile: "cc" } });
  assert.equal(made.status, 200, made.text);
  const thread: number = made.json.thread?.id ?? made.json.thread?.thread?.id;
  const sent = await http(station.door, `/admin-api/threads/${thread}/messages`, { body: { text: "work on" } });
  assert.ok(sent.status < 300, sent.text);
  const agent = Number(await given("the agent's turn under way", () => existsSync(join(out, "agent")) && readFileSync(join(out, "agent"), "utf8"), () => `${made.text} ${sent.text} ${station.said()}`));
  const said = await given("the machine held awake", () => existsSync(join(out, "inhibit")) && readFileSync(join(out, "inhibit"), "utf8").trim(), station.err);
  const inhibitor = Number(said.split(" ")[0]);
  // (one a station left is ended with this file's other leftovers, never left on the machine)
  closers.push(() => { try { process.kill(inhibitor, "SIGKILL"); } catch {} });
  assert.ok(running(inhibitor) && running(agent));
  if (how === "stop") {
    await station.stop();
    // (let go as it stopped, before its process ended: nothing left to end after it)
    assert.equal(running(inhibitor), false, "the inhibitor outlived the station's stop");
  } else {
    await station.kill();
    await given("the inhibitor ended with the station", () => !running(inhibitor), () => `inhibitor ${inhibitor} still running; ${station.err()}`);
  }
  // (the agent the station started runs on: the hold ended with the station, not with what it started)
  assert.ok(running(agent), "the agent was ended with the station");
  // (as the Node station holds it: sleep too, not idle alone, for as long as a pipe of the station's is open)
  assert.equal(said.slice(said.indexOf(" ") + 1), "--what=idle:sleep --who=still.fail --why=still.fail agents are working --mode=block cat");
}

test("a station stopped lets the machine sleep again as it stops", { skip, timeout: 60_000 }, () => holding("stop"));

test("a station killed lets the machine sleep again, though an agent it started runs on", { skip, timeout: 60_000 }, () => holding("kill"));
