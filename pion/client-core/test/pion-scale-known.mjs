// What pion-scale-gate.test.mjs finds over now (scripts/scale-gate.ts), each kept at the most its measure came to with a
// knob three times: `KNOWN_RUN` a defect found and not mended yet, `GROWS_RUN` a growth the product means, `FULLSCAN` a
// whole table read while a person waits; `WHY` what each statement they name is and who mends it. All only fall.
// PION_SCALE_PRINT=1 prints them as they would be.

/// `<way> | <knob> | <fingerprint> | <kind>`: the most of its measure with the knob three times.
export const KNOWN_RUN = {
  "archive | stations | 3cf891224572cdc2 | calls": 15,
  "archive | stations | cbf769503e95152e | calls": 15,
  "chats grouped | stations | 67fabeb8c86340ff | steps": 138,
  "chats grouped | stations | 67fabeb8c86340ff | stepsMax": 138,
  "chats grouped | stations | c27b1b70758d45ad | steps": 137,
  "chats grouped | stations | c27b1b70758d45ad | stepsMax": 137,
  "chats grouped | stations | c8b32b2cb609ee07 | steps": 138,
  "chats grouped | stations | c8b32b2cb609ee07 | stepsMax": 138,
  "chats mine | stations | 67fabeb8c86340ff | steps": 138,
  "chats mine | stations | 67fabeb8c86340ff | stepsMax": 138,
  "chats mine | stations | c27b1b70758d45ad | steps": 137,
  "chats mine | stations | c27b1b70758d45ad | stepsMax": 137,
  "chats mine | stations | c8b32b2cb609ee07 | steps": 138,
  "chats mine | stations | c8b32b2cb609ee07 | stepsMax": 138,
  "chats | stations | 67fabeb8c86340ff | steps": 138,
  "chats | stations | 67fabeb8c86340ff | stepsMax": 138,
  "chats | stations | c27b1b70758d45ad | steps": 137,
  "chats | stations | c27b1b70758d45ad | stepsMax": 137,
  "chats | stations | c8b32b2cb609ee07 | steps": 138,
  "chats | stations | c8b32b2cb609ee07 | stepsMax": 138,
  "chats | stations | cbf769503e95152e | calls": 15,
  "connect | chats | f8a1423f2dbf18c0 | steps": 1522,
  "connect | chats | f8a1423f2dbf18c0 | stepsMax": 1522,
  "fleet | chats | 27b20984e9467050 | steps": 529,
  "fleet | chats | 27b20984e9467050 | stepsMax": 632,
  "fleet | stations | 27b20984e9467050 | calls": 15,
  "fleet | stations | 7a00ead359814dd8 | calls": 15,
  "fleet | stations | a011e9354ec6a5d1 | steps": 791,
  "fleet | stations | a011e9354ec6a5d1 | stepsMax": 791,
  "modelCache | stations | * | perOutSteps": 11121,
  "modelCache | stations | 52d7e567bb4eb7e2 | stepsPerG": 9747,
  "modelCache/h6 | stations | 52d7e567bb4eb7e2 | steps": 9747,
  "modelCache/h6 | stations | 52d7e567bb4eb7e2 | stepsMax": 9747,
  "profilesOverview | stations | * | perOutSteps": 10122,
  "profilesOverview | stations | 52d7e567bb4eb7e2 | stepsPerG": 9747,
  "search | messages | 20b17f23098d5937 | calls": 8,
  "search | stations | 20b17f23098d5937 | calls": 15,
  "search | stations | bbab11d12e271074 | calls": 27,
  "search | stations | c98d03fcc610badc | calls": 24,
  "settings | stations | 42302604cbbbd0eb | steps": 481,
  "settings | stations | 42302604cbbbd0eb | stepsMax": 481,
  "stationMove chats most | stations | 0ef1b4a4a0feb376 | calls": 17,
  "stationMove chats | stations | * | perOutCalls": 23,
  "stationMove chats | stations | * | perOutSteps": 375,
  "stationMove station | stations | * | perOutCalls": 22,
  "stationMove station | stations | * | perOutSteps": 360,
  "stationMove | stations | * | perOutCalls": 23,
  "stationMove | stations | * | perOutSteps": 375,
  "tags | chats | c43da52527c35775 | stepsMax": 195,
  "tags | stations | c43da52527c35775 | calls": 15,
  "usageWorkload 30d | stations | * | perOutCalls": 8,
  "usageWorkload station | stations | * | perOutCalls": 8,
  "usageWorkload | stations | * | perOutCalls": 8,
};

