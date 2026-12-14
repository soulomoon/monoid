// A station's accounts to sign in again (`station_part.alerts`, schema.ts overviewAlertsOf): only the accounts the
// accounts page asks to sign in on that station, never another station's copy (a pool's too), one turned off, a
// machine's or a key alone. Its time is when the station checked it (`check.checkedAt`), none where it never said. A
// database an earlier core kept alerts of every copy in has them made again as it opens. 待处理 (inbox-marks.ts) lists
// none of them: an account leads to the accounts page, and 待处理 never leads away.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ensureOverviewParts, migrate } from "../src/db/schema.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { collectSystemInboxItems } from "../src/views/inbox-marks.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const CHECKED = 1_700_000_000_000;

const login = (id: string, more: J = {}): J => ({
  id,
  name: `${id}@example.com`,
  runtime: "agy",
  access: { kind: "subscription" },
  check: { state: "login", detail: "", models: null, checkedAt: CHECKED },
  ...more,
});

const PROFILES: J[] = [
  login("local"),
  login("hosted", { share: { role: "host" } }),
  login("service", { access: { kind: "service" } }),
  login("keyLogin", { access: { kind: "key", login: true } }),
  login("bare", { access: undefined }),
  login("borrowed", { share: { role: "user", host: "w1/other" } }),
  login("pooled", { share: { role: "user", origin: "pool" } }),
  login("off", { enabled: false }),
  login("machine", { machine: true }),
  login("key", { access: { kind: "key" } }),
  login("unstamped", { check: { state: "login", detail: "", models: null } }),
  login("older", { check: { state: "login", detail: "", models: null, at: 1_600_000_000_000 } }),
  login("reauth", { check: { state: "ok", detail: "", models: null, checkedAt: CHECKED, reauthAt: CHECKED + 60_000 } }),
  login("reauthBorrowed", { share: { role: "user" }, check: { state: "ok", detail: "", models: null, checkedAt: CHECKED, reauthAt: CHECKED + 60_000 } }),
].map((p) => JSON.parse(JSON.stringify(p)));

const SHOWN = ["local", "hosted", "service", "keyLogin", "bare", "unstamped", "older", "reauth"];

function opened(): { raw: DatabaseSync; sql: NodeSql } {
  const raw = new DatabaseSync(":memory:");
  const sql = new NodeSql(raw, true);
  assert.ok(migrate(sql));
  ensureOverviewParts(sql);
  return { raw, sql };
}

const alertsOf = (sql: NodeSql, address: string): J => {
  const rows = sql.all("SELECT alerts FROM station_part WHERE address = ?", [address]);
  return rows.length === 0 ? null : JSON.parse(String(rows[0][0]));
};

const put = (sql: NodeSql, address: string, profiles: J[]) =>
  sql.run("INSERT INTO station (address, kind, json) VALUES (?, 'overview', ?) ON CONFLICT (address, kind) DO UPDATE SET json = excluded.json", [address, JSON.stringify({ profiles, connects: [] })]);

test("only the accounts that sign in on their station come to its alerts, each with when it was checked", () => {
  const { sql } = opened();
  put(sql, "w1/st1", PROFILES);
  const alerts = alertsOf(sql, "w1/st1");
  assert.deepEqual(alerts.profiles.map((p: J) => p.id), SHOWN);
  const at = Object.fromEntries(alerts.profiles.map((p: J) => [p.id, p.at ?? null]));
  assert.equal(at.local, CHECKED, "check.checkedAt is read");
  assert.equal(at.unstamped, null, "no time where the station said none");
  assert.equal(at.older, 1_600_000_000_000, "a check.at an older station wrote is still read");
});

test("待处理 lists no account, connect or station down: each leads to a page of its own, kept on it", () => {
  const { sql } = opened();
  put(sql, "w1/st1", PROFILES);
  assert.ok(alertsOf(sql, "w1/st1").profiles.length > 0, "the station's alerts are still kept");
  const items = collectSystemInboxItems({
    workspace: "w1",
    now: CHECKED,
    isPrimaryWorkspace: true,
    joinedWorkspaces: new Set(["w1"]),
    ...({ stations: [{ id: "st1", address: "w1/st1", name: "Willow", online: false, troubleReason: "Offline" }], alertsOf: (a: string) => alertsOf(sql, a) } as object),
  });
  assert.deepEqual(items, []);
});

test("a database whose alerts an earlier core made of every copy has them made again as it opens", () => {
  const { raw, sql } = opened();
  // (the triggers as a core before this one made them: no account left out, `check.at` alone read)
  const before = (statement: string) =>
    statement
      .replace(/\s*AND coalesce\(p\.value ->> '\$\.share\.role', ''\) <> 'user'[\s\S]*?OR json_type\(p\.value, '\$\.access\.login'\) = 'true'\)/, "")
      .replace("CASE WHEN json_type(p.value, '$.check.checkedAt') IN ('integer', 'real') THEN p.value -> '$.check.checkedAt' ELSE p.value -> '$.check.at' END", "p.value -> '$.check.at'");
  for (const name of ["station_part_put", "station_part_set"]) {
    const [[statement]] = sql.all("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?", [name]) as [[string]];
    const old = before(String(statement));
    assert.notEqual(old, statement, `${name} is made otherwise before`);
    raw.exec(`DROP TRIGGER ${name}`);
    raw.exec(old);
  }
  put(sql, "w1/st1", PROFILES);
  assert.equal(alertsOf(sql, "w1/st1").profiles.length, PROFILES.length, "an earlier core keeps every copy");
  ensureOverviewParts(sql);
  assert.deepEqual(alertsOf(sql, "w1/st1").profiles.map((p: J) => p.id), SHOWN);
  assert.equal(alertsOf(sql, "w1/st1").profiles[0].at, CHECKED);
});
