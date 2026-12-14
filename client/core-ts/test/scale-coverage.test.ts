// What of the core the scale gate (topic-work.test.ts's statements and steps, scripts/scale-gate.ts) measures, counted
// of the core's own lists, never a list written here: every topic (protocol.ts `TOPICS`) is asked by a way of `ASKED`
// or is in `UNMEASURED_TOPICS` with why; every kind of what an operation does to the device's database after it (its
// `Effect`, ops.ts `request` of each `PARAMS` key, given made-up params of the types its line says) is in
// `UNMEASURED_EFFECTS` with why until a journey measures it. Both only fall: a topic or kind measured must come out, a
// new one must be measured or said why not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PARAMS, request } from "../src/ops.ts";
import { TOPICS } from "../src/protocol.ts";
import { ASKED } from "./real-size-asked.ts";

/// The topics no way of `ASKED` asks, and why: the device's own (no account database read), what the sync keeps of a
/// station for the topics the app asks (read by them, measured through them), and those of pages the rig has none of.
const UNMEASURED_TOPICS: Record<string, string> = {
  accounts: "the device's own", workspaces: "the device's own", prefs: "the device's own", doing: "the device's own",
  downloads: "the device's own", driveTransfers: "the device's own", lockPrompts: "the device's own", notify: "the device's own",
  status: "the device's own", composer: "the device's own", chatFeedback: "the device's own", draft: "the device's own",
  fonts: "the device's own",
  link: "a station's link, read by the topics the app asks", overview: "a station's overview, read by the topics the app asks",
  sessions: "a station's sessions, read by the chat list's topics", session: "a session, read by the chat's topics",
  thread: "a thread, read by the chat's topics", threads: "a station's threads, read by the chat list's topics",
  chatRows: "a station's chat rows, read by the chat list's topics", archivedRows: "a station's archived rows, read by the archive's topics",
  letters: "a chat's letters, read by the chat's topics", jobs: "a station's jobs, read by the jobs' topics",
  host: "a station's host reading, read by the station's topics", memory: "a station's memory, read by the station's topics",
  net: "a station's net reading, read by its connection's card", machineLogins: "a station's logins, read by its part's topics",
  hub: "the Hub's link, the device's own", hubNet: "the Hub's link, the device's own", connection: "the device's own link",
  adbCard: "a phone lent: the real-size rig has none", adbShare: "a phone lent: the real-size rig has none",
  agentEnvForm: "a form's own state", decisionForm: "a form's own state", policyForm: "a form's own state", lockDraft: "a form's own state",
  connectFlow: "a flow's own state", profileFlow: "a flow's own state", machineLoginScreen: "a flow's own state",
  chatGpus: "active Google Colab GPUs of a chat: the rig runs none", chatWatch: "a watch of running agents: the rig runs none", lockLive: "the lock as it is said live: no database read",
  drivePlace: "a drive's place: read as the drive's topics are", filesTabs: "the files' tabs: the device's own", imageNear: "a picture's neighbours, by token",
  loginSessions: "a login's sessions: the rig has none", machineLogin: "one login: the rig has none", passwords: "a password manager's: the rig has none",
  plugin: "a plugin's: the rig has none", plugins: "the plugins: the rig has none", sttSession: "a speech-to-text session begun here: held in memory, read of no database", preset: "one preset: read as the presets' topic is",
  previewLoad: "a preview loading: no database read", profileDetail: "an account's page: pion-scale-gate holds it (pc_*)",
  profilePlaces: "an account's places: pion-scale-gate holds it (pc_*)", profilePace: "an account's pace: read by the usage topics",
  releases: "the releases: the changelog's topics read them", rigs: "the rigs: the rig has none", screenCard: "a screen's card: by its screen",
  shareIn: "a share coming in: the rig has none", slackApp: "a Slack app's form", slackTokens: "a Slack app's tokens", stationDiag: "a station's diagnosis: asked of the station",
  stationRates: "a station's rates: kept in memory", stationResources: "a station's resources: kept in memory", stationSearch: "a station's search: asked of the station",
  stationUsage: "a station's usage: read by the usage topics", stationWorkload: "a station's workload: read by the usage topics", terminalCard: "a terminal's card: by its terminal",
  way: "a way to a station: the device's own",
};

/// The kinds of what an operation does after it that no journey measures yet, and why.
const NO_JOURNEY = "no journey runs an operation of this kind and measures what the core reads and writes after it yet";
const UNMEASURED_EFFECTS: Record<string, string> = {
  none: "nothing is done to the device's database after it",
  connect: NO_JOURNEY,
  drive: NO_JOURNEY,
  identity: NO_JOURNEY,
  job: NO_JOURNEY,
  login: NO_JOURNEY,
  machineLogins: NO_JOURNEY,
  memory: NO_JOURNEY,
  move: NO_JOURNEY,
  overview: NO_JOURNEY,
  presets: NO_JOURNEY,
  process: NO_JOURNEY,
  screenGone: NO_JOURNEY,
  session: NO_JOURNEY,
  slack: NO_JOURNEY,
  thread: NO_JOURNEY,
};

/// Made-up params for `line` (`field:type`, `field?:type`): each named field of its type.
function paramsOf(line: string): Record<string, unknown> {
  const out: Record<string, unknown> = { station: "ws/maple" };
  for (const part of line.split(/\s+/).filter((p) => p !== "")) {
    const [name, type] = part.replace("?", "").split(":");
    out[name!] = type === "number" ? 1 : type === "boolean" ? true : type === "strings" ? ["a"] : type === "json" ? {} : "a";
  }
  return out;
}

test("every topic is asked by a way the scale gate measures, or said why not", () => {
  const asked = new Set(Object.values(ASKED).map((a) => a.topic));
  const topics = Object.keys(TOPICS);
  assert.deepEqual(topics.filter((t) => !asked.has(t) && UNMEASURED_TOPICS[t] === undefined), [], "topics neither asked nor in UNMEASURED_TOPICS");
  assert.deepEqual(Object.keys(UNMEASURED_TOPICS).filter((t) => asked.has(t) || !topics.includes(t)), [], "UNMEASURED_TOPICS names a topic asked, or none");
});

test("every kind of what an operation does after it is measured, or said why not", () => {
  const kinds = new Map<string, string[]>();
  const refused: string[] = [];
  for (const [name, line] of Object.entries(PARAMS)) {
    let r = null;
    try {
      r = request(name, paramsOf(line));
    } catch {
      refused.push(name);
      continue;
    }
    if (r === null || "cloud" in r.target) continue;
    const ops = kinds.get(r.effect.kind) ?? [];
    ops.push(name);
    kinds.set(r.effect.kind, ops);
  }
  assert.ok(kinds.size > 5, `the made-up params reached ${kinds.size} kinds (${refused.length} refused: ${refused.slice(0, 8).join(", ")})`);
  assert.deepEqual([...kinds.keys()].filter((k) => UNMEASURED_EFFECTS[k] === undefined).sort(), [], "kinds neither measured nor in UNMEASURED_EFFECTS");
  assert.deepEqual(Object.keys(UNMEASURED_EFFECTS).filter((k) => !kinds.has(k)), [], "UNMEASURED_EFFECTS names a kind no operation has");
});
