// File-backed `secure.*` host for E2E runs (`STILLFAIL_CORE=pion` in `client/core-ts/e2e/device.ts`), implementing
// `core_secure.h` without touching the OS Keychain or Secret Service:
// - Values are kept under `<dir>/secure/<key_hex>[.user]` (0700 directory, 0600 files, atomic rename).
// - When `STILLFAIL_E2E_ASKED_LOG` is set, every user-presence read (`get`/`getMany` with `user=1`) and `ask`
//   appends `<ISO8601> <what> <reason>\n` to that file, matching `device.ts`'s `noteAsked` for `Device.asked()`.
// Never linked into production apps; linked only into the E2E stdio driver (`build-e2e-stdio.sh`).
#include "core_secure.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

int32_t pion_core_secure_open(const char *dir, int64_t dir_len) { return cs_open(dir, dir_len); }

static pthread_mutex_t e2e_ask_mu = PTHREAD_MUTEX_INITIALIZER;

static void e2e_note_asked(const char *what, const char *reason, size_t reason_len) {
  const char *log_path = getenv("STILLFAIL_E2E_ASKED_LOG");
  if (!log_path || !*log_path) return;

  struct timeval tv;
  gettimeofday(&tv, NULL);
  struct tm utc;
  gmtime_r(&tv.tv_sec, &utc);
  char ts[96];
  snprintf(ts, sizeof ts, "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ",
           utc.tm_year + 1900, utc.tm_mon + 1, utc.tm_mday,
           utc.tm_hour, utc.tm_min, utc.tm_sec, (int)(tv.tv_usec / 1000));

  // Collapse whitespace runs to a single space, matching device.ts `reason.replace(/\s+/g, " ")`.
  char *clean = (char *)malloc(reason_len + 1);
  if (!clean) abort();
  size_t out = 0;
  int in_ws = 0;
  for (size_t i = 0; i < reason_len; i++) {
    unsigned char c = (unsigned char)reason[i];
    if (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f') {
      if (!in_ws) {
        clean[out++] = ' ';
        in_ws = 1;
      }
    } else {
      clean[out++] = (char)c;
      in_ws = 0;
    }
  }
  clean[out] = '\0';

  pthread_mutex_lock(&e2e_ask_mu);
  FILE *fp = fopen(log_path, "a");
  if (fp) {
    fprintf(fp, "%s %s %s\n", ts, what, clean);
    fclose(fp);
  }
  pthread_mutex_unlock(&e2e_ask_mu);
  free(clean);
}

static char *e2e_secure_dir(uint64_t *gen) {
  char *d = cs_snapshot(gen);
  if (!d) return NULL;
  size_t n = strlen(d);
  char *s = (char *)malloc(n + 8);
  if (!s) abort();
  memcpy(s, d, n);
  memcpy(s + n, "/secure", 8);
  free(d);
  return s;
}

static char *e2e_secure_path(const char *dir, const char *key, int user, const char *suffix) {
  static const char digits[] = "0123456789abcdef";
  size_t n = strlen(dir), k = strlen(key), cap = n + 1 + 2 * k + 5 + strlen(suffix) + 1;
  char *p = (char *)malloc(cap);
  if (!p) abort();
  memcpy(p, dir, n);
  char *at = p + n;
  *at++ = '/';
  for (size_t i = 0; i < k; i++) {
    *at++ = digits[(unsigned char)key[i] >> 4];
    *at++ = digits[(unsigned char)key[i] & 15];
  }
  snprintf(at, cap - (size_t)(at - p), "%s%s", user ? ".user" : "", suffix);
  return p;
}

static int e2e_mkdirs(const char *dir) {
  char *p = strdup(dir);
  if (!p) abort();
  for (char *s = p + 1; *s; s++) {
    if (*s != '/') continue;
    *s = 0;
    if (mkdir(p, 0700) != 0 && errno != EEXIST) {
      free(p);
      return 0;
    }
    *s = '/';
  }
  int ok = mkdir(p, 0700) == 0 || errno == EEXIST;
  free(p);
  return ok;
}

