// What a device refusal is told as (devices/refusal-codes.ts): the words the station already writes, as a code beside
// them. Each sentence is taken from its real source (the check, the registry, the pairing commit, the adapters'
// throws), never typed again here, so a source that changes its words fails here instead of silently losing its code.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { deviceRefusal } from "../../shared/rig-form.ts";
import { AirPlayPairingManager } from "../src/devices/airplay/pairing.ts";
import { AirPlayError, type AirPlayAdapter } from "../src/devices/airplay/types.ts";
import { AndroidTvPairingManager, commitDeviceRebind } from "../src/devices/android-tv/pairing.ts";
import { AndroidTvError } from "../src/devices/android-tv/types.ts";
import { DEVICES_MAX, DeviceRegistry } from "../src/devices/registry.ts";
import { deviceErrorAnswer } from "../src/devices/module.ts";
import { deviceAttachCode, deviceErrorCode } from "../src/devices/refusal-codes.ts";

const PAT = { sub: "pat", email: "pat@example.com", name: "Pat" };
const base = { id: "0123456789abcdef", name: "cam", kind: "tcp", target: "192.168.1.20:554" };
const keyOf = (text: string) => deviceAttachCode(text)?.key;

test("the checks of a device's fields say their own key, the rest badDetails (real deviceRefusal)", () => {
  const say = (patch: Record<string, unknown>) => {
    const text = deviceRefusal({ ...base, ...patch });
    assert.ok(text !== null, JSON.stringify(patch));
    return deviceAttachCode(text);
  };
  assert.deepEqual(say({ name: "" }), { key: "station.refused.device.nameInvalid" });
  assert.deepEqual(say({ name: "x".repeat(81) }), { key: "station.refused.device.nameInvalid" });
  assert.deepEqual(say({ target: "a b" }), { key: "station.refused.device.targetInvalid" });
  assert.deepEqual(say({ target: "nohost" }), { key: "station.refused.device.tcpTarget" });
  assert.deepEqual(say({ target: "host:99999" }), { key: "station.refused.device.tcpPort" });
  assert.deepEqual(say({ kind: "serial", target: "ttyUSB0" }), { key: "station.refused.device.serialTarget" });
  assert.deepEqual(say({ kind: "airplay", target: "a/b" }), { key: "station.refused.device.airplayTarget" });
  assert.deepEqual(say({ kind: "android_tv", target: "a/b" }), { key: "station.refused.device.androidTvTarget" });
  for (const patch of [
    { id: "nope" },
    { kind: "usb" },
    { baud: 7 },
    { model: "x".repeat(121) },
    { kind: "airplay", target: "tv", protocols: ["x"] },
    { kind: "android_tv", target: "tv", protocols: ["x"] },
    { protocols: ["x"] },
    { paired: "yes" },
  ]) {
    assert.deepEqual(say(patch), { key: "station.refused.device.badDetails" }, JSON.stringify(patch));
  }
  assert.equal(deviceRefusal(base), null);
});

test("the registry's limit and a name taken say their keys with what they are about (real registry.add)", () => {
  const registry = new DeviceRegistry(new DatabaseSync(":memory:"));
  assert.ok(typeof registry.add("ws", PAT, { name: "cam", kind: "tcp", target: "10.0.0.1:80" }, 1) !== "string");
  const taken = registry.add("ws", PAT, { name: "CAM", kind: "tcp", target: "10.0.0.2:80" }, 2) as string;
  assert.deepEqual(deviceAttachCode(taken), { key: "station.refused.device.nameTaken", args: { name: "CAM" } });
  for (let n = 1; n < DEVICES_MAX; n++) assert.ok(typeof registry.add("ws", PAT, { name: `d${n}`, kind: "tcp", target: "10.0.0.3:80" }, 3) !== "string");
  const full = registry.add("ws", PAT, { name: "more", kind: "tcp", target: "10.0.0.4:80" }, 4) as string;
  assert.deepEqual(deviceAttachCode(full), { key: "station.refused.device.limit", args: { limit: DEVICES_MAX } });
});

test("a re-pairing's refusals say their keys (real commitDeviceRebind)", async () => {
  const registry = new DeviceRegistry(new DatabaseSync(":memory:"));
  const made = registry.add("ws", PAT, { name: "tv", kind: "android_tv", target: "192.168.1.52" }, 1);
  assert.ok(typeof made !== "string");
  let peeked: unknown = null;
  const managers = { airplay: {}, androidTv: { peekCredentials: () => peeked } } as any;
  const rebind = async () => {
    const res = await commitDeviceRebind(registry, managers, {} as any, "ws", made.id, "p");
    assert.equal(res.ok, false);
    return (res as { message: string }).message;
  };
  assert.deepEqual(deviceAttachCode(await rebind()), { key: "station.refused.device.pairSessionLost" });
  peeked = { identifier: "192.168.1.99", credentials: { x: 1 }, protocols: ["adb"] };
  assert.deepEqual(deviceAttachCode(await rebind()), { key: "station.refused.device.pairMismatch", args: { pairing: "192.168.1.99", device: "192.168.1.52" } });
  peeked = { identifier: "192.168.1.52", credentials: {}, protocols: ["adb"] };
  assert.deepEqual(deviceAttachCode(await rebind()), { key: "station.refused.device.pairNoCredentials" });
  assert.equal(keyOf("no such device on this station"), undefined);
  assert.equal(keyOf("only airplay and android_tv devices can be re-paired"), undefined);
});

