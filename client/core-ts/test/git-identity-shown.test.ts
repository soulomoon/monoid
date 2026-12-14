// The workspace page's 我的 Git 提交署名 as the `workspaceWays` topic carries it (src/views/git-identity.ts `shown`), through
// the whole core and its shapes (`WorkspaceWaysView.gitIdentity`): what is saved shows at once and stays once its station
// took it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, call, subscribe, v } from "./helpers.ts";
import { base, started, stationReplies } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

test("a saved git identity reaches the workspace page's workspaceWays and stays once the station took it", async () => {
  let held: J = null;
  const s = await started(base(), 0, undefined, (h) => {
    h.cloud.role = "owner";
    h.cloud.me = { relay_urls: ["https://relay.test"] };
  });
  stationReplies(s.host, (req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path !== "/admin/api/git-identities") return undefined;
    if (req.method === "GET") return { me: held };
    if (req.method === "PUT") {
      const body = JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array()));
      held = { gitName: body.gitName, gitEmail: body.gitEmail, updatedAt: 1796924393029 };
      return { member: held };
    }
    return undefined;
  });
  const ui = s.core.connect();
  const values = new Map<number, unknown>();
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await s.host.settle();
      await s.host.time.pass(100);
    }
    await s.host.settle();
    apply(s.host, values);
  };
  subscribe(s.core, ui, 10, { topic: "workspaceWays", workspace: "ws" });
  await settle();
  const before = (v(values, 10) as J).gitIdentity;
  assert.equal(before.gitName, "");
  assert.equal(before.gitEmail, "");

  call(s.core, ui, 20, "gitIdentity.setMine", { workspace: "ws", gitName: "Jimmfly", gitEmail: "jinfei@cue.surf" });
  await settle();
  assert.deepEqual(held, { gitName: "Jimmfly", gitEmail: "jinfei@cue.surf", updatedAt: 1796924393029 }, "the station took it");
  const shown = (v(values, 10) as J).gitIdentity;
  assert.equal(shown.gitName, "Jimmfly");
  assert.equal(shown.gitEmail, "jinfei@cue.surf");
  assert.deepEqual(shown.outdated, []);
  assert.equal(shown.error, "");
  s.core.close();
});
