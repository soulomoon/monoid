// The still.fail client core on Windows (core_api.h), as Android runs it: Hermes 0.81.4 in-process on the Rust shell, in
// the engine prebuilt for Windows (apps/mbui/engine as stillfail_engine.dll, beside stillfail_shell.dll: scripts/native.ts
// parts `engine` and `shell`, win32-x64), the core as Hermes bytecode (core.hbc beside the app, or $MB_CORE_BUNDLE:
// scripts/core.sh hermes). What the core says comes back through the engine's `say`, through core_native.c into mbui's
// queue (mb_post), which asks for the frame that takes it (win_app.c); the calls only the app does are
// answered here, as android_core.c's CoreHost and apple_core.mm do:
//   secure.* (still.fail hosts/bridge.ts): what the core keeps out of the files it syncs (the lock's signing seed, a vault's
//     key), sealed with DPAPI for this Windows user (CryptProtectData, no prompt of DPAPI's) in files of <data>\secure,
//     one a key (its UTF-8 in hex, `.user` after a `user` one's: read only as it was kept). secure.get {key, user,
//     reason} -> {} + the bytes, or {none: true}; secure.set {key, user} + the bytes -> {}; secure.delete {key} -> {};
//     secure.ask {reason} -> {}. What takes the person asks them with Windows Hello (win_hello.h), as apple_core.mm
//     asks with LocalAuthentication, one prompt at a time on a thread of its own (the person's: the core's thread goes
//     on meanwhile): secure.ask; secure.get of a `user` value there is (none asks nobody); secure.set of one. Where Hello
//     is not set up or not there (no_device_lock: a password-only or local account, a VM, an RDP session) none of them
//     asks: reads, writes and asks all fall back to DPAPI alone, as safe as this Windows login (as linux_core.c keeps).
//   kept.read {at, start, end} -> {} + the bytes, or {none: true}: a file the app saved (its path, as mb_host_keep_where
//     said it) read back, bytes start to end (the core's downloads: drive-kept.ts `saved`).
//   listen.* (a login's loopback listener, mbui's win_listen.c): listen.open {port, host} -> {id, port};
//     listen.next {id} -> {request, method, path, headers} + the body, or {end: true}; listen.respond {id, request,
//     status, headers} + the body -> {}; listen.close {id} -> {}.
//   text.collate {names} -> {value: [place, …]}, at once (engine.h app_sync): the order people read names in, the
//     system's (win_collate.h: 中文 by pinyin).
// The app's files are under %LOCALAPPDATA%\<its id>\core ($MBUI_CORE_DATA instead: fail.still.mbui's its own, never the
// desktop app's); built in still.fail's desktop app's place (scripts/win.sh's stable and beta: MBUI_OWN), that app's
// own, where it kept them (its userData, %APPDATA%\<its name>: still.fail, youdid.wtf; core\ there, as its core's:
// apps/desktop/src/main.ts), signed in, its prefs and chats as they were, its sealed keys taken as they are first asked
// for (win_electron_sealed.h), as apple_engine.m and apple_core.mm have it on the Mac. MB_CORE_TRACE=1 says what the core says (its first 300 bytes) and the app's calls on stderr; MB_CORE_DEBUG=1
// the core's debug lines; MBUI_SECURE_TEST=1 round-trips secure.* once as the core starts (SECURE_TEST … on stderr).
// Every allocation here is checked: one that fails answers its call "out of memory" (OOM), or ends the core with that
// fatal, never a NULL written through.
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shlobj.h>
#include <wincrypt.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "core_api.h"
// mbui's own (scripts/win.sh puts its src/host first in cl's include path, CL): the forwarding listen_api.h beside this
// file names mbui where the module's checkout has it, which win.sh's copy of the module does not
#include <listen_api.h>
#include "engine.h"
#include "win_electron_sealed.h"
#include "win_collate.h"
#include "win_hello.h"

#pragma comment(lib, "crypt32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "uuid.lib")
#pragma comment(lib, "stillfail_engine.lib")
// the shell's own (client/shell's C ABI: stillfail_shell.dll beside the engine, its import library from scripts/native.ts
// part `shell`, found through LIB: scripts/win.sh), for what the app asks of it past the core (a remote screen's frames)
#pragma comment(lib, "stillfail_shell.dll.lib")
void sf_shell_set_say(const void *shell, void (*say)(void *, const uint8_t *, size_t, const uint8_t *, size_t), void *ctx);
uint8_t sf_shell_screen_ack(const void *shell, uint64_t call, double ts);
uint8_t sf_shell_screen_ack_wait(const void *shell, uint64_t call, double ts, uint32_t wait_us);
uint8_t sf_shell_screen_input(const void *shell, uint64_t call, const uint8_t *json, size_t len);
void sf_shell_set_media(const void *shell, uint8_t (*media)(void *, uint64_t, uint8_t, uint8_t, uint64_t, uint64_t, const uint8_t *, size_t),
                        void *ctx);


static struct {
  sf_engine *engine;  // under `gate`: answers from other threads look at it there
  SRWLOCK gate;
  void *shell;  // the engine's shell (engine.h `shell`), under `gate`: NULL before it starts and once the core stops
  mb_core_message_fn on_message;
  void *ctx;
  WCHAR *secure_dir;
} W = {NULL, SRWLOCK_INIT};

static int tracing(void) {
  static int on = -1;
  if (on < 0) on = getenv("MB_CORE_TRACE") != NULL;
  return on;
}

#define OOM "out of memory"

// (malloc'd; NULL when it cannot be)
static WCHAR *wide(const char *s) {
  int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
  WCHAR *w = malloc((size_t)(n ? n : 1) * sizeof(WCHAR));
  if (!w) return NULL;
  if (!MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n)) w[0] = 0;
  return w;
}

// (malloc'd; NULL when it cannot be)
static char *utf8(const WCHAR *w) {
  int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
  char *s = malloc((size_t)(n ? n : 1));
  if (!s) return NULL;
  if (!WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL)) s[0] = 0;
  return s;
}

static void say_fatal(const char *why) {
  char buf[600];
  int n = snprintf(buf, sizeof buf, "{\"fatal\":\"%s\"}", why);
  fprintf(stderr, "[core] %s\n", why);
  if (W.on_message) W.on_message(buf, (size_t)n, NULL, 0, W.ctx);
}

// ── answers, from any thread ──

static void answer(uint64_t id, const char *json, const char *error, const uint8_t *bytes, size_t blen) {
  if (tracing()) fprintf(stderr, "[core trace] <- %llu %s%s\n", (unsigned long long)id, error ? "error " : "", error ? error : json);
  AcquireSRWLockShared(&W.gate);
  if (W.engine) sf_engine_complete(W.engine, id, json, json ? strlen(json) : 0, error, error ? strlen(error) : 0, bytes, blen);
  ReleaseSRWLockShared(&W.gate);
}

