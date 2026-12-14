import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pair } from "./pair.ts";

export const directories = 8978;
const accounts = 76;
const borrowed = 36;
const totalBytes = 6_000_000;

function profile(i: number) {
  const id = i ? "cc" + i : "cc";
  const copy = i >= accounts - borrowed;
  return {
    id, name: "Claude " + i, runtime: "claude", home: "homes/" + id,
    access: { kind: copy ? "subscription" : "anthropic-api" }, models: ["claude-opus-5-5"],
    ...(copy ? { share: { borrowed: true, id: "share-" + id, host: "fixture-lender", workspaces: ["w1"] } } : {}),
  };
}

export async function scaledPair(missing: 0 | 2, targetConfig: object = {}, sourceConfig: object = {}) {
  const profiles = Array.from({ length: accounts }, (_, i) => profile(i));
  const config = { language: "en", profiles, ...targetConfig, padding: "" };
  config.padding = "x".repeat(35_500 - Buffer.byteLength(JSON.stringify(config)));
  const peers = await pair(config, { profiles: [profiles[0]], ...sourceConfig });
  const root = join(peers.target.data, "remote", "incoming");
  const record = (n: number) => join(root, "task-" + n, "task.json");
  const meta = (n: number, session: string) => ({
    station: peers.source.id, session, workspace: "w1", key: "key-" + n, collected: true,
  });
  for (let i = 0; i < directories; i++) {
    mkdirSync(join(root, "task-" + i), { recursive: true });
    if (i < directories - missing) writeFileSync(record(i), JSON.stringify(meta(i, "other")));
  }

  // Synthetic project history and distinct public-facing markers. No login or token files.
  const projects = Object.fromEntries(Array.from({ length: 800 }, (_, i) => [
    "/fixture/project-" + i, {
      allowedTools: [], mcpServers: {}, mcpContextUris: [], hasTrustDialogAccepted: true,
      projectOnboardingSeenCount: 1, lastDuration: i, lastSessionId: "session-" + i,
    },
  ]));
  let bytes = 0;
  const expected = new Map<string, string>();
  for (const p of profiles) {
    if (!p.share) continue;
    const emailAddress = p.id + "@example.com";
    const file = { projects, padding: "", oauthAccount: { emailAddress } };
    const size = Math.floor(totalBytes / borrowed) + Number(expected.size < totalBytes % borrowed);
    file.padding = "x".repeat(size - Buffer.byteLength(JSON.stringify(file)));
    const home = join(peers.target.data, p.home);
    mkdirSync(home, { recursive: true });
    const body = JSON.stringify(file);
    writeFileSync(join(home, ".claude.json"), body);
    bytes += Buffer.byteLength(body);
    expected.set(p.id, emailAddress);
  }
  assert.equal(expected.size, borrowed);
  assert.equal(bytes, totalBytes);
  console.log(JSON.stringify({ directories, missingRecords: missing, accounts, borrowed, bytes }));
  const checkOverview = (body: string) => {
    const rows: { id: string; email: string; share?: { role?: string } }[] = JSON.parse(body).profiles;
    assert.deepEqual(rows.map(r => r.id).sort(), profiles.map(p => p.id).sort());
    const copies = rows.filter(r => r.share?.role === "user");
    assert.deepEqual(new Map(copies.map(r => [r.id, r.email])), expected);
  };
  const last = directories - 1;
  const repair = () => writeFileSync(record(last), JSON.stringify({ ...meta(last, "s1"), mirror: "repaired" }));
  return { ...peers, root, repair, ownerKey: meta(last, "s1").key, checkOverview };
}
