/* Every transition of core_mode_switch.c on a test clock, in a directory of its own: the kept file's format and its
 * refusals, the choice a process makes (a channel's default, the switch, a crash's fallback, a new build trying again,
 * STILLFAIL_CORE_RUNTIME, a file not this one's or a directory that refuses writes), and the watchdog's (8 s with no
 * `boot_ready` while in front, health 10 s after it, `fatal`, a clean stop, a push's short run).
 *
 *   cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined -Ipion/app/native \
 *     pion/app/native/core_mode_switch_test.c -lpthread -o /tmp/core_mode_switch_test && /tmp/core_mode_switch_test */
#define _GNU_SOURCE
#include "core_mode_switch.c"

#include <assert.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int64_t g_now;
static int64_t test_clock(void) { return g_now; }
static int g_front = 1;
static int g_front_asks;
static int test_front(void) {
  g_front_asks++;
  return g_front;
}

static char g_base[256];
static int g_dirs;

/* A new data directory of its own. */
static const char *fresh_dir(void) {
  static char dir[512];
  snprintf(dir, sizeof dir, "%s/d%d", g_base, ++g_dirs);
  assert(mkdir(dir, 0700) == 0);
  return dir;
}

static core_mode_state kept(const char *dir) {
  core_mode_state s;
  assert(core_mode_load(dir, &s) == 1);
  return s;
}

static int file_exists(const char *dir) {
  char p[600];
  snprintf(p, sizeof p, "%s/%s", dir, CORE_MODE_FILE);
  struct stat st;
  return stat(p, &st) == 0;
}

static void put_raw(const char *dir, const char *text) {
  char p[600];
  snprintf(p, sizeof p, "%s/%s", dir, CORE_MODE_FILE);
  FILE *f = fopen(p, "wb");
  assert(f);
  fputs(text, f);
  fclose(f);
}

static void put(const char *dir, core_want want, int pending, const char *ver, core_reason why, int shown) {
  core_mode_state s;
  core_mode_state_default(&s);
  s.want = want;
  s.pending = pending;
  snprintf(s.fallback_ver, sizeof s.fallback_ver, "%s", ver);
  s.fallback_reason = why;
  s.notice_shown = shown;
  assert(core_mode_store(dir, &s) == 0);
}

/* A new process: its choice and watchdog forgotten, the test clock at 0, in front. */
static void new_process(void) {
  core_mode_rt_reset();
  core_mode_rt_test_clock(test_clock);
  core_mode_rt_front(test_front);
  g_now = 0;
  g_front = 1;
  g_front_asks = 0;
}

