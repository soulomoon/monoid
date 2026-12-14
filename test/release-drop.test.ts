import assert from "node:assert/strict";
import { test } from "node:test";
import { refusals } from "../scripts/release-drop.ts";

const feeds = {
  "win/latest.json": '{"version":"0.1.13817","url":"desktop/stillfail-0.1.13817-x64-win.exe"}',
  "win-arm64/latest.json": '{"version":"0.1.13991","url":"desktop/stillfail-0.1.13991-arm64-win.exe"}',
};

test("an installer no feed names may be deleted with its signature and raw form", () => {
  assert.deepEqual(refusals([
    "desktop/stillfail-0.1.13991-x64-win.exe",
    "desktop/stillfail-0.1.13991-x64-win.exe.sig",
    "desktop/stillfail-0.1.13991-x64-win.exe.raw.zst",
  ], feeds), []);
});

test("an installer a feed names is never deleted, nor what goes with it", () => {
  assert.deepEqual(refusals([
    "desktop/stillfail-0.1.13991-arm64-win.exe.sig",
    "desktop/stillfail-0.1.13817-x64-win.exe",
  ], feeds), [
    "desktop/stillfail-0.1.13991-arm64-win.exe.sig: win-arm64/latest.json names stillfail-0.1.13991-arm64-win.exe",
    "desktop/stillfail-0.1.13817-x64-win.exe: win/latest.json names stillfail-0.1.13817-x64-win.exe",
  ]);
});

test("only an installer's files are deleted, never a feed, a delta or the station's", () => {
  for (const name of ["win/latest.json", "desktop/stillfail-0.1.13991-x64-win.exe.from-13817.delta", "station/archive/stable/1-ab-x.tar.gz", "../desktop/stillfail-0.1.13991-x64-win.exe"]) {
    assert.equal(refusals([name], {}).length, 1, name);
  }
});
