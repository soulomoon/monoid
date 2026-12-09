// Writes pion/client-core/packages/sync/src/refusal_vectors_test.pion: every refusal body of the shared cases
// (`client/core-ts/test/refusal-fixtures.ts`, which reads station/test/fixtures/refusal-routes.json: each scenario's `body`
// and `before`, Node's and Pion's, the codes that are not valid) and the
// nested ones of `refusal-codes.test.ts`, each with the status and the words the TypeScript core's `httpError` says of
// it in each of the five languages, so `pionc test` checks `station_http_error` against them (invariant 10 of the
// design). Run after the fixtures or the TypeScript core change (`node pion/client-core/scripts/gen-refusal-vectors.mjs`;
// `--check` says whether the test is current).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const check = process.argv.includes("--check");
const { httpError } = await import(path.join(root, "client/core-ts/src/station/requests.ts"));
const { noRoute } = await import(path.join(root, "client/core-ts/src/notice-code.ts"));
const { t, tr } = await import(path.join(root, "client/core-ts/src/lang.ts"));
const { setCurrent } = await import(path.join(root, "client/core-ts/src/lang.ts"));
const { SCENARIOS, ROUTES, INVALID_CODES } = await import(path.join(root, "client/core-ts/test/refusal-fixtures.ts"));
const lit = (s) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t") + '"';
const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];

// A code in a code, `depth` deep (the TypeScript core's R6 case): 4 deep is a code, 5 is not.
const nested = (depth) => (depth === 0 ? { key: "station.refused.readOnly" } : { key: "station.notice.failedWhy", args: { why: nested(depth - 1) } });
const cases = [];
for (const s of SCENARIOS) {
  cases.push({ status: s.status, body: s.body });
  cases.push({ status: s.status, body: s.before });
}
for (const c of INVALID_CODES) cases.push({ status: 400, body: c.body });
cases.push({ status: 400, body: JSON.stringify({ errorCode: { key: "foo.bar" } }) });
cases.push({ status: 400, body: JSON.stringify({ error: "x", errorCode: nested(3) }) });
cases.push({ status: 400, body: JSON.stringify({ error: "x", errorCode: nested(4) }) });
cases.push({ status: 404, body: '{"error":"station.files.notFound"}' });
cases.push({ status: 404, body: '{"error":"no route GET /nope"}' });
cases.push({ status: 502, body: "not json" });

// Every route of the fixture is among the scenarios (Node's rows, and Pion's where its bytes differ).
for (const r of ROUTES) if (!SCENARIOS.some((s) => s.name.startsWith(`${r.id} `))) throw new Error(`${r.id} is no scenario`);

// The words the TypeScript core says, as the design says them (R1-R6); the generator stops where it says otherwise, so
// the vectors below are what the design says and not only what the code does now.
const bodyOf = (b) => JSON.parse(b.startsWith("{") ? b : "{}");
for (const lang of LANGS) {
  setCurrent(lang);
  for (const sc of SCENARIOS) {
    const data = bodyOf(sc.body);
    const e = httpError(sc.status, data);
    // (a refusal's own legacy `code` word stays the error's code: the vault's `vault_refused`…)
    const want_code = typeof data.code === "string" && /^[a-z][a-z0-9_]*$/.test(data.code) ? data.code : `http_${sc.status}`;
    if (e.code !== want_code) throw new Error(`${sc.name}: code ${e.code}`);
    if (sc.key === null) {
      if (e.coded !== undefined || e.message !== data.error) throw new Error(`${sc.name}: no code, the station's text`);
    } else if (sc.key === "station.refused.noRoute") {
      if (JSON.stringify(e.coded) !== JSON.stringify(data.errorCode) || e.message !== data.error || e.cause !== undefined || !noRoute(e)) throw new Error(`${sc.name}: noRoute keeps the words`);
    } else if (JSON.stringify(e.coded) !== JSON.stringify(data.errorCode) || e.message !== tr(lang, sc.key, sc.args) || e.cause !== data.error) {
      throw new Error(`${sc.name} ${lang}: coded`);
    }
    const before = httpError(sc.status, bodyOf(sc.before));
    const want = sc.before === '{"error":"station.files.notFound"}' ? t("station.files.notFound") : bodyOf(sc.before).error;
    if (before.coded !== undefined || before.message !== want) throw new Error(`${sc.name} ${lang}: before`);
  }
}
setCurrent("zh");

const rows = [];
for (const lang of LANGS) {
  setCurrent(lang);
  for (const c of cases) {
    const e = httpError(c.status, JSON.parse(c.body.startsWith("{") ? c.body : "{}"));
    rows.push(`  (${[lang, String(c.status), c.body, e.message].map((v, i) => (i === 1 ? v : lit(v))).join(", ")}),`);
  }
}
setCurrent("zh");

