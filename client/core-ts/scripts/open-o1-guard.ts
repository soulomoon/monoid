// Static guard for PR-b (§7 A2 + §12):
// 1. Ensures published `CHAT_COLUMNS` definitions in `client/core-ts/src/db/schema.ts` stay append-only and match
//    `pion/client-core/packages/store/src/chat_tag.pion` `chat_columns`.
// 2. Ensures `ensure*` cold-open functions in `schema.ts`, `schema.pion`, `schema_open.pion`, `chat_tag.pion`, and
//    `slack_said.pion` contain no new unbounded `INSERT ... SELECT` or `UPDATE ... WHERE` without `LIMIT` or PK equality
//    (legacy sync-only test paths are listed in `OVER`, which may only shrink).
//
//   node client/core-ts/scripts/open-o1-guard.ts [--check] [--self-test]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

const PUBLISHED_CHAT_COLUMNS: readonly [string, string][] = [
  ["hidden", "(json_type(j, '$.hidden') IS 'true')"],
  ["led", "(json_type(j, '$.opener.led') IS 'true')"],
  ["title", "(CASE json_type(j, '$.title') WHEN 'text' THEN json_extract(j, '$.title') END)"],
  ["archived_mark", "(json_type(j, '$.archived') IS 'object')"],
  [
    "archived_at",
    "(CASE WHEN json_type(j, '$.archived') IS NOT 'object' THEN NULL WHEN coalesce(json_type(j, '$.archived.at'), 'null') = 'null' THEN (CASE WHEN json_type(j, '$.lastActiveAt') IN ('integer', 'real') THEN json_extract(j, '$.lastActiveAt') END) WHEN json_type(j, '$.archived.at') IN ('integer', 'real') THEN json_extract(j, '$.archived.at') END)",
  ],
  ["project", "(CASE json_type(j, '$.project') WHEN 'text' THEN json_extract(j, '$.project') END)"],
  ["origin_thread", "(CASE WHEN json_type(j, '$.origin.thread') IN ('integer', 'real') THEN json_extract(j, '$.origin.thread') END)"],
];

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export function tsChatColumnsOf(schemaTs: string): [string, string][] {
  const m = /export const CHAT_COLUMNS\b[\s\S]*?\]\[\]\s*=\s*\[([\s\S]*?)\n\];/.exec(schemaTs);
  if (!m) throw new Error("CHAT_COLUMNS not found in schema.ts");
  const out: [string, string][] = [];
  for (const row of m[1]!.matchAll(/\[\s*"([^"]+)"\s*,\s*\(j\)\s*=>\s*`([\s\S]*?)`\s*\]/g)) {
    out.push([row[1]!, norm(row[2]!.replace(/\$\{j\}/g, "j"))]);
  }
  return out;
}

export function pionChatColumnsOf(chatTagPion: string): [string, string][] {
  const m = /pub fn chat_columns\(j : String\) -> Array\[\(String, String\)\] \{\s*\[([\s\S]*?)\n  \]\n\}/.exec(chatTagPion);
  if (!m) throw new Error("chat_columns not found in chat_tag.pion");
  const out: [string, string][] = [];
  // Split top-level tuple entries by matching `("name", "...")` where each string ends with `")` or `",\n    ),`
  for (const row of m[1]!.matchAll(/\(\s*"([^"]+)"\s*,\s*("[\s\S]*?")\s*,?\s*\),/g)) {
    const expr = row[2]!
      .replace(/"\s*\+\s*j\s*\+\s*"/g, "j")
      .replace(/"\s*\+\s*\n\s*"/g, " ")
      .replace(/\\n/g, " ")
      .replace(/^"|"$/g, "");
    out.push([row[1]!, norm(expr)]);
  }
  return out;
}

