// What scale-reads.test.ts finds over now (scripts/scale-gate.ts), each kept at the most its measure came to at three
// times the station: `KNOWN_RUN` a defect found and not mended yet (`<read> | station | * | pages`: the pages it touched
// cold), `GROWS_RUN` a growth the product means, `FULLSCAN` a whole table read while a device waits; `WHY` what each
// statement they name is and who mends it; `ANSWER_GROWS` the reads whose answer grows with the station, and why. All
// only fall. SCALE_READS_PRINT=1 prints them as they would be.

/// `<read> | station | <fingerprint> | <kind>`: the most of its measure at three times the station.
export const KNOWN_RUN: Record<string, number> = {
  "chatMarks | station | * | pages": 372,
  "chatMarks | station | 0ba2565fcc2c987c | steps": 5262,
  "chatMarks | station | 0ba2565fcc2c987c | stepsMax": 5262,
  "chatMarks | station | 99c89f91e99f910d | steps": 7061,
  "chatMarks | station | 99c89f91e99f910d | stepsMax": 7061,
  "chatMarks | station | e3224a784fd044e0 | steps": 4514,
  "chatMarks | station | e3224a784fd044e0 | stepsMax": 4514,
  "chatMarks | station | e9f68638db6ffd85 | steps": 7369,
  "chatMarks | station | e9f68638db6ffd85 | stepsMax": 7369,
  "chatMarks | station | 89ceec01536fdfff | steps": 2569,
  "chatMarks | station | 89ceec01536fdfff | stepsMax": 2569,
  "chatMarks | station | 1bece64ab1029aa2 | steps": 1368,
  "chatMarks | station | 1bece64ab1029aa2 | stepsMax": 1368,
  "chatMarks | station | 3151ed7eb1245907 | steps": 5708,
  "chatMarks | station | 3151ed7eb1245907 | stepsMax": 5708,
  "chatMarks | station | 4daf2f34ced0d5c5 | steps": 775,
  "chatMarks | station | 4daf2f34ced0d5c5 | stepsMax": 775,
  "chatMarks | station | a8350288862f585d | steps": 780,
  "chatMarks | station | a8350288862f585d | stepsMax": 780,
  "chatMarks | station | 680cde19871eaf8e | steps": 776,
  "chatMarks | station | 680cde19871eaf8e | stepsMax": 776,
  "chatMarks | station | 9d40629f0f79431b | steps": 776,
  "chatMarks | station | 9d40629f0f79431b | stepsMax": 776,
  "chatMarks | station | ae0497b08333943b | steps": 2733,
  "chatMarks | station | ae0497b08333943b | stepsMax": 2733,
  "chatMarks | station | d7e18ac7d395aa3c | steps": 1367,
  "chatMarks | station | d7e18ac7d395aa3c | stepsMax": 1367,
  "chatMarks | station | f674a9fce8e713e4 | steps": 3318,
  "chatMarks | station | f674a9fce8e713e4 | stepsMax": 3318,
  "searchChatList | station | * | pages": 703,
  "searchChatList | station | 867cc0924f3ede2c | steps": 199516,
  "searchChatList | station | 867cc0924f3ede2c | stepsMax": 199516,
  "searchChatList | station | 0b50e3cfe3d60dc6 | steps": 9006,
  "searchChatList | station | 0b50e3cfe3d60dc6 | stepsMax": 9006,
  "searchChatList | station | 3b4b61bd4ea98ad7 | steps": 9006,
  "searchChatList | station | 3b4b61bd4ea98ad7 | stepsMax": 9006,
  "sessionsAtWork | station | * | pages": 281,
  "sessionsAtWork | station | 35ccfaa0daad98c2 | steps": 8430,
  "sessionsAtWork | station | 35ccfaa0daad98c2 | stepsMax": 8430,
  "sharedOf | station | ipc-ask-bytes | steps": 7776,
  "usageWorkload | station | 01de48eaed2349b3 | steps": 4813,
  "usageWorkload | station | 01de48eaed2349b3 | stepsMax": 4813,
};

