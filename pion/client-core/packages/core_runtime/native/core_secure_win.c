// still.fail's `secure.*` for the Pion core on Windows (core_secure.h), as apps/mbui/src/host/win_core.c answers them
// for the Hermes core, kept where that one keeps them so either app reads what the other kept: sealed with DPAPI for
// this Windows user (CryptProtectData, entropy "fail.still.mbui.core", no prompt of DPAPI's) in files of
// <data>\secure, one a key (its UTF-8 in hex, `.user` after a `user` one's: read only as it was kept), written whole or
// not at all. A key there is none of is taken from still.fail's desktop app (Electron's) sealed file beside the data
// directory (win_electron_sealed.h, included as it is: <data>'s parent is that app's userData where this app is built
// in its place) and sealed here again. A key deleted here leaves a mark (`<data>\secure\<hex>[.user].deleted`) so
// the desktop app's file (left as it is: that app may still be run) never brings it back; a later secure.set of the key
// takes the mark away.
// Each call works on the data directory and generation it was made under (cs_snapshot): what waits on the person's
// thread checks the generation again before it asks and before it writes, so a call made before a close or another
// open never prompts nor writes into another directory.
// What takes the person asks them with Windows Hello (win_hello.h) over this process's window in front, one prompt at a
// time on a thread of its own: secure.ask; secure.get / getMany of a `user` value there is (none asks nobody);
// secure.set of one. Where Hello is not set up (no_device_lock) none of them asks: they fall back to DPAPI alone, as
// win_core.c does. Built without the Windows SDK's WinRT headers (a MinGW toolchain) nothing can ask: those calls fail
// closed (`not_in_front`) instead of passing unasked.
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
// (the C runtime's own wcscpy, swprintf and fopen, bounded here by hand, not its *_s ones MinGW lacks in part)
#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
// (its `#pragma comment(lib, …)` lines are MSVC's: the libraries are named in stillfail_host's pion.toml instead)
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunknown-pragmas"
#include "win_electron_sealed.h"
#include <shlobj.h>
#if defined(__has_include)
#if __has_include(<windows.security.credentials.ui.h>)
#define CORE_SECURE_HELLO 1
#include "win_hello.h"
#endif
#endif
#pragma clang diagnostic pop
#include "core_secure.h"

int32_t pion_core_secure_open(const char *dir, int64_t dir_len) { return cs_open(dir, dir_len); }

// UTF-8 `s` as UTF-16 (malloc'd), NULL when not one.
static WCHAR *wide(const char *s) {
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
  if (n <= 0) return NULL;
  WCHAR *w = (WCHAR *)malloc((size_t)n * sizeof(WCHAR));
  if (!w) abort();
  MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, w, n);
  return w;
}

// What a call works on, taken once as it is made: its generation, <data>\secure, and <data>'s parent (where the
// desktop app keeps its userData, NULL when <data> has none).
typedef struct {
  uint64_t gen;
  WCHAR *sdir, *udir;
} place;

static void place_free(place *p) {
  free(p->sdir);
  free(p->udir);
  p->sdir = p->udir = NULL;
}

// 1 with the call's place, 0 when no data directory is named (`p->gen` still the call's).
static int place_of(place *p) {
  memset(p, 0, sizeof *p);
  char *d = cs_snapshot(&p->gen);
  WCHAR *w = d ? wide(d) : NULL;
  free(d);
  if (!w) return 0;
  size_t n = wcslen(w);
  while (n > 3 && (w[n - 1] == L'\\' || w[n - 1] == L'/')) w[--n] = 0;
  p->sdir = (WCHAR *)malloc((n + 8) * sizeof(WCHAR));
  if (!p->sdir) abort();
  swprintf(p->sdir, n + 8, L"%ls\\secure", w);
  WCHAR *cut = NULL;
  for (WCHAR *c = w; *c; c++)
    if (*c == L'\\' || *c == L'/') cut = c;
  if (cut) {
    *cut = 0;
    p->udir = w;
  } else {
    free(w);
  }
  return 1;
}

static int live(uint64_t gen) { return gen == cs_now_gen(); }