export function checkPublishedChatColumns(schemaTs: string, chatTagPion: string): string[] {
  const errs: string[] = [];
  const tsList = tsChatColumnsOf(schemaTs);
  const pionList = pionChatColumnsOf(chatTagPion);
  const ts = new Map(tsList);
  const pion = new Map(pionList);
  for (const [name, expected] of PUBLISHED_CHAT_COLUMNS) {
    const gotTs = ts.get(name);
    if (gotTs !== expected) errs.push(`TS CHAT_COLUMNS[${name}] drifted from published definition`);
    const gotPion = pion.get(name);
    if (gotPion !== expected) errs.push(`Pion chat_columns[${name}] drifted from published definition`);
  }
  // Full 1:1 parity across all CHAT_COLUMNS (not just the published subset).
  if (tsList.length !== pionList.length) {
    errs.push(`CHAT_COLUMNS length mismatch: TS has ${tsList.length}, Pion has ${pionList.length}`);
  } else {
    for (let i = 0; i < tsList.length; i++) {
      const [tsName, tsExpr] = tsList[i]!;
      const [piName, piExpr] = pionList[i]!;
      if (tsName !== piName || tsExpr !== piExpr) {
        errs.push(`CHAT_COLUMNS[${i}] mismatch between TS (${tsName}) and Pion (${piName})`);
      }
    }
  }
  return errs;
}

const ENSURE_FILES: readonly string[] = [
  "client/core-ts/src/db/schema.ts",
  "pion/client-core/packages/store/src/schema.pion",
  "pion/client-core/packages/store/src/schema_open.pion",
  "pion/client-core/packages/store/src/chat_tag.pion",
  "pion/client-core/packages/store/src/slack_said.pion",
];

// Legacy sync-only test paths (`defer=false`) inside `ensure*` that still contain unbounded backfill SQL.
// This budget may only shrink; never add new entries.
const OVER: Record<string, number> = {
  "client/core-ts/src/db/schema.ts:ensureSaidInner": 2,
  "client/core-ts/src/db/schema.ts:ensureSlackSaidInner": 1,
  "pion/client-core/packages/store/src/slack_said.pion:ensure_slack_said_inner": 1,
};

/// Return the remainder of the single SQL statement starting at `from` in `body`, stopping at `;`, a literal boundary
/// (`"`, `` ` ``), or a line comment (`//`, `--`), so a `LIMIT` in a following statement or comment never masks an
/// unbounded write.
function sameStatementTail(body: string, from: number): string {
  let out = "";
  for (let i = from; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === ";" || ch === "`" || ch === '"') break;
    if ((ch === "/" && body[i + 1] === "/") || (ch === "-" && body[i + 1] === "-")) {
      while (i < body.length && body[i] !== "\n") i++;
      continue;
    }
    out += ch;
  }
  return out;
}