/// The daily run checks each violation against its own 10x upper limit. Keys use the same format as KNOWN_RUN.
/// Remove entries that no longer fail. Each fingerprint needs an explanation and a mender in WHY.
export const KNOWN_TEN: Record<string, number> = {
  "chatMarks | station | * | pages": 1191,
  "chatMarks | station | 0ba2565fcc2c987c | steps": 17512,
  "chatMarks | station | 0ba2565fcc2c987c | stepsMax": 17512,
  "chatMarks | station | 99c89f91e99f910d | steps": 23511,
  "chatMarks | station | 99c89f91e99f910d | stepsMax": 23511,
  "chatMarks | station | e3224a784fd044e0 | steps": 15014,
  "chatMarks | station | e3224a784fd044e0 | stepsMax": 15014,
  "chatMarks | station | e9f68638db6ffd85 | steps": 24519,
  "chatMarks | station | e9f68638db6ffd85 | stepsMax": 24519,
  "archiveLook | station | 5a4596b2c11cecbd | fullscan": 499,
  "archiveLook | station | 948d8e0e2e76ca23 | fullscan": 2,
  "changed chats | station | 3151ed7eb1245907 | fullscan": 499,
  "changed sharedChats | station | 3151ed7eb1245907 | fullscan": 499,
  "changed threads | station | 5a92f3ce6b49a27b | fullscan": 4999,
  "chatMarks | station | 89ceec01536fdfff | steps": 8519,
  "chatMarks | station | 89ceec01536fdfff | stepsMax": 8519,
  "chatMarks | station | 1bece64ab1029aa2 | steps": 4518,
  "chatMarks | station | 1bece64ab1029aa2 | stepsMax": 4518,
  "chatMarks | station | 3151ed7eb1245907 | fullscan": 499,
  "chatMarks | station | 3151ed7eb1245907 | steps": 19008,
  "chatMarks | station | 3151ed7eb1245907 | stepsMax": 19008,
  "chatMarks | station | 4daf2f34ced0d5c5 | steps": 2525,
  "chatMarks | station | 4daf2f34ced0d5c5 | stepsMax": 2525,
  "chatMarks | station | a8350288862f585d | steps": 2530,
  "chatMarks | station | a8350288862f585d | stepsMax": 2530,
  "chatMarks | station | 680cde19871eaf8e | steps": 2526,
  "chatMarks | station | 680cde19871eaf8e | stepsMax": 2526,
  "chatMarks | station | 9d40629f0f79431b | steps": 2526,
  "chatMarks | station | 9d40629f0f79431b | stepsMax": 2526,
  "chatMarks | station | ae0497b08333943b | steps": 9033,
  "chatMarks | station | ae0497b08333943b | stepsMax": 9033,
  "chatMarks | station | d7e18ac7d395aa3c | steps": 4517,
  "chatMarks | station | d7e18ac7d395aa3c | stepsMax": 4517,
  "chatMarks | station | f674a9fce8e713e4 | steps": 11018,
  "chatMarks | station | f674a9fce8e713e4 | stepsMax": 11018,
  "chats archived | station | 040e5703f35418a2 | fullscan": 4999,
  "chats archived | station | 7d84ac30a11bab4c | fullscan": 4999,
  "chats archived | station | ade3d86c9f7aedc3 | fullscan": 4999,
  "chats archived | station | d1f64df17eff7e82 | fullscan": 4999,
  "chats archived | station | dbab52dbdc3b393a | fullscan": 4999,
  "chats archived | station | f90ee8e090bb0438 | fullscan": 4999,
  "chats archived | station | fe4b6c3c4472e53d | fullscan": 4999,
  "chats | station | 3151ed7eb1245907 | fullscan": 499,
  "internalCardMessagePage | station | a5616f5e4815ea8e | fullscan": 18,
  "recentChatList | station | 2fda11798f46633f | fullscan": 9,
  "searchChatList | station | * | pages": 2339,
  "searchChatList | station | 867cc0924f3ede2c | fullscan": 4999,
  "searchChatList | station | 0b50e3cfe3d60dc6 | fullscan": 4999,
  "searchChatList | station | 3b4b61bd4ea98ad7 | fullscan": 4999,
  "searchChatList | station | 867cc0924f3ede2c | steps": 665016,
  "searchChatList | station | 867cc0924f3ede2c | stepsMax": 665016,
  "searchChatList | station | 0b50e3cfe3d60dc6 | steps": 30006,
  "searchChatList | station | 0b50e3cfe3d60dc6 | stepsMax": 30006,
  "searchChatList | station | 3b4b61bd4ea98ad7 | steps": 30006,
  "searchChatList | station | 3b4b61bd4ea98ad7 | stepsMax": 30006,
  "sessionsAtWork | station | * | pages": 936,
  "sessionsAtWork | station | 35ccfaa0daad98c2 | fullscan": 499,
  "sessionsAtWork | station | 35ccfaa0daad98c2 | steps": 28030,
  "sessionsAtWork | station | 35ccfaa0daad98c2 | stepsMax": 28030,
  "sharedOf | station | ipc-ask-bytes | steps": 26326,
  "threadList | station | 7d84ac30a11bab4c | fullscan": 4999,
  "threads | station | 5a92f3ce6b49a27b | fullscan": 4999,
  "usageWorkload | station | 01de48eaed2349b3 | steps": 16045,
  "usageWorkload | station | 01de48eaed2349b3 | stepsMax": 16045,
};

