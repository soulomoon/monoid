// What a device refusal is told as: the code of the words the station already wrote. The adding and pairing checks
// return plain text (`registry.ts`, `android-tv/pairing.ts`, `client/core-ts/src/rig-form.ts` `deviceRefusal`) and the
// adapters throw `AirPlayError` / `AndroidTvError` with a `code` of their own, so the routes that write them out
// (`module.ts`) find the code here. Each table is the main-line words exactly (a template by an anchored pattern): words
// not in it, or changed, say text alone, never a made-up code (`adb x timed out`, `airplay x timed out after 5s`,
// `pair_failed`'s certificate words and the other `timeout` / `connect_failed` words have none). The Pion twins are
// `station_devices::device_refusal_key` and `host_devices::device_refusal_code`.
import { type NoticeCode, code, quote } from "../ops/notice-code.ts";
import { DEVICES_MAX } from "./registry.ts";

const K = (key: string, args?: Record<string, string | number>) => code(key, args);

/// What adding or re-pairing a device refuses with, by words: the checks of `deviceRefusal`, one key for the ones people
/// can fix at a field, and `badDetails` for the rest.
const FIELD_TEXTS = new Map<string, string>([
  ["a device has a name, up to 80 characters", "station.refused.device.nameInvalid"],
  ["target: what it is reached at, with no spaces", "station.refused.device.targetInvalid"],
  ["a tcp device's target is host:port", "station.refused.device.tcpTarget"],
  ["a tcp device's port is 1 to 65535", "station.refused.device.tcpPort"],
  ["a serial device's target is its path (/dev/…) or COMn", "station.refused.device.serialTarget"],
  ["an airplay device's target is a device identifier, hostname or IP", "station.refused.device.airplayTarget"],
  ["an android_tv device's target is an IP, hostname or host:port", "station.refused.device.androidTvTarget"],
  ["a device has an id of 16 hex digits", "station.refused.device.badDetails"],
  ["kind: adb, tcp, serial, airplay or android_tv", "station.refused.device.badDetails"],
  ["baud: 50 to 4000000", "station.refused.device.badDetails"],
  ["model: up to 120 characters", "station.refused.device.badDetails"],
  ["protocols: up to 3 distinct values from airplay, companion or raop", "station.refused.device.badDetails"],
  ["protocols: up to 2 distinct values from atv_remote or adb", "station.refused.device.badDetails"],
  ["protocols is only supported for airplay and android_tv devices", "station.refused.device.badDetails"],
  ["paired: boolean", "station.refused.device.badDetails"],
  ["invalid or incomplete pairing session (pairId)", "station.refused.device.pairSessionLost"],
  ["re-pairing produced no credentials; existing device credentials were kept", "station.refused.device.pairNoCredentials"],
]);
const LIMIT = `a station holds ${DEVICES_MAX} devices at most`;
const NAME_TAKEN = /^a device named ([\s\S]+) is attached here already$/;
const PAIR_MISMATCH = /^pairing session target \(([\s\S]*)\) does not match device target \(([\s\S]*)\)$/;

/// The code of what adding or re-pairing a device said (`registry.add`, `commitAnyDeviceAdd`, `commitDeviceRebind`), or none.
export function deviceAttachCode(text: string): NoticeCode | undefined {
  const key = FIELD_TEXTS.get(text);
  if (key !== undefined) return K(key);
  if (text === LIMIT) return K("station.refused.device.limit", { limit: DEVICES_MAX });
  const name = NAME_TAKEN.exec(text)?.[1];
  if (name !== undefined) return K("station.refused.device.nameTaken", { name: quote(name) });
  const pair = PAIR_MISMATCH.exec(text);
  if (pair !== null) return K("station.refused.device.pairMismatch", { pairing: quote(pair[1]!), device: quote(pair[2]!) });
  return undefined;
}

const PAIR_LOST = new Set([
  "pairing session not found or expired",
  "ADB pairing session not found or expired",
  "Remote v2 pairing session not found or expired",
]);
const ADB_UNAUTHORIZED = new Set([
  "TV has not authorized USB/network debugging yet; click 'Always allow' on the TV screen and retry",
  "TV ADB debugging is unauthorized; approve the prompt on the TV screen",
]);
const TV_NO_ANSWER = /^timed out connecting to \S+:\d+$/;
const TV_UNREACHABLE = /^failed to connect to (\S+):(\d+): /;

/// The code of what an adapter threw (its `code` and its words), or none.
export function deviceErrorCode(err: { code: string; message: string }): NoticeCode | undefined {
  const { code: why, message } = err;
  switch (why) {
    case "invalid_pin":
      return K("station.refused.device.pinWrong");
    case "adb_missing":
      return message === "adb is not installed on this station" ? K("station.refused.device.adbMissing") : undefined;
    case "adb_unauthorized":
      return ADB_UNAUTHORIZED.has(message) ? K("station.refused.device.adbUnauthorized") : undefined;
    case "invalid_pair_id":
    case "invalid_pair_token":
      return PAIR_LOST.has(message) ? K("station.refused.device.pairSessionLost") : undefined;
    case "pyatv_missing":
      return message === "Python 3.9+ was not found on this station"
        ? K("station.refused.device.pythonMissing")
        : message === "pyatv is not installed on this station"
        ? K("station.refused.device.pyatvMissing")
        : undefined;
    case "timeout":
      return message === "timed out waiting for TV response" || TV_NO_ANSWER.test(message) ? K("station.refused.androidTv.timedOut") : undefined;
    case "connect_failed": {
      const at = TV_UNREACHABLE.exec(message);
      return at === null ? undefined : K("station.refused.device.tvUnreachable", { host: quote(at[1]!), port: Number(at[2]) });
    }
    default:
      return undefined;
  }
}