// ── a little JSON, for the calls' arguments (objects of numbers, strings, booleans and arrays of strings) ──

static const char *ws(const char *p) {
  while (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r') p++;
  return p;
}

static const char *skip_string(const char *p) {
  for (p++; *p; p++) {
    if (*p == '\\' && p[1]) p++;
    else if (*p == '"') return p + 1;
  }
  return NULL;
}

static const char *skip(const char *p) {
  p = ws(p);
  if (*p == '"') return skip_string(p);
  if (*p == '{' || *p == '[') {
    char close = *p == '{' ? '}' : ']';
    int object = *p == '{';
    p = ws(p + 1);
    if (*p == close) return p + 1;
    for (;;) {
      if (object) {
        if (*p != '"' || !(p = skip_string(p))) return NULL;
        p = ws(p);
        if (*p != ':') return NULL;
        p++;
      }
      if (!(p = skip(p))) return NULL;
      p = ws(p);
      if (*p == ',') p = ws(p + 1);
      else if (*p == close) return p + 1;
      else return NULL;
    }
  }
  const char *s = p;
  while (*p && !strchr(",}] \t\r\n", *p)) p++;
  return p == s ? NULL : p;
}

// Where the value of `key` in the object `json` (NUL-terminated) begins; NULL when it has none.
static const char *jget(const char *json, const char *key) {
  const char *p = ws(json);
  if (*p != '{') return NULL;
  p = ws(p + 1);
  size_t kl = strlen(key);
  while (*p == '"') {
    const char *k = p + 1, *e = skip_string(p);
    if (!e) return NULL;
    p = ws(e);
    if (*p != ':') return NULL;
    p = ws(p + 1);
    if ((size_t)(e - 1 - k) == kl && memcmp(k, key, kl) == 0) return p;
    if (!(p = skip(p))) return NULL;
    p = ws(p);
    if (*p != ',') return NULL;
    p = ws(p + 1);
  }
  return NULL;
}

static void put_utf8(char *out, size_t *o, unsigned cp) {
  if (cp < 0x80) out[(*o)++] = (char)cp;
  else if (cp < 0x800) out[(*o)++] = (char)(0xc0 | (cp >> 6)), out[(*o)++] = (char)(0x80 | (cp & 63));
  else if (cp < 0x10000) out[(*o)++] = (char)(0xe0 | (cp >> 12)), out[(*o)++] = (char)(0x80 | ((cp >> 6) & 63)), out[(*o)++] = (char)(0x80 | (cp & 63));
  else out[(*o)++] = (char)(0xf0 | (cp >> 18)), out[(*o)++] = (char)(0x80 | ((cp >> 12) & 63)), out[(*o)++] = (char)(0x80 | ((cp >> 6) & 63)), out[(*o)++] = (char)(0x80 | (cp & 63));
}

// The string at `p` (a JSON string), as UTF-8 (malloc'd); NULL when it is not one, or when it cannot be allocated.
static char *jstr(const char *p) {
  if (!p || *p != '"') return NULL;
  const char *e = skip_string(p);
  if (!e) return NULL;
  char *out = malloc((size_t)(e - p) * 2 + 1);
  if (!out) return NULL;
  size_t o = 0;
  for (p++; p < e - 1; p++) {
    if (*p != '\\') {
      out[o++] = *p;
      continue;
    }
    p++;
    switch (*p) {
      case 'n': out[o++] = '\n'; break;
      case 't': out[o++] = '\t'; break;
      case 'r': out[o++] = '\r'; break;
      case 'b': out[o++] = '\b'; break;
      case 'f': out[o++] = '\f'; break;
      case 'u': {
        unsigned cp = 0, lo = 0;
        if (sscanf(p + 1, "%4x", &cp) != 1) cp = 0xfffd;
        p += 4;
        if (cp >= 0xd800 && cp < 0xdc00 && p[1] == '\\' && p[2] == 'u' && sscanf(p + 3, "%4x", &lo) == 1 && lo >= 0xdc00 && lo < 0xe000) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
          p += 6;
        }
        put_utf8(out, &o, cp);
        break;
      }
      default: out[o++] = *p;
    }
  }
  out[o] = 0;
  return out;
}

static int jnum(const char *p, double *out) {
  if (!p) return 0;
  char *end;
  *out = strtod(p, &end);
  return end != p;
}

static int jtrue(const char *p) { return p && strncmp(p, "true", 4) == 0; }

// mbui's host's (win_life.h): the app's identity, its name, its own environment
const wchar_t *mb_win_app_id(void);
const wchar_t *mb_win_app_name(void);
const wchar_t *mb_win_env(const wchar_t *name);
// the app's window (win_app.c), the one Windows Hello asks over
void *mb_app_hwnd(void);

// built in still.fail's desktop app's place (MBUI_OWN): that app's userData (%APPDATA%\<its name>, malloc'd), else NULL
static WCHAR *desktop_app_data(void) {
  const wchar_t *own = mb_win_env(L"MBUI_OWN"), *name = mb_win_app_name();
  if (!own || wcscmp(own, L"1") != 0 || !name || !*name) return NULL;
  PWSTR roaming = NULL;
  if (SHGetKnownFolderPath(&FOLDERID_RoamingAppData, 0, NULL, &roaming) != S_OK) return NULL;
  size_t n = wcslen(roaming) + wcslen(name) + 2;
  WCHAR *dir = malloc(n * sizeof(WCHAR));
  if (dir) swprintf(dir, n, L"%ls\\%ls", roaming, name);
  CoTaskMemFree(roaming);
  return dir;
}

// ── secure.* ──

static SRWLOCK secure_dir_lock = SRWLOCK_INIT;

static WCHAR *secure_dir_dup(void) {
  AcquireSRWLockShared(&secure_dir_lock);
  WCHAR *copy = W.secure_dir ? _wcsdup(W.secure_dir) : NULL;
  ReleaseSRWLockShared(&secure_dir_lock);
  return copy;
}

static WCHAR *secure_tombstone_path(const WCHAR *path) {
  if (!path) return NULL;
  size_t n = wcslen(path);
  WCHAR *t = malloc((n + 9) * sizeof(WCHAR));
  if (!t) return NULL;
  swprintf(t, n + 9, L"%ls.deleted", path);
  return t;
}

// <data>\secure\<the key's UTF-8 in hex>, `.user` after a `user` one's
// (NULL when it cannot be allocated)
static WCHAR *secure_path(const char *key, int user) {
  WCHAR *dir = secure_dir_dup();
  if (!dir) return NULL;
  size_t n = wcslen(dir), k = strlen(key);
  WCHAR *p = malloc((n + 7 + 2 * k) * sizeof(WCHAR));
  if (!p) {
    free(dir);
    return NULL;
  }
  memcpy(p, dir, n * sizeof(WCHAR));
  free(dir);
  p[n] = L'\\';
  for (size_t i = 0; i < k; i++) swprintf(p + n + 1 + 2 * i, 3, L"%02x", (unsigned char)key[i]);
  wcscpy_s(p + n + 1 + 2 * k, 6, user ? L".user" : L"");
  return p;
}