static void test_format(void) {
  core_mode_state s, r;
  core_mode_state_default(&s);
  s.want = CORE_WANT_PION;
  s.pending = 1;
  snprintf(s.fallback_ver, sizeof s.fallback_ver, "8123");
  s.fallback_reason = CORE_REASON_HANG;
  s.notice_shown = 1;
  char buf[256];
  int n = core_mode_format(&s, buf, sizeof buf);
  assert(n > 0);
  snprintf(s.pending_ver, sizeof s.pending_ver, "8124");
  n = core_mode_format(&s, buf, sizeof buf);
  assert(strcmp(buf, "want=pion\npending=1\npending_ver=8124\nfallback_ver=8123\nfallback_reason=hang\nnotice_shown=1\n") == 0);
  assert(core_mode_parse(buf, (size_t)n, &r) == 0);
  assert(r.want == CORE_WANT_PION && r.pending == 1 && strcmp(r.fallback_ver, "8123") == 0 &&
         strcmp(r.pending_ver, "8124") == 0 && r.fallback_reason == CORE_REASON_HANG && r.notice_shown == 1);
  /* (too small a buffer: refused, never cut) */
  assert(core_mode_format(&s, buf, 10) == -1);
  /* keys of a newer build's are read as none; missing keys are the defaults; a last line without its newline */
  static const char newer[] = "want=ts\nfuture_key=whatever\npending=0";
  assert(core_mode_parse(newer, sizeof newer - 1, &r) == 0);
  assert(r.want == CORE_WANT_TS && r.pending == 0 && r.fallback_ver[0] == '\0' && r.fallback_reason == CORE_REASON_NONE);
  /* what this never wrote is refused, the defaults given */
  static const char *bad[] = {"", "want", "want=maybe\n", "pending=2\n", "pending=\n", "notice_shown=yes\n",
                              "fallback_ver=81 23\n", "fallback_ver=../x\n", "fallback_reason=boom\n",
                              "pending_ver=a/b\n"};
  for (size_t i = 0; i < sizeof bad / sizeof bad[0]; i++) {
    r.want = CORE_WANT_PION;
    assert(core_mode_parse(bad[i], strlen(bad[i]), &r) == -1);
    assert(r.want == CORE_WANT_DEFAULT && r.pending == 0);
  }
  char longer[CORE_MODE_VER_MAX + 32];
  memset(longer, 0, sizeof longer);
  memcpy(longer, "fallback_ver=", 13);
  memset(longer + 13, '7', CORE_MODE_VER_MAX);
  assert(core_mode_parse(longer, strlen(longer), &r) == -1);
  char huge[CORE_MODE_FILE_MAX + 2];
  memset(huge, '\n', sizeof huge);
  assert(core_mode_parse(huge, sizeof huge, &r) == -1);
  /* a state that is not one is never written */
  memset(s.fallback_ver, 'x', sizeof s.fallback_ver);
  assert(core_mode_format(&s, buf, sizeof buf) == -1);
}