static int e2e_file_get(const char *path, uint8_t **out, size_t *len, char *why, size_t wl) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    if (errno == ENOENT) return 0;
    snprintf(why, wl, "secure.get: not read (%s)", strerror(errno));
    return -1;
  }
  size_t cap = 256, n = 0;
  uint8_t *b = (uint8_t *)malloc(cap);
  if (!b) abort();
  for (;;) {
    if (n == cap) {
      uint8_t *grown = (uint8_t *)malloc(cap * 2);
      if (!grown) abort();
      memcpy(grown, b, n);
      cs_wipe(b, n);
      free(b);
      b = grown;
      cap *= 2;
    }
    ssize_t r = read(fd, b + n, cap - n);
    if (r < 0 && errno == EINTR) continue;
    if (r < 0) {
      snprintf(why, wl, "secure.get: not read (%s)", strerror(errno));
      close(fd);
      cs_wipe(b, n);
      free(b);
      return -1;
    }
    if (r == 0) break;
    n += (size_t)r;
  }
  close(fd);
  *out = b;
  *len = n;
  return 1;
}

static int e2e_file_set(const char *dir, const char *key, int user, const uint8_t *bytes, size_t blen, char *why, size_t wl) {
  if (!e2e_mkdirs(dir)) {
    snprintf(why, wl, "secure.set: not written (%s)", strerror(errno));
    return 0;
  }
  char *path = e2e_secure_path(dir, key, user, "");
  char *tmp = e2e_secure_path(dir, key, user, ".new");
  int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
  int saved = fd < 0 ? errno : 0;
  for (size_t put = 0; !saved && put < blen;) {
    ssize_t w = write(fd, bytes + put, blen - put);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) saved = w < 0 ? errno : EIO;
    else put += (size_t)w;
  }
  if (fd >= 0) {
    if (close(fd) != 0 && !saved) saved = errno;
  }
  if (!saved && rename(tmp, path) != 0) saved = errno;
  if (saved) {
    snprintf(why, wl, "secure.set: not written (%s)", strerror(saved));
    remove(tmp);
  }
  free(tmp);
  free(path);
  return !saved;
}

static int e2e_file_delete(const char *dir, const char *key, char *why, size_t wl) {
  int ok = 1;
  for (int user = 0; user < 2; user++) {
    char *path = e2e_secure_path(dir, key, user, "");
    if (remove(path) != 0 && errno != ENOENT) {
      if (ok) snprintf(why, wl, "secure.delete: %s", strerror(errno));
      ok = 0;
    }
    free(path);
  }
  return ok;
}

void pion_core_secure_get(int64_t id, const char *key, int64_t key_len, int32_t user, const char *reason, int64_t reason_len) {
  uint64_t gen = 0;
  char *dir = e2e_secure_dir(&gen);
  int fault = cs_key_fault(key, key_len);
  char why[300] = "";
  if (fault) {
    snprintf(why, sizeof why, "secure.get: %s", fault == 1 ? "no key" : "bad key");
    cs_answer(gen, id, NULL, why, NULL, 0, 0);
    free(dir);
    return;
  }
  if (!dir) {
    cs_answer(gen, id, NULL, CS_NO_DIR, NULL, 0, 0);
    return;
  }
  char *kstr = cs_str(key, key_len);
  if (user != 0) {
    size_t wn = strlen(kstr) + 5;
    char *what = (char *)malloc(wn);
    if (!what) abort();
    snprintf(what, wn, "get %s", kstr);
    e2e_note_asked(what, reason ? reason : "", reason && reason_len > 0 ? (size_t)reason_len : 0);
    free(what);
  }
  char *path = e2e_secure_path(dir, kstr, user != 0, "");
  uint8_t *out = NULL;
  size_t len = 0;
  int got = e2e_file_get(path, &out, &len, why, sizeof why);
  if (got > 0) cs_answer(gen, id, "{}", NULL, out, len, 1);
  else if (got == 0) cs_answer(gen, id, "{\"none\":true}", NULL, NULL, 0, 0);
  else cs_answer(gen, id, NULL, why, NULL, 0, 0);
  if (out) cs_wipe(out, len), free(out);
  free(path);
  free(kstr);
  free(dir);
}

