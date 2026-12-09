import { readFileSync } from "node:fs";

const read = (relative) => readFileSync(new URL(relative, import.meta.url), "utf8");
const sources = {
  Page: "../../app/packages/sfbase/src/pages.pion",
  Route: "../../app/packages/settings/src/core.pion",
};

// Preserve newlines because Pion enum entries can use them in place of commas.
function tokens(source) {
  return (source.match(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\.)*"|[A-Za-z_][A-Za-z_0-9]*|[^\s]|\n/g) ?? [])
    .filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
}

function variants(source, name) {
  const all = tokens(source);
  const start = all.findIndex((token, i) => token === "enum" && all[i + 1] === name && all[i + 2] === "{");
  if (start < 0) throw new Error(`Cannot find enum ${name}`);
  const names = new Set();
  let depth = 0;
  let first = true;
  for (const token of all.slice(start + 3)) {
    if (depth === 0 && token === "}") return names;
    if (depth === 0 && (token === "\n" || token === "," || token === ";")) {
      first = true;
    } else if (depth === 0 && first && /^[A-Z][A-Za-z_0-9]*$/.test(token)) {
      if (names.has(token)) throw new Error(`Duplicate ${name} variant ${token}`);
      names.add(token);
      first = false;
    } else if (token === "(" || token === "{" || token === "[") {
      depth++;
    } else if (token === ")" || token === "}" || token === "]") {
      depth--;
    } else if (depth === 0 && token !== "\n") {
      throw new Error(`Unexpected token ${token} in enum ${name}`);
    }
  }
  throw new Error(`Unclosed enum ${name}`);
}

function check() {
  const manifest = tokens(read("../packages/parity_manifest/src/manifest.pion"))
    .filter((token) => token !== "\n").join("");
  const body = /pubfnentries\(\)->Array\[Entry\]\{\[(.*?)\]\}/.exec(manifest)?.[1];
  if (!body) throw new Error("Cannot find the parity manifest entries");
  const row = /entry\(Surface::(Page|Route),"([A-Z][\w]*)",Coverage::(Native|Adapted|Handoff|NotApplicable),(None|Some\(Prototype::(Chat|Terminal|Drive|Board|ListDetail|CoreForm|Doc|Handoff)\)),Status::(Planned|Implemented)\)(?:,|$)/y;
  const declared = { Page: new Set(), Route: new Set() };
  let excluded = 0;
  while (row.lastIndex < body.length) {
    const at = row.lastIndex;
    const match = row.exec(body);
    if (!match) throw new Error(`Invalid manifest entry near ${body.slice(at, at + 100)}`);
    const [, surface, name, coverage, , prototype, status] = match;
    if (declared[surface].has(name)) throw new Error(`Duplicate manifest entry ${surface}.${name}`);
    if ((coverage === "NotApplicable") !== (prototype === undefined) ||
        (coverage === "Handoff") !== (prototype === "Handoff")) {
      throw new Error(`Invalid prototype for ${surface}.${name}`);
    }
    if (coverage === "NotApplicable") excluded++;
    else if (status !== "Implemented") throw new Error(`Unimplemented: ${surface}.${name}`);
    declared[surface].add(name);
  }
  const errors = [];
  const counts = [];
  for (const [surface, path] of Object.entries(sources)) {
    const actual = variants(read(path), surface);
    if (actual.size === 0) throw new Error(`Enum ${surface} is empty`);
    for (const name of actual) {
      if (!declared[surface].has(name)) errors.push(`Missing ${surface}.${name}`);
    }
    for (const name of declared[surface]) {
      if (!actual.has(name)) errors.push(`Unknown ${surface}.${name}`);
    }
    counts.push(`${actual.size} ${surface} variants`);
  }
  if (errors.length > 0) throw new Error(errors.join("\n"));
  const total = declared.Page.size + declared.Route.size;
  console.log(`TUI parity manifest: ${total}/${total} registered (${counts.join(", ")}), ${total - excluded} implemented, ${excluded} not applicable`);
}

try {
  if (process.argv.slice(2).join(" ") !== "--check") {
    throw new Error("Usage: node pion/tui/scripts/check-tui-parity.mjs --check");
  }
  check();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