static void test_decide(void) {
  int forced = -1;
  /* both channels' default: Hermes, nothing written */
  const char *d = fresh_dir();
  assert(core_mode_decide(d, "8123", 1, NULL, &forced) == CORE_ENGINE_TS && forced == 0);
  assert(!file_exists(d));
  assert(core_mode_decide(d, "8123", 0, NULL, &forced) == CORE_ENGINE_TS && forced == 0);
  assert(!file_exists(d));
  /* a beta upgrade from a build that left `want=default` falls straight back to Hermes (and clears any stale pending) */
  put(d, CORE_WANT_DEFAULT, 1, "", CORE_REASON_NONE, 0);
  assert(core_mode_decide(d, "8124", 1, NULL, &forced) == CORE_ENGINE_TS && forced == 0);
  core_mode_state s = kept(d);
  assert(s.want == CORE_WANT_DEFAULT && s.pending == 0 && s.fallback_ver[0] == '\0');

  /* switched on by the person (`want=pion`): Pion, `pending` written first */
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_decide(d, "8123", 1, NULL, &forced) == CORE_ENGINE_PION && forced == 0);
  s = kept(d);
  assert(s.pending == 1 && strcmp(s.pending_ver, "8123") == 0 && s.want == CORE_WANT_PION && s.fallback_ver[0] == '\0');
  /* the process died before healthy: the next falls back for this build (crash), switch shown off, person to be told */
  assert(core_mode_decide(d, "8123", 1, NULL, &forced) == CORE_ENGINE_TS);
  s = kept(d);
  assert(s.pending == 0 && strcmp(s.fallback_ver, "8123") == 0 && s.fallback_reason == CORE_REASON_CRASH && s.notice_shown == 0);
  assert(s.want == CORE_WANT_TS);
  /* this build and a newer build stay on Hermes until turned on again, writing nothing */
  assert(core_mode_decide(d, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);
  assert(core_mode_decide(d, "8124", 1, NULL, NULL) == CORE_ENGINE_TS);
  assert(kept(d).pending == 0);

  /* 8123's Pion core died, then the app was updated to 8124 before it started again: 8124 tries, never blamed */
  d = fresh_dir();
  put(d, CORE_WANT_PION, 1, "", CORE_REASON_NONE, 0);
  {
    core_mode_state p = kept(d);
    snprintf(p.pending_ver, sizeof p.pending_ver, "8123");
    assert(core_mode_store(d, &p) == 0);
  }
  assert(core_mode_decide(d, "8124", 1, NULL, NULL) == CORE_ENGINE_PION);
  s = kept(d);
  assert(s.pending == 1 && strcmp(s.pending_ver, "8124") == 0 && s.fallback_ver[0] == '\0' && s.fallback_reason == CORE_REASON_NONE);
  /* (a `pending` kept before its build was: taken as this build's) */
  d = fresh_dir();
  put_raw(d, "want=pion\npending=1\nfallback_ver=\nfallback_reason=none\nnotice_shown=0\n");
  assert(core_mode_decide(d, "8124", 1, NULL, NULL) == CORE_ENGINE_TS);
  assert(kept(d).fallback_reason == CORE_REASON_CRASH);

  /* stable opted in (`want=pion`): Pion; its crash turns the switch off, and a new build stays off */
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_decide(d, "8123", 0, NULL, NULL) == CORE_ENGINE_PION);
  assert(core_mode_decide(d, "8123", 0, NULL, NULL) == CORE_ENGINE_TS);
  s = kept(d);
  assert(s.want == CORE_WANT_TS && s.fallback_reason == CORE_REASON_CRASH && strcmp(s.fallback_ver, "8123") == 0);
  assert(core_mode_decide(d, "8124", 0, NULL, NULL) == CORE_ENGINE_TS);
  /* switched off on a beta: Hermes */
  d = fresh_dir();
  put(d, CORE_WANT_TS, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_decide(d, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);

  /* STILLFAIL_CORE_RUNTIME decides alone and writes nothing, even over a fallback or a `pending` */
  d = fresh_dir();
  put(d, CORE_WANT_DEFAULT, 1, "8123", CORE_REASON_HANG, 0);
  assert(core_mode_decide(d, "8123", 1, "pion", &forced) == CORE_ENGINE_PION && forced == 1);
  assert(core_mode_decide(d, "8123", 1, "ts", &forced) == CORE_ENGINE_TS && forced == 1);
  s = kept(d);
  assert(s.pending == 1 && s.fallback_reason == CORE_REASON_HANG);
  assert(core_mode_decide(d, "8124", 0, "pion", NULL) == CORE_ENGINE_PION);
  /* (anything else is no override) */
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_decide(d, "8123", 1, "", &forced) == CORE_ENGINE_PION && forced == 0);

  /* a file this did not write: Hermes this time, the defaults kept in its place, then default (Hermes) again */
  d = fresh_dir();
  put_raw(d, "garbage without equals\n");
  assert(core_mode_decide(d, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);
  s = kept(d);
  assert(s.want == CORE_WANT_DEFAULT && s.pending == 0);
  assert(core_mode_decide(d, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);

  /* no directory, no build, a build's name that cannot be kept: Hermes */
  assert(core_mode_decide(NULL, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);
  d = fresh_dir();
  assert(core_mode_decide(d, NULL, 1, NULL, NULL) == CORE_ENGINE_TS);
  assert(core_mode_decide(d, "", 1, NULL, NULL) == CORE_ENGINE_TS);
  assert(core_mode_decide(d, "8 123", 1, NULL, NULL) == CORE_ENGINE_TS);
  assert(!file_exists(d));

  /* a directory that refuses writes: `pending` cannot be kept, so Hermes (never a Pion core no crash would be seen of) */
  if (geteuid() != 0) {
    d = fresh_dir();
    put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
    assert(chmod(d, 0500) == 0);
    assert(core_mode_decide(d, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);
    assert(chmod(d, 0700) == 0);
    assert(kept(d).pending == 0);
    /* (a missing directory is the same) */
    char gone[600];
    snprintf(gone, sizeof gone, "%s/missing/core", g_base);
    assert(core_mode_decide(gone, "8123", 1, NULL, NULL) == CORE_ENGINE_TS);
  }
}

static void test_watchdog(void) {
  /* 8 s with no `boot_ready` while in front: a hang, this build falls back */
  new_process();
  const char *d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(core_mode_rt_engine() == CORE_ENGINE_PION);
  assert(core_mode_rt_tick(0) == -1); /* (nothing armed yet) */
  g_now = 100;
  core_mode_rt_pion_started(1);
  g_now = 8099;
  assert(core_mode_rt_tick(g_now) == 8100);
  assert(kept(d).pending == 1);
  g_now = 8100;
  assert(core_mode_rt_tick(g_now) == -1);
  core_mode_state s = kept(d);
  assert(s.pending == 0 && s.fallback_reason == CORE_REASON_HANG && strcmp(s.fallback_ver, "8123") == 0 && s.notice_shown == 0);
  /* (said once: a late boot_ready, fatal or stop changes nothing) */
  core_mode_rt_boot_ready();
  core_mode_rt_fatal();
  core_mode_rt_stopped();
  assert(kept(d).fallback_reason == CORE_REASON_HANG);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);

  /* only the time in front counts: in front 1 s, behind past the 8 s (none of it counted), back in front just before
   * them, no hang till 8 s in front all told, and a boot_ready then is healthy */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  g_now = 1000;
  assert(core_mode_rt_tick(g_now) == 2000);
  g_front = 0;
  g_now = 2000;
  assert(core_mode_rt_tick(g_now) == 2000 + CORE_MODE_BEHIND_LOOK_MS);
  for (g_now = 6000; g_now < 7900; g_now += CORE_MODE_BEHIND_LOOK_MS) assert(core_mode_rt_tick(g_now) == g_now + CORE_MODE_BEHIND_LOOK_MS);
  g_front = 1;
  g_now = 7900;
  assert(core_mode_rt_tick(g_now) == 8900);
  g_now = 8100;
  assert(core_mode_rt_tick(g_now) == 9100);
  assert(kept(d).pending == 1 && kept(d).fallback_reason == CORE_REASON_NONE);
  g_now = 9000;
  core_mode_rt_boot_ready();
  assert(core_mode_rt_tick(19000) == -1);
  s = kept(d);
  assert(s.pending == 0 && s.fallback_reason == CORE_REASON_NONE);

  /* behind with 50 ms of the budget left: looked at again at the pace for behind, never every few ms */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  for (g_now = 1000; g_now < 7950; g_now += 1000) assert(core_mode_rt_tick(g_now) == g_now + 1000);
  assert(core_mode_rt_tick(7950) == 7950 + 50);
  g_front = 0;
  assert(core_mode_rt_tick(8000) == 8000 + CORE_MODE_BEHIND_LOOK_MS);
  assert(core_mode_rt_tick(12000) == 12000 + CORE_MODE_BEHIND_LOOK_MS);
  g_front = 1;
  assert(core_mode_rt_tick(16000) == 16050);
  assert(kept(d).pending == 1);
  assert(core_mode_rt_tick(16050) == -1);
  assert(kept(d).fallback_reason == CORE_REASON_HANG);
  g_front = 1;

  /* ...and with nothing said, 8 s in front all told is a hang (1 s, then 7 more after the time behind) */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  assert(core_mode_rt_tick(1000) == 2000);
  g_front = 0;
  assert(core_mode_rt_tick(2000) == 6000);
  g_front = 1;
  assert(core_mode_rt_tick(6000) == 7000);
  for (g_now = 7000; g_now < 13000; g_now += 1000) assert(core_mode_rt_tick(g_now) == g_now + 1000);
  assert(kept(d).pending == 1);
  assert(core_mode_rt_tick(13000) == -1);
  assert(kept(d).fallback_reason == CORE_REASON_HANG);

  /* healthy, but the file cannot be written then: nothing taken for kept, tried again, kept once it can be; a fatal
   * after health falls back no more */
  if (geteuid() != 0) {
    new_process();
    d = fresh_dir();
    put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
    assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
    core_mode_rt_pion_started(1);
    g_now = 1000;
    core_mode_rt_boot_ready();
    assert(chmod(d, 0500) == 0);
    assert(core_mode_rt_tick(11000) == 11000 + CORE_MODE_COMMIT_AGAIN_MS);
    assert(kept(d).pending == 1);
    core_mode_rt_fatal();
    assert(kept(d).fallback_reason == CORE_REASON_NONE);
    assert(chmod(d, 0700) == 0);
    assert(core_mode_rt_tick(11000 + CORE_MODE_COMMIT_AGAIN_MS) == -1);
    assert(kept(d).pending == 0);
    new_process();
    assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);

    /* ...and a clean stop before it could be kept clears `pending` itself: the next start is no crash */
    new_process();
    d = fresh_dir();
    put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
    assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
    core_mode_rt_pion_started(1);
    g_now = 1000;
    core_mode_rt_boot_ready();
    assert(chmod(d, 0500) == 0);
    assert(core_mode_rt_tick(11000) == 11000 + CORE_MODE_COMMIT_AGAIN_MS);
    assert(chmod(d, 0700) == 0);
    core_mode_rt_stopped();
    assert(kept(d).pending == 0);
    new_process();
    assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
    assert(kept(d).fallback_reason == CORE_REASON_NONE);
  }

  /* boot_ready, then 10 s alive: healthy, `pending` and an older build's fallback cleared */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "8122", CORE_REASON_CRASH, 1);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  g_now = 3000;
  core_mode_rt_boot_ready();
  assert(core_mode_rt_tick(12999) == 13000);
  assert(kept(d).pending == 1);
  assert(core_mode_rt_tick(13000) == -1);
  s = kept(d);
  assert(s.pending == 0 && s.fallback_ver[0] == '\0' && s.fallback_reason == CORE_REASON_NONE);
  /* (healthy: a later fatal or a hang falls back no more) */
  core_mode_rt_fatal();
  assert(kept(d).fallback_ver[0] == '\0');
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);

  /* `fatal` before healthy: falls back at once (fatal), the switch the person turned on shown off */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 0, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  g_now = 2000;
  core_mode_rt_boot_ready();
  core_mode_rt_fatal();
  s = kept(d);
  assert(s.pending == 0 && s.fallback_reason == CORE_REASON_FATAL && s.want == CORE_WANT_TS);
  assert(core_mode_rt_tick(20000) == -1);
  assert(kept(d).fallback_reason == CORE_REASON_FATAL);

  /* a push's core (not the app's: nothing armed) stopped cleanly: no fallback after, however long it ran */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(0);
  assert(core_mode_rt_tick(60000) == -1);
  core_mode_rt_stopped();
  assert(kept(d).pending == 0);
  /* started again in the same process (another push): `pending` kept again, cleared again */
  core_mode_rt_pion_started(0);
  assert(kept(d).pending == 1);
  core_mode_rt_stopped();
  assert(kept(d).pending == 0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  /* ...and one killed in its push (no stop): the next process falls back */
  core_mode_rt_pion_started(0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(kept(d).fallback_reason == CORE_REASON_CRASH);

  /* long-lived background core (AdbShare/LiveWatch): once background_ready fires, OS kill does not fall back,
   * while a subsequent fatal still falls back and foreground start still re-arms pending + hang watchdog */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(0);
  assert(kept(d).pending == 1);
  core_mode_rt_background_ready();
  assert(kept(d).pending == 0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(0);
  core_mode_rt_background_ready();
  assert(kept(d).pending == 0);
  core_mode_rt_fatal();
  assert(kept(d).fallback_reason == CORE_REASON_FATAL);

  /* the app's quick exit before boot_ready: stopped cleanly, no hang counted after */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  g_now = 1000;
  core_mode_rt_stopped();
  assert(core_mode_rt_tick(9000) == -1);
  s = kept(d);
  assert(s.pending == 0 && s.fallback_ver[0] == '\0');

  /* boot_ready said before the app's start was seen: counted from the start */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_boot_ready();
  g_now = 500;
  core_mode_rt_pion_started(1);
  assert(core_mode_rt_tick(10499) == 10500);
  assert(core_mode_rt_tick(10500) == -1);
  assert(kept(d).pending == 0);

  /* Hermes chosen: nothing watched, nothing written */
  new_process();
  d = fresh_dir();
  assert(core_mode_rt_choose(d, "8123", 0, NULL) == CORE_ENGINE_TS);
  core_mode_rt_pion_started(1);
  core_mode_rt_fatal();
  assert(core_mode_rt_tick(100000) == -1);
  assert(!file_exists(d));
  /* (chosen once a process: a later choice answers the first's) */
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);

  /* the environment's choice: nothing kept of what happens to it */
  new_process();
  d = fresh_dir();
  assert(core_mode_rt_choose(d, "8123", 0, "pion") == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  assert(core_mode_rt_tick(100000) == -1);
  core_mode_rt_fatal();
  assert(!file_exists(d));
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION | CORE_MODE_FORCED));
}