// What a released Pion core (`old_station_http_error`, main's `station_http_error`) says in en of each scenario's two
// bodies: the station's `error` as it wrote it, but a key as text (`station.…`), which it says as the request failed.
// A station with codes changes nothing it says but the vanished file (S2, S2b, S3), whose `error` is that key now (the one
// intended change of invariant 11); the generator stops where that is not so.
setCurrent("en");
const oldWords = (status, body) => {
  const e = bodyOf(body).error;
  return typeof e === "string" && !e.startsWith("station.") ? e : tr("en", "station.core.requestFailed", { status });
};
const oldRows = SCENARIOS.map((sc) => {
  const [onBody, onBefore] = [oldWords(sc.status, sc.body), oldWords(sc.status, sc.before)];
  // (a vanished file: Node's row and the open's; station-host's own S2 row answered the key as text before codes too)
  const vanished = /^(S2b |S3 )|^S2 \S+$/.test(sc.name);
  if (vanished ? onBody === onBefore : onBody !== onBefore) throw new Error(`${sc.name}: the old reader's words changed ${vanished ? "not" : ""}`);
  return `  (${[lit(sc.name), String(sc.status), lit(sc.body), lit(sc.before), lit(onBody), lit(onBefore)].join(", ")}),`;
});
const requestFailed = tr("en", "station.core.requestFailed", { status: 500 });
// (S1's key as text is said as the request failed by the old reader, and as its words by the new: the two differ, so
// a new reader that said the request failed would be told)
const s1 = SCENARIOS.find((sc) => sc.name.startsWith("S1 "));
if (!oldWords(s1.status, s1.before).startsWith(tr("en", "station.core.requestFailed", { status: s1.status }).slice(0, 8)) || httpError(s1.status, bodyOf(s1.before)).message !== "No such file") throw new Error("S1");
void requestFailed;
// station_no_route of each body: a 404 whose valid code says so, else whose \`error\` starts \`no route \`.
const routeRows = SCENARIOS.flatMap((sc) => [sc.body, sc.before].map((b) => `  (${sc.status}, ${lit(b)}, ${noRoute(httpError(sc.status, bodyOf(b)))}),`));
setCurrent("zh");

const pion = `// Generated by \`node pion/client-core/scripts/gen-refusal-vectors.mjs\` from \`client/core-ts/test/refusal-fixtures.ts\` and
// the TypeScript core's \`httpError\` (\`client/core-ts/src/station/requests.ts\`); never edit it.
// A station's refusal said as the TypeScript core says it, in each of the five languages.

/// \`(lang, status, body, the message the TypeScript core says)\`.
let REFUSAL_VECTORS : Array[(String, Int, String, String)] = [
${rows.join("\n")}
]

/// \`(scenario, status, body a station with codes answers, body a station from before answered, what main's Pion reader
/// says of the first in en, of the second)\`.
let OLD_READER_VECTORS : Array[(String, Int, String, String, String, String)] = [
${oldRows.join("\n")}
]

/// \`(status, body, whether station_no_route says it)\`.
let NO_ROUTE_VECTORS : Array[(Int, String, Bool)] = [
${routeRows.join("\n")}
]

test "station_http_error says every shared refusal body as the TypeScript core does, in each language" {
  if REFUSAL_VECTORS.length() != ${rows.length} {
    panic("the vectors are read")
  }
  for v in REFUSAL_VECTORS {
    let e = station_http_error(v.0, v.1, v.2.to_bytes())
    if e.message != v.3 {
      panic(v.0 + " " + v.2 + ": got " + e.message + ", want " + v.3)
    }
    // (no \`code\` word in the body: the status says it, as the TypeScript core's \`http_<status>\`; else the body's own)
    if e.code != "http_" + v.1.to_string() && !v.2.contains("\\"code\\":\\"" + e.code + "\\"") {
      panic(v.2 + ": code " + e.code)
    }
  }
}

test "a station with codes read by the reader of main says what a station from before said, but for the vanished file (invariant 11)" {
  if OLD_READER_VECTORS.length() != ${oldRows.length} {
    panic("the vectors are read")
  }
  for v in OLD_READER_VECTORS {
    let on_body = old_station_http_error("en", v.1, v.2.to_bytes()).message
    let on_before = old_station_http_error("en", v.1, v.3.to_bytes()).message
    if on_body != v.4 {
      panic(v.0 + ": on the body " + on_body + ", want " + v.4)
    }
    if on_before != v.5 {
      panic(v.0 + ": on what was said before " + on_before + ", want " + v.5)
    }
  }
}

test "station_no_route says each shared body as the TypeScript core's noRoute does" {
  for v in NO_ROUTE_VECTORS {
    if station_no_route(v.0, v.1.to_bytes()) != v.2 {
      panic(v.1 + ": no route is not " + v.2.to_string())
    }
  }
}
`;
const target = path.join(root, "pion/client-core/packages/sync/src/refusal_vectors_test.pion");
if (check) {
  if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== pion) {
    console.error(`${path.relative(root, target)} is not what refusal-fixtures.ts and the TypeScript core say now: run node pion/client-core/scripts/gen-refusal-vectors.mjs`);
    process.exit(1);
  }
} else {
  fs.writeFileSync(target, pion);
}
console.log(`${rows.length} vectors${check ? ": current" : ""}`);