// <data>\secure\<the key's UTF-8 in hex>, `.user` after a `user` one's, then `suffix`
static WCHAR *secure_path(const WCHAR *sdir, const char *key, int user, const WCHAR *suffix) {
  size_t n = wcslen(sdir), k = strlen(key), sn = wcslen(suffix);
  WCHAR *p = (WCHAR *)malloc((n + 7 + 2 * k + sn) * sizeof(WCHAR));
  if (!p) abort();
  memcpy(p, sdir, n * sizeof(WCHAR));
  p[n] = L'\\';
  for (size_t i = 0; i < k; i++) swprintf(p + n + 1 + 2 * i, 3, L"%02x", (unsigned char)key[i]);
  wcscpy(p + n + 1 + 2 * k, user ? L".user" : L"");
  wcscat(p, suffix);
  return p;
}

// What DPAPI mixes in (nothing secret: it keeps another program's blobs out of ours), win_core.c's.
static DATA_BLOB entropy(void) {
  static char e[] = "fail.still.mbui.core";
  DATA_BLOB b = {(DWORD)strlen(e), (BYTE *)e};
  return b;
}

// 1 and the bytes, 0 none, -1 failed (why in `why`).
static int secure_get(const WCHAR *sdir, const char *key, int user, uint8_t **out, size_t *len, char *why, size_t wl) {
  WCHAR *path = secure_path(sdir, key, user, L"");
  HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
  free(path);
  if (f == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    if (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) return 0;
    snprintf(why, wl, "secure.get: not read (%lu)", (unsigned long)e);
    return -1;
  }
  LARGE_INTEGER size;
  if (!GetFileSizeEx(f, &size) || size.QuadPart > (16 << 20)) {
    CloseHandle(f);
    snprintf(why, wl, "secure.get: not read (size)");
    return -1;
  }
  BYTE *sealed = (BYTE *)malloc((size_t)size.QuadPart + 1);
  if (!sealed) abort();
  DWORD got = 0;
  BOOL ok = ReadFile(f, sealed, (DWORD)size.QuadPart, &got, NULL) && got == (DWORD)size.QuadPart;
  CloseHandle(f);
  DATA_BLOB in = {got, sealed}, plain = {0, NULL}, e = entropy();
  if (!ok || !CryptUnprotectData(&in, NULL, &e, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &plain)) {
    snprintf(why, wl, "secure.get: not unsealed (%lu)", (unsigned long)GetLastError());
    free(sealed);
    return -1;
  }
  free(sealed);
  *out = (uint8_t *)malloc(plain.cbData ? plain.cbData : 1);
  if (!*out) abort();
  memcpy(*out, plain.pbData, plain.cbData);
  *len = plain.cbData;
  SecureZeroMemory(plain.pbData, plain.cbData);
  LocalFree(plain.pbData);
  return 1;
}