static void test_switch(void) {
  /* opted in (`want=pion`), on and running Pion */
  new_process();
  const char *d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION | CORE_MODE_ON));
  char buf[128];
  assert(core_mode_rt_fallback(buf, sizeof buf) == 0 && buf[0] == '\0');
  /* turned off: kept, shown off, this process still Pion's until it starts again */
  assert(core_mode_rt_set(0) == 0);
  assert(kept(d).want == CORE_WANT_TS && kept(d).pending == 1);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION));
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);

  /* fallen back: shown with its notice once, its reason and build said; the notice seen, kept so */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 1, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_FELL_BACK | CORE_MODE_NOTICE));
  assert(core_mode_rt_fallback(buf, sizeof buf) > 0);
  assert(strcmp(buf, "{\"reason\":\"crash\",\"build\":\"8123\"}") == 0);
  assert(core_mode_rt_fallback(buf, 8) == 0 && buf[0] == '\0');
  core_mode_rt_notice_seen();
  assert(kept(d).notice_shown == 1);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_FELL_BACK));
  /* turned on again by hand: this build tried again at the next start */
  assert(core_mode_rt_set(1) == 0);
  core_mode_state s = kept(d);
  assert(s.want == CORE_WANT_PION && s.fallback_ver[0] == '\0' && s.fallback_reason == CORE_REASON_NONE);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ON));
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);

  /* beta and stable both off by default; switched on */
  for (int beta = 0; beta <= 1; beta++) {
    new_process();
    d = fresh_dir();
    assert(core_mode_rt_choose(d, "8123", beta, NULL) == CORE_ENGINE_TS);
    assert(core_mode_rt_status() == CORE_MODE_SUPPORTED);
    assert(core_mode_rt_set(1) == 0);
    assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ON));
  }

  /* a kept file that cannot be read: the switch is not written over it */
  new_process();
  d = fresh_dir();
  assert(core_mode_rt_choose(d, "8123", 0, NULL) == CORE_ENGINE_TS);
  put_raw(d, "want=sometimes\n");
  assert(core_mode_rt_set(1) == -1);
  assert(core_mode_rt_status() == CORE_MODE_SUPPORTED);
  core_mode_rt_notice_seen();
  char raw[64] = {0};
  char p[600];
  snprintf(p, sizeof p, "%s/%s", d, CORE_MODE_FILE);
  FILE *f = fopen(p, "rb");
  assert(f && fread(raw, 1, sizeof raw - 1, f) > 0);
  fclose(f);
  assert(strcmp(raw, "want=sometimes\n") == 0);

  /* nothing chosen yet: supported, and nothing else said */
  core_mode_rt_reset();
  assert(core_mode_rt_engine() == -1);
  assert(core_mode_rt_status() == CORE_MODE_SUPPORTED);
  assert(core_mode_rt_set(1) == -1);
}

