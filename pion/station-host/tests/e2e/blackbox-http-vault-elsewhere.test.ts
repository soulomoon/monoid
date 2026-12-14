// Black-box parity of station/test/vault-elsewhere.test.ts (vault-elsewhere-stations.ts' cedar and orchard): a vault's
// secret used on another station (secrets.ts `heard`). A grant asked for orchard runs its commands there, in the chat's
// directory on it, the value in its variable and hidden in what comes back, and nowhere else; a grant for cedar is not
// taken to orchard; its card says where it runs; a secret to keep read on orchard comes back to be kept, never shown,
// one whose command fails there says so with the value hidden. The member decides each card on the member door. The
// same Node test's other cases: blackbox-http-vault-elsewhere-back.test.ts, blackbox-http-vault-elsewhere-isolation.test.ts.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { given, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";
import { stations, TOKEN } from "./vault-elsewhere-stations.ts";

/// The two-station tests' stations in the order the tests run (orchard's environment for each), each pair with its own
/// directories, plane and kernel-given ports. A test's pair is begun no later than the test before it starts, so coming
/// up (about two thirds of such a test) overlaps the test before instead of following it; two pairs at most at once.
const pairs: Record<string, string>[] = [{}, {}, { TOKEN_ON_ORCHARD: TOKEN }];
const begun: ReturnType<typeof stations>[] = [];
const begin = (i: number) => {
  if (i >= pairs.length || begun[i] !== undefined) return;
  begun[i] = stations(pairs[i]);
  begun[i]!.catch(() => {});
};
const taken: boolean[] = [];
/// Test `i`'s stations, then its own to close; the next test's begun beside them.
const stationsOf = (i: number) => {
  begin(i);
  begin(i + 1);
  taken[i] = true;
  return begun[i]!;
};
// A pair begun for a test that never ran (a name pattern left it out, the file was cut short) is closed here: who
// begins it closes it. Registered before the harness's own after(), which runs later (after() runs in order) and kills
// what is left and removes the directories: a pair still coming up finishes while its plane and directories stand.
after(async () => {
  for (const [i, s] of begun.entries()) if (s !== undefined && !taken[i]) await s.then((t) => t.close(), () => {});
});
setupRetireHarness();

