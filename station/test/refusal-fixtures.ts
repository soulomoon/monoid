// Plain data for the refusal tests (refusal-codes.test.ts here and in client/core-ts/test/) and the Pion vector
// generator (pion/client-core/scripts/gen-refusal-vectors.mjs): no test code, so all may load it.
// The scenarios are read from the route fixture (station/test/fixtures/refusal-routes.json), the one source of the
// bytes a station answers (`body`), what `origin/main` answered (`before`) and where Pion differs (`beforePion`,
// `pionBody`); only the rows the stations do not run (S14 in en, the invalid codes) are written here.
import { readFileSync } from "node:fs";

/// One row of refusal-routes.json (`same`: Node and Pion answer the same bytes; `nodeOnly`/`pionOnly`: only that
/// station has the route; `pionBody`: what Pion answers where it differs, null where it answers none; `lang`: the
/// `stillfail-lang` the route was asked in).
export type RouteRow = {
  id: string;
  name: string;
  route: string;
  status: number;
  lang?: string;
  body: string;
  before: string;
  same: boolean;
  beforePion?: string;
  pionBody?: string | null;
  nodeOnly?: boolean;
  note?: string;
  pionOnly?: boolean;
  /// The status station-host answers where it differs from Node's (`status`).
  pionStatus?: number;
};

export const ROUTES: RouteRow[] = (JSON.parse(readFileSync(new URL("./fixtures/refusal-routes.json", import.meta.url), "utf8")) as { scenarios: RouteRow[] }).scenarios;

export type Scenario = {
  /// `S1 files.lookupMiss`, with ` pion` after it for a row of Pion's own bytes, and ` en` for an extra row.
  name: string;
  status: number;
  /// What a station with codes answers.
  body: string;
  /// What `origin/main` (a station from before codes) answered.
  before: string;
  /// The code in `body`, null where it carries none.
  key: string | null;
  /// The `{names}` of that key's words, as the code carries them.
  args?: Record<string, string | number>;
};

const row = (name: string, status: number, body: string, before: string): Scenario => {
  const code = (JSON.parse(body) as { errorCode?: { key: string; args?: Record<string, string | number> } }).errorCode;
  return { name, status, body, before, key: code?.key ?? null, ...(code?.args === undefined ? {} : { args: code.args }) };
};

const coded = (error: string, key: string, args?: Record<string, string | number>): string =>
  JSON.stringify({ error, errorCode: args === undefined ? { key } : { key, args } });

/// A route fixture's rows as the readers see them: Node's bytes (not for a Pion-only route), and Pion's own where it
/// differs (`pionBody` set, not null: Pion's `before` is `beforePion`).
export const SCENARIOS: Scenario[] = [
  ...ROUTES.flatMap((r) => {
    const n = `${r.id} ${r.name}`;
    const rows: Scenario[] = [row(n, r.status, r.body, r.before)];
    if (typeof r.pionBody === "string") rows.push(row(`${n} pion`, r.pionStatus ?? r.status, r.pionBody, r.beforePion ?? r.before));
    else if (r.beforePion !== undefined && r.beforePion !== r.before) rows.push(row(`${n} pion`, r.pionStatus ?? r.status, r.body, r.beforePion));
    return rows;
  }),
  // S14: tier A, `error` is the words in the requester's language (the route fixture asks in ja); the same in en.
  row("S14 profileDisabled en", 400, coded("“Spare” is disabled; enable it first", "station.profile.disabled", { profile: "Spare" }), '{"error":"“Spare” is disabled; enable it first"}'),
];

/// A valid code of a key taking a code-valued arg (`{why}`), to build nested ones on.
const LEAF = { key: "station.refused.noRoute", args: { method: "GET", path: "/x" } };

/// Bodies whose `errorCode` is not valid: every reader says `error` as before, and no validator takes the code.
export const INVALID_CODES: { name: string; body: string }[] = [
  { name: "unknown key", body: JSON.stringify({ error: "x", errorCode: { key: "station.refused.nope" } }) },
  { name: "key shape", body: JSON.stringify({ error: "x", errorCode: { key: "foo.bar" } }) },
  { name: "args missing", body: JSON.stringify({ error: "x", errorCode: { key: "station.refused.badRequest" } }) },
  { name: "args extra", body: JSON.stringify({ error: "x", errorCode: { key: "station.refused.badRequest", args: { status: 400, more: 1 } } }) },
  { name: "args misnamed", body: JSON.stringify({ error: "x", errorCode: { key: "station.refused.badRequest", args: { code: 400 } } }) },
  { name: "args empty", body: JSON.stringify({ error: "x", errorCode: { key: "station.refused.badRequest", args: {} } }) },
  { name: "args on a key without", body: JSON.stringify({ error: "x", errorCode: { key: "station.refused.readOnly", args: { status: 1 } } }) },
  { name: "string of 4001", body: JSON.stringify({ error: "x", errorCode: { key: "station.refused.noRoute", args: { method: "GET", path: "p".repeat(4001) } } }) },
  { name: "list of 101", body: JSON.stringify({ error: "x", errorCode: { key: "station.refused.badRequest", args: { status: { list: Array.from({ length: 101 }, () => "a") } } } }) },
  { name: "nesting 5 deep", body: JSON.stringify({ error: "x", errorCode: { key: "station.refused.badRequest", args: { status: { key: "station.refused.badRequest", args: { status: { key: "station.refused.badRequest", args: { status: { key: "station.refused.badRequest", args: { status: { key: "station.refused.badRequest", args: { status: 1 } } } } } } } } } } }) },
  { name: "nested failed", body: JSON.stringify({ error: "x", errorCode: { key: "station.refused.badRequest", args: { status: { ...LEAF, failed: true } } } }) },
  { name: "errorCode string", body: JSON.stringify({ error: "x", errorCode: "x" }) },
  { name: "errorCode null", body: JSON.stringify({ error: "x", errorCode: null }) },
  { name: "errorCode list", body: JSON.stringify({ error: "x", errorCode: [] }) },
];
