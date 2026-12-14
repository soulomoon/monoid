// What pion/client-core/scripts/real-size-corpus.mjs takes of the TypeScript core and its real-size rig, every name of
// it, and from here alone: the script is JavaScript, read by no type check, so a change to the core that renames or
// takes away a name it reads is found here, by this package's typecheck, before it merges, and not first by main's
// scale-corpus.yml making the scale gate's corpus. What breaks it only as it runs is still found there.
export { current as currentLang, holdLanguage } from "../src/i18n.ts";
export { applyKeyed } from "../src/collections.ts";
export { MOVE_PAGE, MOVE_SHOWN_MOST, moveLimit } from "../src/move.ts";
export { Attend } from "../src/attend.ts";
export { askAnswers } from "../src/views/vault.ts";
export { keepOs } from "../src/station-os.ts";
export { fetchProjectsInfo } from "../src/views/projects.ts";
export { NET_EVERY_MS, StationTopics } from "../src/station/topics.ts";
export { Runner } from "../src/runtime.ts";
export { FakeHost, TestTime } from "../src/testing.ts";
export { OwnHeld, marksOf, mineFor, rowShared, rowWords, rowsMemo, rowsShared, sharedPlace } from "../src/station/rows-made.ts";
export { sidecarOf } from "../src/chat-row.ts";
export { digest } from "../src/digest.ts";
export { threadAfter } from "../src/station/thread-after.ts";
export { LAST_SEEN, chatPeekKey } from "../src/station/link.ts";
export { topicKey } from "../src/protocol.ts";
export { workloadWindow } from "../src/views/usage-workload.ts";
export { ASKED, CAUSES, LONG, WINDOWS, WINDOW_GROUPS, WINDOW_STEP, held, topicOf } from "./real-size-asked.ts";
export {
  CHANGELOG_DEVICE, CHANGELOG_SEEN, CHAT, CHAT_MESSAGES, JOB, JOB_LOG_LINES, LETTERS_COUNT, MOVES_ASKED, OUTLINED, PEOPLE, STATIONS, UP,
  changelogFeed, chatPage, devicesSaid, fixture, jobLogOf, jobsMoved, lettersHeld, thingsHeld, liveStepped, messageAdded, more, othersPresetsOf,
  outlinedEdit, outlinedRevision, outlinedSaid, outlinedWorking, records, screensMoved, screensOf, sessionMade, thingSaid, usageRead, workloadOf, cardCame,
  chatArchived, chatRenamed, DRIVE, driveAdded, SEARCH, subchatSearchOf,
  devicesAdded, hostReading, memberJoined, overviewMoved, quotaChanged, telegramMoved, netOf, resourcesOf,
  boardDraftsChanged, changelogReleased, othersPresetsChanged, presetRecordsChanged, presetsChanged,
} from "./real-size.ts";