/// The daily run checks each violation against its own 10x upper limit. Keys use the same format as KNOWN_RUN.
/// Remove entries that no longer fail. Each fingerprint needs an explanation and a mender in WHY.
export const KNOWN_TEN = {
  "archive | stations | 3cf891224572cdc2 | calls": 50,
  "archive | stations | cbf769503e95152e | calls": 50,
  "chats grouped | stations | 67fabeb8c86340ff | stepsPerG": 418,
  "chats grouped | stations | c27b1b70758d45ad | stepsPerG": 417,
  "chats grouped | stations | c8b32b2cb609ee07 | stepsPerG": 418,
  "chats mine | stations | * | perOutSteps": 50624,
  "chats mine | stations | 67fabeb8c86340ff | stepsPerG": 418,
  "chats mine | stations | c27b1b70758d45ad | stepsPerG": 417,
  "chats mine | stations | c8b32b2cb609ee07 | stepsPerG": 418,
  "chats | stations | * | perOutCalls": 108,
  "chats | stations | * | perOutSteps": 86693,
  "chats | stations | 67fabeb8c86340ff | stepsPerG": 418,
  "chats | stations | c27b1b70758d45ad | stepsPerG": 417,
  "chats | stations | c8b32b2cb609ee07 | stepsPerG": 418,
  "connect | chats | f8a1423f2dbf18c0 | steps": 5022,
  "connect | chats | f8a1423f2dbf18c0 | stepsMax": 5022,
  "fleet | chats | 27b20984e9467050 | steps": 1782,
  "fleet | chats | 27b20984e9467050 | stepsMax": 2124,
  "fleet | stations | 27b20984e9467050 | calls": 50,
  "fleet | stations | 27b20984e9467050 | stepsMax": 416,
  "fleet | stations | 7a00ead359814dd8 | calls": 50,
  "fleet | stations | a011e9354ec6a5d1 | steps": 2541,
  "fleet | stations | a011e9354ec6a5d1 | stepsMax": 2541,
  "modelCache | stations | * | perOutSteps": 32133,
  "modelCache | stations | 52d7e567bb4eb7e2 | stepsPerG": 32133,
  "modelCache/h6 | stations | * | perOutSteps": 32133,
  "modelCache/h6 | stations | 52d7e567bb4eb7e2 | stepsPerG": 32133,
  "otherPresets | stations | 183936e5fd467a1b | new": 13,
  "profile | stations | * | perOutSteps": 417,
  "profile | stations | 41bdb986ac5e58ef | stepsPerG": 417,
  "profilesOverview | stations | * | perOutSteps": 32133,
  "profilesOverview | stations | 52d7e567bb4eb7e2 | stepsPerG": 32133,
  "search | messages | 20b17f23098d5937 | calls": 8,
  "search | stations | 20b17f23098d5937 | calls": 43,
  "search | stations | bbab11d12e271074 | calls": 55,
  "search | stations | c98d03fcc610badc | calls": 80,
  "settings | stations | 42302604cbbbd0eb | steps": 1531,
  "settings | stations | 42302604cbbbd0eb | stepsMax": 1531,
  "stationMove chats most | stations | * | perOutCalls": 49,
  "stationMove chats most | stations | * | perOutSteps": 882,
  "stationMove chats | stations | * | perOutCalls": 49,
  "stationMove chats | stations | * | perOutSteps": 882,
  "stationMove station | stations | * | perOutCalls": 49,
  "stationMove station | stations | * | perOutSteps": 882,
  "stationMove | stations | * | perOutCalls": 49,
  "stationMove | stations | * | perOutSteps": 882,
  "tags | chats | c43da52527c35775 | steps": 344,
  "tags | chats | c43da52527c35775 | stepsMax": 411,
  "tags | stations | c43da52527c35775 | calls": 50,
  "usage | stations | * | perOutSteps": 215,
  "usage | stations | 13fc0b7b76050789 | stepsPerG": 98,
  "usage | stations | c14fb781a9157e72 | stepsPerG": 117,
  "usageWorkload 30d | stations | * | perOutCalls": 20,
  "usageWorkload 30d | stations | * | perOutSteps": 240,
  "usageWorkload station | stations | * | perOutCalls": 20,
  "usageWorkload station | stations | * | perOutSteps": 240,
  "usageWorkload | stations | * | perOutCalls": 20,
  "usageWorkload | stations | * | perOutSteps": 240,
};

export const GROWS_RUN = {};

export const FULLSCAN = {};

