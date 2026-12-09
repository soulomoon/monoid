// The real Pion client core against this host over the real mesh (core-station-harness.ts): what a person sees of a
// station of this very build, made by the core of the station's own bytes. Each read a mock of either side passed:
// a station of this build said 版本不兼容 (its `host` reading not the `Host` the cores read), and a new chat refused on
// a station whose one account failed its check.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";
import { ask, buildCore, coreAndStation, coreSkip, WS } from "./core-station-harness.ts";

setupRetireHarness();
const off = skip || coreSkip;
let coreBin = "";
before(() => {
  if (!off) coreBin = buildCore();
});

test("the core shows a station of this build online and readable, its machine's meters with it", { skip: off, timeout: 120_000 }, async () => {
  const w = await coreAndStation(coreBin);
  w.core.send({ id: 11, subscribe: { topic: "stations", scope: WS } });
  await w.core.until(11, (v) => Array.isArray(v) && v[0]?.online === true && typeof v[0]?.summary === "string" && v[0].summary.includes("GB"), "the station up, its machine said");
  const row = w.core.view(11)[0];
  assert.deepEqual(row.problems ?? [], [], `nothing wrong with a station of this build: ${JSON.stringify(row)}`);
});

// Claude Code refusing the account's key, as it says it (`Invalid API key · Please run /login`): the turn ends failed.
const REFUSING = `#!/bin/sh
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"s-refused","model":"default","tools":[],"mcp_servers":[]}'
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":true,"duration_ms":1,"num_turns":1,"session_id":"s-refused","result":"Invalid API key · Please run /login"}'
done
`;

test("the core makes a new chat on a station whose one account failed its check, and shows why its turn cannot run", { skip: off, timeout: 120_000 }, async () => {
  const w = await coreAndStation(coreBin, REFUSING);
  const db = new DatabaseSync(join(w.data, "stillfail.db"), { timeout: 5000 });
  db.prepare("INSERT OR REPLACE INTO profile_status (profile, check_json, checked_at) VALUES ('p', ?, ?)").run(JSON.stringify({ state: "failed", detail: "Anthropic refused this key (401)", models: null, checkedAt: Date.now() }), Date.now());
  db.close();
  w.core.send({ id: 11, subscribe: { topic: "chats", scope: WS } });
  await w.core.until(11, (v) => v?.glyph?.online === 1, "the station linked");
  const picked = await w.core.call(20, "newChat.create", { station: w.st, scope: WS, key: "" });
  assert.ok(picked.ok?.key, JSON.stringify(picked));
  const sent = await w.core.call(21, "chat.send", { station: w.st, session: picked.ok.key, text: "the first words" });
  assert.ok(!sent.error, JSON.stringify(sent));
  await w.core.until(11, (v) => JSON.stringify(v ?? "").includes("the first words") && JSON.stringify(v).includes("chat:c-"), "the new chat listed with its first words, made on the station");
  const listed = await ask(w.door, "GET", "/chats");
  assert.ok(listed.text.includes("the first words"), `the station has the chat: ${listed.text.slice(0, 500)}`);
  const row = JSON.stringify(w.core.view(11)).match(/"session":"(chat:c-[0-9a-f]+)"/);
  assert.ok(row, JSON.stringify(w.core.view(11)));
  w.core.send({ id: 12, subscribe: { topic: "chat", station: w.st, session: row![1] } });
  // (on its agent, where the person reads the chat: its turn failed, its account the reason)
  await w.core.until(12, (v) => v?.agents?.[0]?.status === "failed" && (v.agents[0].attention ?? []).some((a: any) => a.kind === "account" && /key/i.test(a.text)), "the chat says why its turn did not run");
});