export const GROWS_RUN: Record<string, number> = {};

export const FULLSCAN: Record<string, number> = {
  "archiveLook | station | 5a4596b2c11cecbd | fullscan": 149,
  "archiveLook | station | 948d8e0e2e76ca23 | fullscan": 2,
  "changed chats | station | 3151ed7eb1245907 | fullscan": 149,
  "changed sharedChats | station | 3151ed7eb1245907 | fullscan": 149,
  "changed threads | station | 5a92f3ce6b49a27b | fullscan": 1499,
  "chatMarks | station | 3151ed7eb1245907 | fullscan": 149,
  "chats archived | station | 040e5703f35418a2 | fullscan": 1499,
  "chats archived | station | 7d84ac30a11bab4c | fullscan": 1499,
  "chats archived | station | ade3d86c9f7aedc3 | fullscan": 1499,
  "chats archived | station | d1f64df17eff7e82 | fullscan": 1499,
  "chats archived | station | dbab52dbdc3b393a | fullscan": 1499,
  "chats archived | station | f90ee8e090bb0438 | fullscan": 1499,
  "chats archived | station | fe4b6c3c4472e53d | fullscan": 1499,
  "chats | station | 3151ed7eb1245907 | fullscan": 149,
  "internalCardMessagePage | station | a5616f5e4815ea8e | fullscan": 18,
  "recentChatList | station | 2fda11798f46633f | fullscan": 9,
  "searchChatList | station | 867cc0924f3ede2c | fullscan": 1499,
  "searchChatList | station | 0b50e3cfe3d60dc6 | fullscan": 1499,
  "searchChatList | station | 3b4b61bd4ea98ad7 | fullscan": 1499,
  "sessionsAtWork | station | 35ccfaa0daad98c2 | fullscan": 149,
  "threadList | station | 7d84ac30a11bab4c | fullscan": 1499,
  "threads | station | 5a92f3ce6b49a27b | fullscan": 1499,
};

