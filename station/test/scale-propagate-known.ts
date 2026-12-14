// What scale-propagate.test.ts finds over now (scripts/scale-gate.ts), each kept at the most its measure came to at
// three times the station: `KNOWN_RUN` a defect found and not mended yet, `GROWS_RUN` a growth the product means,
// `FULLSCAN` a whole table read on the way; `WHY` what each statement they name is and who mends it. All only fall.
// SCALE_PROPAGATE_PRINT=1 prints them as they would be.

/// `a message, propagated | station | <fingerprint> | <kind>`: the most of its measure at three times the station.
export const KNOWN_RUN: Record<string, number> = {
  "a message, propagated | station | 0465627fcbc89c38 | calls": 6,
  "a message, propagated | station | 0465627fcbc89c38 | steps": 653,
  "a message, propagated | station | 0465627fcbc89c38 | stepsMax": 873,
  "a message, propagated | station | 0dea8900e70896a0 | calls": 6,
  "a message, propagated | station | 0dea8900e70896a0 | steps": 29270,
  "a message, propagated | station | 0dea8900e70896a0 | stepsMax": 39020,
  "a message, propagated | station | 1a1a33b839bb217e | calls": 7,
  "a message, propagated | station | e789e3453657ef3f | calls": 7,
  "a message, propagated | station | 2416fa2576982eaa | calls": 6,
  "a message, propagated | station | 2416fa2576982eaa | steps": 1035,
  "a message, propagated | station | 2416fa2576982eaa | stepsMax": 1387,
  "a message, propagated | station | 6749e1dcf039d100 | calls": 6,
  "a message, propagated | station | 6749e1dcf039d100 | steps": 64519,
  "a message, propagated | station | 6749e1dcf039d100 | stepsMax": 86018,
  "a message, propagated | station | 6da49407294bc3d9 | steps": 6020,
  "a message, propagated | station | 6da49407294bc3d9 | stepsMax": 6020,
  "a message, propagated | station | 6de94eeaba6c66d1 | calls": 7,
  "a message, propagated | station | 7949263a6856c79b | calls": 6,
  "a message, propagated | station | 7949263a6856c79b | steps": 29269,
  "a message, propagated | station | 7949263a6856c79b | stepsMax": 39019,
  "a message, propagated | station | 8626a2b7394ae052 | calls": 6,
  "a message, propagated | station | 8626a2b7394ae052 | steps": 14267,
  "a message, propagated | station | 8626a2b7394ae052 | stepsMax": 19017,
  "a message, propagated | station | 92389d1ea869911c | calls": 7,
  "a message, propagated | station | a3027bfc30bd3432 | calls": 6,
  "a message, propagated | station | a3027bfc30bd3432 | steps": 1733,
  "a message, propagated | station | a3027bfc30bd3432 | stepsMax": 2301,
  "a message, propagated | station | a3e15432f6313675 | new": 15090,
  "a message, propagated | station | bb4375a0ab197630 | calls": 7,
  "a message, propagated | station | c2a70d58c8381d03 | calls": 6,
  "a message, propagated | station | c2a70d58c8381d03 | steps": 19512,
  "a message, propagated | station | c2a70d58c8381d03 | stepsMax": 26012,
  "a message, propagated | station | ec7afd1d89688f7f | calls": 6,
  "a message, propagated | station | ec7afd1d89688f7f | steps": 12018,
  "a message, propagated | station | ec7afd1d89688f7f | stepsMax": 16018,
  "a message, propagated | station | ff28cd5a90c5234c | calls": 6,
  "a message, propagated | station | ff28cd5a90c5234c | steps": 27018,
  "a message, propagated | station | ff28cd5a90c5234c | stepsMax": 36017,
};