// What DPAPI mixes in (nothing secret: it keeps another program's blobs out of ours).
static DATA_BLOB entropy(void) {
  static char e[] = "fail.still.mbui.core";
  DATA_BLOB b = {(DWORD)strlen(e), (BYTE *)e};
  return b;
}

// 1 and the bytes, 0 none, -1 failed (why in `why`).
static int secure_get(const char *key, int user, uint8_t **out, size_t *len, char *why, size_t wl) {
  WCHAR *path = secure_path(key, user);
  if (!path) {
    snprintf(why, wl, "secure.get: " OOM);
    return -1;
  }
  HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
  free(path);
  if (f == INVALID_HANDLE_VALUE) {
    DWORD e = GetLastError();
    if (e == ERROR_FILE_NOT_FOUND || e == ERROR_PATH_NOT_FOUND) return 0;
    snprintf(why, wl, "secure.get: not read (%lu)", e);
    return -1;
  }
  LARGE_INTEGER size;
  if (!GetFileSizeEx(f, &size) || size.QuadPart < 0 || size.QuadPart >= MAXDWORD) {
    snprintf(why, wl, "secure.get: not read (%lu)", GetLastError());
    CloseHandle(f);
    return -1;
  }
  BYTE *sealed = malloc((size_t)size.QuadPart + 1);
  if (!sealed) {
    CloseHandle(f);
    snprintf(why, wl, "secure.get: " OOM);
    return -1;
  }
  DWORD got = 0;
  BOOL ok = ReadFile(f, sealed, (DWORD)size.QuadPart, &got, NULL);
  CloseHandle(f);
  DATA_BLOB in = {got, sealed}, plain = {0}, e = entropy();
  if (!ok || !CryptUnprotectData(&in, NULL, &e, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &plain)) {
    snprintf(why, wl, "secure.get: not unsealed (%lu)", GetLastError());
    free(sealed);
    return -1;
  }
  free(sealed);
  *out = malloc(plain.cbData ? plain.cbData : 1);
  if (!*out) {
    SecureZeroMemory(plain.pbData, plain.cbData);
    LocalFree(plain.pbData);
    snprintf(why, wl, "secure.get: " OOM);
    return -1;
  }
  memcpy(*out, plain.pbData, plain.cbData);
  *len = plain.cbData;
  SecureZeroMemory(plain.pbData, plain.cbData);
  LocalFree(plain.pbData);
  return 1;
}

