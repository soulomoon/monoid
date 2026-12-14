// Writes pion/client-core/packages/views/src/card_shown_parity_data_test.pion: what the TypeScript core shows of a
// station's raw cards (`client/core-ts/src/decisions.ts` `cardShown`) for one card of every kind a station posts: an
// options card (its options in the order shown, a station approval card's said again), a text card, a login card, a
// vault item's, a password manager item's, a sign-in's, a phone's, a rig's and a plugin's ask, each decided or not,
// and cards that name too little to be one. `card_shown_parity_test.pion` holds the Pion core's `project_card` to it
// byte for byte (and shown again, as it was), so an ask one core shows and the other leaves out fails here, not as a
// card no one can answer. Each card the TypeScript core shows is checked a `MessageCard` as it is written. A new
// kind of card goes in `CARDS` as it is added to either core. Run after either changes
// (`node pion/client-core/scripts/gen-card-shown-parity.mjs`, with `client/core-ts`'s `node_modules`; `--check` says
// whether the data is current).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const check = process.argv.includes("--check");
const core = (f) => path.join(root, "client/core-ts", f);
const { setCurrent } = await import(core("src/i18n.ts"));
const { cardShown } = await import(core("src/decisions.ts"));
const { conform } = await import(core("src/conform.ts"));

const lit = (s) => {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (c < 32 || c === 127) out += `\\u{${c.toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
};

const opts = [{ label: "Allow", detail: " for an hour ", recommended: true }, { label: " Deny " }, { label: "" }, { label: "Later", detail: " " }];
const vault = { request: "r1", name: "gh", reason: "deploy", mode: "proxy", hosts: ["api.github.com", 3], timeout: { kind: "idle", seconds: 600 } };
// (one card of each kind, as `station/src` posts it, decided and not)
const CARDS = [
  { type: "options", options: opts },
  { type: "options", assignee: "lin@example.com", assigneeText: "Lin", options: opts },
  { type: "options" },
  { type: "text", placeholder: " sk_test_… ", options: opts },
  { type: "text", placeholder: "  " },
  { type: "login", login: " l-1 ", station: " st-2 ", placeholder: "p" },
  { type: "text", login: "l-1", station: "st-2" },
  { type: "options", options: [{ label: "Apply", action: "close", recommended: true, id: "confirm" }, { label: "Keep", action: "close", id: "decline" }], mcpServer: { name: "x" } },
  { type: "options", options: opts, vault },
  { type: "options", options: opts, vault: { ...vault, request: " r2 ", command: " gh pr ", station: " Box ", mine: true, outcome: { status: "granted", scope: "chat", timeout: { kind: "fixed", seconds: 7200 } } } },
  { type: "options", options: opts, vault: { ...vault, save: { kind: "token", username: " u ", typed: true }, about: " ci token " } },
  { type: "options", options: opts, vault: { ...vault, describe: { name: "gh2", about: "new", wasAbout: "old" } } },
  { type: "options", options: opts, vault: { ...vault, remove: {} } },
  { type: "options", options: opts, vault: { ...vault, browse: { workspace: "w1" }, outcome: { browse: { workspaces: 2, items: 5 } } } },
  { type: "options", options: opts, vault: { ...vault, cross: { workspace: "w2", workspaceName: "Two", vaultName: "T" } } },
  { type: "options", options: opts, vault: { request: "r3" } },
  { type: "password", password: { request: " p1 ", name: "GitHub", reason: "deploy", mode: "env", hosts: ["a.example", 3], uri: " https://a.example ", kind: " login ", command: " make ", timeout: { kind: "idle", seconds: 3600 }, outcome: { status: "granted", scope: "chat", timeout: { kind: "fixed", seconds: 7200 }, matched: { provider: "bitwarden", name: "GH" } } } },
  { password: { request: "p2", query: "SSH", mode: "ssh", outcome: { provider: "1password", matchedName: "Bastion" } } },
  { type: "password", password: { mode: "env" } },
  { type: "options", options: opts, signin: { id: " s1 ", site: "https://github.com", screen: "tab-1", reason: "log in", origin: " https://github.com ", farview: false, outcome: { status: "filled", why: " ok ", said: "x", save: "y", kept: "z", keep: true } } },
  { type: "options", options: opts, signin: { id: "s2", site: "a.example" } },
  { type: "options", options: opts, assignee: "lin@example.com", adb: { request: "p_1", reason: "debug the crash", lasts: "chat" } },
  { type: "options", options: opts, adb: { request: " p_2 ", reason: "r", lasts: "chat", outcome: { status: "denied" } } },
  { type: "options", options: opts, adb: { request: "p_3", reason: "r", lasts: " ", outcome: { status: "granted", scope: "idle", link: "unpaired" } } },
  { type: "options", options: opts, adb: { request: "p_4", outcome: { status: "denied", why: "unattended" } } },
  { type: "options", options: opts, adb: { reason: "no id" } },
  { type: "options", options: opts, rig: { request: " q1 ", rig: " rig-1 ", name: "Lab", owner: "lin@example.com", reason: "build", timeout: { kind: "fixed", seconds: 3600 }, session: "k", chat: "c", title: "T", by: "b", device: " dev-1 ", deviceName: "Pixel", targetStation: " st-3 ", outcome: { status: "granted", why: " w ", delivered: true, until: 1700000000000, timeout: { kind: "idle", seconds: 600 } } } },
  { type: "options", options: opts, rig: { request: "q2", rig: "rig-2" } },
  { type: "options", options: opts, rig: { request: "q3" } },
  { type: "plugin", plugin: { request: "pa_1", ws: "ws-plugins", kind: "install", pluginId: "dev.example.ask", version: "1.2.0", name: "Ask demo", wasmSize: 524288, status: "pending" } },
  { type: "plugin", assignee: "lin@example.com", plugin: { request: " pa_2 ", ws: "ws", kind: "reapprove", pluginId: "dev.example.ask", version: "1.2.0", name: "n", wasmSize: 4194305, outcome: { status: "approved" } } },
  { type: "plugin", plugin: { pluginId: "p.q" } },
];

setCurrent("en");
const rows = CARDS.map((c) => {
  const shown = cardShown(structuredClone(c));
  // (what the TypeScript core shows is a `MessageCard` as its shapes say)
  const shaped = conform("MessageCard", shown);
  if (!("ok" in shaped)) throw new Error(`not a MessageCard: ${JSON.stringify(shown)}: ${JSON.stringify(shaped)}`);
  return `    (${lit(JSON.stringify(c))}, ${lit(JSON.stringify(shown))}),`;
});
const out = `// Generated by \`node pion/client-core/scripts/gen-card-shown-parity.mjs\` from \`client/core-ts/src/decisions.ts\`
// \`cardShown\`; never edit.

/// A station's raw card and what the TypeScript core shows of it, in English.
fn csp_cards() -> Array[(String, String)] {
  [
${rows.join("\n")}
  ]
}
`;
const file = path.join(root, "pion/client-core/packages/views/src/card_shown_parity_data_test.pion");
if (check) {
  const now = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (now !== out) {
    console.error(`${path.relative(root, file)} is stale: run node pion/client-core/scripts/gen-card-shown-parity.mjs`);
    process.exit(1);
  }
} else {
  fs.writeFileSync(file, out);
}