/// What each statement the tables name is (its fingerprint; `*` a whole read's), and who mends it.
export const WHY: Record<string, string> = {
  "*":
    "The read's statements or steps for each item it answers grow with the station. Mender: the database performance line.",
  "89ceec01536fdfff":
    "Its steps a run grow with the station (thread_sessions). Mender: the database performance line, ordering it by what core.held shows in use.",
  "01de48eaed2349b3":
    "Its steps a run grow with the station (turn_workload_ended, sessions). Mender: the database performance line, ordering it by what core.held shows in use.",
  "040e5703f35418a2":
    "Reads thread_state, merged whole (a full scan). In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "1bece64ab1029aa2":
    "Its steps a run grow with the station (chat_shares, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "2fda11798f46633f":
    "Reads recent_chat_rows whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "3151ed7eb1245907":
    "Reads sessions whole (a full scan); its steps a run grow with the station (sessions). Mender: the database performance line, ordering it by what core.held shows in use.",
  "35ccfaa0daad98c2":
    "Reads sessions, json_each whole (a full scan); its steps a run grow with the station (sessions, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "4daf2f34ced0d5c5":
    "Its steps a run grow with the station (muted_chats, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "a8350288862f585d":
    "Its steps a run grow with the station (opened_chats, sessions, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "5a4596b2c11cecbd":
    "Reads sessions whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "5a92f3ce6b49a27b":
    "Reads threads, reads whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "680cde19871eaf8e":
    "Its steps a run grow with the station (opened_chats, sessions, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "7d84ac30a11bab4c":
    "Reads threads, reads whole (a full scan): threadList by design (a device keeps the list whole). In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "948d8e0e2e76ca23":
    "Reads archive_mark_meta whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "9d40629f0f79431b":
    "Its steps a run grow with the station (reads, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "0ba2565fcc2c987c":
    "The latest turn of each listed session of the chats with no card, read at once by their keys (readops_chats last_turns_batch): its steps follow the chats listed, as chatMarks answers of each. Mender: the database performance line, paging chatMarks with its list.",
  "99c89f91e99f910d":
    "Each listed chat's waiting system card and first card and options, read at once by the chats' ids (chatmarks.pion CARDS_AT_ONCE_SQL): its steps follow the chats listed. Mender: the database performance line, paging chatMarks with its list.",
  "e3224a784fd044e0":
    "The viewer's keeps and dismissals of the listed chats, by their ids (chatmarks.pion DISMISSED_KEPT_SQL), never the viewer's whole history: its steps follow the chats listed. Mender: the database performance line, paging chatMarks with its list.",
  "e9f68638db6ffd85":
    "The listed chats' threads and who is in each, at once by their ids (chatmarks.pion MARKS_THREADS_SQL): its steps follow the chats listed. Mender: the database performance line, paging chatMarks with its list.",
  "a5616f5e4815ea8e":
    "Reads entries, page whole (a full scan). Mender: the database performance line, ordering it by what core.held shows in use.",
  "ade3d86c9f7aedc3":
    "Scans thread_state once and looks up each row in merged by thread and said_n. In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "ae0497b08333943b":
    "Its steps a run grow with the station (archive_suggestions, json_each, archive_verdicts). Mender: the database performance line, ordering it by what core.held shows in use.",
  "867cc0924f3ede2c":
    "searchChatList's scan: each chat in scope once, its narrow keys and its title words, latest and first words (merged), in no order and with no members, the matched ordered in memory. A search matches the words of every chat, so it reads threads and merged whole (a full scan); its steps a run grow with the station. Mender: the database performance line, with an index of the words searched.",
  "0b50e3cfe3d60dc6":
    "searchChatList's session titles, read whole once to match a search of every chat (sessions): two scans joined in memory cost less than a lookup of each member. Mender: the database performance line, with an index of the words searched.",
  "3b4b61bd4ea98ad7":
    "searchChatList's members of every chat, read whole once to match a search of every chat (thread_sessions), never a correlated subquery a chat. Mender: the database performance line, with an index of the words searched.",
  "d1f64df17eff7e82":
    "Reads deliveries, letter_deliveries whole (a full scan). In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "d7e18ac7d395aa3c":
    "Its steps a run grow with the station (pending_cards, json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "dbab52dbdc3b393a":
    "Reads thread_sessions whole (a full scan). In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "f674a9fce8e713e4":
    "Its steps a run grow with the station (threads, json_each, hidden_chats, shown_chats). Mender: the database performance line, ordering it by what core.held shows in use.",
  "f90ee8e090bb0438":
    "Reads thread_people whole (a full scan). In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "fe4b6c3c4472e53d":
    "Reads sessions whole (a full scan). In chats archived it is the archive read whole for cores from before its pages (`GET /chats?archived=1` without `page`, the old contract): the archive is most of the station, so a scan is its cheapest plan; current cores read it a page at a time. Mender: the station line, taking the read out with its old cores once OLDEST_CORE passes them.",
  "ipc-ask-bytes":
    "The first read a reader is given that uses Node's names, processes and client keys carries them whole (pool.ts give), once a reader; the reads after carry only what changed. Mender: the database performance line, ordering it by what core.held shows in use.",
};

export const ANSWER_GROWS: Record<string, string> = {
  "archiveLook":
    "The archive review's batch read of the chats to look at, every one past its idle time by design. 30 \u2192 130 items.",
  "changed chats":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 50 \u2192 150 items.",
  "changed sessions":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 50 \u2192 150 items.",
  "changed sharedChats":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 50 \u2192 150 items.",
  "changed threads":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 500 \u2192 1500 items.",
  "changed threads active":
    "A device's list of live chats' threads read whole by design: the device keeps it whole and reads it again by what changed (changed/*); it follows the live chats, never the archive. 50 \u2192 150 items.",
  "chats":
    "A device's interactive read answering every item of the station whole: a defect (to be paged). 50 \u2192 150 items.",
  "chats archived":
    "The archive whole, for cores from before its pages (GET /chats?archived=1 without page; current cores read it a page at a time, chats archived page): kept for them until OLDEST_CORE passes them. 450 \u2192 1350 items.",
  "outflowChats":
    "A batch read for Comma and the workspace's other stations, its window of a month whole by design, a page of 1000 at most. 500 \u2192 1000 items.",
  "sessions":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 50 \u2192 150 items.",
  "threadList":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 500 \u2192 1500 items.",
  "threads":
    "A device's list read whole by design: the device keeps the list whole and reads it again by what changed (changed/*). 500 \u2192 1500 items.",
  "threads active":
    "A device's list of live chats' threads read whole by design: the device keeps it whole and reads it again by what changed (changed/*); it follows the live chats, never the archive. 50 \u2192 150 items.",
};
