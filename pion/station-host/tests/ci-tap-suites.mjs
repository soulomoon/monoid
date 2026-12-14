// CI runs the merge workflow against the PR head. Read both the inputs and the expected results from that head.
import { readFileSync } from "node:fs";

function verify(suite, output) {
  if (suite.format === "pass-lines") {
    const pass = output.match(/^PASS /gm)?.length ?? 0;
    const fail = output.match(/^FAIL /gm)?.length ?? 0;
    if (pass !== suite.pass || fail !== 0) {
      throw new Error(`expected ${suite.pass} PASS and 0 FAIL lines, got ${pass} PASS and ${fail} FAIL`);
    }
    return;
  }

  // host.tap also contains the vault contract log after the TAP summary.
  // A truncated final run must not inherit fields from an earlier summary.
  let counts = {};
  for (const [, key, value] of output.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (.*)$/gm)) {
    if (key === "tests") counts = {};
    if (/^\d+$/.test(value)) counts[key] = Number(value);
  }
  const { tests, pass, fail, cancelled, skipped, todo } = counts;
  if (pass !== suite.pass || fail !== 0 || cancelled !== 0 || todo !== 0 ||
      (suite.skipped !== undefined && skipped !== suite.skipped) || pass + skipped !== tests) {
    const skips = suite.skipped === undefined ? "" : `, ${suite.skipped} skipped`;
    throw new Error(`expected ${suite.pass} passed${skips}, no failures, cancellations or todos, tests = pass + skipped. TAP counts ${JSON.stringify(counts)}`);
  }
}

function main(command, name, file) {
  const suites = JSON.parse(readFileSync(new URL("./ci-tap-suites.json", import.meta.url), "utf8"));
  if (command === "list") {
    const names = Object.keys(suites).filter(key => key.startsWith(name));
    if (!names.length) throw new Error(`no suites with prefix ${name}`);
    for (const key of names) console.log(key);
    return;
  }
  if (!Object.hasOwn(suites, name)) throw new Error(`unknown suite ${name}`);
  const suite = suites[name];
  if (!suite.files.length || !Number.isSafeInteger(suite.pass) || suite.pass < 1 ||
      (suite.skipped !== undefined && (!Number.isSafeInteger(suite.skipped) || suite.skipped < 0)) ||
      !["tap", "pass-lines"].includes(suite.format ?? "tap")) throw new Error("invalid suite definition");

  if (command === "verify") {
    const output = readFileSync(file, "utf8");
    try {
      verify(suite, output);
    } catch (error) {
      throw new Error(`${error.message}\nLast lines of ${file}\n${output.trimEnd().split("\n").slice(-30).join("\n")}`);
    }
    return;
  }
  const args = [];
  if (command === "node-args") {
    if (suite.namePattern) args.push(`--test-name-pattern=${suite.namePattern}`);
    if (suite.skipPattern) args.push(`--test-skip-pattern=${suite.skipPattern}`);
  } else if (command !== "files") {
    throw new Error(`unknown command ${command}`);
  }
  process.stdout.write([...args, ...suite.files].join("\0") + "\0");
}

try {
  main(...process.argv.slice(2));
} catch (error) {
  console.error(`${process.argv[3]}: ${error.message}`);
  process.exitCode = 1;
}