/* Switched off within the 10 s, the process swiped away before healthy, Hermes the next start, switched on again: the
 * start after runs the Pion core, no crash read into the `pending` the first left. */
static void test_off_killed_on(void) {
  new_process();
  const char *d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  g_now = 2000;
  core_mode_rt_boot_ready();
  g_now = 5000;
  assert(core_mode_rt_set(0) == 0);
  assert(kept(d).pending == 1); /* (its own Pion core still running, not yet healthy) */
  /* (swiped away: no tick, no stop) */
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  core_mode_state s = kept(d);
  assert(s.pending == 0 && s.fallback_ver[0] == '\0' && s.want == CORE_WANT_TS);
  assert(core_mode_rt_status() == CORE_MODE_SUPPORTED);
  assert(core_mode_rt_set(1) == 0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  s = kept(d);
  assert(s.fallback_ver[0] == '\0' && s.fallback_reason == CORE_REASON_NONE && s.pending == 1);

  /* ...and a `pending` that was left where the switch is turned on by hand in a Hermes process: cleared then too */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_TS, 1, "", CORE_REASON_NONE, 0);
  assert(kept(d).pending == 1);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(kept(d).pending == 0);
  /* (one left behind decide's back, by another process of the app as this one ran Hermes) */
  put(d, CORE_WANT_TS, 1, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_set(1) == 0 && kept(d).pending == 0);
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);

  /* a Pion core that fell back as it ran (a hang, then a late boot_ready): its process runs on with Pion, so it says
   * no notice (no toast while Pion runs); the next process, on Hermes, does */
  new_process();
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  assert(core_mode_rt_tick(8000) == -1);
  core_mode_rt_boot_ready();
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION | CORE_MODE_FELL_BACK));
  new_process();
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_TS);
  assert(core_mode_rt_status() == (CORE_MODE_SUPPORTED | CORE_MODE_FELL_BACK | CORE_MODE_NOTICE));
}