static int secure_set(const char *key, int user, const uint8_t *bytes, size_t blen, char *why, size_t wl) {
  WCHAR *dir = secure_dir_dup();
  if (dir) {
    SHCreateDirectoryExW(NULL, dir, NULL);
    free(dir);
  }
  DATA_BLOB in = {(DWORD)blen, (BYTE *)bytes}, sealed = {0}, e = entropy();
  if (!CryptProtectData(&in, L"still.fail mbui core", &e, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &sealed)) {
    snprintf(why, wl, "secure.set: not sealed (%lu)", GetLastError());
    return 0;
  }
  WCHAR *path = secure_path(key, user);
  WCHAR *tmp = path ? malloc((wcslen(path) + 5) * sizeof(WCHAR)) : NULL;
  if (!tmp) {
    snprintf(why, wl, "secure.set: " OOM);
    LocalFree(sealed.pbData);
    free(path);
    return 0;
  }
  size_t n = wcslen(path);
  swprintf(tmp, n + 5, L"%ls.new", path);
  HANDLE f = CreateFileW(tmp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
  DWORD put = 0;
  BOOL ok = f != INVALID_HANDLE_VALUE && WriteFile(f, sealed.pbData, sealed.cbData, &put, NULL) && put == sealed.cbData;
  if (f != INVALID_HANDLE_VALUE) ok = FlushFileBuffers(f) && ok, CloseHandle(f);
  // whole or not at all
  ok = ok && MoveFileExW(tmp, path, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH);
  if (ok) {
    WCHAR *tomb = secure_tombstone_path(path);
    if (tomb) DeleteFileW(tomb), free(tomb);
  } else {
    snprintf(why, wl, "secure.set: not written (%lu)", GetLastError()), DeleteFileW(tmp);
  }
  LocalFree(sealed.pbData);
  free(tmp);
  free(path);
  return ok;
}

// Both values under `key`, whichever there is. Missing files are idempotent; real deletion failures propagate.
// Writes a `.deleted` tombstone so legacy Electron migration in `secure_read` never resurrects deleted credentials.
static int secure_delete(const char *key, char *why, size_t wl) {
  int ok = 1;
  WCHAR *dir = secure_dir_dup();
  if (dir) {
    SHCreateDirectoryExW(NULL, dir, NULL);
    free(dir);
  }
  for (int user = 0; user < 2; user++) {
    WCHAR *path = secure_path(key, user);
    if (!path) {
      if (ok && why && wl) snprintf(why, wl, "secure.delete: " OOM);
      ok = 0;
      continue;
    }
    if (!DeleteFileW(path)) {
      DWORD e = GetLastError();
      if (e != ERROR_FILE_NOT_FOUND && e != ERROR_PATH_NOT_FOUND) {
        if (ok && why && wl) snprintf(why, wl, "secure.delete: error %lu", (unsigned long)e);
        ok = 0;
      }
    }
    WCHAR *tomb = secure_tombstone_path(path);
    if (tomb) {
      HANDLE tf = CreateFileW(tomb, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
      if (tf != INVALID_HANDLE_VALUE) {
        CloseHandle(tf);
      }
      free(tomb);
    }
    free(path);
  }
  return ok;
}

// What secure_get reads, else, none here in still.fail's desktop app's place, that app's, the first time asked, sealed
// again here: 1 and the bytes, 0 none, -1 failed (why in `why`).
static int secure_read(const char *key, int user, uint8_t **out, size_t *len, char *why, size_t wl) {
  int got = secure_get(key, user, out, len, why, wl);
  if (got == 0) {
    WCHAR *path = secure_path(key, user);
    WCHAR *tomb = secure_tombstone_path(path);
    BOOL deleted = tomb != NULL && GetFileAttributesW(tomb) != INVALID_FILE_ATTRIBUTES;
    free(tomb);
    free(path);
    if (deleted) return 0;
  }
  WCHAR *desktop = got == 0 ? desktop_app_data() : NULL;
  if (desktop && electron_sealed_get(desktop, key, user, out, len)) {
    char set_why[200] = "";
    if (!secure_set(key, user, *out, *len, set_why, sizeof set_why)) fprintf(stderr, "[core] %s\n", set_why);
    got = 1;
  }
  free(desktop);
  return got;
}

static void free_strs(char **items, size_t count) {
  if (!items) return;
  for (size_t i = 0; i < count; i++) free(items[i]);
  free(items);
}

// A JSON array of strings at `p`, as malloc'd UTF-8 strings: 1 on success, 0 when not one.
static int jstrs(const char *p, char ***out, size_t *count) {
  *out = NULL;
  *count = 0;
  if (!p) return 0;
  p = ws(p);
  if (*p != '[') return 0;
  p = ws(p + 1);
  if (*p == ']') return 1;
  size_t cap = 4, n = 0;
  char **items = malloc(cap * sizeof(char *));
  if (!items) return 0;
  for (;;) {
    if (*p != '"') {
      free_strs(items, n);
      return 0;
    }
    char *s = jstr(p);
    const char *next = skip_string(p);
    if (!s || !next) {
      free(s);
      free_strs(items, n);
      return 0;
    }
    if (n == cap) {
      cap *= 2;
      char **grown = realloc(items, cap * sizeof(char *));
      if (!grown) {
        free(s);
        free_strs(items, n);
        return 0;
      }
      items = grown;
    }
    items[n++] = s;
    p = ws(next);
    if (*p == ',') p = ws(p + 1);
    else if (*p == ']') {
      *out = items;
      *count = n;
      return 1;
    } else {
      free_strs(items, n);
      return 0;
    }
  }
}

// ── the person's thread: what asks the person (Windows Hello), one prompt at a time, the core's thread going on ──

enum { PERSON_ASK, PERSON_GET, PERSON_SET, PERSON_GET_MANY };

typedef struct person_job {
  struct person_job *next;
  uint64_t id;
  int op;
  char *key, *reason;  // malloc'd (key NULL for an ask/getMany, reason NULL where none was said)
  char **keys;         // a getMany's, malloc'd
  size_t nkeys;
  uint8_t *bytes;      // a set's, malloc'd, wiped once done
  size_t blen;
} person_job;

static struct {
  SRWLOCK lock;
  CONDITION_VARIABLE more;
  person_job *head, *tail;
  int started;
} P = {SRWLOCK_INIT, CONDITION_VARIABLE_INIT, NULL, NULL, 0};

static void secure_get_many(uint64_t id, char **keys, size_t n, int user, int ask_person, HWND window, const char *reason) {
  char why[200] = "";
  uint8_t **vals = n ? calloc(n, sizeof(uint8_t *)) : NULL;
  size_t *lens = n ? calloc(n, sizeof(size_t)) : NULL;
  int *gots = n ? calloc(n, sizeof(int)) : NULL;
  int any = 0, failed = 0;
  size_t total = 0;
  if (n && (!vals || !lens || !gots)) {
    snprintf(why, sizeof why, "secure.getMany: " OOM);
    failed = 1;
    n = 0;  // (nothing read, nothing to free in vals)
  }
  for (size_t i = 0; i < n; i++) {
    if (!keys[i] || !*keys[i]) {
      snprintf(why, sizeof why, "secure.getMany: bad key");
      failed = 1;
      break;
    }
    int got = secure_read(keys[i], user, &vals[i], &lens[i], why, sizeof why);
    if (got < 0) {
      failed = 1;
      break;
    }
    gots[i] = got;
    if (got > 0) {
      any = 1;
      total += lens[i];
    }
  }
  const char *no = NULL;
  if (!failed && any && user && ask_person) {
    no = win_hello_ask(window, reason);
    if (no && strcmp(no, "no_device_lock") == 0) no = NULL;
  }
  if (failed) {
    answer(id, NULL, why, NULL, 0);
  } else if (no) {
    answer(id, NULL, no, NULL, 0);
  } else {
    size_t jcap = 16 + n * 24;
    char *jbuf = malloc(jcap);
    uint8_t *all = total ? malloc(total) : NULL;
    if (!jbuf || (total && !all)) {
      answer(id, NULL, "secure.getMany: " OOM, NULL, 0);
      free(jbuf);
      free(all);
      goto done;
    }
    size_t jlen = (size_t)snprintf(jbuf, jcap, "{\"sizes\":[");
    size_t at = 0;
    for (size_t i = 0; i < n; i++) {
      if (i > 0) jbuf[jlen++] = ',';
      if (gots[i] > 0) {
        jlen += (size_t)snprintf(jbuf + jlen, jcap - jlen, "%zu", lens[i]);
        if (lens[i]) {
          memcpy(all + at, vals[i], lens[i]);
          at += lens[i];
        }
      } else {
        jlen += (size_t)snprintf(jbuf + jlen, jcap - jlen, "-1");
      }
    }
    snprintf(jbuf + jlen, jcap - jlen, "]}");
    answer(id, jbuf, NULL, all, total);
    free(jbuf);
    if (all) SecureZeroMemory(all, total), free(all);
  }
done:
  for (size_t i = 0; i < n; i++) {
    if (vals && vals[i]) SecureZeroMemory(vals[i], lens[i]), free(vals[i]);
  }
  free(vals);
  free(lens);
  free(gots);
}

static void person_do(person_job *j) {
  char why[200] = "";
  const char *no = NULL;
  HWND window = (HWND)mb_app_hwnd();
  if (j->op == PERSON_ASK) {
    no = win_hello_ask(window, j->reason);
    if (no && strcmp(no, "no_device_lock") == 0) no = NULL;
    if (no) answer(j->id, NULL, no, NULL, 0);
    else answer(j->id, "{}", NULL, NULL, 0);
  } else if (j->op == PERSON_GET) {
    uint8_t *out = NULL;
    size_t len = 0;
    // none asks nobody (a probe for a key, MBUI_SECURE_TEST's)
    int got = secure_read(j->key, 1, &out, &len, why, sizeof why);
    if (got > 0) no = win_hello_ask(window, j->reason);
    // (no Hello here, no_device_lock: read with DPAPI alone, as safe as the Windows login, as it was kept; a cancel,
    // a window not in front or Hello's own error still refuses)
    if (no && strcmp(no, "no_device_lock") == 0) no = NULL;
    if (got < 0) answer(j->id, NULL, why, NULL, 0);
    else if (got == 0) answer(j->id, "{\"none\":true}", NULL, NULL, 0);
    else if (no) answer(j->id, NULL, no, NULL, 0);
    else answer(j->id, "{}", NULL, out, len);
    if (out) SecureZeroMemory(out, len), free(out);
  } else if (j->op == PERSON_GET_MANY) {
    secure_get_many(j->id, j->keys, j->nkeys, 1, 1, window, j->reason);
  } else {
    static const uint8_t none = 0;
    // no Hello here (no_device_lock): kept with DPAPI alone for this Windows login, as reads and asks fall back, so
    // password-only and local accounts, VMs and RDP sessions are not refused; where Hello is set up, reads still ask
    no = win_hello_check();
    if (no && strcmp(no, "no_device_lock") == 0) no = NULL;
    if (no) answer(j->id, NULL, no, NULL, 0);
    else if (secure_set(j->key, 1, j->bytes ? j->bytes : &none, j->bytes ? j->blen : 0, why, sizeof why)) answer(j->id, "{}", NULL, NULL, 0);
    else answer(j->id, NULL, why, NULL, 0);
  }
}

static void person_free(person_job *j) {
  if (j->bytes) SecureZeroMemory(j->bytes, j->blen), free(j->bytes);
  free(j->key);
  free_strs(j->keys, j->nkeys);
  free(j->reason);
  free(j);
}

static DWORD WINAPI person_thread(void *arg) {
  (void)arg;
  // (WinRT for Hello's calls, for as long as the process: win_hello.h's own begin finds it begun)
  RoInitialize(RO_INIT_MULTITHREADED);
  for (;;) {
    AcquireSRWLockExclusive(&P.lock);
    while (!P.head) SleepConditionVariableSRW(&P.more, &P.lock, INFINITE, 0);
    person_job *j = P.head;
    P.head = j->next;
    if (!P.head) P.tail = NULL;
    ReleaseSRWLockExclusive(&P.lock);
    person_do(j);
    person_free(j);
  }
}

// The job taken (its strings its own, its bytes copied), to the person's thread, begun the first time.
static void person_queue_job(person_job *j) {
  AcquireSRWLockExclusive(&P.lock);
  if (!P.started) {
    HANDLE t = CreateThread(NULL, 0, person_thread, NULL, 0, NULL);
    if (t) CloseHandle(t), P.started = 1;
  }
  int started = P.started;
  if (started) {
    if (P.tail) P.tail->next = j;
    else P.head = j;
    P.tail = j;
  }
  ReleaseSRWLockExclusive(&P.lock);
  if (started) {
    WakeConditionVariable(&P.more);
    return;
  }
  // (no thread to ask on: nobody asked, said as nowhere to ask)
  answer(j->id, NULL, "not_in_front", NULL, 0);
  person_free(j);
}

static void person_queue(uint64_t id, int op, char *key, char *reason, const uint8_t *bytes, size_t blen) {
  person_job *j = calloc(1, sizeof *j);
  if (!j) {
    free(key);
    free(reason);
    answer(id, NULL, OOM, NULL, 0);
    return;
  }
  j->id = id;
  j->op = op;
  j->key = key;
  j->reason = reason;
  if (bytes && blen) {
    j->bytes = malloc(blen);
    if (!j->bytes) {
      person_free(j);
      answer(id, NULL, OOM, NULL, 0);
      return;
    }
    memcpy(j->bytes, bytes, blen);
    j->blen = blen;
  }
  person_queue_job(j);
}

static void core_secure(uint64_t id, const char *op, const char *json, const uint8_t *bytes, size_t blen) {
  int user = jtrue(jget(json, "user"));
  char why[200] = "";
  if (strcmp(op, "secure.ask") == 0) {
    person_queue(id, PERSON_ASK, NULL, jstr(jget(json, "reason")), NULL, 0);
    return;
  }
  if (strcmp(op, "secure.getMany") == 0) {
    char **keys = NULL;
    size_t nkeys = 0;
    if (!jstrs(jget(json, "keys"), &keys, &nkeys)) {
      answer(id, NULL, "secure.getMany: no keys", NULL, 0);
      return;
    }
    if (user) {
      person_job *j = calloc(1, sizeof *j);
      if (!j) {
        free_strs(keys, nkeys);
        answer(id, NULL, "secure.getMany: " OOM, NULL, 0);
        return;
      }
      j->id = id;
      j->op = PERSON_GET_MANY;
      j->keys = keys;
      j->nkeys = nkeys;
      j->reason = jstr(jget(json, "reason"));
      person_queue_job(j);
    } else {
      secure_get_many(id, keys, nkeys, 0, 0, NULL, NULL);
      free_strs(keys, nkeys);
    }
    return;
  }
  char *key = jstr(jget(json, "key"));
  int get = strcmp(op, "secure.get") == 0, set = strcmp(op, "secure.set") == 0;
  if (!key || !*key) {
    snprintf(why, sizeof why, "%s: no key", op);
    answer(id, NULL, why, NULL, 0);
  } else if (user && (get || set)) {
    // (the key handed on, the job's now)
    person_queue(id, get ? PERSON_GET : PERSON_SET, key, get ? jstr(jget(json, "reason")) : NULL, bytes, blen);
    return;
  } else if (strcmp(op, "secure.get") == 0) {
    uint8_t *out = NULL;
    size_t len = 0;
    int got = secure_read(key, user, &out, &len, why, sizeof why);
    if (got > 0) answer(id, "{}", NULL, out, len);
    else if (got == 0) answer(id, "{\"none\":true}", NULL, NULL, 0);
    else answer(id, NULL, why, NULL, 0);
    if (out) SecureZeroMemory(out, len), free(out);
  } else if (strcmp(op, "secure.set") == 0) {
    static const uint8_t none = 0;
    if (secure_set(key, user, bytes ? bytes : &none, bytes ? blen : 0, why, sizeof why)) answer(id, "{}", NULL, NULL, 0);
    else answer(id, NULL, why, NULL, 0);
  } else if (strcmp(op, "secure.delete") == 0) {
    if (secure_delete(key, why, sizeof why)) answer(id, "{}", NULL, NULL, 0);
    else answer(id, NULL, why, NULL, 0);
  } else {
    answer(id, NULL, "unsupported", NULL, 0);
  }
  free(key);
}

// MBUI_SECURE_TEST=1: set, get, delete, get once, through the same paths the core's calls take.
static void secure_test(void) {
  static const uint8_t seed[] = {1, 2, 3, 250, 0, 7};
  char why[200] = "";
  uint8_t *out = NULL;
  size_t len = 0;
  int set = secure_set("mbui-secure-test", 0, seed, sizeof seed, why, sizeof why);
  int got = secure_get("mbui-secure-test", 0, &out, &len, why, sizeof why);
  int same = got == 1 && len == sizeof seed && memcmp(out, seed, len) == 0;
  free(out);
  out = NULL;
  // read only as it was kept: asked as the person's, it is none
  int apart = secure_get("mbui-secure-test", 1, &out, &len, why, sizeof why) == 0;
  free(out);
  out = NULL;
  int del_ok = secure_delete("mbui-secure-test", why, sizeof why);
  int gone = del_ok && secure_get("mbui-secure-test", 0, &out, &len, why, sizeof why) == 0;
  free(out);
  fprintf(stderr, "SECURE_TEST %s (set %d, read back %d, apart %d, deleted %d)%s%s\n", set && same && apart && gone ? "ok" : "FAILED", set,
          same, apart, gone, why[0] ? ": " : "", why);
}

// ── listen.* ──

typedef struct request {
  struct request *next;
  char *json;
  uint8_t *body;
  size_t blen;
} request;

typedef struct waiter {
  struct waiter *next;
  uint64_t id;
} waiter;

typedef struct listening {
  struct listening *next;
  int lid;
  int ended;
  request *requests, *requests_tail;  // come, not yet taken by a listen.next
  waiter *waiting, *waiting_tail;     // listen.next calls waiting for one
} listening;

static CRITICAL_SECTION listen_lock;
static listening *listens;

static listening *find_listen(int lid) {
  for (listening *l = listens; l; l = l->next)
    if (l->lid == lid && !l->ended) return l;
  return NULL;
}

// What a listener says, from its queue: a request (handed to a waiting listen.next, else kept), or its end.
static void listen_took(void *ctx, const char *json, size_t len, const uint8_t *body, size_t blen) {
  listening *l = ctx;
  EnterCriticalSection(&listen_lock);
  if (!json) {
    l->ended = 1;
    waiter *w = l->waiting;
    l->waiting = l->waiting_tail = NULL;
    for (request *r = l->requests, *n; r; r = n) n = r->next, free(r->json), free(r->body), free(r);
    l->requests = l->requests_tail = NULL;
    for (listening **p = &listens; *p; p = &(*p)->next)
      if (*p == l) {
        *p = l->next;
        break;
      }
    LeaveCriticalSection(&listen_lock);
    for (waiter *n; w; w = n) n = w->next, answer(w->id, "{\"end\":true}", NULL, NULL, 0), free(w);
    free(l);
    return;
  }
  if (l->waiting) {
    waiter *w = l->waiting;
    l->waiting = w->next;
    if (!l->waiting) l->waiting_tail = NULL;
    LeaveCriticalSection(&listen_lock);
    char *j = malloc(len + 1);
    if (j) {
      memcpy(j, json, len);
      j[len] = 0;
      static const uint8_t none = 0;
      answer(w->id, j, NULL, blen ? body : &none, blen);
      free(j);
    } else {
      answer(w->id, NULL, "listen.next: " OOM, NULL, 0);
    }
    free(w);
    return;
  }
  // (one that cannot be kept is let go of: its client is never answered, as by a listener gone)
  request *r = calloc(1, sizeof *r);
  if (r) r->json = malloc(len + 1), r->body = malloc(blen ? blen : 1);
  if (!r || !r->json || !r->body) {
    LeaveCriticalSection(&listen_lock);
    if (r) free(r->json), free(r->body), free(r);
    fprintf(stderr, "[core] listen: a request let go of: " OOM "\n");
    return;
  }
  memcpy(r->json, json, len);
  r->json[len] = 0;
  if (blen) memcpy(r->body, body, blen);
  r->blen = blen;
  if (l->requests_tail) l->requests_tail->next = r;
  else l->requests = r;
  l->requests_tail = r;
  LeaveCriticalSection(&listen_lock);
}

static void core_listen(uint64_t id, const char *op, const char *json, const uint8_t *bytes, size_t blen) {
  double which = 0;
  int has_id = jnum(jget(json, "id"), &which);
  char buf[160];
  if (strcmp(op, "listen.open") == 0) {
    double port = -1;
    char *host = jstr(jget(json, "host"));
    if (!jnum(jget(json, "port"), &port) || !host) {
      answer(id, NULL, "listen.open: port and host", NULL, 0);
      free(host);
      return;
    }
    listening *l = calloc(1, sizeof *l);
    if (!l) {
      free(host);
      answer(id, NULL, "listen.open: " OOM, NULL, 0);
      return;
    }
    char why[160] = "";
    int bound = 0;
    // in the list before it can say anything
    EnterCriticalSection(&listen_lock);
    l->lid = -1;
    l->next = listens;
    listens = l;
    LeaveCriticalSection(&listen_lock);
    int lid = mb_listen_open(host, (int)port, listen_took, l, &bound, why, sizeof why);
    free(host);
    EnterCriticalSection(&listen_lock);
    if (!lid) {
      for (listening **p = &listens; *p; p = &(*p)->next)
        if (*p == l) {
          *p = l->next;
          break;
        }
      LeaveCriticalSection(&listen_lock);
      free(l);
      answer(id, NULL, why, NULL, 0);
      return;
    }
    l->lid = lid;
    LeaveCriticalSection(&listen_lock);
    snprintf(buf, sizeof buf, "{\"id\":%d,\"port\":%d}", lid, bound);
    answer(id, buf, NULL, NULL, 0);
  } else if (strcmp(op, "listen.next") == 0) {
    EnterCriticalSection(&listen_lock);
    listening *l = has_id ? find_listen((int)which) : NULL;
    if (!l) {
      LeaveCriticalSection(&listen_lock);
      answer(id, "{\"end\":true}", NULL, NULL, 0);
      return;
    }
    if (l->requests) {
      request *r = l->requests;
      l->requests = r->next;
      if (!l->requests) l->requests_tail = NULL;
      LeaveCriticalSection(&listen_lock);
      answer(id, r->json, NULL, r->body, r->blen);
      free(r->json), free(r->body), free(r);
      return;
    }
    waiter *w = calloc(1, sizeof *w);
    if (!w) {
      LeaveCriticalSection(&listen_lock);
      answer(id, NULL, "listen.next: " OOM, NULL, 0);
      return;
    }
    w->id = id;
    if (l->waiting_tail) l->waiting_tail->next = w;
    else l->waiting = w;
    l->waiting_tail = w;
    LeaveCriticalSection(&listen_lock);
  } else if (strcmp(op, "listen.respond") == 0) {
    double req = 0, status = 502;
    jnum(jget(json, "status"), &status);
    const char *names[64];
    char *kept[64];
    int n = 0;
    const char *h = jget(json, "headers");
    if (h && *h == '[') {
      h = ws(h + 1);
      while (*h == '[' && n + 2 <= 64) {
        const char *k = ws(h + 1);
        const char *ke = skip(k);
        const char *v = ke ? ws(*ws(ke) == ',' ? ws(ke) + 1 : ke) : NULL;
        char *ks = jstr(k), *vs = jstr(v);
        if (ks && vs) kept[n] = ks, names[n] = ks, n++, kept[n] = vs, names[n] = vs, n++;
        else free(ks), free(vs);
        if (!(h = skip(h))) break;
        h = ws(h);
        if (*h == ',') h = ws(h + 1);
      }
    }
    if (has_id && jnum(jget(json, "request"), &req)) mb_listen_respond((int)which, (long)req, (int)status, names, n / 2, bytes, bytes ? blen : 0);
    for (int i = 0; i < n; i++) free(kept[i]);
    answer(id, "{}", NULL, NULL, 0);
  } else if (strcmp(op, "listen.close") == 0) {
    if (has_id) mb_listen_close((int)which);
    answer(id, "{}", NULL, NULL, 0);
  } else {
    answer(id, NULL, "unsupported", NULL, 0);
  }
}

// Every listener of this core closed (the core ends).
static void listen_close_all(void) {
  int lids[64], n = 0;
  EnterCriticalSection(&listen_lock);
  for (listening *l = listens; l && n < 64; l = l->next)
    if (l->lid > 0 && !l->ended) lids[n++] = l->lid;
  LeaveCriticalSection(&listen_lock);
  for (int i = 0; i < n; i++) mb_listen_close(lids[i]);
}

// ── the engine's host ──

static void on_say(void *ctx, const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)ctx;
  if (tracing()) fprintf(stderr, "[core trace] says %.*s%s\n", (int)(len < 300 ? len : 300), json, len > 300 ? "..." : "");
  if (W.on_message) W.on_message(json, len, bytes, blen, W.ctx);
}

// What the shell says to the app itself (a remote screen's picture and sound: client/shell `istream.tap`), from its
// threads, as the core says it; nothing once the core is stopping.
static void on_shell_say(void *ctx, const uint8_t *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)ctx;
  AcquireSRWLockShared(&W.gate);
  if (W.engine && W.on_message) W.on_message((const char *)json, len, bytes, blen, W.ctx);
  ReleaseSRWLockShared(&W.gate);
}

