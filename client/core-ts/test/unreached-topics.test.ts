// What this core answers a page of a workspace no signed-in account reaches, every account having answered: each
// topic that names a workspace or a station, as `pion/client-core/test/fixtures/unreached-topics.json` says, which
// the Pion core's routing and its test (`core_runtime` `unreached_topics_test.pion`) are held to. A topic added to
// `TOPICS` with a workspace, scope or station is added there.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { t } from "../src/i18n.ts";
import { TOPICS } from "../src/protocol.ts";
import { call, subscribe } from "./helpers.ts";
import { base, started } from "./station-fixture.ts";

type Row = { ask: Record<string, unknown>; ts: string; pion?: string };
const fixture = JSON.parse(readFileSync(new URL("../../../pion/client-core/test/fixtures/unreached-topics.json", import.meta.url), "utf8")) as { topics: Record<string, Row> };

const scoped = Object.entries(TOPICS as Record<string, Record<string, unknown>>)
  .filter(([, spec]) => "workspace" in spec || "scope" in spec || "station" in spec)
  .map(([name]) => name)
  // (the workspace's own page first, as the app asks it: a view of it reads its error only once something asks it)
  .sort((a, b) => (a === "workspace" ? -1 : b === "workspace" ? 1 : a < b ? -1 : 1));

test("every topic of a workspace or a station is in the fixture, and nothing else", () => {
  assert.deepEqual(Object.keys(fixture.topics).sort(), [...scoped].sort());
});

test("each page of a workspace no account reaches is told what the fixture says", async () => {
  const s = await started(base());
  const ui = s.core.connect();
  try {
    call(s.core, ui, 1, "client.focus", { visible: true, focused: true });
    await s.host.time.pass(500, 10);
    const names = new Map<number, string>();
    let id = 100;
    for (const name of scoped) {
      id++;
      names.set(id, name);
      subscribe(s.core, ui, id, fixture.topics[name]!.ask as never);
    }
    await s.host.time.pass(3000, 30);
    const told = new Map<string, string>();
    for (const [, m] of s.host.takeEmitted()) {
      const msg = m as Record<string, unknown>;
      const name = names.get(msg.id as number);
      if (name === undefined || told.has(name)) continue;
      if ("value" in msg) told.set(name, "value");
      // (`not_listed`: refused as a station not on the workspace's list refuses it, not as the workspace is)
      else if ("error" in msg) {
        const error = msg.error as { code: string; message: string };
        told.set(name, error.code === "not_found" && error.message === t("core-views.station.not_listed") ? "not_listed" : error.code);
      }
    }
    const wrong = scoped.filter((name) => (told.get(name) ?? "waits") !== fixture.topics[name]!.ts).map((name) => `${name}: ${told.get(name) ?? "waits"}, not ${fixture.topics[name]!.ts}`);
    assert.deepEqual(wrong, []);
  } finally {
    s.core.close();
  }
});
