// A chat started on a platform (Slack, Feishu, a group: its starter `slack:<connect>:<user>`) is its starter's by the
// email the platform said of them (sessions/starter.ts `starterOf`): their vault is looked in, not that of a name no
// one's vault is under, and where no email is known yet it says so instead of calling their vault off.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { starterOf } from "../src/sessions/starter.ts";
import { PlainStore } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";
import { vaultTools } from "../src/vault/tool.ts";
import { withoutUseReader } from "./vault-no-reader.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const SLACK = "slack:c1:U0SLACK1";

test("starterOf: a still.fail starter as it is, a platform starter by the email said of them, else as named", () => {
  const hub = (by: string | null, email: string | null) => ({ store: { starter: () => by }, memberEmailOf: () => email });
  assert.equal(starterOf(hub("lin@example.com", "other@example.com"), "s"), "lin@example.com");
  assert.equal(starterOf(hub(SLACK, "lin@example.com"), "s"), "lin@example.com");
  assert.equal(starterOf(hub(SLACK, null), "s"), SLACK);
  assert.equal(starterOf({ store: { starter: () => SLACK } }, "s"), SLACK);
  assert.equal(starterOf(hub(null, "lin@example.com"), "s"), null);
});

test("secret_list in a chat started in Slack lists its starter's secrets once their email is known", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-platform-starter-"));
  const db = new DatabaseSync(":memory:");
  try {
    const plain = new PlainStore(db);
    plain.put({
      ws: WS, id: "i_lin", owner: "lin@example.com", version: 0, kind: "token", name: "Admin key", fields: { value: "test-only" }, notes: "",
      listing: { name: "Admin key", kind: "token", modes: ["proxy"], hosts: ["app.example.com"] }, at: 1,
    });
    let known: string | null = null;
    const hub = {
      store: {
        getSession: (k: string) => (k === "s" ? { key: "s", ws: WS, archivedAt: null } : null),
        starter: () => SLACK,
        participants: () => new Map([["s", [SLACK]]]),
        subscribe: () => () => {},
      },
      memberEmailOf: () => known,
    };
    const secrets = new Secrets({ db: withoutUseReader(db), vaults: new VaultStore(db), plain, home: () => WS, hub: hub as never, data: dir, lock: () => null, now: () => 1_000_000 });
    const list = vaultTools(secrets, () => dir).find((t) => t.name === "secret_list")!;

    // No email said of them yet: nobody's secrets, and not "their vault is not turned on".
    assert.deepEqual(secrets.listings("s"), []);
    assert.equal(secrets.status("s"), "unknown");
    const before = JSON.stringify(await list.run("s", {}));
    assert.match(before, /still\.fail account is not known here/);
    assert.doesNotMatch(before, /not turned on/);
    // Nothing kept for, or asked of, a platform's name: no card that would wait for no one.
    await assert.rejects(secrets.save("s", { name: "Key", kind: "token", reason: "for a test", value: "test-only", cwd: "" }), /not known here yet/);
    await assert.rejects(secrets.browse("s", { reason: "for a test" }), /not known here yet/);

    // Slack said who they are: their secrets, named by their email too.
    known = "lin@example.com";
    assert.deepEqual(secrets.listings("s").map((l) => l.item), ["i_lin"]);
    assert.deepEqual(secrets.listings("s", "Lin@Example.com").map((l) => l.item), ["i_lin"]);
    assert.equal(secrets.status("s"), "plain");
    assert.match(JSON.stringify(await list.run("s", {})), /Admin key/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