// Where a remote screen's records are offered before they are said (mb_core_route_media): the app's host's.
static mb_core_media_fn volatile media_take;

void mb_core_route_media(mb_core_media_fn take) { InterlockedExchangePointer((PVOID volatile *)&media_take, (PVOID)take); }

// A remote screen's record the shell reads itself, offered to the app's host first (client/shell `Media`): whether it
// took it (decoded, shown and acknowledged there; nothing said); nothing once the core is stopping.
static uint8_t on_shell_media(void *ctx, uint64_t call, uint8_t kind, uint8_t key, uint64_t seq, uint64_t ts, const uint8_t *bytes,
                              size_t len) {
  (void)ctx;
  mb_core_media_fn take = (mb_core_media_fn)InterlockedCompareExchangePointer((PVOID volatile *)&media_take, NULL, NULL);
  if (!take) return 0;
  int took = 0;
  AcquireSRWLockShared(&W.gate);
  if (W.engine) took = take(call, kind, key, seq, ts, bytes, len);
  ReleaseSRWLockShared(&W.gate);
  return took ? 1 : 0;
}

// The shell started (engine.h `shell`, on the core's thread before its script runs): a remote screen's frames said to
// the app by it, not through the core's JS (its views tapped: client/shell `istream.tap`), and offered first to the
// app's host, which decodes and shows those it routes past the app's queue (mb_core_route_media).
static void on_shell(void *ctx, void *shell) {
  (void)ctx;
  AcquireSRWLockExclusive(&W.gate);
  W.shell = shell;
  ReleaseSRWLockExclusive(&W.gate);
  sf_shell_set_say(shell, on_shell_say, NULL);
  sf_shell_set_media(shell, on_shell_media, NULL);
}