/* The watchdog's own thread: started as the app's core starts, stopped and joined (no test clock). */
static void test_thread(void) {
  core_mode_rt_reset();
  core_mode_rt_test_clock(NULL);
  const char *d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  core_mode_rt_boot_ready();
  core_mode_rt_reset();
  /* (neither 8 s nor 10 s passed: nothing said) */
  core_mode_state s = kept(d);
  assert(s.fallback_ver[0] == '\0');
  /* done (a fatal here): the thread goes of itself, detached, and the reset after joins nothing */
  d = fresh_dir();
  put(d, CORE_WANT_PION, 0, "", CORE_REASON_NONE, 0);
  assert(core_mode_rt_choose(d, "8123", 1, NULL) == CORE_ENGINE_PION);
  core_mode_rt_pion_started(1);
  core_mode_rt_fatal();
  for (;;) {
    pthread_mutex_lock(&R.lock);
    int up = R.thread_up;
    pthread_mutex_unlock(&R.lock);
    if (!up) break;
    sched_yield();
  }
  assert(kept(d).fallback_reason == CORE_REASON_FATAL);
  core_mode_rt_reset();
}

int main(void) {
  const char *tmp = getenv("TMPDIR");
  snprintf(g_base, sizeof g_base, "%s/core-mode-test-XXXXXX", tmp && *tmp ? tmp : "/tmp");
  assert(mkdtemp(g_base) != NULL);
  test_format();
  test_decide();
  test_watchdog();
  test_switch();
  test_off_killed_on();
  test_thread();
  core_mode_rt_reset();
  char rm[400];
  snprintf(rm, sizeof rm, "rm -rf '%s'", g_base);
  assert(system(rm) == 0);
  printf("core_mode_switch_test: all cases passed\n");
  return 0;
}
