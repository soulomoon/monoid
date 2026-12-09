/* Which core an app that carries both runs (`STILLFAIL_CORE=dual`: the pure-Pion core, `pion/client-core`, beside the
 * TypeScript one in Hermes, `client/hermes-host`), chosen once a process, and the way back to Hermes when the Pion
 * core does not come up: one crash, hang or `fatal` before it is healthy and this build runs Hermes from then on.
 *
 * What is kept is one small file, `<data_dir>/core_mode`, ASCII `key=value` lines, replaced whole (a temporary file
 * written, synced and renamed over it, then its directory synced; on Windows `MoveFileExW` write-through):
 *
 *   want=default|pion|ts     the person's switch (设置 › 实验性功能): default is Hermes on both channels until multi-account
 *                            Pion core lands (pion opts in)
 *   pending=0|1              a Pion core started and not yet healthy: found set as a process starts, the last one died
 *   pending_ver=<build>      the build that started it ("" from before it was kept): another build's is stale, never
 *                            this build's crash
 *   fallback_ver=<build>     the build that fell back to Hermes ("" none); that build runs Hermes until switched on
 *   fallback_reason=none|crash|hang|fatal
 *   notice_shown=0|1         whether the person was told of that fallback
 *
 * No signal or crash handler is involved: a process that dies before its core is healthy leaves `pending=1` behind,
 * read by the next. Healthy is the UI's `boot_ready` (its accounts read, no `fatal`) and 10 s alive after it, kept
 * once `pending` is cleared in the file (a write that fails is tried again; the process stays pending till then); no
 * `boot_ready` within 8 s of the app in front since its own start of the core (the time behind not counted) is a
 * hang. A clean stop clears `pending`, so a push's short run or a quick exit never falls back.
 *
 * `core_mode_switch.c` is pure C on the system's headers; `core_mode_switch_test.c` runs every transition on a test
 * clock. The process-wide part (`core_mode_rt_*`: the choice kept, the watchdog's thread) is POSIX; a Windows host
 * would drive `core_mode_rt_tick` from its own timer. */
#ifndef STILLFAIL_CORE_MODE_SWITCH_H
#define STILLFAIL_CORE_MODE_SWITCH_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define CORE_MODE_FILE "core_mode"
/* (a build's name as kept: its versionCode, or any short name of letters, digits, `.`, `_`, `-`) */
#define CORE_MODE_VER_MAX 64
/* no `boot_ready` this long after the app started the Pion core: a hang */
#define CORE_MODE_HANG_MS 8000
/* alive this long after `boot_ready` with no `fatal`: healthy */
#define CORE_MODE_HEALTHY_MS 10000
/* how often whether the app is in front is looked at while a hang is counted (in front, behind) */
#define CORE_MODE_FRONT_LOOK_MS 1000
#define CORE_MODE_BEHIND_LOOK_MS 4000
/* health not kept (the file not written): tried again after this */
#define CORE_MODE_COMMIT_AGAIN_MS 1000

typedef enum { CORE_ENGINE_TS = 0, CORE_ENGINE_PION = 1 } core_engine;
typedef enum { CORE_WANT_DEFAULT = 0, CORE_WANT_PION = 1, CORE_WANT_TS = 2 } core_want;
typedef enum { CORE_REASON_NONE = 0, CORE_REASON_CRASH = 1, CORE_REASON_HANG = 2, CORE_REASON_FATAL = 3 } core_reason;

typedef struct {
  core_want want;
  int pending;
  char pending_ver[CORE_MODE_VER_MAX];
  char fallback_ver[CORE_MODE_VER_MAX];
  core_reason fallback_reason;
  int notice_shown;
} core_mode_state;

/* What `core_mode_rt_status` answers, a bit each. */
#define CORE_MODE_SUPPORTED 1     /* this app carries both cores */
#define CORE_MODE_ACTIVE_PION 2   /* this process runs the Pion core */
#define CORE_MODE_ON 4            /* the next start runs the Pion core (the switch as shown) */
#define CORE_MODE_FELL_BACK 8     /* this build fell back to Hermes */
#define CORE_MODE_NOTICE 16       /* ...this process runs Hermes for it, and the person was not told yet */
#define CORE_MODE_FORCED 32       /* STILLFAIL_CORE_RUNTIME chose for this process */