int mb_core_screen_ack(double call, double ts) {
  int done = 0;
  if (call < 1) return 0;
  AcquireSRWLockShared(&W.gate);
  if (W.engine && W.shell) done = sf_shell_screen_ack(W.shell, (uint64_t)call, ts) != 0;
  ReleaseSRWLockShared(&W.gate);
  return done;
}

int mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us) {
  int done = 0;
  if (call < 1) return 0;
  AcquireSRWLockShared(&W.gate);
  if (W.engine && W.shell) done = sf_shell_screen_ack_wait(W.shell, (uint64_t)call, ts, wait_us) != 0;
  ReleaseSRWLockShared(&W.gate);
  return done;
}

int mb_core_screen_input(double call, const uint8_t *json, size_t len) {
  int done = 0;
  if (call < 1 || !json || len == 0) return 0;
  AcquireSRWLockShared(&W.gate);
  if (W.engine && W.shell) done = sf_shell_screen_input(W.shell, (uint64_t)call, json, len) != 0;
  ReleaseSRWLockShared(&W.gate);
  return done;
}

// ── kept.read ──

static void core_kept(uint64_t id, const char *op, const char *json) {
  if (strcmp(op, "kept.read") != 0) {
    answer(id, NULL, "unsupported", NULL, 0);
    return;
  }
  char *at = jstr(jget(json, "at"));
  double start = 0, end = 0;
  if (!at || !jnum(jget(json, "start"), &start) || !jnum(jget(json, "end"), &end) || end < start || end - start > 64.0 * 1024 * 1024) {
    free(at);
    answer(id, NULL, "kept.read: at, start and end", NULL, 0);
    return;
  }
  WCHAR *path = wide(at);
  free(at);
  if (!path) {
    answer(id, NULL, "kept.read: " OOM, NULL, 0);
    return;
  }
  HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  free(path);
  if (f == INVALID_HANDLE_VALUE) {
    answer(id, "{\"none\":true}", NULL, NULL, 0);
    return;
  }
  size_t want = (size_t)(end - start), got = 0;
  uint8_t *buf = malloc(want ? want : 1);
  if (!buf) {
    CloseHandle(f);
    answer(id, NULL, "kept.read: " OOM, NULL, 0);
    return;
  }
  LARGE_INTEGER at_byte;
  at_byte.QuadPart = (LONGLONG)start;
  int ok = SetFilePointerEx(f, at_byte, NULL, FILE_BEGIN);
  while (ok && got < want) {
    DWORD n = 0;
    DWORD ask = (DWORD)((want - got) > 0x7fffffff ? 0x7fffffff : (want - got));
    if (!ReadFile(f, buf + got, ask, &n, NULL) || n == 0) break;
    got += n;
  }
  CloseHandle(f);
  if (!ok) answer(id, "{\"none\":true}", NULL, NULL, 0);
  else answer(id, "{}", NULL, buf, got);
  free(buf);
}

