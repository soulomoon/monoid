// What a backup-setting, restore or retire refusal is told as (replica/refusal-codes.ts): the code of the main line's
// words exactly; any other words (a config check's, a Pion-only sentence, a changed one) say text alone.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { applyBackupUpdate, normalizeS3Target } from "../src/replica/backup-config.ts";
import { CLASSIFIED_TEXTS, backupRefusalCode, restoreRefusalCode, retireRefusalCode } from "../src/replica/refusal-codes.ts";
import { NotEmpty } from "../src/replica/restore.ts";
import { code } from "../src/ops/notice-code.ts";

const k = (key: string) => code(`station.refused.${key}`);
const KEY = "0".repeat(64);
const target = (more: Record<string, unknown> = {}) => ({ id: "a", name: "a", endpoint: "https://s3.example.com", bucket: "bkt", accessKeyId: "k", secretAccessKey: "s", encryptionKey: KEY, ...more });
const said = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("did not throw");
};

test("a backup update's and an S3 test's refusals take their code from the words the station throws", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ endpoint: "" }, "copies.endpointRequired"],
    [{ endpoint: "not a url" }, "copies.endpointInvalid"],
    [{ endpoint: "http://s3.example.com" }, "copies.endpointHttps"],
    [{ endpoint: "https://s3.example.com/?x=1" }, "copies.endpointQuery"],
    [{ bucket: "A" }, "copies.bucketInvalid"],
    [{ name: "" }, "copies.targetNameRequired"],
    [{ accessKeyId: "" }, "copies.accessKeyRequired"],
    [{ secretAccessKey: "" }, "copies.secretKeyRequired"],
    [{ encryptionKey: "xyz" }, "copies.encryptionKeyInvalid"],
  ];
  for (const [more, key] of cases) assert.deepEqual(backupRefusalCode(said(() => normalizeS3Target(target(more), 7))), k(key), key);
  assert.deepEqual(backupRefusalCode(said(() => applyBackupUpdate({}, { uploadMbps: -1 }))), k("copies.uploadSpeedInvalid"));
  assert.deepEqual(backupRefusalCode(said(() => applyBackupUpdate({}, { s3: [target({ endpoint: undefined })] }))), k("copies.endpointRequired"));
});

test("a target's checks name no index, and the config file's own checks have none", () => {
  assert.deepEqual(backupRefusalCode("backup.s3[7].name is required"), k("copies.targetNameRequired"));
  assert.deepEqual(backupRefusalCode("backup.s3[12].secretAccessKey is required"), k("copies.secretKeyRequired"));
  assert.equal(backupRefusalCode("backup.uploadMbps must be a non-negative number (0: no limit)"), undefined);
  assert.equal(backupRefusalCode(said(() => applyBackupUpdate({}, { mode: "sometimes" }))), undefined);
  assert.equal(backupRefusalCode("s3.endpoint must not contain userinfo"), undefined);
  assert.equal(backupRefusalCode("backup.s3[x].name is required"), undefined);
  assert.equal(backupRefusalCode("something else"), undefined);
});

test("a restore's refusals: the station's own chats, one under way; the others none", () => {
  assert.deepEqual(restoreRefusalCode(new NotEmpty().message), k("copies.notEmpty"));
  assert.deepEqual(restoreRefusalCode("a restore is under way"), k("copies.restoreRunning"));
  assert.equal(restoreRefusalCode("a restore is already staged and waiting for restart"), undefined);
  assert.equal(restoreRefusalCode("not a copy's name"), undefined);
});

test("a retire refusal that says nothing is under way", () => {
  assert.deepEqual(retireRefusalCode("this station is not being retired from this workspace"), k("retire.notUnderway"));
  assert.equal(retireRefusalCode("it waits for the hand-over to be confirmed"), undefined);
});

test("every sentence the classifier takes is, word for word, in the station's source", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") && e.name !== "refusal-codes.ts" ? [join(dir, e.name)] : []));
  const source = files(new URL("../src", import.meta.url).pathname).map((f) => readFileSync(f, "utf8")).join("\n");
  for (const text of CLASSIFIED_TEXTS) assert.ok(source.includes(text), `not in src: ${text}`);
});
