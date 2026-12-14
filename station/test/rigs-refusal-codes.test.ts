// What a rig refusal is told as (rigs/refusal-codes.ts): the code of the main line's words exactly, the words of the
// refusal a rig's station gave over the mesh too; any other words (the pending request, a station stopping) say text alone.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { code, errorCodeOf } from "../src/ops/notice-code.ts";
import { CLASSIFIED_TEXTS, rigRefusalCode } from "../src/rigs/refusal-codes.ts";
import { Refused } from "../src/rigs/requests.ts";

const k = (key: string, args?: Record<string, string>) => code(`station.refused.${key}`, args);

test("the owner-only sentences are one code, whoever of the seven says it", () => {
  for (const text of [
    "only the rig's owner decides who uses it",
    "only the rig's owner takes a grant of it back",
    "only the rig's owner changes its settings",
    "only the station's owner attaches devices to it",
    "only the rig's owner takes it into the workspace",
    "only its owner makes it a whole station",
    "only its owner adds it to another workspace",
  ]) assert.deepEqual(rigRefusalCode(text), k("rig.ownerOnly"), text);
  assert.deepEqual(rigRefusalCode("only the workspace's owners and admins add a whole station"), k("workspace.managersOnly"));
});

test("a rig not found, named as the station says it", () => {
  assert.deepEqual(rigRefusalCode("no such rig in this workspace"), k("rig.gone"));
  assert.deepEqual(rigRefusalCode("no tasks-only station box in this workspace; those it has: a, b"), k("rig.gone"));
  assert.deepEqual(rigRefusalCode("no tasks-only station box in this workspace (it has none; a whole station needs no grant)"), k("rig.gone"));
  assert.equal(rigRefusalCode("2 tasks-only stations are named x: give the id station_list shows for the one meant"), undefined);
});

test("only the two exact timeout sentences are a rig's silence", () => {
  assert.deepEqual(rigRefusalCode("the rig did not answer"), k("rig.noAnswer"));
  assert.deepEqual(rigRefusalCode("it did not answer"), k("rig.noAnswer"));
  for (const text of ["station stopping", "station mesh is not ready", "peer request timed out", "the child chat's station did not answer"]) assert.equal(rigRefusalCode(text), undefined, text);
});

test("what a rig's station refused, carried here as words", () => {
  assert.deepEqual(rigRefusalCode("signed too long ago: join it again"), k("rig.joinAgain"));
  assert.deepEqual(rigRefusalCode("signed too long ago: switch it again"), k("rig.switchAgain"));
  assert.deepEqual(rigRefusalCode("already a rig in that workspace"), k("rig.alreadyRig"));
  assert.deepEqual(rigRefusalCode("this rig is of another workspace"), k("rig.notRigNow"));
  assert.deepEqual(rigRefusalCode("this machine is no rig of a workspace now"), k("rig.notRigNow"));
  // (the workspace's id is not an argument)
  assert.deepEqual(rigRefusalCode("enrollment token is for workspace w1, not w2"), k("rig.tokenOtherWorkspace"));
});

test("adding a rig, the grant and the mode", () => {
  assert.deepEqual(rigRefusalCode("its person is no member who adds rigs here"), k("rig.ownerNotMember"));
  assert.deepEqual(rigRefusalCode("this workspace is not in security mode here: its rigs are the control plane's to say"), k("rig.noSecurityMode"));
  assert.deepEqual(rigRefusalCode("the grant has expired"), k("rig.grantExpired"));
  assert.deepEqual(rigRefusalCode("this station is not a whole station in this workspace"), k("rig.notWholeStation"));
});

test("a request's words: gone, granted, denied, ended already; pending has none", () => {
  assert.deepEqual(rigRefusalCode("no such request"), k("request.gone"));
  assert.deepEqual(rigRefusalCode("the request is granted already"), k("request.granted"));
  assert.deepEqual(rigRefusalCode("the request is denied already"), k("request.denied"));
  assert.deepEqual(rigRefusalCode("the request is ended already"), k("request.ended"));
  assert.equal(rigRefusalCode("the request is pending already"), undefined);
  // (not the vault's words, which have no `already`)
  assert.equal(rigRefusalCode("the request is granted"), undefined);
});

test("a rig's Refused carries a code only when given one, its message the same", () => {
  assert.equal(errorCodeOf(new Refused("no such request")), undefined);
  const c = code("station.refused.rig.notTaken", { owner: "pat@example.com" });
  assert.deepEqual(errorCodeOf(new Refused("words", { errorCode: c })), c);
  assert.equal(new Refused("words", { errorCode: c }).message, "words");
});

test("every sentence the classifier takes is, word for word, in the station's source", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") && e.name !== "refusal-codes.ts" ? [join(dir, e.name)] : []));
  const source = files(new URL("../src", import.meta.url).pathname).map((f) => readFileSync(f, "utf8")).join("\n");
  for (const text of CLASSIFIED_TEXTS) assert.ok(source.includes(text), `not in src: ${text}`);
  assert.ok(source.includes("the request is ${r.status} already"), "the request status template");
  assert.ok(source.includes("no tasks-only station ${given} in this workspace"), "the named-rig template");
  assert.ok(source.includes("enrollment token is for workspace ${joined.workspace}, not ${s.body.ws}"), "the token template");
});