static void on_app_call(void *ctx, uint64_t id, const char *op, const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)ctx;
  char *j = malloc(len + 1);
  if (!j) {
    answer(id, NULL, OOM, NULL, 0);
    return;
  }
  memcpy(j, json, len);
  j[len] = 0;
  if (tracing()) fprintf(stderr, "[core trace] -> %llu %s %.*s (here)\n", (unsigned long long)id, op, (int)(len < 120 ? len : 120), j);
  if (strncmp(op, "secure.", 7) == 0) core_secure(id, op, j, bytes, blen);
  else if (strncmp(op, "kept.", 5) == 0) core_kept(id, op, j);
  else core_listen(id, op, j, bytes, blen);
  free(j);
}

// A call only the app answers at once (engine.h app_sync): text.collate, the system's order of names; anything else
// the shell's (NULL).
static char *on_app_sync(void *ctx, const char *op, const char *json, size_t len) {
  (void)ctx;
  if (strcmp(op, "text.collate") != 0) return NULL;
  return win_collate_shared_answer(json, len, NULL);
}

static void on_log(void *ctx, int level, const char *text, size_t len) {
  (void)ctx;
  static int debug = -1;
  if (debug < 0) debug = getenv("MB_CORE_DEBUG") != NULL;
  if (level < 1 && !debug) return;
  fprintf(stderr, "[core %s] %.*s\n", level >= 3 ? "error" : level == 2 ? "warn" : level == 1 ? "info" : "debug", (int)len, text);
}