void pion_core_secure_get_many(int64_t id, const char *keys, int64_t keys_len, int32_t user, const char *reason, int64_t reason_len) {
  uint64_t gen = 0;
  char *dir = e2e_secure_dir(&gen);
  const char **split = NULL;
  int64_t n = cs_split_keys(keys, keys_len, &split);
  if (n < 0) {
    cs_answer(gen, id, NULL, "secure.getMany: bad key", NULL, 0, 0);
    free(dir);
    return;
  }
  if (!dir) {
    free(split);
    cs_answer(gen, id, NULL, CS_NO_DIR, NULL, 0, 0);
    return;
  }
  if (user != 0 && n > 0) {
    size_t cap = 5;
    for (int64_t i = 0; i < n; i++) cap += strlen(split[i]) + 1;
    char *what = (char *)malloc(cap);
    if (!what) abort();
    size_t pos = (size_t)snprintf(what, cap, "get ");
    for (int64_t i = 0; i < n; i++) {
      if (i > 0) what[pos++] = ',';
      size_t kl = strlen(split[i]);
      memcpy(what + pos, split[i], kl);
      pos += kl;
    }
    what[pos] = '\0';
    e2e_note_asked(what, reason ? reason : "", reason && reason_len > 0 ? (size_t)reason_len : 0);
    free(what);
  }
  char why[300] = "";
  uint8_t **vals = (uint8_t **)calloc((size_t)n + 1, sizeof *vals);
  size_t *lens = (size_t *)calloc((size_t)n + 1, sizeof *lens);
  int *got = (int *)calloc((size_t)n + 1, sizeof *got);
  if (!vals || !lens || !got) abort();
  int failed = 0;
  size_t total = 0;
  for (int64_t i = 0; i < n && !failed; i++) {
    char *path = e2e_secure_path(dir, split[i], user != 0, "");
    int g = e2e_file_get(path, &vals[i], &lens[i], why, sizeof why);
    free(path);
    if (g < 0) failed = 1;
    else if (g > 0) got[i] = 1, total += lens[i];
  }
  if (failed) {
    cs_answer(gen, id, NULL, why, NULL, 0, 0);
  } else {
    uint8_t *all = (uint8_t *)malloc(total ? total : 1);
    if (!all) abort();
    size_t at = 0;
    for (int64_t i = 0; i < n; i++) {
      if (got[i] && lens[i]) memcpy(all + at, vals[i], lens[i]), at += lens[i];
    }
    char *json = cs_sizes_json((size_t)n, lens, got);
    cs_answer(gen, id, json, NULL, all, total, 1);
    free(json);
    cs_wipe(all, total);
    free(all);
  }
  for (int64_t i = 0; i < n; i++) {
    if (vals[i]) cs_wipe(vals[i], lens[i]), free(vals[i]);
  }
  free(vals);
  free(lens);
  free(got);
  free(split);
  free(dir);
}

void pion_core_secure_set(int64_t id, const char *key, int64_t key_len, int32_t user, const uint8_t *bytes, int64_t bytes_len) {
  uint64_t gen = 0;
  char *dir = e2e_secure_dir(&gen);
  int fault = cs_key_fault(key, key_len);
  char why[300] = "";
  if (fault) {
    snprintf(why, sizeof why, "secure.set: %s", fault == 1 ? "no key" : "bad key");
    cs_answer(gen, id, NULL, why, NULL, 0, 0);
    free(dir);
    return;
  }
  if (!dir) {
    cs_answer(gen, id, NULL, CS_NO_DIR, NULL, 0, 0);
    return;
  }
  char *kstr = cs_str(key, key_len);
  size_t blen = bytes && bytes_len > 0 ? (size_t)bytes_len : 0;
  if (e2e_file_set(dir, kstr, user != 0, bytes, blen, why, sizeof why)) cs_answer(gen, id, "{}", NULL, NULL, 0, 0);
  else cs_answer(gen, id, NULL, why, NULL, 0, 0);
  free(kstr);
  free(dir);
}