/// What each statement the tables name is (its fingerprint; `*` a whole way's), and who mends it.
export const WHY = {
  "*":
    "The journey's steps for each byte it sends grow with the chats or stations: led by 50dada2a314aba94 (the chat list's counts read over every chat of each station), not a defect of its own. Ten times: chats, chats mine, chats grouped (the counts read once a station: perOutCalls 108, 108, 109), modelCache/h6, usage (its statements' steps grow with the stations named), usageWorkload and its 30d and station kinds (steps 24 → 240), profile, stationMove chats most, under the bars at three times or judged on the other side of G_EDGE. Mender: the database performance line.",
  "0ef1b4a4a0feb376":
    "Run once a station or a row more as the data grows (station). Mender: the database performance line, ordering it by what core.held shows in use.",
  "13fc0b7b76050789":
    "Each named station's usage rollup (usage_rollup, address IN json_each): a run's steps grow with the workspace's stations (26 → 98 at ten times), under STEP_FREE at three. Mender: the database performance line.",
  "183936e5fd467a1b":
    "Whether a station's overview is readable as fitted (station_fit). otherPresets at fifty stations reads one station's fit again, which it does not at five: the stations' answer it lists them by (overview_fit.pion `choose_stations_answer`, cc_choose.pion `choose_rows`) keeps each station's row by its `row_versions`, and one of fifty moved after it was kept (inferred from the source, not traced); once, not growing past it. Mender: the Pion core line.",
  "20b17f23098d5937":
    "Run once a station or a row more as the data grows (chat). Mender: the database performance line, ordering it by what core.held shows in use.",
  "27b20984e9467050":
    "Its steps a run grow with the data (chat); run once a station or a row more as the data grows (chat). Ten times (fleet, stations): the most steps of one station's run (204 → 416), under SLACK and STEP_FREE at three times. Mender: the database performance line.",
  "3cf891224572cdc2":
    "Run once a station or a row more as the data grows (chat). Mender: the database performance line, ordering it by what core.held shows in use.",
  "41bdb986ac5e58ef":
    "Every station of the workspace read by its address range for a profile: a run's steps grow with the stations faster than the profile's output (57 → 417 for × 4.94), under the bar at three times. Mender: the database performance line.",
  "42302604cbbbd0eb":
    "Its steps a run grow with the data (station). Mender: the database performance line, ordering it by what core.held shows in use.",
  "52d7e567bb4eb7e2":
    "Its steps a run grow with the data (json_each, station). Ten times (modelCache/h6, stations): its steps a run (3351 → 32133) at an output grown by more than G_EDGE, judged by `stepsPerG` where three times judged `steps`. Mender: the database performance line.",
  "67fabeb8c86340ff":
    "Its steps a run grow with the data (draft, json_each). Ten times (chats, chats mine, chats grouped; stations): its steps a run (57 → 418) at an output grown by more than G_EDGE, judged by `stepsPerG` where three times judged `steps`. Mender: the database performance line.",
  "7a00ead359814dd8":
    "Run once a station or a row more as the data grows (chat). Mender: the database performance line, ordering it by what core.held shows in use.",
  "a011e9354ec6a5d1":
    "Per-station overview and kept profile row scan for fleet (`kept_stations_for_profiles`), linear in station count only (no per-profile json_each). Mender: the database performance line, ordering it by what core.held shows in use.",
  "bbab11d12e271074":
    "Run once a station or a row more as the data grows (draft). Mender: the database performance line, ordering it by what core.held shows in use.",
  "c14fb781a9157e72":
    "Which of the stations named are kept (station by kind, address IN json_each): a run's steps grow with the workspace's stations (27 → 117 at ten times), under STEP_FREE at three. Mender: the database performance line.",
  "c27b1b70758d45ad":
    "Its steps a run grow with the data (moved, json_each). Ten times (chats, chats mine, chats grouped; stations): its steps a run (57 → 418) at an output grown by more than G_EDGE, judged by `stepsPerG` where three times judged `steps`. Mender: the database performance line.",
  "c43da52527c35775":
    "Run once a station: the tags' counts of a station (chat_tag_station), read again for each of the workspace's stations, so its runs grow with them. Counted as read: a count or group over every chat of the station, by a covering index, so linear in that station's chats; to become a count kept as rows are written. Ten times (tags, chats): a run's steps (87 → 344) are the count over every chat of the station, under STEP_FREE at three times. Mender: the database performance line.",
  "c8b32b2cb609ee07":
    "Its steps a run grow with the data (changing, json_each). Ten times (chats, chats mine, chats grouped; stations): its steps a run (57 → 418) at an output grown by more than G_EDGE, judged by `stepsPerG` where three times judged `steps`. Mender: the database performance line.",
  "c98d03fcc610badc":
    "Run once a station or a row more as the data grows (moved). Mender: the database performance line, ordering it by what core.held shows in use.",
  "cbf769503e95152e":
    "Run once a station: whether a station's list is kept (list), read again for each of the workspace's stations, so its runs grow with them. Mender: the database performance line, ordering it by what core.held shows in use.",
  "f8a1423f2dbf18c0":
    "Its steps a run grow with the data (session). Mender: the database performance line, ordering it by what core.held shows in use.",
};