test("an adapter's refusal says its key by its code and its words (real throws where they run without a device)", async () => {
  const lostAirPlay = await new AirPlayPairingManager({} as AirPlayAdapter).finish("ws", "nope", {}).catch((e: unknown) => e as AirPlayError);
  const lostAtv = await new AndroidTvPairingManager({} as any).finish("ws", "nope", {}).catch((e: unknown) => e as AndroidTvError);
  assert.ok(lostAirPlay instanceof AirPlayError && lostAtv instanceof AndroidTvError);
  assert.deepEqual(deviceErrorCode(lostAirPlay), { key: "station.refused.device.pairSessionLost" });
  assert.deepEqual(deviceErrorCode(lostAtv), { key: "station.refused.device.pairSessionLost" });

  const said = (code: string, message: string) => deviceErrorCode(new AndroidTvError(code, message));
  assert.deepEqual(said("invalid_pair_token", "ADB pairing session not found or expired"), { key: "station.refused.device.pairSessionLost" });
  assert.deepEqual(said("invalid_pair_token", "Remote v2 pairing session not found or expired"), { key: "station.refused.device.pairSessionLost" });
  assert.deepEqual(said("invalid_pin", "pairing code does not match; check the 6-character code on the TV"), { key: "station.refused.device.pinWrong" });
  assert.deepEqual(said("adb_missing", "adb is not installed on this station"), { key: "station.refused.device.adbMissing" });
  assert.deepEqual(said("adb_unauthorized", "TV ADB debugging is unauthorized; approve the prompt on the TV screen"), { key: "station.refused.device.adbUnauthorized" });
  assert.deepEqual(said("adb_unauthorized", "TV has not authorized USB/network debugging yet; click 'Always allow' on the TV screen and retry"), { key: "station.refused.device.adbUnauthorized" });
  assert.deepEqual(said("pyatv_missing", "pyatv is not installed on this station"), { key: "station.refused.device.pyatvMissing" });
  assert.deepEqual(said("pyatv_missing", "Python 3.9+ was not found on this station"), { key: "station.refused.device.pythonMissing" });
  assert.deepEqual(said("timeout", "timed out waiting for TV response"), { key: "station.refused.androidTv.timedOut" });
  assert.deepEqual(said("timeout", "timed out connecting to 192.168.1.5:6466"), { key: "station.refused.androidTv.timedOut" });
  assert.deepEqual(said("connect_failed", "failed to connect to 192.168.1.5:6466: connect ECONNREFUSED 192.168.1.5:6466"), {
    key: "station.refused.device.tvUnreachable",
    args: { host: "192.168.1.5", port: 6466 },
  });
  assert.deepEqual(said("connect_failed", "failed to connect to [::1]:6466: refused"), { key: "station.refused.device.tvUnreachable", args: { host: "[::1]", port: 6466 } });
});

test("words that are not exactly a listed refusal say no code (the shared catch's other words)", () => {
  const none = (code: string, message: string) => assert.equal(deviceErrorCode(new AndroidTvError(code, message)), undefined, `${code}: ${message}`);
  none("timeout", "adb shell timed out");
  assert.equal(deviceErrorCode(new AirPlayError("timeout", "airplay scan timed out after 5s")), undefined);
  none("timeout", "timed out connecting to the TV");
  none("connect_failed", "adb connect 192.168.1.5:5555 failed: refused");
  none("connect_failed", "adb device not ready (offline)");
  none("pair_failed", "certificate verify failed");
  none("adb_missing", "adb is somewhere else");
  none("invalid_pair_id", "something else");
  none("invalid_params", "pairId required");
  assert.equal(keyOf("a device with id x already exists"), undefined);
});

test("the answer keeps its members in order: error, errorCode, code; words with no code are as they were", () => {
  const body = (e: unknown) => {
    const a = deviceErrorAnswer(e);
    return { status: a.status, text: a.body.toString() };
  };
  assert.deepEqual(body(new AndroidTvError("invalid_pin", "pairing code does not match; check the 6-character code on the TV")), {
    status: 422,
    text: '{"error":"pairing code does not match; check the 6-character code on the TV","errorCode":{"key":"station.refused.device.pinWrong"},"code":"invalid_pin"}',
  });
  assert.deepEqual(body(new AirPlayError("timeout", "airplay scan timed out after 5s")), {
    status: 502,
    text: '{"error":"airplay scan timed out after 5s","code":"timeout"}',
  });
  assert.equal(body(new AndroidTvError("timeout", "timed out waiting for TV response")).text.includes('"errorCode":{"key":"station.refused.androidTv.timedOut"}'), true);
});
