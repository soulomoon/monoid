/* Which core a dual-core app runs, and its way back to Hermes (`core_mode_switch.h`). */
#if !defined(_WIN32) && !defined(_GNU_SOURCE) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif

#include "core_mode_switch.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#endif

/* (a kept file larger than this is not one this wrote) */
#define CORE_MODE_FILE_MAX 4096

void core_mode_state_default(core_mode_state *s) {
  memset(s, 0, sizeof *s);
  s->want = CORE_WANT_DEFAULT;
  s->fallback_reason = CORE_REASON_NONE;
}

const char *core_mode_reason_name(core_reason r) {
  switch (r) {
    case CORE_REASON_CRASH: return "crash";
    case CORE_REASON_HANG: return "hang";
    case CORE_REASON_FATAL: return "fatal";
    default: return "none";
  }
}

static const char *core_mode_want_name(core_want w) {
  switch (w) {
    case CORE_WANT_PION: return "pion";
    case CORE_WANT_TS: return "ts";
    default: return "default";
  }
}

static int core_mode_ver_ok(const char *p, size_t n) {
  if (n >= CORE_MODE_VER_MAX) return 0;
  for (size_t i = 0; i < n; i++) {
    char c = p[i];
    if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '.' || c == '_' || c == '-')) return 0;
  }
  return 1;
}

static int core_mode_is(const char *p, size_t n, const char *word) {
  size_t w = strlen(word);
  return n == w && memcmp(p, word, w) == 0;
}

int core_mode_parse(const char *buf, size_t len, core_mode_state *out) {
  core_mode_state s;
  core_mode_state_default(&s);
  core_mode_state_default(out);
  if (!buf || len == 0 || len > CORE_MODE_FILE_MAX) return -1;
  size_t at = 0;
  while (at < len) {
    size_t end = at;
    while (end < len && buf[end] != '\n') end++;
    const char *line = buf + at;
    size_t n = end - at;
    at = end + 1;
    if (n == 0) continue;
    const char *eq = memchr(line, '=', n);
    if (!eq) return -1;
    size_t kn = (size_t)(eq - line);
    const char *v = eq + 1;
    size_t vn = n - kn - 1;
    if (core_mode_is(line, kn, "want")) {
      if (core_mode_is(v, vn, "default")) s.want = CORE_WANT_DEFAULT;
      else if (core_mode_is(v, vn, "pion")) s.want = CORE_WANT_PION;
      else if (core_mode_is(v, vn, "ts")) s.want = CORE_WANT_TS;
      else return -1;
    } else if (core_mode_is(line, kn, "pending") || core_mode_is(line, kn, "notice_shown")) {
      if (vn != 1 || (v[0] != '0' && v[0] != '1')) return -1;
      if (line[0] == 'p') s.pending = v[0] == '1';
      else s.notice_shown = v[0] == '1';
    } else if (core_mode_is(line, kn, "pending_ver")) {
      if (!core_mode_ver_ok(v, vn)) return -1;
      memcpy(s.pending_ver, v, vn);
      s.pending_ver[vn] = '\0';
    } else if (core_mode_is(line, kn, "fallback_ver")) {
      if (!core_mode_ver_ok(v, vn)) return -1;
      memcpy(s.fallback_ver, v, vn);
      s.fallback_ver[vn] = '\0';
    } else if (core_mode_is(line, kn, "fallback_reason")) {
      if (core_mode_is(v, vn, "none")) s.fallback_reason = CORE_REASON_NONE;
      else if (core_mode_is(v, vn, "crash")) s.fallback_reason = CORE_REASON_CRASH;
      else if (core_mode_is(v, vn, "hang")) s.fallback_reason = CORE_REASON_HANG;
      else if (core_mode_is(v, vn, "fatal")) s.fallback_reason = CORE_REASON_FATAL;
      else return -1;
    }
    /* (a key of a newer build's: kept as none) */
  }
  *out = s;
  return 0;
}