// $MB_CORE_BUNDLE, else core.hbc beside the app.
static WCHAR *script_path(void) {
  const WCHAR *env = _wgetenv(L"MB_CORE_BUNDLE");
  if (env && *env) return _wcsdup(env);
  WCHAR exe[MAX_PATH * 2];
  DWORD n = GetModuleFileNameW(NULL, exe, MAX_PATH * 2);
  while (n > 0 && exe[n - 1] != L'\\' && exe[n - 1] != L'/') n--;
  wcscpy_s(exe + n, MAX_PATH * 2 - n, L"core.hbc");
  return _wcsdup(exe);
}

// (NULL: not read, or no memory for it)
static uint8_t *read_all(const WCHAR *path, size_t *len) {
  if (!path) return NULL;
  HANDLE f = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, 0, NULL);
  if (f == INVALID_HANDLE_VALUE) return NULL;
  LARGE_INTEGER size;
  uint8_t *b = GetFileSizeEx(f, &size) && size.QuadPart >= 0 && size.QuadPart < MAXDWORD ? malloc((size_t)size.QuadPart + 1) : NULL;
  if (!b) {
    CloseHandle(f);
    return NULL;
  }
  DWORD got = 0;
  BOOL ok = ReadFile(f, b, (DWORD)size.QuadPart, &got, NULL);
  CloseHandle(f);
  if (!ok) {
    free(b);
    return NULL;
  }
  *len = got;
  return b;
}

/// $MBUI_CORE_DATA, else still.fail's desktop app's in its place (its userData's core), else %LOCALAPPDATA%\<the app's
/// id, fail.still.mbui>\core (engine->data_dir in core_client.h): kept once asked.
const char *mb_core_data_dir(void) {
  static char *dir;
  if (dir) return dir;
  const WCHAR *env = _wgetenv(L"MBUI_CORE_DATA");
  WCHAR *path = NULL, *desktop = NULL;
  if (env && *env) {
    path = _wcsdup(env);
  } else if ((desktop = desktop_app_data()) != NULL) {
    size_t n = wcslen(desktop) + 8;
    path = malloc(n * sizeof(WCHAR));
    if (path) swprintf(path, n, L"%ls\\core", desktop);
    free(desktop);
  } else {
    PWSTR local = NULL;
    if (SHGetKnownFolderPath(&FOLDERID_LocalAppData, 0, NULL, &local) != S_OK) return NULL;
    const wchar_t *id = mb_win_app_id();
    if (!id || !*id) id = L"fail.still.mbui";
    size_t n = wcslen(local) + wcslen(id) + 8;
    path = malloc(n * sizeof(WCHAR));
    if (path) swprintf(path, n, L"%ls\\%ls\\core", local, id);
    CoTaskMemFree(local);
  }
  // (none, where it cannot be allocated: asked again, as the core is started again)
  if (!path) return NULL;
  SHCreateDirectoryExW(NULL, path, NULL);
  dir = utf8(path);
  free(path);
  return dir;
}

void mb_core_start(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx) {
  if (W.engine) return;
  static int once;
  if (!once) InitializeCriticalSection(&listen_lock), once = 1;
  W.on_message = on_message;
  W.ctx = ctx;
  WCHAR *dir = wide(data_dir);
  // (the one before kept until this one is had)
  WCHAR *secure = dir ? malloc((wcslen(dir) + 10) * sizeof(WCHAR)) : NULL;
  if (!secure) {
    free(dir);
    say_fatal(OOM);
    return;
  }
  SHCreateDirectoryExW(NULL, dir, NULL);
  swprintf(secure, wcslen(dir) + 10, L"%ls\\secure", dir);
  free(dir);
  AcquireSRWLockExclusive(&secure_dir_lock);
  WCHAR *old_secure = W.secure_dir;
  W.secure_dir = secure;
  ReleaseSRWLockExclusive(&secure_dir_lock);
  free(old_secure);
  if (getenv("MBUI_SECURE_TEST")) secure_test();
  WCHAR *path = script_path();
  size_t len = 0;
  uint8_t *script = read_all(path, &len);
  char *where = path ? utf8(path) : NULL;
  free(path);
  if (!where) {
    free(script);
    free(where);
    say_fatal(OOM);
    return;
  }
  if (!script) {
    char why[400];
    snprintf(why, sizeof why, "no core script (core.hbc beside the app, or MB_CORE_BUNDLE): %s", where);
    for (char *c = why; *c; c++)
      if (*c == '\\' || *c == '"') *c = '/';
    free(where);
    say_fatal(why);
    return;
  }
  sf_engine_host host = {NULL, on_say, on_app_call, on_log, NULL, on_app_sync, on_shell};
  sf_engine *e = sf_engine_start(script, len, "core.hbc", data_dir, cloud_origin, beta, "windows", &host);
  free(script);
  if (!e) {
    free(where);
    say_fatal("the core's thread did not start");
    return;
  }
  AcquireSRWLockExclusive(&W.gate);
  W.engine = e;
  ReleaseSRWLockExclusive(&W.gate);
  fprintf(stderr, "[core] started in Hermes (%zu bytes of bytecode, %s), its files in %s, cloud %s%s\n", len, where, data_dir, cloud_origin,
          beta ? " (beta)" : "");
  free(where);
}

void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  AcquireSRWLockShared(&W.gate);
  if (W.engine) sf_engine_receive(W.engine, json, len, bytes, blen);
  ReleaseSRWLockShared(&W.gate);
}

void mb_core_stop(void) {
  AcquireSRWLockExclusive(&W.gate);
  sf_engine *e = W.engine;
  W.engine = NULL;  // no answer reaches it after this
  W.shell = NULL;   // nor an ack its shell (stopped with it)
  ReleaseSRWLockExclusive(&W.gate);
  if (!e) return;
  listen_close_all();
  sf_engine_stop(e);  // joins the core's thread
  W.on_message = NULL;
  fprintf(stderr, "[core] stopped\n");
}