export function findUnboundedEnsureWrites(relPath: string, source: string): string[] {
  const lines = source.split("\n");
  const hits: Record<string, number> = {};
  let i = 0;
  while (i < lines.length) {
    const m = /^(?:export\s+|pub\s+)?(?:function|fn)\s+(ensure\w*)\b/.exec(lines[i]!);
    if (!m) {
      i++;
      continue;
    }
    const fnName = m[1]!;
    const start = i;
    let depth = 0;
    let opened = false;
    while (i < lines.length) {
      const ln = lines[i]!;
      for (const ch of ln) {
        if (ch === "{") {
          depth++;
          opened = true;
        } else if (ch === "}") {
          depth--;
        }
      }
      i++;
      if (opened && depth <= 0) break;
    }
    const body = lines.slice(start, i).join("\n");
    const sqlRe = /(?:INSERT\s+(?:OR\s+\w+\s+)?INTO\s+\w+[^;"`]*?\bSELECT\b|UPDATE\s+\w+\s+SET\b[^;"`]*?\bWHERE\b)/gis;
    for (const km of body.matchAll(sqlRe)) {
      const tail = sameStatementTail(body, km.index! + km[0].length);
      if (/\bLIMIT\b/i.test(tail)) continue;
      const key = `${relPath}:${fnName}`;
      hits[key] = (hits[key] ?? 0) + 1;
    }
  }
  const errs: string[] = [];
  for (const [key, count] of Object.entries(hits)) {
    const allowed = OVER[key] ?? 0;
    if (count > allowed) {
      errs.push(`${key} has ${count} unbounded INSERT...SELECT / UPDATE...WHERE write(s) without LIMIT (allowed: ${allowed})`);
    }
  }
  return errs;
}

function selfTest(): void {
  const sampleTs = `export const CHAT_COLUMNS: [string, (j: string) => string][] = [\n  ["hidden", (j) => \`(json_type(\${j}, '$.hidden') IS 'true')\`],\n];`;
  assert.deepEqual(tsChatColumnsOf(sampleTs), [["hidden", "(json_type(j, '$.hidden') IS 'true')"]]);
  const broken = checkPublishedChatColumns(sampleTs, `pub fn chat_columns(j : String) -> Array[(String, String)] {\n  [\n    ("hidden", "(json_type(" + j + ", '$.hidden') IS 'false')"),\n  ]\n}`);
  assert.ok(broken.some((e) => e.includes("Pion chat_columns[hidden]")));
  const extraMismatch = checkPublishedChatColumns(
    `export const CHAT_COLUMNS: [string, (j: string) => string][] = [\n  ["hidden", (j) => \`(json_type(\${j}, '$.hidden') IS 'true')\`],\n  ["extra", (j) => \`(json_extract(\${j}, '$.extra'))\`],\n];`,
    `pub fn chat_columns(j : String) -> Array[(String, String)] {\n  [\n    ("hidden", "(json_type(" + j + ", '$.hidden') IS 'true')"),\n  ]\n}`,
  );
  assert.ok(extraMismatch.some((e) => e.includes("length mismatch")));
  assert.equal(findUnboundedEnsureWrites("f.ts", `export function ensureDemo(sql) {\n  sql.exec("UPDATE chat SET made = 5 WHERE made IS NULL LIMIT 256");\n}`).length, 0);
  assert.equal(findUnboundedEnsureWrites("f.ts", `export function ensureDemo(sql) {\n  sql.exec("UPDATE chat SET made = 5 WHERE made IS NULL");\n}`).length, 1);
  // A LIMIT in a following statement or comment must NOT mask an unbounded write.
  assert.equal(
    findUnboundedEnsureWrites(
      "f.ts",
      `export function ensureDemo(sql) {\n  sql.exec("UPDATE chat SET made = 5 WHERE made IS NULL");\n  // LIMIT 1\n  sql.all("SELECT 1 FROM chat LIMIT 1");\n}`,
    ).length,
    1,
  );
  assert.equal(
    findUnboundedEnsureWrites("f.ts", `export function ensureDemo(sql) {\n  sql.exec(\`UPDATE chat SET made = 5 WHERE made IS NULL; SELECT 1 FROM chat LIMIT 1\`);\n}`).length,
    1,
  );
  assert.equal(findUnboundedEnsureWrites("f.pion", `pub fn ensure_demo(db: Sql) {\n  db.exec("INSERT INTO t SELECT * FROM s")\n}`).length, 1);
  console.log("open-o1-guard self-test: ok");
}

if (process.argv.includes("--self-test")) selfTest();
if (process.argv.includes("--check") || !process.argv.includes("--self-test")) {
  const schemaTs = readFileSync(join(ROOT, "client/core-ts/src/db/schema.ts"), "utf8");
  const chatTagPion = readFileSync(join(ROOT, "pion/client-core/packages/store/src/chat_tag.pion"), "utf8");
  const errs = checkPublishedChatColumns(schemaTs, chatTagPion);
  for (const rel of ENSURE_FILES) {
    errs.push(...findUnboundedEnsureWrites(rel, readFileSync(join(ROOT, rel), "utf8")));
  }
  if (errs.length > 0) {
    for (const e of errs) console.error(`open-o1-guard: ${e}`);
    process.exit(1);
  }
  console.log(`open-o1-guard: ${PUBLISHED_CHAT_COLUMNS.length} published CHAT_COLUMNS + ${ENSURE_FILES.length} ensure* files verified across TS and Pion`);
}