int core_mode_format(const core_mode_state *s, char *buf, size_t cap) {
  size_t vn = strnlen(s->fallback_ver, CORE_MODE_VER_MAX);
  size_t pn = strnlen(s->pending_ver, CORE_MODE_VER_MAX);
  if (!core_mode_ver_ok(s->fallback_ver, vn) || !core_mode_ver_ok(s->pending_ver, pn)) return -1;
  int n = snprintf(buf, cap,
                   "want=%s\npending=%d\npending_ver=%s\nfallback_ver=%s\nfallback_reason=%s\nnotice_shown=%d\n",
                   core_mode_want_name(s->want), s->pending ? 1 : 0, s->pending_ver, s->fallback_ver,
                   core_mode_reason_name(s->fallback_reason), s->notice_shown ? 1 : 0);
  return n < 0 || (size_t)n >= cap ? -1 : n;
}

/* `<dir>/<name>` into `buf`: 0, or -1 where it does not fit. */
static int core_mode_path(char *buf, size_t cap, const char *dir, const char *name) {
  int n = snprintf(buf, cap, "%s/%s", dir, name);
  return n < 0 || (size_t)n >= cap ? -1 : 0;
}

#ifdef _WIN32
static wchar_t *core_mode_wide(const char *s) {
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
  if (n <= 0) return NULL;
  wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
  if (w && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, w, n) != n) {
    free(w);
    w = NULL;
  }
  return w;
}