/// The daily run checks each violation against its own 10x upper limit. Keys use the same format as KNOWN_RUN.
/// Remove entries that no longer fail. Each fingerprint needs an explanation and a mender in WHY.
export const KNOWN_TEN: Record<string, number> = {
  "a message, propagated | station | 0465627fcbc89c38 | calls": 15,
  "a message, propagated | station | 0465627fcbc89c38 | steps": 869,
  "a message, propagated | station | 0465627fcbc89c38 | stepsMax": 873,
  "a message, propagated | station | 0dea8900e70896a0 | calls": 15,
  "a message, propagated | station | 0dea8900e70896a0 | steps": 39020,
  "a message, propagated | station | 0dea8900e70896a0 | stepsMax": 39020,
  "a message, propagated | station | 1a1a33b839bb217e | calls": 16,
  "a message, propagated | station | 2416fa2576982eaa | calls": 15,
  "a message, propagated | station | 2416fa2576982eaa | steps": 1381,
  "a message, propagated | station | 2416fa2576982eaa | stepsMax": 1387,
  "a message, propagated | station | 6749e1dcf039d100 | calls": 15,
  "a message, propagated | station | 6749e1dcf039d100 | steps": 86019,
  "a message, propagated | station | 6749e1dcf039d100 | stepsMax": 86019,
  "a message, propagated | station | 6da49407294bc3d9 | steps": 6020,
  "a message, propagated | station | 6da49407294bc3d9 | stepsMax": 6020,
  "a message, propagated | station | 6de94eeaba6c66d1 | calls": 16,
  "a message, propagated | station | 7949263a6856c79b | calls": 15,
  "a message, propagated | station | 7949263a6856c79b | steps": 39019,
  "a message, propagated | station | 7949263a6856c79b | stepsMax": 39019,
  "a message, propagated | station | 8626a2b7394ae052 | calls": 15,
  "a message, propagated | station | 8626a2b7394ae052 | steps": 19017,
  "a message, propagated | station | 8626a2b7394ae052 | stepsMax": 19017,
  "a message, propagated | station | 92389d1ea869911c | calls": 16,
  "a message, propagated | station | a3027bfc30bd3432 | calls": 15,
  "a message, propagated | station | a3027bfc30bd3432 | steps": 2301,
  "a message, propagated | station | a3027bfc30bd3432 | stepsMax": 2301,
  "a message, propagated | station | a3e15432f6313675 | new": 120441,
  "a message, propagated | station | bb4375a0ab197630 | calls": 16,
  "a message, propagated | station | c2a70d58c8381d03 | calls": 15,
  "a message, propagated | station | c2a70d58c8381d03 | steps": 26012,
  "a message, propagated | station | c2a70d58c8381d03 | stepsMax": 26012,
  "a message, propagated | station | e789e3453657ef3f | calls": 16,
  "a message, propagated | station | ec7afd1d89688f7f | calls": 15,
  "a message, propagated | station | ec7afd1d89688f7f | steps": 16018,
  "a message, propagated | station | ec7afd1d89688f7f | stepsMax": 16018,
  "a message, propagated | station | ff28cd5a90c5234c | calls": 15,
  "a message, propagated | station | ff28cd5a90c5234c | steps": 36018,
  "a message, propagated | station | ff28cd5a90c5234c | stepsMax": 36018,
};

export const GROWS_RUN: Record<string, number> = {};

export const FULLSCAN: Record<string, number> = {
};

/// What each statement the tables name is (its fingerprint; `*` the whole journey's), and who mends it.
export const WHY: Record<string, string> = {
  "0465627fcbc89c38":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "0dea8900e70896a0":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "1a1a33b839bb217e":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "2416fa2576982eaa":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "6749e1dcf039d100":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "6da49407294bc3d9":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "6de94eeaba6c66d1":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "7949263a6856c79b":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "8626a2b7394ae052":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "92389d1ea869911c":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "a3027bfc30bd3432":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "a3e15432f6313675":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "bb4375a0ab197630":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "c2a70d58c8381d03":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "e789e3453657ef3f":
    "The reader's schema check before each read (PRAGMA schema_version, its schema probes' cache since #11582, in place of the sqlite_master probes it took away), run once an outflowChats page read again: grows with the pages as 1a1a33b839bb217e does. Mender: the monitoring line, as 1a1a33b839bb217e.",
  "ec7afd1d89688f7f":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
  "ff28cd5a90c5234c":
    "Part of outflowChats, read again whole after a chat moves: the Comma statistics' fast rebuild (stats.ts, a second after the change) and each peer's read its whole 31-day window, this station's chats in it a page of 1000 at a time, so its runs and steps grow with the chats in the window while the change is one message. Mender: the monitoring line, moving the Comma statistics to an incremental read (the outflowChats profile's fix 2); until it lands this is known.",
};