// `bytes` written whole under `path` (`what` names it in an error): 1 once done.
static int write_whole(const WCHAR *path, const uint8_t *bytes, size_t blen, const char *what, char *why, size_t wl) {
  size_t n = wcslen(path);
  WCHAR *tmp = (WCHAR *)malloc((n + 5) * sizeof(WCHAR));
  if (!tmp) abort();
  swprintf(tmp, n + 5, L"%ls.new", path);
  HANDLE f = CreateFileW(tmp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  DWORD put = 0;
  BOOL ok = f != INVALID_HANDLE_VALUE && (blen == 0 || (WriteFile(f, bytes, (DWORD)blen, &put, NULL) && put == blen));
  DWORD e = ok ? 0 : GetLastError();
  if (f != INVALID_HANDLE_VALUE) {
    if (ok && !FlushFileBuffers(f)) ok = FALSE, e = GetLastError();
    CloseHandle(f);
  }
  // whole or not at all
  if (ok && !MoveFileExW(tmp, path, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) ok = FALSE, e = GetLastError();
  if (!ok) {
    snprintf(why, wl, "%s: not written (%lu)", what, (unsigned long)e);
    DeleteFileW(tmp);
  }
  free(tmp);
  return ok;
}

static int secure_set_held(const WCHAR *sdir, const char *key, int user, const uint8_t *bytes, size_t blen, char *why, size_t wl) {
  SHCreateDirectoryExW(NULL, sdir, NULL);
  DATA_BLOB in = {(DWORD)blen, (BYTE *)bytes}, sealed = {0, NULL}, e = entropy();
  if (!CryptProtectData(&in, L"still.fail mbui core", &e, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &sealed)) {
    snprintf(why, wl, "secure.set: not sealed (%lu)", (unsigned long)GetLastError());
    return 0;
  }
  WCHAR *path = secure_path(sdir, key, user, L"");
  int ok = write_whole(path, sealed.pbData, sealed.cbData, "secure.set", why, wl);
  LocalFree(sealed.pbData);
  free(path);
  // (a mark of an earlier delete taken away; left, it would change nothing a read finds: what is kept is read first)
  if (ok) {
    WCHAR *mark = secure_path(sdir, key, user, L".deleted");
    DeleteFileW(mark);
    free(mark);
  }
  return ok;
}

// secure_set_held under cs_keep_lock, while the call's generation `gen` is live (else nothing is written).
static int secure_set(uint64_t gen, const WCHAR *sdir, const char *key, int user, const uint8_t *bytes, size_t blen, char *why, size_t wl) {
  pthread_mutex_lock(&cs_keep_lock);
  int ok = gen == cs_now_gen() ? secure_set_held(sdir, key, user, bytes, blen, why, wl) : (snprintf(why, wl, "secure: closed"), 0);
  pthread_mutex_unlock(&cs_keep_lock);
  return ok;
}

// Whether `key` (`user`'s or not) was deleted here: 1 marked, 0 not, -1 the mark could not be looked at (why in
// `why`): never taken as no mark.
static int marked_deleted(const WCHAR *sdir, const char *key, int user, char *why, size_t wl) {
  WCHAR *mark = secure_path(sdir, key, user, L".deleted");
  DWORD at = GetFileAttributesW(mark);
  DWORD e = at == INVALID_FILE_ATTRIBUTES ? GetLastError() : 0;
  free(mark);
  if (at != INVALID_FILE_ATTRIBUTES) return 1;
  if (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) return 0;
  snprintf(why, wl, "secure.get: the deleted mark not read (%lu)", (unsigned long)e);
  return -1;
}

// (a test's own step between a migration's read and its write-back: nothing outside tests)
#ifndef CORE_SECURE_BEFORE_WRITE_BACK
#define CORE_SECURE_BEFORE_WRITE_BACK(sdir, key, user)
#endif

// Both values under `key`, whichever there is, marked deleted first (so nothing from the desktop app comes back).
// Missing files are idempotent; real deletion failures propagate.
static int secure_delete(const WCHAR *sdir, const char *key, char *why, size_t wl) {
  SHCreateDirectoryExW(NULL, sdir, NULL);
  for (int user = 0; user < 2; user++) {
    WCHAR *mark = secure_path(sdir, key, user, L".deleted");
    int ok = write_whole(mark, NULL, 0, "secure.delete", why, wl);
    free(mark);
    if (!ok) return 0;
  }
  int ok = 1;
  for (int user = 0; user < 2; user++) {
    WCHAR *path = secure_path(sdir, key, user, L"");
    if (!DeleteFileW(path)) {
      DWORD e = GetLastError();
      if (e != ERROR_FILE_NOT_FOUND && e != ERROR_PATH_NOT_FOUND) {
        if (ok) snprintf(why, wl, "secure.delete: error %lu", (unsigned long)e);
        ok = 0;
      }
    }
    free(path);
  }
  return ok;
}

// What secure_get reads, else (not deleted here) that of still.fail's desktop app beside the data directory, the
// first time asked, sealed again here while the call's generation is live: 1 and the bytes, 0 none, -1 failed (why in
// `why`; a failed write-back is the call's failure).
static int secure_read(const place *p, const char *key, int user, uint8_t **out, size_t *len, char *why, size_t wl) {
  int got = secure_get(p->sdir, key, user, out, len, why, wl);
  if (got != 0 || !p->udir) return got;
  int marked = marked_deleted(p->sdir, key, user, why, wl);
  if (marked != 0) return marked < 0 ? -1 : 0;
  // only no file, or one kept with the other `user`, is none: a file there that is not read or does not open (its key
  // not had from `Local State`, cut short, another Windows user's) fails the call, so no caller makes a key anew in
  // place of the person's
  int had = electron_sealed_get_status(p->udir, key, user, out, len);
  if (had < 0) {
    snprintf(why, wl, "secure.get: the desktop app's sealed file does not open");
    return -1;
  }
  if (had == 0) return 0;
  CORE_SECURE_BEFORE_WRITE_BACK(p->sdir, key, user);
  // kept here again only as one step with a delete's: a delete since the look above wins, and nothing comes back
  pthread_mutex_lock(&cs_keep_lock);
  int ok = 0;
  if (!live(p->gen)) snprintf(why, wl, "secure: closed");
  else if ((marked = marked_deleted(p->sdir, key, user, why, wl)) == 0) ok = secure_set_held(p->sdir, key, user, *out, *len, why, wl);
  pthread_mutex_unlock(&cs_keep_lock);
  if (ok) return 1;
  SecureZeroMemory(*out, *len);
  free(*out);
  *out = NULL;
  return marked > 0 ? 0 : -1;
}

#ifdef CORE_SECURE_HELLO
// This process's window in front, to ask over (NULL: none, and win_hello_ask says not_in_front).
static HWND own_window(void) {
  HWND w = GetForegroundWindow();
  DWORD pid = 0;
  if (w) GetWindowThreadProcessId(w, &pid);
  return w && pid == GetCurrentProcessId() ? w : NULL;
}
// NULL once the person said yes (or no Hello is set up: DPAPI alone), else why not.
static const char *person_ask(const char *reason) {
  const char *no = win_hello_ask(own_window(), reason);
  return no && strcmp(no, "no_device_lock") == 0 ? NULL : no;
}
static const char *person_cannot(void) {
  const char *no = win_hello_check();
  return no && strcmp(no, "no_device_lock") == 0 ? NULL : no;
}
#else
static const char *person_ask(const char *reason) {
  (void)reason;
  return "not_in_front";
}
static const char *person_cannot(void) { return "not_in_front"; }
#endif

// ── the person's thread: what asks the person, one prompt at a time, the core's thread going on ──

enum { PERSON_ASK, PERSON_GET, PERSON_SET, PERSON_GET_MANY };

typedef struct person_job {
  struct person_job *next;
  place at;             // the call's generation and directories
  int64_t id;
  int op;
  char *key, *reason;   // malloc'd
  char *keys;           // a getMany's NUL-ended keys, malloc'd
  int64_t keys_len;
  uint8_t *bytes;       // a set's, malloc'd, wiped once done
  size_t blen;
} person_job;

static pthread_mutex_t p_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t p_more = PTHREAD_COND_INITIALIZER;
static person_job *p_head, *p_tail;
static int p_started;

static void get_many(const place *at, int64_t id, const char *keys_p, int64_t keys_len, int user, int ask, const char *reason) {
  const char **keys = NULL;
  int64_t n = cs_split_keys(keys_p, keys_len, &keys);
  if (n < 0) {
    cs_answer(at->gen, id, NULL, "secure.getMany: bad key", NULL, 0, 0);
    return;
  }
  char why[200] = "";
  uint8_t **vals = (uint8_t **)calloc((size_t)n + 1, sizeof *vals);
  size_t *lens = (size_t *)calloc((size_t)n + 1, sizeof *lens);
  int *got = (int *)calloc((size_t)n + 1, sizeof *got);
  if (!vals || !lens || !got) abort();
  int any = 0, failed = 0;
  size_t total = 0;
  for (int64_t i = 0; i < n && !failed; i++) {
    int g = secure_read(at, keys[i], user, &vals[i], &lens[i], why, sizeof why);
    if (g < 0) failed = 1;
    else if (g > 0) got[i] = 1, any = 1, total += lens[i];
  }
  const char *no = !failed && any && user && ask ? person_ask(reason) : NULL;
  if (failed) {
    cs_answer(at->gen, id, NULL, why, NULL, 0, 0);
  } else if (no) {
    cs_answer(at->gen, id, NULL, no, NULL, 0, 0);
  } else {
    uint8_t *all = (uint8_t *)malloc(total ? total : 1);
    if (!all) abort();
    size_t off = 0;
    for (int64_t i = 0; i < n; i++)
      if (got[i] && lens[i]) memcpy(all + off, vals[i], lens[i]), off += lens[i];
    char *json = cs_sizes_json((size_t)n, lens, got);
    cs_answer(at->gen, id, json, NULL, all, total, 1);
    free(json);
    SecureZeroMemory(all, total);
    free(all);
  }
  for (int64_t i = 0; i < n; i++)
    if (vals[i]) SecureZeroMemory(vals[i], lens[i]), free(vals[i]);
  free(vals);
  free(lens);
  free(got);
  free(keys);
}

static void person_do(person_job *j) {
  char why[200] = "";
  const place *at = &j->at;
  // (a close or another open meanwhile: nobody asked, nothing written, the answer would be dropped)
  if (!live(at->gen)) return;
  if (j->op == PERSON_ASK) {
    const char *no = person_ask(j->reason);
    cs_answer(at->gen, j->id, no ? NULL : "{}", no, NULL, 0, 0);
  } else if (j->op == PERSON_GET) {
    uint8_t *out = NULL;
    size_t len = 0;
    // none asks nobody
    int got = secure_read(at, j->key, 1, &out, &len, why, sizeof why);
    const char *no = got > 0 ? person_ask(j->reason) : NULL;
    if (got < 0) cs_answer(at->gen, j->id, NULL, why, NULL, 0, 0);
    else if (got == 0) cs_answer(at->gen, j->id, "{\"none\":true}", NULL, NULL, 0, 0);
    else if (no) cs_answer(at->gen, j->id, NULL, no, NULL, 0, 0);
    else cs_answer(at->gen, j->id, "{}", NULL, out, len, 1);
    if (out) SecureZeroMemory(out, len), free(out);
  } else if (j->op == PERSON_GET_MANY) {
    get_many(at, j->id, j->keys, j->keys_len, 1, 1, j->reason);
  } else {
    static const uint8_t none = 0;
    const char *no = person_cannot();
    if (no) cs_answer(at->gen, j->id, NULL, no, NULL, 0, 0);
    else if (!live(at->gen)) return;
    else if (secure_set(at->gen, at->sdir, j->key, 1, j->bytes ? j->bytes : &none, j->bytes ? j->blen : 0, why, sizeof why))
      cs_answer(at->gen, j->id, "{}", NULL, NULL, 0, 0);
    else cs_answer(at->gen, j->id, NULL, why, NULL, 0, 0);
  }
}

static void person_free(person_job *j) {
  if (j->bytes) SecureZeroMemory(j->bytes, j->blen), free(j->bytes);
  place_free(&j->at);
  free(j->key);
  free(j->keys);
  free(j->reason);
  free(j);
}

static void *person_thread(void *arg) {
  (void)arg;
#ifdef CORE_SECURE_HELLO
  // (WinRT for Hello's calls, for as long as the process: win_hello.h's own begin finds it begun)
  RoInitialize(RO_INIT_MULTITHREADED);
#endif
  for (;;) {
    pthread_mutex_lock(&p_lock);
    while (!p_head) pthread_cond_wait(&p_more, &p_lock);
    person_job *j = p_head;
    p_head = j->next;
    if (!p_head) p_tail = NULL;
    pthread_mutex_unlock(&p_lock);
    person_do(j);
    person_free(j);
  }
  return NULL;
}

static void person_queue(person_job *j) {
  pthread_mutex_lock(&p_lock);
  if (!p_started) {
    pthread_t t;
    if (pthread_create(&t, NULL, person_thread, NULL) == 0) {
      pthread_detach(t);
      p_started = 1;
    }
  }
  int started = p_started;
  if (started) {
    if (p_tail) p_tail->next = j;
    else p_head = j;
    p_tail = j;
    pthread_cond_signal(&p_more);
  }
  pthread_mutex_unlock(&p_lock);
  if (started) return;
  // (no thread to ask on: nobody asked, said as nowhere to ask)
  cs_answer(j->at.gen, j->id, NULL, "not_in_front", NULL, 0, 0);
  person_free(j);
}

static person_job *job(const place *at, int64_t id, int op) {
  person_job *j = (person_job *)calloc(1, sizeof *j);
  if (!j) abort();
  j->at = *at;
  j->id = id;
  j->op = op;
  return j;
}

// The call's place, or 0 once its fault (a bad key, no directory) is answered.
static int start(place *at, int64_t id, const char *op, const char *key, int64_t key_len, int keyed) {
  int has = place_of(at);
  int fault = keyed ? cs_key_fault(key, key_len) : 0;
  char why[64];
  if (fault) {
    snprintf(why, sizeof why, "%s: %s", op, fault == 1 ? "no key" : "bad key");
    cs_answer(at->gen, id, NULL, why, NULL, 0, 0);
  } else if (!has) {
    cs_answer(at->gen, id, NULL, CS_NO_DIR, NULL, 0, 0);
  }
  if (fault || !has) {
    place_free(at);
    return 0;
  }
  return 1;
}

void pion_core_secure_get(int64_t id, const char *key_p, int64_t key_len, int32_t user, const char *reason, int64_t reason_len) {
  place at;
  if (!start(&at, id, "secure.get", key_p, key_len, 1)) return;
  char *key = cs_str(key_p, key_len);
  if (user) {
    person_job *j = job(&at, id, PERSON_GET);
    j->key = key;
    j->reason = cs_str(reason, reason_len);
    person_queue(j);
    return;
  }
  char why[200] = "";
  uint8_t *out = NULL;
  size_t len = 0;
  int got = secure_read(&at, key, 0, &out, &len, why, sizeof why);
  if (got > 0) cs_answer(at.gen, id, "{}", NULL, out, len, 1);
  else if (got == 0) cs_answer(at.gen, id, "{\"none\":true}", NULL, NULL, 0, 0);
  else cs_answer(at.gen, id, NULL, why, NULL, 0, 0);
  if (out) SecureZeroMemory(out, len), free(out);
  free(key);
  place_free(&at);
}

void pion_core_secure_get_many(int64_t id, const char *keys, int64_t keys_len, int32_t user, const char *reason, int64_t reason_len) {
  const char **split = NULL;
  int64_t n = cs_split_keys(keys, keys_len, &split);
  free(split);
  place at;
  if (n < 0) {
    place_of(&at);
    cs_answer(at.gen, id, NULL, "secure.getMany: bad key", NULL, 0, 0);
    place_free(&at);
    return;
  }
  if (!start(&at, id, "secure.getMany", NULL, 0, 0)) return;
  if (user) {
    person_job *j = job(&at, id, PERSON_GET_MANY);
    j->keys = (char *)malloc(keys_len > 0 ? (size_t)keys_len : 1);
    if (!j->keys) abort();
    if (keys_len > 0) memcpy(j->keys, keys, (size_t)keys_len);
    j->keys_len = keys_len > 0 ? keys_len : 0;
    j->reason = cs_str(reason, reason_len);
    person_queue(j);
    return;
  }
  get_many(&at, id, keys, keys_len, 0, 0, NULL);
  place_free(&at);
}

void pion_core_secure_set(int64_t id, const char *key_p, int64_t key_len, int32_t user, const uint8_t *bytes, int64_t bytes_len) {
  place at;
  if (!start(&at, id, "secure.set", key_p, key_len, 1)) return;
  char *key = cs_str(key_p, key_len);
  size_t blen = bytes && bytes_len > 0 ? (size_t)bytes_len : 0;
  if (user) {
    person_job *j = job(&at, id, PERSON_SET);
    j->key = key;
    if (blen) {
      j->bytes = (uint8_t *)malloc(blen);
      if (!j->bytes) abort();
      memcpy(j->bytes, bytes, blen);
      j->blen = blen;
    }
    person_queue(j);
    return;
  }
  static const uint8_t none = 0;
  char why[200] = "";
  if (secure_set(at.gen, at.sdir, key, 0, blen ? bytes : &none, blen, why, sizeof why)) cs_answer(at.gen, id, "{}", NULL, NULL, 0, 0);
  else cs_answer(at.gen, id, NULL, why, NULL, 0, 0);
  free(key);
  place_free(&at);
}

void pion_core_secure_delete(int64_t id, const char *key_p, int64_t key_len) {
  place at;
  if (!start(&at, id, "secure.delete", key_p, key_len, 1)) return;
  char *key = cs_str(key_p, key_len);
  char why[200] = "";
  pthread_mutex_lock(&cs_keep_lock);
  int deleted = secure_delete(at.sdir, key, why, sizeof why);
  pthread_mutex_unlock(&cs_keep_lock);
  if (deleted) cs_answer(at.gen, id, "{}", NULL, NULL, 0, 0);
  else cs_answer(at.gen, id, NULL, why, NULL, 0, 0);
  free(key);
  place_free(&at);
}

// Nothing was kept here before under another name (only Apple's Keychain accounts were): no values.
void pion_core_secure_past(int64_t id, const char *key_p, int64_t key_len) {
  place at;
  if (!start(&at, id, "secure.past", key_p, key_len, 1)) return;
  cs_answer(at.gen, id, "{\"sizes\":[]}", NULL, NULL, 0, 1);
  place_free(&at);
}

void pion_core_secure_ask(int64_t id, const char *reason, int64_t reason_len) {
  place at;
  memset(&at, 0, sizeof at);
  at.gen = cs_now_gen();
  person_job *j = job(&at, id, PERSON_ASK);
  j->reason = cs_str(reason, reason_len);
  person_queue(j);
}

// kept.read, listen.* and picked.* (core_app_calls.h): win_core.c's, a saved file read on the core's thread.
#include "core_app_calls.h"

#include "../../../../../client/hermes-host/win_collate.h"

void *pion_core_collate_names(const char *ask, int64_t ask_len, int64_t *out_len) {
  *out_len = 0;
  if (!ask || ask_len <= 0) return NULL;
  char *answer = win_collate_answer(ask, (size_t)ask_len, NULL);
  if (answer) *out_len = (int64_t)strlen(answer);
  return answer;
}
