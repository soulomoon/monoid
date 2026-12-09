// Profiles found by the station's search (stillfail-pion `--builder search`): a service account by its service, each with
// what it has left as last read, for the workspaces it serves alone.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Search } from "../src/search/search.ts";
import { searchTools, type SearchDeps } from "../src/search/tool.ts";
import { Store } from "../src/store/store.ts";
import { profileDocs, profilesOf } from "./reference/search-sources.ts";

const AT = Date.UTC(2026, 11, 8, 12, 0);
const PROFILES = [
  { id: "gpu-1", name: "GPU pool", home: "homes/gpu-1", access: { kind: "service", service: "colab" }, withheld: ["W2"], env: { SECRET: "env-secret" } },
  { id: "max", home: "homes/max", runtime: "claude", access: { kind: "subscription", service: "colab" } },
  { id: "lent", home: "homes/lent", runtime: "codex", model: "gpt", access: { kind: "subscription" }, share: { borrowed: true, workspaces: ["W1"] } },
  { id: "key", home: "homes/key", runtime: "claude", access: { kind: "key", provider: "openrouter", key: "sk-secret" } },
];

test("a Colab profile is found by its service, and profiles say the allowance last read where they serve", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "search-profiles-"));
  const config = { profiles: PROFILES };
  writeFileSync(join(data, "config.json"), JSON.stringify(config));
  const store = Store.open(join(data, "stillfail.db"));
  store.setProfileCheck("gpu-1", { state: "ok", detail: "signed in, lin@example.com", models: null, checkedAt: AT });
  store.setProfileQuota("gpu-1", { state: "ok", windows: [], credits: { hasCredits: true, unlimited: false, balance: "87.50 CU" }, detail: "detail-secret", checkedAt: AT });
  store.setProfileQuota("max", {
    state: "ok", plan: "max", detail: "detail-secret", checkedAt: AT, token: "token-secret",
    windows: [{ label: "5 小时", kind: "rolling", minutes: 300, usedPercent: 28, resetsAt: AT + 3_600_000 }, { label: "每周", usedPercent: 100, resetsAt: null }],
    scoped: [{ label: "每周", kind: "weekly", scope: "Fable", usedPercent: 60, resetsAt: null, minutes: 10080 }],
  });
  store.setProfileQuota("lent", { state: "blocked", windows: [], detail: "https://example.com/verify?secret", checkedAt: AT });
  store.setProfileQuota("key", { state: "unsupported", windows: [], detail: null, checkedAt: AT });
  const search = new Search({ data });
  t.after(async () => {
    await search.stop();
    store.close();
    rmSync(data, { recursive: true, force: true });
  });
  const found = async (query: string, workspace = "W1") => {
    const { groups } = await search.query(query, { workspace, home: workspace === "W1", scopes: ["write"] }, { kinds: ["profile"], limit: 10 });
    assert.doesNotMatch(JSON.stringify(groups), /secret|lin@example/);
    return Object.fromEntries((groups[0]?.hits ?? []).map((h) => [h.profile, h.quota]));
  };
  const colab = { state: "ok", balance: "87.50 CU", checkedAt: AT };
  for (const query of ["colab", "Google Colab", "COLAB gpu-1"]) assert.deepEqual(await found(query), { "gpu-1": colab }, query);
  // Every workspace finds it as before; one it is withheld from is not told what it has left.
  assert.deepEqual(await found("colab", "W2"), { "gpu-1": undefined });
  assert.deepEqual(await found("subscription"), {
    max: {
      state: "ok", plan: "max", checkedAt: AT,
      windows: [{ kind: "rolling", minutes: 300, leftPercent: 72, resetsAt: AT + 3_600_000 }, { label: "每周", leftPercent: 0 }, { kind: "weekly", scope: "Fable", minutes: 10080, leftPercent: 40 }],
    },
    lent: { state: "blocked", checkedAt: AT },
  });
  assert.deepEqual((await found("subscription", "W2")).lent, undefined);
  assert.deepEqual(await found("openrouter"), { key: undefined });
  // What it has left is said, never searched.
  for (const query of ["87.50", "blocked", "Fable"]) assert.deepEqual(await found(query), {}, query);
  // The reference's words are the reader's.
  assert.deepEqual(profileDocs(profilesOf(config, data)).map((d) => d.body), ["gpu-1\nservice\ncolab\nGoogle Colab", "max\nclaude\nsubscription", "lent\ncodex\ngpt\nsubscription", "key\nclaude\nkey\nopenrouter"]);

  // As the agents' tool says it.
  const deps = { search, workspaceOf: () => ({ workspace: "W1", home: true }), link: () => undefined, stations: async () => [] } as unknown as SearchDeps;
  const tool = searchTools(deps).find((x) => x.name === "search")!;
  const said = async (query: string) => await tool.run("s1", { query, kinds: ["profile"] });
  assert.match(await said("colab"), /GPU pool: gpu-1 service colab Google Colab — quota read 2026-12-08 12:00 UTC: balance 87\.50 CU/);
  assert.match(await said("max"), /quota read 2026-12-08 12:00 UTC: 5 h 72% left \(resets 2026-12-08 13:00 UTC\); 每周 0% left; Fable weekly 40% left/);
  assert.match(await said("lent"), /quota read 2026-12-08 12:00 UTC: blocked/);
  assert.doesNotMatch(await said("openrouter"), /quota/);
});