int core_mode_load(const char *dir, core_mode_state *out) {
  core_mode_state_default(out);
  char path[1024];
  if (!dir || core_mode_path(path, sizeof path, dir, CORE_MODE_FILE) != 0) return -1;
  wchar_t *w = core_mode_wide(path);
  if (!w) return -1;
  HANDLE h = CreateFileW(w, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  free(w);
  if (h == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_FILE_NOT_FOUND ? 0 : -1;
  char buf[CORE_MODE_FILE_MAX + 1];
  DWORD got = 0;
  BOOL ok = ReadFile(h, buf, sizeof buf, &got, NULL);
  CloseHandle(h);
  if (!ok) return -1;
  return core_mode_parse(buf, got, out) == 0 ? 1 : -1;
}

int core_mode_store(const char *dir, const core_mode_state *s) {
  char text[512], path[1024], tmp[1024];
  int n = core_mode_format(s, text, sizeof text);
  if (n < 0 || !dir || core_mode_path(path, sizeof path, dir, CORE_MODE_FILE) != 0 ||
      core_mode_path(tmp, sizeof tmp, dir, CORE_MODE_FILE ".tmp") != 0) {
    return -1;
  }
  wchar_t *wp = core_mode_wide(path), *wt = core_mode_wide(tmp);
  int rc = -1;
  if (wp && wt) {
    HANDLE h = CreateFileW(wt, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h != INVALID_HANDLE_VALUE) {
      DWORD put = 0;
      BOOL ok = WriteFile(h, text, (DWORD)n, &put, NULL) && put == (DWORD)n && FlushFileBuffers(h);
      CloseHandle(h);
      if (ok && MoveFileExW(wt, wp, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) rc = 0;
      if (rc != 0) DeleteFileW(wt);
    }
  }
  free(wp);
  free(wt);
  return rc;
}
#else
int core_mode_load(const char *dir, core_mode_state *out) {
  core_mode_state_default(out);
  char path[1024];
  if (!dir || core_mode_path(path, sizeof path, dir, CORE_MODE_FILE) != 0) return -1;
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return errno == ENOENT ? 0 : -1;
  char buf[CORE_MODE_FILE_MAX + 1];
  size_t got = 0;
  for (;;) {
    ssize_t r = read(fd, buf + got, sizeof buf - got);
    if (r < 0 && errno == EINTR) continue;
    if (r < 0) {
      close(fd);
      return -1;
    }
    if (r == 0) break;
    got += (size_t)r;
    if (got == sizeof buf) break;
  }
  close(fd);
  return core_mode_parse(buf, got, out) == 0 ? 1 : -1;
}

static int core_mode_write_all(int fd, const char *p, size_t n) {
  while (n > 0) {
    ssize_t w = write(fd, p, n);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return -1;
    p += w;
    n -= (size_t)w;
  }
  return 0;
}

int core_mode_store(const char *dir, const core_mode_state *s) {
  char text[512], path[1024], tmp[1024];
  int n = core_mode_format(s, text, sizeof text);
  if (n < 0 || !dir || core_mode_path(path, sizeof path, dir, CORE_MODE_FILE) != 0 ||
      core_mode_path(tmp, sizeof tmp, dir, CORE_MODE_FILE ".tmp") != 0) {
    return -1;
  }
  int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
  if (fd < 0) return -1;
  int ok = core_mode_write_all(fd, text, (size_t)n) == 0 && fsync(fd) == 0;
  if (close(fd) != 0) ok = 0;
  if (!ok || rename(tmp, path) != 0) {
    unlink(tmp);
    return -1;
  }
  /* (the rename itself kept: the directory synced; a directory that cannot be opened for it is the system's) */
  int d = open(dir, O_RDONLY | O_CLOEXEC);
  if (d >= 0) {
    (void)fsync(d);
    close(d);
  }
  return 0;
}
#endif

static int core_mode_desired(const core_mode_state *s, int is_beta) {
  /* Both channels default to Hermes until pion/client-core runs all signed-in accounts concurrently. */
  (void)is_beta;
  return s->want == CORE_WANT_PION;
}

static void core_mode_pend(core_mode_state *s, const char *build) {
  s->pending = 1;
  snprintf(s->pending_ver, sizeof s->pending_ver, "%s", build);
}

static void core_mode_unpend(core_mode_state *s) {
  s->pending = 0;
  s->pending_ver[0] = '\0';
}

/* (this build fell back: kept so, `pending` cleared, the person to be told; a switch turned on shown off) */
static void core_mode_fall(core_mode_state *s, const char *build, core_reason why) {
  snprintf(s->fallback_ver, sizeof s->fallback_ver, "%s", build);
  s->fallback_reason = why;
  core_mode_unpend(s);
  s->notice_shown = 0;
  if (s->want == CORE_WANT_PION) s->want = CORE_WANT_TS;
}

core_engine core_mode_decide(const char *dir, const char *build, int is_beta, const char *env_override, int *forced) {
  if (forced) *forced = 0;
  if (env_override && strcmp(env_override, "ts") == 0) {
    if (forced) *forced = 1;
    return CORE_ENGINE_TS;
  }
  if (env_override && strcmp(env_override, "pion") == 0) {
    if (forced) *forced = 1;
    return CORE_ENGINE_PION;
  }
  if (!dir || !build || !core_mode_ver_ok(build, strlen(build)) || !*build) return CORE_ENGINE_TS;
  core_mode_state s;
  int r = core_mode_load(dir, &s);
  if (r < 0) {
    /* (not a file this wrote: Hermes this time, and the defaults kept in its place for the next) */
    core_mode_state_default(&s);
    (void)core_mode_store(dir, &s);
    return CORE_ENGINE_TS;
  }
  if (!core_mode_desired(&s, is_beta) || strcmp(s.fallback_ver, build) == 0) {
    /* (a `pending` left as the switch was turned off, the process gone before healthy: no crash of what runs now,
     * never one later as the switch is turned on again) */
    if (s.pending) {
      core_mode_unpend(&s);
      (void)core_mode_store(dir, &s);
    }
    return CORE_ENGINE_TS;
  }
  if (s.pending && (s.pending_ver[0] == '\0' || strcmp(s.pending_ver, build) == 0)) {
    /* (the last process's Pion core never became healthy and did not stop: it died) */
    core_mode_fall(&s, build, CORE_REASON_CRASH);
    (void)core_mode_store(dir, &s);
    return CORE_ENGINE_TS;
  }
  /* (none left, or another build's, which says nothing of this one: this build tries) */
  core_mode_pend(&s, build);
  return core_mode_store(dir, &s) == 0 ? CORE_ENGINE_PION : CORE_ENGINE_TS;
}

#ifndef _WIN32
static struct {
  pthread_mutex_t lock;
  pthread_cond_t wake;
  int wake_ready;
  int chosen;  /* -1 until chosen */
  int forced;
  int is_beta;
  char dir[1024];
  char build[CORE_MODE_VER_MAX];
  int pending_on;  /* this process's `pending=1` is kept */
  int armed;
  int64_t armed_at;
  /* the time in front counted toward a hang since armed: what `front` said at `front_seen`, and that sum */
  int front_was;
  int64_t front_seen;
  int64_t front_ms;
  /* healthy (10 s after `boot_ready`): a later `fatal` falls back no more, whether or not it is kept yet */
  int healthy;
  int ready;
  int64_t ready_at;
  int done;  /* healthy, or fallen back: nothing more watched */
  int foreground_entered;  /* invar_main entered: blocks background pending clear and re-pends if cleared */
  core_mode_front_fn front;
  core_mode_clock_fn clock;
  int manual;  /* (tests: no thread, `core_mode_rt_tick` by hand) */
  int thread_up;
  int quit;
  pthread_t thread;
} R = {.lock = PTHREAD_MUTEX_INITIALIZER, .wake = PTHREAD_COND_INITIALIZER, .chosen = -1};

static int64_t core_mode_mono_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int64_t core_mode_now(void) { return R.clock ? R.clock() : core_mode_mono_ms(); }

/* (under R.lock) What is kept, read; a file that cannot be read is never written over from here. */
static int core_mode_rt_load(core_mode_state *s) { return core_mode_load(R.dir, s) < 0 ? -1 : 0; }

/* (under R.lock) */
static void core_mode_rt_fall(core_reason why) {
  core_mode_state s;
  R.done = 1;
  if (R.thread_up) pthread_cond_signal(&R.wake);
  R.armed = 0;
  R.pending_on = 0;
  if (core_mode_rt_load(&s) != 0) return;
  core_mode_fall(&s, R.build, why);
  (void)core_mode_store(R.dir, &s);
}

/* (under R.lock) Healthy: `pending` and any fallback of an older run cleared, 0; -1 where that could not be kept, the
 * process's own state left as it was (still `pending_on`, so a clean stop clears it, and the watchdog tries again):
 * a write that failed for a moment is never the next start's crash. */
static int core_mode_rt_commit(void) {
  core_mode_state s;
  R.healthy = 1;
  if (core_mode_rt_load(&s) != 0) return -1;
  core_mode_unpend(&s);
  s.fallback_ver[0] = '\0';
  s.fallback_reason = CORE_REASON_NONE;
  if (core_mode_store(R.dir, &s) != 0) return -1;
  R.done = 1;
  if (R.thread_up) pthread_cond_signal(&R.wake);
  R.armed = 0;
  R.pending_on = 0;
  return 0;
}

/* (under R.lock) Whether what happens to the Pion core is kept: chosen by what is kept, not by the environment. */
static int core_mode_rt_tracked(void) { return R.chosen == CORE_ENGINE_PION && !R.forced; }

static int64_t core_mode_rt_tick_locked(int64_t now) {
  if (!core_mode_rt_tracked() || R.done || !R.armed) return -1;
  if (!R.ready) {
    if (!R.front) {
      int64_t due = R.armed_at + CORE_MODE_HANG_MS;
      if (now < due) return due;
      core_mode_rt_fall(CORE_REASON_HANG);
      return -1;
    }
    /* (only the time in front is counted: behind, nothing is drawn and nothing says `boot_ready`. A stretch counts
     * where it was in front at both ends, so time behind is never counted, a little in front at most left out) */
    int front = R.front();
    if (front && R.front_was && now > R.front_seen) R.front_ms += now - R.front_seen;
    R.front_was = front;
    R.front_seen = now;
    if (R.front_ms >= CORE_MODE_HANG_MS) {
      core_mode_rt_fall(CORE_REASON_HANG);
      return -1;
    }
    /* (behind, its time not counted: looked at again at its own pace, however little is left) */
    if (!front) return now + CORE_MODE_BEHIND_LOOK_MS;
    int64_t left = CORE_MODE_HANG_MS - R.front_ms;
    return now + (left < CORE_MODE_FRONT_LOOK_MS ? left : CORE_MODE_FRONT_LOOK_MS);
  }
  int64_t due = R.ready_at + CORE_MODE_HEALTHY_MS;
  if (now < due) return due;
  if (core_mode_rt_commit() == 0) return -1;
  /* (not kept: tried again a moment later) */
  return now + CORE_MODE_COMMIT_AGAIN_MS;
}

int64_t core_mode_rt_tick(int64_t now) {
  pthread_mutex_lock(&R.lock);
  int64_t next = core_mode_rt_tick_locked(now);
  pthread_mutex_unlock(&R.lock);
  return next;
}

static void *core_mode_rt_watch(void *unused) {
  (void)unused;
  pthread_mutex_lock(&R.lock);
  while (!R.quit) {
    int64_t next = core_mode_rt_tick_locked(core_mode_now());
    if (next < 0 && R.done) {
      /* (healthy or fallen back: nothing more is watched this process, the thread goes, detached as nobody joins it;
       * one told to quit is joined instead) */
      R.thread_up = 0;
      pthread_detach(pthread_self());
      break;
    }
    if (next < 0) {
      pthread_cond_wait(&R.wake, &R.lock);
      continue;
    }
    int64_t wait = next - core_mode_now();
    if (wait <= 0) continue;
    struct timespec at;
#if defined(__APPLE__)
    /* (macOS: no monotonic condition clock; its timed waits take the realtime clock) */
    clock_gettime(CLOCK_REALTIME, &at);
#else
    clock_gettime(CLOCK_MONOTONIC, &at);
#endif
    at.tv_sec += (time_t)(wait / 1000);
    at.tv_nsec += (long)(wait % 1000) * 1000000L;
    if (at.tv_nsec >= 1000000000L) {
      at.tv_sec++;
      at.tv_nsec -= 1000000000L;
    }
    (void)pthread_cond_timedwait(&R.wake, &R.lock, &at);
  }
  pthread_mutex_unlock(&R.lock);
  return NULL;
}

/* (under R.lock) The watchdog's thread up (once), or told to look again. */
static void core_mode_rt_wake(void) {
  if (R.manual) return;
  if (!R.thread_up) {
    if (!R.wake_ready) {
      pthread_condattr_t attr;
      pthread_condattr_init(&attr);
#if !defined(__APPLE__)
      pthread_condattr_setclock(&attr, CLOCK_MONOTONIC);
#endif
      pthread_cond_destroy(&R.wake);
      pthread_cond_init(&R.wake, &attr);
      pthread_condattr_destroy(&attr);
      R.wake_ready = 1;
    }
    if (pthread_create(&R.thread, NULL, core_mode_rt_watch, NULL) == 0) R.thread_up = 1;
    return;
  }
  pthread_cond_signal(&R.wake);
}

core_engine core_mode_rt_choose(const char *dir, const char *build, int is_beta, const char *env_override) {
  pthread_mutex_lock(&R.lock);
  if (R.chosen < 0) {
    snprintf(R.dir, sizeof R.dir, "%s", dir ? dir : "");
    snprintf(R.build, sizeof R.build, "%s", build ? build : "");
    R.is_beta = is_beta;
    int forced = 0;
    R.chosen = (int)core_mode_decide(dir, build, is_beta, env_override, &forced);
    R.forced = forced;
    R.pending_on = R.chosen == CORE_ENGINE_PION && !forced;
  }
  core_engine e = (core_engine)R.chosen;
  pthread_mutex_unlock(&R.lock);
  return e;
}

void core_mode_rt_place(const char *dir, const char *build) {
  pthread_mutex_lock(&R.lock);
  if (!R.dir[0] && dir) snprintf(R.dir, sizeof R.dir, "%s", dir);
  if (!R.build[0] && build && core_mode_ver_ok(build, strlen(build))) snprintf(R.build, sizeof R.build, "%s", build);
  pthread_mutex_unlock(&R.lock);
}

int core_mode_rt_needs_place(void) {
  pthread_mutex_lock(&R.lock);
  int needs = R.forced && (!R.dir[0] || !R.build[0]);
  pthread_mutex_unlock(&R.lock);
  return needs;
}

int core_mode_rt_engine(void) {
  pthread_mutex_lock(&R.lock);
  int e = R.chosen;
  pthread_mutex_unlock(&R.lock);
  return e;
}

void core_mode_rt_pion_started(int foreground) {
  pthread_mutex_lock(&R.lock);
  if (core_mode_rt_tracked()) {
    if (!R.pending_on && !R.done) {
      /* (started again after a clean stop: died before healthy, the next process falls back) */
      core_mode_state s;
      if (core_mode_rt_load(&s) == 0) {
        core_mode_pend(&s, R.build);
        R.pending_on = core_mode_store(R.dir, &s) == 0;
      }
    }
    if (foreground && !R.done && !R.armed) {
      R.armed = 1;
      R.armed_at = core_mode_now();
      R.front_was = 1;
      R.front_seen = R.armed_at;
      R.front_ms = 0;
      if (R.ready) R.ready_at = R.armed_at;
      core_mode_rt_wake();
    }
  }
  pthread_mutex_unlock(&R.lock);
}

void core_mode_rt_background_ready(void) {
  pthread_mutex_lock(&R.lock);
  if (core_mode_rt_tracked() && !R.foreground_entered && !R.armed && !R.done && R.pending_on) {
    core_mode_state s;
    if (core_mode_rt_load(&s) == 0) {
      core_mode_unpend(&s);
      if (core_mode_store(R.dir, &s) == 0) R.pending_on = 0;
    }
  }
  pthread_mutex_unlock(&R.lock);
}

void core_mode_rt_foreground_enter(void) {
  pthread_mutex_lock(&R.lock);
  R.foreground_entered = 1;
  if (core_mode_rt_tracked() && !R.done && !R.pending_on) {
    core_mode_state s;
    if (core_mode_rt_load(&s) == 0) {
      core_mode_pend(&s, R.build);
      R.pending_on = core_mode_store(R.dir, &s) == 0;
    }
  }
  pthread_mutex_unlock(&R.lock);
}

void core_mode_rt_boot_ready(void) {
  pthread_mutex_lock(&R.lock);
  if (core_mode_rt_tracked() && !R.ready) {
    R.ready = 1;
    R.ready_at = core_mode_now();
    if (R.armed) core_mode_rt_wake();
  }
  pthread_mutex_unlock(&R.lock);
}

void core_mode_rt_fatal(void) {
  pthread_mutex_lock(&R.lock);
  if (core_mode_rt_tracked() && !R.done && !R.healthy) core_mode_rt_fall(CORE_REASON_FATAL);
  pthread_mutex_unlock(&R.lock);
}

void core_mode_rt_stopped(void) {
  pthread_mutex_lock(&R.lock);
  if (core_mode_rt_tracked()) {
    int was_armed = R.armed;
    R.armed = 0;
    /* Do not clear foreground's pending=1 when a background holder stops its engine after invar_main entered but before
     * foreground adopted the core. */
    if (R.pending_on && (!R.foreground_entered || was_armed)) {
      core_mode_state s;
      if (core_mode_rt_load(&s) == 0) {
        core_mode_unpend(&s);
        if (core_mode_store(R.dir, &s) == 0) R.pending_on = 0;
      }
    }
  }
  pthread_mutex_unlock(&R.lock);
}

int core_mode_rt_status(void) {
  pthread_mutex_lock(&R.lock);
  int bits = CORE_MODE_SUPPORTED;
  if (R.chosen == CORE_ENGINE_PION) bits |= CORE_MODE_ACTIVE_PION;
  if (R.forced) bits |= CORE_MODE_FORCED;
  core_mode_state s;
  if (R.dir[0] && core_mode_rt_load(&s) == 0) {
    int fell = R.build[0] && strcmp(s.fallback_ver, R.build) == 0;
    if (fell) bits |= CORE_MODE_FELL_BACK;
    /* (told only where Hermes runs for it: a process whose Pion core fell back as it ran runs on till restarted) */
    if (fell && !s.notice_shown && R.chosen == CORE_ENGINE_TS) bits |= CORE_MODE_NOTICE;
    if (core_mode_desired(&s, R.is_beta) && !fell) bits |= CORE_MODE_ON;
  }
  pthread_mutex_unlock(&R.lock);
  return bits;
}

int core_mode_rt_set(int on) {
  pthread_mutex_lock(&R.lock);
  int rc = -1;
  core_mode_state s;
  if (R.dir[0] && core_mode_rt_load(&s) == 0) {
    if (on) {
      /* (turned on again: this build tried again, its fallback said; a `pending` not this process's own running Pion
       * core's is no crash of the next start's) */
      s.want = CORE_WANT_PION;
      if (!R.pending_on) core_mode_unpend(&s);
      s.fallback_ver[0] = '\0';
      s.fallback_reason = CORE_REASON_NONE;
      s.notice_shown = 1;
    } else {
      s.want = CORE_WANT_TS;
    }
    rc = core_mode_store(R.dir, &s);
  }
  pthread_mutex_unlock(&R.lock);
  return rc;
}

void core_mode_rt_notice_seen(void) {
  pthread_mutex_lock(&R.lock);
  core_mode_state s;
  if (R.dir[0] && core_mode_rt_load(&s) == 0 && !s.notice_shown) {
    s.notice_shown = 1;
    (void)core_mode_store(R.dir, &s);
  }
  pthread_mutex_unlock(&R.lock);
}

size_t core_mode_rt_fallback(char *buf, size_t cap) {
  if (!buf || cap == 0) return 0;
  buf[0] = '\0';
  pthread_mutex_lock(&R.lock);
  core_mode_state s;
  size_t n = 0;
  if (R.dir[0] && R.build[0] && core_mode_rt_load(&s) == 0 && strcmp(s.fallback_ver, R.build) == 0) {
    int w = snprintf(buf, cap, "{\"reason\":\"%s\",\"build\":\"%s\"}", core_mode_reason_name(s.fallback_reason), R.build);
    if (w > 0 && (size_t)w < cap) n = (size_t)w;
    else buf[0] = '\0';
  }
  pthread_mutex_unlock(&R.lock);
  return n;
}

void core_mode_rt_front(core_mode_front_fn front) {
  pthread_mutex_lock(&R.lock);
  R.front = front;
  pthread_mutex_unlock(&R.lock);
}

void core_mode_rt_test_clock(core_mode_clock_fn clock) {
  pthread_mutex_lock(&R.lock);
  R.clock = clock;
  R.manual = clock != NULL;
  pthread_mutex_unlock(&R.lock);
}

void core_mode_rt_reset(void) {
  pthread_mutex_lock(&R.lock);
  int joined = R.thread_up;
  pthread_t t = R.thread;
  R.quit = 1;
  if (joined) pthread_cond_signal(&R.wake);
  pthread_mutex_unlock(&R.lock);
  if (joined) pthread_join(t, NULL);
  pthread_mutex_lock(&R.lock);
  R.thread_up = 0;
  R.quit = 0;
  R.chosen = -1;
  R.forced = 0;
  R.is_beta = 0;
  R.dir[0] = '\0';
  R.build[0] = '\0';
  R.pending_on = 0;
  R.armed = 0;
  R.armed_at = 0;
  R.ready = 0;
  R.ready_at = 0;
  R.front_was = 0;
  R.front_seen = 0;
  R.front_ms = 0;
  R.healthy = 0;
  R.done = 0;
  R.foreground_entered = 0;
  R.front = NULL;
  pthread_mutex_unlock(&R.lock);
}
#endif