test("blackbox: a grant asked for another station runs its commands there, in the chat's directory, the value hidden; nowhere else", { skip, timeout: 120_000 }, async () => {
  const s = await stationsOf(0);
  try {
    await s.keepToken();
    const none = await s.mcp("secret_use", { item: "Router", reason: "x", station: "mini" });
    assert.equal(none.isError, true);
    assert.match(none.text, /no station mini/);

    const asked = await s.mcp("secret_use", { item: "Router", reason: "read the router's counters", command: "curl …", station: "orchard" });
    assert.equal(asked.isError, false, asked.text);
    const id = s.requestOf(asked.text);
    const waiting = (await s.pending()).find((r) => r.id === id);
    assert.deepEqual(waiting?.runOn, { id: s.two.b.id, name: "orchard" });
    const card = s.cardOf(id)!;
    assert.ok(card.text.includes("curl …"), card.text);
    assert.equal(JSON.parse(card.card).assignee, "bob@x.com");
    assert.equal((await s.call(s.bob, "POST", "/vault/plain/grants", { request: id, scope: "hour" })).status, 200);
    assert.match(await given("the agent told it is granted", () => s.told(new RegExp(`^Granted: [\\s\\S]*${id}`)), s.two.stations[0].err), new RegExp(`Run with secret_run \\{grant: "${id}"`));

    // Run there: in the chat's directory on orchard, the value in its variable, hidden in what comes back.
    const out = await s.mcp("secret_run", { grant: id, command: 'pwd; echo "token=$ROUTER_TOKEN"' });
    assert.equal(out.isError, false, out.text);
    assert.match(out.text, /^exit code 0/);
    const there = realpathSync(s.two.b.data);
    const room = /^(\/\S+)$/m.exec(out.text)?.[1] ?? assert.fail(out.text);
    assert.ok(room.startsWith(there + "/"), `ran in orchard's ${there}: ${out.text}`);
    assert.ok(!room.startsWith(realpathSync(s.two.a.data)), "never on cedar");
    assert.ok(out.text.includes("token=[已隐藏]") && !out.text.includes(TOKEN), out.text);
    // A directory under it (the tool's `cwd`, under the chat's directory here: the same under it there); never above it.
    mkdirSync(join(s.workspace, "logs"), { recursive: true });
    const sub = await s.mcp("secret_run", { grant: id, command: "pwd", cwd: "logs" });
    assert.equal(sub.isError, false, sub.text);
    assert.ok(sub.text.includes(`\n${join(room, "logs")}`), sub.text);
    const above = await s.mcp("secret_run", { grant: id, command: "pwd", cwd: "../x" });
    assert.equal(above.isError, true);
    assert.doesNotMatch(above.text, /exit code/);
    assert.match(above.text, /\bsession'?s? (directory|workspace)\b/, above.text);
    // Named the same station, or not at all; not this one.
    const same = await s.mcp("secret_run", { grant: id, command: "true", station: "ORCHARD" });
    assert.match(same.text, /^exit code 0/, same.text);
    const here = await s.mcp("secret_run", { grant: id, command: "true", station: "cedar" });
    assert.equal(here.isError, true);
    assert.match(here.text, /for commands on orchard/);

    // A grant for this station is not taken elsewhere.
    const mine = await s.granted({ reason: "here" });
    const elsewhere = await s.mcp("secret_run", { grant: mine, command: "true", station: "orchard" });
    assert.equal(elsewhere.isError, true);
    assert.match(elsewhere.text, /ask again with secret_use \{station: "orchard"\}/);
    const local = await s.mcp("secret_run", { grant: mine, command: "pwd" });
    assert.match(local.text, /^exit code 0/, local.text);
    assert.ok(local.text.includes(realpathSync(s.workspace)), `a local grant runs in the chat's own directory on cedar: ${local.text}`);
  } finally {
    await s.close();
  }
});

// secrets.ts says where a use asked for another station runs: on its card (`vault.station` and its words,
// station.vault.card.runOn: 运行在：<station>) and, once granted, to the agent ("Its commands run on <station>").
test("blackbox: the card of a use asked for another station says where its commands run", { skip, timeout: 120_000 }, async () => {
  const s = await stationsOf(1);
  try {
    await s.keepToken();
    const asked = await s.mcp("secret_use", { item: "Router", reason: "read the router's counters", command: "curl …", station: "orchard" });
    assert.equal(asked.isError, false, asked.text);
    const id = s.requestOf(asked.text);
    const card = s.cardOf(id)!;
    assert.equal(JSON.parse(card.card).vault.station, "orchard", card.card);
    assert.match(card.text, /运行在：orchard/);
    // And the agent told, once granted, where its commands run.
    assert.equal((await s.call(s.bob, "POST", "/vault/plain/grants", { request: id, scope: "hour" })).status, 200);
    assert.match(await given("the agent told it is granted", () => s.told(new RegExp(`^Granted: [\\s\\S]*${id}`)), s.two.stations[0].err), /Its commands run on orchard/);
  } finally {
    await s.close();
  }
});

test("blackbox: a secret to keep read on another station: its command runs there; the value comes back to be kept, never shown", { skip, timeout: 120_000 }, async () => {
  const s = await stationsOf(2);
  try {
    const asked = await s.mcp("secret_save", { name: "1Password item", about: "an item", kind: "token", reason: "keep it", command: 'printf "%s" "$TOKEN_ON_ORCHARD"', station: "orchard" });
    assert.equal(asked.isError, false, asked.text);
    const id = s.requestOf(asked.text);
    const r = await given("the request waiting", async () => (await s.pending()).find((x) => x.id === id), s.two.stations[0].err);
    assert.deepEqual(r.runOn, { id: s.two.b.id, name: "orchard" });
    assert.equal(JSON.parse(s.cardOf(id)!.card).vault.station, "orchard");
    assert.ok(!JSON.stringify(r).includes(TOKEN));
    assert.ok(!JSON.stringify(s.cardOf(id)).includes(TOKEN));
    const kept = await s.call(s.bob, "POST", "/vault/plain/saves", { request: id });
    assert.equal(kept.status, 200, kept.body);
    const items = (await s.call(s.bob, "GET", "/vault/plain")).json.items as any[];
    const item = items.find((i) => i.name === "1Password item");
    const whole = await s.call(s.bob, "GET", `/vault/plain/item?id=${item.id}`);
    assert.equal(whole.json.item.fields.value, TOKEN);
    // One whose command fails there says so, the value hidden.
    const bad = await s.mcp("secret_save", { name: "Bad", about: "bad", kind: "token", reason: "x", command: `printf '${TOKEN}'; echo "oops ${TOKEN}" >&2; exit 2`, station: "orchard" });
    assert.equal(bad.isError, true, bad.text);
    assert.match(bad.text, /exit code 2/);
    assert.ok(bad.text.includes("oops [已隐藏]") && !bad.text.includes(TOKEN), bad.text);
    const value = await s.mcp("secret_save", { name: "V", about: "v", kind: "token", reason: "x", value: "v", station: "orchard" });
    assert.equal(value.isError, true);
    assert.match(value.text, /give command/);
  } finally {
    await s.close();
  }
});
