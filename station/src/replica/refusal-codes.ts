// What a backup-setting, restore or retire refusal is told as: the code of the words the station already wrote. The
// backup checks (`backup-config.ts`) are plain `Error`s that the config checks throw too, so they are coded here, at the
// three routes that answer them (api/routes/copies.ts), never at their throw sites. Each table is the main-line words
// exactly (a template by an anchored pattern): words not in it, or changed, say text alone, never a made-up code.
// The Pion twin is `pion/station-host/host_sessions/src/member_copies.pion`.
import { type NoticeCode, code } from "../ops/notice-code.ts";

const K = (key: string) => code(key);

const BACKUP_TEXTS = new Map<string, string>([
  ["s3.endpoint is required", "station.refused.copies.endpointRequired"],
  ["s3.endpoint must be a valid URL", "station.refused.copies.endpointInvalid"],
  ["s3.endpoint must use https:// (http:// is allowed only for loopback)", "station.refused.copies.endpointHttps"],
  ["s3.endpoint must not contain query or fragment", "station.refused.copies.endpointQuery"],
  ["s3.bucket must be a valid S3 bucket name (3-63 lowercase letters, digits, dots, or hyphens)", "station.refused.copies.bucketInvalid"],
  ["uploadMbps must be a non-negative number (0: no limit)", "station.refused.copies.uploadSpeedInvalid"],
]);
/// A target's own checks (`backup.s3[N].…`; N is not an argument).
const BACKUP_TARGET_TEXTS: [RegExp, string][] = [
  [/^backup\.s3\[\d+\]\.name is required$/, "station.refused.copies.targetNameRequired"],
  [/^backup\.s3\[\d+\]\.accessKeyId is required$/, "station.refused.copies.accessKeyRequired"],
  [/^backup\.s3\[\d+\]\.secretAccessKey is required$/, "station.refused.copies.secretKeyRequired"],
  [/^backup\.s3\[\d+\]\.encryptionKey must be a 64-character lowercase hex string$/, "station.refused.copies.encryptionKeyInvalid"],
];

/// The code of a backup settings update's or an S3 test's refusal text, or none.
export function backupRefusalCode(text: string): NoticeCode | undefined {
  const key = BACKUP_TEXTS.get(text) ?? BACKUP_TARGET_TEXTS.find(([re]) => re.test(text))?.[1];
  return key === undefined ? undefined : K(key);
}

const RESTORE_TEXTS = new Map<string, string>([
  ["this station has chats of its own: a copy is taken back only into a new one", "station.refused.copies.notEmpty"],
  ["a restore is under way", "station.refused.copies.restoreRunning"],
]);

/// The code of a restore's refusal text, or none.
export function restoreRefusalCode(text: string): NoticeCode | undefined {
  const key = RESTORE_TEXTS.get(text);
  return key === undefined ? undefined : K(key);
}

const NOT_UNDERWAY = "this station is not being retired from this workspace";

/// The code of a retire refusal's text, or none.
export function retireRefusalCode(text: string): NoticeCode | undefined {
  return text === NOT_UNDERWAY ? K("station.refused.retire.notUnderway") : undefined;
}

/// Every sentence the tables take as main's own, for the test that finds each in the station's source.
export const CLASSIFIED_TEXTS: string[] = [...BACKUP_TEXTS.keys(), ...RESTORE_TEXTS.keys(), NOT_UNDERWAY];
