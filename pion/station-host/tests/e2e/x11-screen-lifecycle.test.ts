// The member door and native screen helper on an Xvfb started solely for this test.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { mbStationBinary } from "../../../../station/test/mb-harness.ts";

const station = mbStationBinary();
const mesh = process.env.STILLFAIL_MESH_NATIVE;
const helper = process.env.STILLFAIL_SCREEN_LINUX;
const skip = process.platform !== "linux" || !station || !mesh || !helper
  ? "requires the Pion station, mesh addon and Linux screen helper under Xvfb" : false;

test("repeated X11 JPEG and H.264 views release their readers and end when the display disappears",
  { skip, timeout: 90_000 }, async () => {
    const run = promisify(execFile);
    const registry = fileURLToPath(new URL("../device_registry.mjs", import.meta.url));
    const { stdout } = await run(process.execPath, [registry, station!, mesh!, helper!], {
      env: { ...process.env, STILLFAIL_TEST_WAYLAND: "", STILLFAIL_TEST_X11_LIFECYCLE: "1" },
      maxBuffer: 1024 * 1024,
      timeout: 85_000,
    });
    assert.match(stdout, /20 JPEG and 20 H\.264 views closed without capture processes/);
    assert.match(stdout, /A terminated X server ended both live codecs and refused new capture/);
  });
