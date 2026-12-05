// Writes pion/app/packages/sfbase/src/topic_policy_parity_test.pion: the TypeScript core's answers
// (client/core-ts/src/topic-policy.ts `evaluateTopicPolicy`, `isKnownTopic`, `DEVICE_GLOBAL_TOPICS`) for every topic
// and the params they read, kept in the test so `pionc test` holds the app's own table (sfbase's topic_policy_gen.pion:
// what it keeps, shows kept, keeps lasting and never keeps) to the core's. Run after either changes
// (`node pion/app/scripts/gen-topic-policy-parity.mjs`; `--check` says whether the test is current).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const check = process.argv.includes("--check");
const { evaluateTopicPolicy, isKnownTopic, DEVICE_GLOBAL_TOPICS, TOPIC_NAMES } = await import(path.join(root, "client/core-ts/src/topic-policy.ts"));
const variants = [
  {}, { workspace: "w1" }, { scope: "w2" }, { station: "w3/st" }, { account: "acc" }, { workspace: "w", vault: "v" },
  { q: "x" }, { q: "" }, { query: "x" }, { query: "" }, { query: 5 }, { scope: "w", q: "x", limit: 40 },
];
const byParam = [
  ["stationMove", [{ to: "" }, { to: "s2" }, { to: 3 }, { to: "", q: "x" }, { to: "", query: "" }]],
  ["stationPart", ["machineLogins", "logins", "archiving", "automaticDecisions", "profiles", "updates", "copies", "other"].map((part) => ({ part }))],
  ["stationPart", [{ part: "profiles", q: 1 }, { part: "machineLogins", q: "x" }, { part: 3 }]],
];
const cases = [];
for (const name of [...TOPIC_NAMES, "noSuchTopic"]) for (const p of variants) cases.push([name, p]);
for (const [name, ps] of byParam) for (const p of ps) cases.push([name, p]);
const globals = new Set(DEVICE_GLOBAL_TOPICS);
const out = cases.map(([name, params]) => {
  const e = evaluateTopicPolicy(name, { topic: name, ...params });
  return [{ name, params }, { known: isKnownTopic(name), dg: globals.has(name), s: e.sensitive, l: e.lasting, k: e.keep, kb: e.keepBeforeViews, sk: e.showKept }];
});
const lit = (s) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n") + '"';
const pion = `// The TypeScript core's answers to the same topics (\`client/core-ts/src/topic-policy.ts\` \`evaluateTopicPolicy\`,
// \`isKnownTopic\`, \`DEVICE_GLOBAL_TOPICS\`): every topic of \`protocol.ts\` \`TOPICS\` and one it does not name, each with
// the params they read. Written by \`node pion/app/scripts/gen-topic-policy-parity.mjs\`; never edit it.

import "mbt_compat"

fn tpp_must(ok : Bool, what : String) -> Unit {
  if !ok {
    panic(what)
  }
}

fn tpp_parse(s : String) -> mbt_compat::MbtJson {
  match mbt_compat::mbt_json_parse(s) {
    Ok(j) => j
    Err(e) => panic("bad JSON: " + e)
  }
}

fn tpp_field(j : mbt_compat::MbtJson, key : String) -> mbt_compat::MbtJson {
  match j {
    mbt_compat::MbtJson::Object(o) =>
    match mbt_compat::ordered_map_get_mapkey(o, key) {
      Some(v) => v
      None => panic("no " + key)
    }
    _ => panic("not an object")
  }
}

fn tpp_bool(j : mbt_compat::MbtJson, key : String) -> Bool {
  match tpp_field(j, key) {
    mbt_compat::MbtJson::True => true
    mbt_compat::MbtJson::False => false
    _ => panic(key + " is no boolean")
  }
}

fn tpp_int(j : mbt_compat::MbtJson, key : String) -> Int {
  match tpp_field(j, key) {
    mbt_compat::MbtJson::Number(n, _) => n.to_int()
    _ => panic(key + " is no number")
  }
}

let TOPIC_POLICY_PARITY : Array[(String, String)] = [
${out.map(([i, o]) => `  (${lit(JSON.stringify(i))}, ${lit(JSON.stringify(o))}),`).join("\n")}
]

test "the app's topic policy says what topic-policy.ts says, on every topic" {
  for v in TOPIC_POLICY_PARITY {
    let i = tpp_parse(v.0)
    let want = tpp_parse(v.1)
    let name = match tpp_field(i, "name") {
      mbt_compat::MbtJson::String(n) => n
      _ => panic("no name: " + v.0)
    }
    let params = tpp_field(i, "params")
    tpp_must(topic_policy_known(name, params) == tpp_bool(want, "known"), v.0 + ": known, where topic-policy.ts says " + v.1)
    tpp_must(topic_policy_device_global(name) == tpp_bool(want, "dg"), v.0 + ": device global, where topic-policy.ts says " + v.1)
    tpp_must(topic_policy_sensitive(name, params) == tpp_bool(want, "s"), v.0 + ": sensitive, where topic-policy.ts says " + v.1)
    tpp_must(topic_policy_lasting(name, params) == tpp_bool(want, "l"), v.0 + ": lasting, where topic-policy.ts says " + v.1)
    tpp_must(topic_policy_keep(name, params, true) == tpp_int(want, "k"), v.0 + ": keep, where topic-policy.ts says " + v.1)
    tpp_must(topic_policy_keep(name, params, false) == tpp_int(want, "kb"), v.0 + ": keep before views, where topic-policy.ts says " + v.1)
    tpp_must(topic_policy_show_kept(name, params, true) == tpp_bool(want, "sk"), v.0 + ": show kept, where topic-policy.ts says " + v.1)
  }
}
`;
const file = path.join(root, "pion/app/packages/sfbase/src/topic_policy_parity_test.pion");
if (check) {
  const have = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (have !== pion) {
    console.error(`${path.relative(root, file)} is not what topic-policy.ts says: run node pion/app/scripts/gen-topic-policy-parity.mjs`);
    process.exit(1);
  }
} else fs.writeFileSync(file, pion);