void core_mode_state_default(core_mode_state *s);
const char *core_mode_reason_name(core_reason r);
/* `buf`'s `len` bytes read into `out`: 0, or -1 when they are not a file this wrote (`out` then the defaults). */
int core_mode_parse(const char *buf, size_t len, core_mode_state *out);
/* `s` written into `buf` (NUL-terminated): its length, or -1 when it does not fit or is not a state. */
int core_mode_format(const core_mode_state *s, char *buf, size_t cap);
/* `<dir>/core_mode` read: 1, 0 where there is none, -1 where it cannot be read or is not one (`out` the defaults). */
int core_mode_load(const char *dir, core_mode_state *out);
/* `s` written whole to `<dir>/core_mode`: 0, or -1 (nothing replaced). */
int core_mode_store(const char *dir, const core_mode_state *s);

/* Which core a process runs, from what is kept and `env_override` (`STILLFAIL_CORE_RUNTIME`: "ts" or "pion" decide
 * alone and write nothing). Choosing Pion writes `pending=1` first: where it cannot, Hermes. A `pending` found set falls
 * back (`crash`) for `build` (one another build left is stale: cleared, this build tries); one left where Hermes is
 * chosen is cleared too, so a switch turned on later never reads it as a crash. `*forced` (may be NULL) set where
 * `env_override` chose. */
core_engine core_mode_decide(const char *dir, const char *build, int is_beta, const char *env_override, int *forced);

#ifndef _WIN32
/* ── The process's choice and watchdog (one a process; every call takes one lock, every write is under it) ── */

/* The monotonic clock in ms, and whether the app is in front (a hang is counted only then; NULL: always). */
typedef int64_t (*core_mode_clock_fn)(void);
typedef int (*core_mode_front_fn)(void);

/* Chosen once (later calls answer the first's choice). */
core_engine core_mode_rt_choose(const char *dir, const char *build, int is_beta, const char *env_override);
/* -1 until chosen, else the engine. */
int core_mode_rt_engine(void);
/* Where the switch is kept and this build's name, for a process the environment chose for (chosen with neither, so
 * nothing was read): the settings' switch keeps working there. Nothing where they are known already. */
void core_mode_rt_place(const char *dir, const char *build);
/* Whether STILLFAIL_CORE_RUNTIME chose and the place is not known yet. */
int core_mode_rt_needs_place(void);
/* The Pion core started (`foreground`: by the app itself, which then must say `boot_ready`). */
void core_mode_rt_pion_started(int foreground);
/* Background-only Pion core answered a live request: clear disk `pending` while keeping `fatal`/foreground checks armed. */
void core_mode_rt_background_ready(void);
/* Foreground UI (`invar_main`) entered: synchronize with background clears and re-record disk `pending=1` before UI runs. */
void core_mode_rt_foreground_enter(void);
void core_mode_rt_boot_ready(void);
void core_mode_rt_fatal(void);
/* The Pion core stopped cleanly. */
void core_mode_rt_stopped(void);
int core_mode_rt_status(void);
/* The person's switch: 0, or -1 where it could not be kept. */
int core_mode_rt_set(int on);
void core_mode_rt_notice_seen(void);
/* This build's fallback as JSON (`{"reason":"crash","build":"8123"}`), "" where none: into `buf`, its length. */
size_t core_mode_rt_fallback(char *buf, size_t cap);
void core_mode_rt_front(core_mode_front_fn front);
/* What is due at `now` done (a hang said, health committed): the next time to look, or -1 for none. */
int64_t core_mode_rt_tick(int64_t now);

/* Tests: the clock and no thread of its own (`core_mode_rt_tick` driven by hand), and everything forgotten. */
void core_mode_rt_test_clock(core_mode_clock_fn clock);
void core_mode_rt_reset(void);
#endif

#ifdef __cplusplus
}
#endif

#endif