void pion_core_secure_delete(int64_t id, const char *key, int64_t key_len) {
  uint64_t gen = 0;
  char *dir = e2e_secure_dir(&gen);
  int fault = cs_key_fault(key, key_len);
  char why[300] = "";
  if (fault) {
    snprintf(why, sizeof why, "secure.delete: %s", fault == 1 ? "no key" : "bad key");
    cs_answer(gen, id, NULL, why, NULL, 0, 0);
    free(dir);
    return;
  }
  if (!dir) {
    cs_answer(gen, id, NULL, CS_NO_DIR, NULL, 0, 0);
    return;
  }
  char *kstr = cs_str(key, key_len);
  if (e2e_file_delete(dir, kstr, why, sizeof why)) cs_answer(gen, id, "{}", NULL, NULL, 0, 0);
  else cs_answer(gen, id, NULL, why, NULL, 0, 0);
  free(kstr);
  free(dir);
}

void pion_core_secure_past(int64_t id, const char *key_p, int64_t key_len) {
  uint64_t gen = 0;
  char *dir = e2e_secure_dir(&gen);
  int fault = cs_key_fault(key_p, key_len);
  char why[64];
  if (fault) {
    snprintf(why, sizeof why, "secure.past: %s", fault == 1 ? "no key" : "bad key");
    cs_answer(gen, id, NULL, why, NULL, 0, 0);
  } else if (!dir) {
    cs_answer(gen, id, NULL, CS_NO_DIR, NULL, 0, 0);
  } else {
    cs_answer(gen, id, "{\"sizes\":[]}", NULL, NULL, 0, 1);
  }
  free(dir);
}

void pion_core_secure_ask(int64_t id, const char *reason, int64_t reason_len) {
  e2e_note_asked("ask", reason ? reason : "", reason && reason_len > 0 ? (size_t)reason_len : 0);
  cs_answer(cs_now_gen(), id, "{}", NULL, NULL, 0, 0);
}

#include "core_app_calls.h"

// ── E2E driver host hooks (compiled ONLY into E2E stdio driver via build-e2e-stdio.sh) ──

int32_t pion_core_e2e_device_mode(void) {
  const char *v = getenv("STILLFAIL_E2E_DEVICE_MODE");
  if (v == NULL) return 0;
  if (strcmp(v, "plain") == 0) return 1;
  if (strcmp(v, "page") == 0) return 2;
  return 0;
}

int32_t pion_core_e2e_handover_auto(void) {
  const char *v = getenv("STILLFAIL_E2E_HANDOVER_AUTO");
  if (v != NULL && strcmp(v, "0") == 0) return 0;
  return 1;
}

int32_t pion_core_e2e_handover_by_tests(void) { return 1; }

int32_t pion_core_e2e_trace_requests(void) {
  const char *v = getenv("STILLFAIL_E2E_TRACE_REQUESTS");
  return (v != NULL && strcmp(v, "1") == 0) ? 1 : 0;
}

int32_t pion_core_e2e_use_mesh(void) {
  const char *v = getenv("STILLFAIL_E2E_USE_MESH");
  return (v != NULL && strcmp(v, "1") == 0) ? 1 : 0;
}

int32_t pion_core_e2e_hub_timeout_ms(int32_t which) {
  static const char *const names[] = {"STILLFAIL_E2E_HUB_REQ_MS", "STILLFAIL_E2E_HUB_PING_MS", "STILLFAIL_E2E_HUB_GRACE_MS"};
  if (which < 0 || which > 2) return 0;
  const char *v = getenv(names[which]);
  return v != NULL ? atoi(v) : 0;
}

static pthread_mutex_t g_e2e_trace_mu = PTHREAD_MUTEX_INITIALIZER;

void pion_core_e2e_emit_trace_line(const char *line, int64_t len) {
  if (line == NULL || len <= 0) return;
  pthread_mutex_lock(&g_e2e_trace_mu);
  fwrite("__E2E_REQ__ ", 1, 12, stderr);
  fwrite(line, 1, (size_t)len, stderr);
  fputc('\n', stderr);
  fflush(stderr);
  pthread_mutex_unlock(&g_e2e_trace_mu);
}

void *pion_core_collate_names(const char *ask, int64_t ask_len, int64_t *out_len) {
  (void)ask;
  (void)ask_len;
  *out_len = 0;
  return NULL;
}
