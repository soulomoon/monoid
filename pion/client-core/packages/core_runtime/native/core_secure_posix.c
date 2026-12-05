// still.fail's `secure.*` for the Pion core on Linux (core_secure.h), as apps/mbui/src/host/linux_core.c keeps them:
// in the desktop's Secret Service (libsecret: GNOME Keyring, KWallet) where one answers, each value a secret of its
// own under fail.still.mbui.core.dir {dir, key, user}, or under linux_core.c's schema fail.still.mbui.core {key, user}
// where linux_core.c kept it in its default directory (`kr_slot_for`);
// where none does (no session bus, no keyring running, no libsecret on the system), files of `<data>/secure` readable
// by this user alone (0700 directory, 0600 files, written whole or not at all), one a key (its UTF-8 in hex, `.user`
// after a `user` one's).
//
// libsecret is opened when first needed (dlopen of libsecret-1.so.0: a program linking the core needs no libsecret
// to build or run), and whether the Secret Service answers is asked once, as linux_core.c's `keyring()` does.
// With it, a set first leaves `<file>.kr` (synced, its directory synced) and then stores the value, taking the plain
// file away once stored; a get falls back to the plain file a session without a Secret Service wrote; a delete clears
// both. What the Secret Service holds locked and was not let open (the person said no to unlocking) is never taken
// as none: a get of it fails, and a delete that leaves it fails and keeps its marker. Without it, a value whose `.kr` marker is there is kept in a Secret Service this session cannot reach: get,
// set and delete fail ("Secret Service unavailable") rather than read it as none or write over it.
//
// Every keyed call is answered off the core's thread, in the order made, by one thread of its own (a locked keyring
// asks the person to unlock it: linux_core.c answers off the core's thread too). Nothing asks the person here
// (secure.ask → {}; client/core-ts host.ts `secureAsk`), and nothing was kept before (secure.past → no values).
// Android's are `core_secure_android.c`'s (the Keystore, through dev.mbui.CoreHost): built for Android, this file
// fails every call closed, never keeping a value in a plain file there.
#include "core_secure.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>
#if defined(__linux__) && !defined(__ANDROID__)
#include <dlfcn.h>
#endif

int32_t pion_core_secure_open(const char *dir, int64_t dir_len) { return cs_open(dir, dir_len); }

#ifdef __ANDROID__
static const char *refused(void) { return "secure: the Android Keystore is core_secure_android.c's, not built here"; }
#else
static const char *refused(void) { return NULL; }
#endif

// ── the Secret Service ──

// Which values a data directory's are there, key by key, by the key's `.kr` marker: one linux_core.c wrote (empty)
// says the value is under linux_core.c's schema, fail.still.mbui.core {key, user}, the shared items of every directory
// it ran on; one this file writes says "dir\n", the value under fail.still.mbui.core.dir {dir, key, user}, `dir` the
// data directory's real path. A key with no marker, or with "dir\n", is kept under `dir` in every directory, the
// default one too: a shared item another directory's app kept is never taken, written over or cleared (even after a
// crash between the marker and the store). A key with linux_core.c's marker is kept where linux_core.c kept it in its
// default directory (`$HOME/.local/share/fail.still.mbui/core`, by real path: the same item, so going back to the app
// loses nothing). In any other directory, the shared items hold one for another directory, or for this one under
// another XDG_DATA_HOME or MBUI_CORE_DATA. Either way it is refused (`kr_shared_holds`), never read as none.
//
// `slot`: NULL for linux_core.c's schema, else the `dir` attribute.

// What the Secret Service is asked (libsecret's, or a test's): 1 found / done, 0 none, -1 failed with `why`.
typedef struct {
  // Whether one answers (asked once).
  int (*available)(char *why, size_t wl);
  // 1 and the value (malloc'd), 0 none it would give (a locked item it was not let open is none too: see `count`),
  // -1 failed.
  int (*lookup)(const char *slot, const char *key, int user, uint8_t **out, size_t *len, char *why, size_t wl);
  // 1 stored, -1 failed.
  int (*store)(const char *slot, const char *key, int user, const char *label, const uint8_t *bytes, size_t blen, char *why,
               size_t wl);
  // 1 cleared what it could (perhaps not a locked item: see `count`), -1 failed.
  int (*clear)(const char *slot, const char *key, int user, char *why, size_t wl);
  // How many items there are under these attributes, locked ones too, asked without unlocking anything; -1 failed.
  int (*count)(const char *slot, const char *key, int user, char *why, size_t wl);
} cs_keyring;

#if defined(__linux__) && !defined(__ANDROID__)
// libsecret's and GLib's ABI as <libsecret/secret.h> and <glib.h> declare it (stable since libsecret 0.19).
typedef struct {
  uint32_t domain;
  int code;
  char *message;
} ls_error;
typedef struct {
  const char *name;
  int type;  // SECRET_SCHEMA_ATTRIBUTE_STRING 0, _INTEGER 1, _BOOLEAN 2
} ls_attribute;
typedef struct {
  const char *name;
  int flags;  // SECRET_SCHEMA_NONE
  ls_attribute attributes[32];
  int reserved;
  void *reserved1, *reserved2, *reserved3, *reserved4, *reserved5, *reserved6, *reserved7;
} ls_schema;
typedef struct ls_list {
  void *data;
  struct ls_list *next, *prev;
} ls_list;

static struct {
  void *(*service_get_sync)(int flags, void *cancellable, ls_error **error);
  void *(*lookup_binary_sync)(const ls_schema *schema, void *cancellable, ls_error **error, ...);
  int (*store_binary_sync)(const ls_schema *schema, const char *collection, const char *label, void *value, void *cancellable,
                           ls_error **error, ...);
  int (*clear_sync)(const ls_schema *schema, void *cancellable, ls_error **error, ...);
  ls_list *(*search_sync)(const ls_schema *schema, int flags, void *cancellable, ls_error **error, ...);
  void *(*value_new)(const char *secret, ssize_t length, const char *content_type);
  const char *(*value_get)(void *value, size_t *length);
  void (*value_unref)(void *value);
  void (*error_free)(ls_error *error);
  void (*object_unref)(void *object);
  void (*list_free_full)(ls_list *list, void (*free_fn)(void *));
} LS;

// linux_core.c's schema: fail.still.mbui.core {key: string, user: boolean}
static const ls_schema ls_core_schema = {"fail.still.mbui.core", 0, {{"key", 0}, {"user", 2}, {NULL, 0}}, 0,
                                         NULL, NULL, NULL, NULL, NULL, NULL, NULL};
// Any other data directory's: fail.still.mbui.core.dir {dir: string, key: string, user: boolean}
static const ls_schema ls_dir_schema = {"fail.still.mbui.core.dir", 0, {{"dir", 0}, {"key", 0}, {"user", 2}, {NULL, 0}}, 0,
                                        NULL, NULL, NULL, NULL, NULL, NULL, NULL};
// SECRET_SEARCH_ALL: every item, locked ones too, nothing unlocked (no SECRET_SEARCH_UNLOCK)
#define LS_SEARCH_ALL 2

static void ls_said(ls_error *e, const char *op, char *why, size_t wl) {
  snprintf(why, wl, "%s: %s", op, e && e->message ? e->message : "keyring error");
  if (e) LS.error_free(e);
}

static int ls_available(char *why, size_t wl) {
  ls_error *e = NULL;
  void *s = LS.service_get_sync(0 /* SECRET_SERVICE_NONE */, NULL, &e);
  if (!s) {
    snprintf(why, wl, "%s", e && e->message ? e->message : "?");
    if (e) LS.error_free(e);
    return 0;
  }
  if (e) LS.error_free(e);
  LS.object_unref(s);
  return 1;
}

static int ls_lookup(const char *slot, const char *key, int user, uint8_t **out, size_t *len, char *why, size_t wl) {
  ls_error *e = NULL;
  void *v = slot ? LS.lookup_binary_sync(&ls_dir_schema, NULL, &e, "dir", slot, "key", key, "user", user ? 1 : 0, (char *)NULL)
                 : LS.lookup_binary_sync(&ls_core_schema, NULL, &e, "key", key, "user", user ? 1 : 0, (char *)NULL);
  if (e) {
    if (v) LS.value_unref(v);
    ls_said(e, "secure.get", why, wl);
    return -1;
  }
  if (!v) return 0;
  size_t n = 0;
  const char *p = LS.value_get(v, &n);
  uint8_t *b = (uint8_t *)malloc(n ? n : 1);
  if (!b) abort();
  if (n) memcpy(b, p, n);
  LS.value_unref(v);
  *out = b;
  *len = n;
  return 1;
}

static int ls_store(const char *slot, const char *key, int user, const char *label, const uint8_t *bytes, size_t blen, char *why,
                    size_t wl) {
  ls_error *e = NULL;
  void *v = LS.value_new((const char *)bytes, (ssize_t)blen, "application/octet-stream");
  int ok = slot ? LS.store_binary_sync(&ls_dir_schema, "default" /* SECRET_COLLECTION_DEFAULT */, label, v, NULL, &e, "dir", slot,
                                       "key", key, "user", user ? 1 : 0, (char *)NULL)
                : LS.store_binary_sync(&ls_core_schema, "default", label, v, NULL, &e, "key", key, "user", user ? 1 : 0, (char *)NULL);
  LS.value_unref(v);
  if (!ok || e) {
    if (e) ls_said(e, "secure.set", why, wl);
    else snprintf(why, wl, "secure.set: not stored");
    return -1;
  }
  return 1;
}

static int ls_clear(const char *slot, const char *key, int user, char *why, size_t wl) {
  ls_error *e = NULL;
  if (slot) LS.clear_sync(&ls_dir_schema, NULL, &e, "dir", slot, "key", key, "user", user ? 1 : 0, (char *)NULL);
  else LS.clear_sync(&ls_core_schema, NULL, &e, "key", key, "user", user ? 1 : 0, (char *)NULL);
  if (e) {
    ls_said(e, "secure.delete", why, wl);
    return -1;
  }
  return 1;
}

static int ls_count(const char *slot, const char *key, int user, char *why, size_t wl) {
  ls_error *e = NULL;
  ls_list *found = slot ? LS.search_sync(&ls_dir_schema, LS_SEARCH_ALL, NULL, &e, "dir", slot, "key", key, "user", user ? 1 : 0,
                                         (char *)NULL)
                        : LS.search_sync(&ls_core_schema, LS_SEARCH_ALL, NULL, &e, "key", key, "user", user ? 1 : 0, (char *)NULL);
  if (e) {
    if (found) LS.list_free_full(found, LS.object_unref);
    ls_said(e, "secure: keyring search", why, wl);
    return -1;
  }
  int n = 0;
  for (ls_list *l = found; l; l = l->next) n++;
  if (found) LS.list_free_full(found, LS.object_unref);
  return n;
}

static const cs_keyring ls_keyring = {ls_available, ls_lookup, ls_store, ls_clear, ls_count};

// libsecret opened and its calls found: its keyring, else NULL (no libsecret: no Secret Service).
static const cs_keyring *cs_keyring_load(void) {
  void *h = dlopen("libsecret-1.so.0", RTLD_NOW | RTLD_LOCAL);
  if (!h) return NULL;
  // (dlsym on libsecret's handle looks in what it loaded too: GLib's and GObject's)
#define LS_SYM(field, name)                 \
  do {                                      \
    *(void **)(&LS.field) = dlsym(h, name); \
    if (!LS.field) {                        \
      dlclose(h);                           \
      memset(&LS, 0, sizeof LS);            \
      return NULL;                          \
    }                                       \
  } while (0)
  LS_SYM(service_get_sync, "secret_service_get_sync");
  LS_SYM(lookup_binary_sync, "secret_password_lookup_binary_sync");
  LS_SYM(store_binary_sync, "secret_password_store_binary_sync");
  LS_SYM(clear_sync, "secret_password_clear_sync");
  LS_SYM(search_sync, "secret_password_search_sync");
  LS_SYM(value_new, "secret_value_new");
  LS_SYM(value_get, "secret_value_get");
  LS_SYM(value_unref, "secret_value_unref");
  LS_SYM(error_free, "g_error_free");
  LS_SYM(object_unref, "g_object_unref");
  LS_SYM(list_free_full, "g_list_free_full");
#undef LS_SYM
  return &ls_keyring;
}
#else
// No Secret Service here (macOS runs this file only in its test; Android has core_secure_android.c).
static const cs_keyring *cs_keyring_load(void) { return NULL; }
#endif

// Asked once on the secure thread (a test sets them first): the keyring, and whether it answers.
static int kr_known;
static int kr_there;
static const cs_keyring *kr;

static int keyring(const char *dir) {
  if (!kr_known) {
    kr_known = 1;
    if (!kr) kr = cs_keyring_load();
    char why[256] = "no libsecret";
    kr_there = kr && kr->available(why, sizeof why);
    if (!kr_there) fprintf(stderr, "[core] no Secret Service (%s): secure values kept in %s\n", why, dir);
  }
  return kr_there;
}

// `p`'s real path (malloc'd), else `p` as it is.
static char *real_or_same(const char *p) {
  char *r = realpath(p, NULL);
  if (r) return r;
  r = strdup(p);
  if (!r) abort();
  return r;
}

// A key's marker: none, this file's (exactly "dir\n"), linux_core.c's (exactly empty: as it writes it), or not read
// (anything else, a cut or spoilt one too: `errno` EINVAL).
enum { MARK_NONE, MARK_DIR, MARK_LEGACY, MARK_ERR };
static int kr_marker(const char *kr_path) {
  int fd = open(kr_path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return errno == ENOENT ? MARK_NONE : MARK_ERR;
  char b[5];
  ssize_t n;
  do n = read(fd, b, sizeof b);
  while (n < 0 && errno == EINTR);
  int e = errno;
  close(fd);
  if (n == 0) return MARK_LEGACY;
  if (n == 4 && !memcmp(b, "dir\n", 4)) return MARK_DIR;
  errno = n < 0 ? e : EINVAL;
  return MARK_ERR;
}

// The slot of a key of `<data>/secure` whose marker is `kr_path` (malloc'd into `*slot`: the data directory's real
// path; NULL for linux_core.c's schema, where its marker is in its default directory) and that marker's kind in
// `*mark`: 0, else -1 with `why` (a marker not read).
static int kr_slot_for(const char *secure, const char *kr_path, char **slot, int *mark, const char *op, char *why, size_t wl) {
  *slot = NULL;
  *mark = kr_marker(kr_path);
  if (*mark == MARK_ERR) {
    snprintf(why, wl, "%s: marker not read (%s)", op, strerror(errno));
    return -1;
  }
  size_t n = strlen(secure);
  char *data = strdup(secure);
  if (!data) abort();
  if (n > 7 && !strcmp(data + n - 7, "/secure")) data[n - 7] = 0;
  *slot = real_or_same(data);
  free(data);
  if (*mark != MARK_LEGACY) return 0;
  // (only `$HOME/.local/share`'s: two sessions with other XDG_DATA_HOMEs on one keyring never share an item)
  const char *home = getenv("HOME");
  char def[4096];
  if (home && *home && snprintf(def, sizeof def, "%s/.local/share/fail.still.mbui/core", home) < (int)sizeof def) {
    char *d = real_or_same(def);
    int same = !strcmp(d, *slot);
    free(d);
    if (same) {
      free(*slot);
      *slot = NULL;
    }
  }
  return 0;
}

// Whether a key kept under `dir` must be refused: its marker is linux_core.c's (outside its default directory) and the
// shared items hold one, kept there by linux_core.c for this directory or another. Neither this directory's (it would
// make a key anew in place of the person's) nor its to take: refused, never read as none, written over or said
// deleted. 1 when so, with `why`.
static int kr_shared_holds(const char *slot, int mark, const char *key, int user, const char *op, char *why, size_t wl) {
  if (!slot || mark != MARK_LEGACY) return 0;
  char said[256] = "";
  int n = kr->count(NULL, key, user, said, sizeof said);
  if (n == 0) return 0;
  if (n < 0) snprintf(why, wl, "%s", said);
  else snprintf(why, wl, "%s: kept in the keyring for another directory", op);
  return 1;
}

// Whether the Secret Service holds nothing under these attributes, locked or not: 1 none, 0 something (or the
// search failed), with `why`. A lookup or clear that came back empty-handed is taken at its word only then: a locked
// item it was not let open (the person said no to unlocking the keyring) is never none, and never cleared.
static int kr_none_there(const char *slot, const char *key, int user, const char *op, char *why, size_t wl) {
  char said[256] = "";
  int n = kr->count(slot, key, user, said, sizeof said);
  if (n == 0) return 1;
  if (n < 0) snprintf(why, wl, "%s", said);
  else snprintf(why, wl, "%s: the keyring is locked", op);
  return 0;
}

// ── files ──

// <data>/secure of the call's snapshot (malloc'd), else NULL; `*gen` the call's generation.
static char *secure_dir(uint64_t *gen) {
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

// <data>/secure/<the key's UTF-8 in hex>[.user]<suffix> (malloc'd)
static char *secure_path(const char *dir, const char *key, int user, const char *suffix) {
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

// The plain file's value: 1 and the bytes (malloc'd), 0 none, -1 failed (why in `why`).
static int file_get(const char *path, uint8_t **out, size_t *len, char *why, size_t wl) {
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

// 1 and the bytes (malloc'd), 0 none, -1 failed (why in `why`).
static int secure_get(const char *dir, const char *key, int user, uint8_t **out, size_t *len, char *why, size_t wl) {
  int use_keyring = keyring(dir);
  if (use_keyring) {
    char *slot = NULL, *kr_path = secure_path(dir, key, user, ".kr");
    int mark = MARK_NONE;
    int got = kr_slot_for(dir, kr_path, &slot, &mark, "secure.get", why, wl);
    if (got == 0) got = kr->lookup(slot, key, user, out, len, why, wl);
    // none given: only none when nothing is there at all (a locked item the person kept closed fails the call), nor
    // under the shared items for this directory's marker
    if (got == 0 && !kr_none_there(slot, key, user, "secure.get", why, wl)) got = -1;
    if (got == 0 && kr_shared_holds(slot, mark, key, user, "secure.get", why, wl)) got = -1;
    free(kr_path);
    free(slot);
    if (got != 0) return got;
    // not in the Secret Service: a session without one may have written the plain file, which is read, never
    // reported as none
  }
  char *path = secure_path(dir, key, user, "");
  if (!use_keyring) {
    char *kr_path = secure_path(dir, key, user, ".kr");
    int marked = access(kr_path, F_OK) == 0;
    int kr_errno = errno;
    free(kr_path);
    if (marked) {
      snprintf(why, wl, "secure.get: Secret Service unavailable");
      free(path);
      return -1;
    }
    if (kr_errno != ENOENT) {
      snprintf(why, wl, "secure.get: %s", strerror(kr_errno));
      free(path);
      return -1;
    }
  }
  int got = file_get(path, out, len, why, wl);
  free(path);
  return got;
}

static int mkdirs(const char *dir) {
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

// (a test's own fsync, to make one fail: fsync outside tests)
#ifndef CORE_SECURE_FSYNC
#define CORE_SECURE_FSYNC(fd) fsync(fd)
#endif

// `path`'s directory entries made durable (fsync of the directory itself): 0 once done, else errno.
static int sync_dir(const char *path) {
  int fd = open(path, O_RDONLY | O_CLOEXEC
#ifdef O_DIRECTORY
                          | O_DIRECTORY
#endif
  );
  if (fd < 0) return errno;
  int e = CORE_SECURE_FSYNC(fd) != 0 ? errno : 0;
  if (close(fd) != 0 && !e) e = errno;
  return e;
}

// `dir`'s parent, malloc'd ("/" or "." where it has none).
static char *parent_of(const char *dir) {
  const char *cut = strrchr(dir, '/');
  char *p;
  if (!cut || cut == dir) {
    p = strdup(cut ? "/" : ".");
    if (!p) abort();
    return p;
  }
  size_t n = (size_t)(cut - dir);
  p = (char *)malloc(n + 1);
  if (!p) abort();
  memcpy(p, dir, n);
  p[n] = 0;
  return p;
}

// `dir` made, and its own entry in its parent made durable, on every set (as linux_core.c does): a set after one whose
// parent sync failed finds the directory there, and must not take it as durable. 1 once done, else 0 with `why`.
static int secure_dir_ready(const char *dir, char *why, size_t wl) {
  if (!mkdirs(dir)) {
    snprintf(why, wl, "secure.set: not written (%s)", strerror(errno));
    return 0;
  }
  char *parent = parent_of(dir);
  int e = sync_dir(parent);
  free(parent);
  if (e) {
    snprintf(why, wl, "secure.set: not written (parent directory not synced: %s)", strerror(e));
    return 0;
  }
  return 1;
}

// In the Secret Service: the `.kr` marker made durable first (so a session without one never reads the value as
// none), then the value stored, then the plain file a session without one wrote taken away. A marker this set made
// is taken away again when the value is not stored.
static int keyring_set(const char *dir, const char *key, int user, const uint8_t *bytes, size_t blen, char *why, size_t wl) {
  if (!secure_dir_ready(dir, why, wl)) return 0;
  char *path = secure_path(dir, key, user, ""), *kr_path = secure_path(dir, key, user, ".kr");
  char *slot = NULL;
  int mark = MARK_NONE;
  if (kr_slot_for(dir, kr_path, &slot, &mark, "secure.set", why, wl) < 0) {
    free(kr_path);
    free(path);
    return 0;
  }
  int kr_existed = mark != MARK_NONE;
  // linux_core.c's marker with nothing under this directory's slot but a value under the shared items: not written
  // over (a marker and no shared item: the value is kept under `dir`, its marker this file's from now on)
  if (slot && mark == MARK_LEGACY) {
    char said[256] = "";
    int mine = kr->count(slot, key, user, said, sizeof said);
    if (mine < 0 || (mine == 0 && kr_shared_holds(slot, mark, key, user, "secure.set", said, sizeof said))) {
      snprintf(why, wl, "%s", said);
      free(slot);
      free(kr_path);
      free(path);
      return 0;
    }
  }
  // The marker, never written over in place: one already saying where the value goes (this file's "dir\n" for
  // `dir`, linux_core.c's empty one where its item is kept) is left as it is; else "dir\n" is written whole aside and
  // renamed over it, so no crash leaves a cut or empty marker (which would say linux_core.c's).
  int saved = 0;
  if (!(slot && mark == MARK_DIR) && !(!slot && mark == MARK_LEGACY)) {
    size_t kn = strlen(kr_path);
    char *tmp = (char *)malloc(kn + 5);
    if (!tmp) abort();
    memcpy(tmp, kr_path, kn);
    memcpy(tmp + kn, ".new", 5);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
    saved = fd < 0 ? errno : 0;
    if (!saved && write(fd, "dir\n", 4) != 4) saved = errno ? errno : EIO;
    if (fd >= 0) {
      if (!saved && CORE_SECURE_FSYNC(fd) != 0) saved = errno;
      if (close(fd) != 0 && !saved) saved = errno;
    }
    if (!saved && rename(tmp, kr_path) != 0) saved = errno;
    if (saved) {
      snprintf(why, wl, "secure.set: marker (%s)", strerror(saved));
      remove(tmp);
    } else {
      saved = sync_dir(dir);
      if (saved) snprintf(why, wl, "secure.set: marker dir sync (%s)", strerror(saved));
    }
    free(tmp);
  }
  int ok = !saved;
  if (ok) {
    // (its product's name: MBUI_PRODUCT, monoid's apps; else still.fail)
    const char *product = getenv("MBUI_PRODUCT");
    const char *name = product && *product ? product : "still.fail";
    size_t ln = strlen(name) + 2 + strlen(key) + 1;
    char *label = (char *)malloc(ln);
    if (!label) abort();
    snprintf(label, ln, "%s: %s", name, key);
    ok = kr->store(slot, key, user, label, bytes, blen, why, wl) > 0;
    free(label);
  }
  free(slot);
  if (!ok && !kr_existed) remove(kr_path);
  if (ok && remove(path) != 0 && errno != ENOENT) {
    // stored, but the plain file a session without a Secret Service wrote is still there: said, as it would be read
    // in place of this value there
    snprintf(why, wl, "secure.set: the file beside it not removed (%s)", strerror(errno));
    ok = 0;
  }
  free(kr_path);
  free(path);
  return ok;
}

static int secure_set(const char *dir, const char *key, int user, const uint8_t *bytes, size_t blen, char *why, size_t wl) {
  if (keyring(dir)) return keyring_set(dir, key, user, bytes, blen, why, wl);
  // kept in the Secret Service by linux_core.c or a session with one (its marker): not written over in a file here
  char *kr_path = secure_path(dir, key, user, ".kr");
  int marked = access(kr_path, F_OK) == 0;
  int kr_errno = errno;
  free(kr_path);
  if (marked) {
    snprintf(why, wl, "secure.set: Secret Service unavailable");
    return 0;
  }
  if (kr_errno != ENOENT) {
    snprintf(why, wl, "secure.set: %s", strerror(kr_errno));
    return 0;
  }
  if (!secure_dir_ready(dir, why, wl)) return 0;
  char *path = secure_path(dir, key, user, ""), *tmp = secure_path(dir, key, user, ".new");
  // whole or not at all, readable by this user alone
  int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
  int saved = fd < 0 ? errno : 0;
  for (size_t put = 0; !saved && put < blen;) {
    ssize_t w = write(fd, bytes + put, blen - put);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) saved = w < 0 ? errno : EIO;
    else put += (size_t)w;
  }
  if (fd >= 0) {
    if (!saved && CORE_SECURE_FSYNC(fd) != 0) saved = errno;
    if (close(fd) != 0 && !saved) saved = errno;
  }
  if (!saved && rename(tmp, path) != 0) saved = errno;
  // the rename made durable before the set is said done: a caller deleting what it moved here (an app's plain key file)
  // only after this answer never loses both to a power cut
  if (!saved) saved = sync_dir(dir);
  if (saved) {
    snprintf(why, wl, "secure.set: not written (%s)", strerror(saved));
    remove(tmp);
  }
  free(tmp);
  free(path);
  return !saved;
}

// Both values under `key`, whichever there is. Missing ones are idempotent; real deletion failures, a Secret Service
// that failed to clear, or a value kept in one this session cannot reach (its `.kr` marker) fail.
static int secure_delete(const char *dir, const char *key, char *why, size_t wl) {
  int ok = 1, use_keyring = keyring(dir);
  for (int user = 0; user < 2; user++) {
    char *path = secure_path(dir, key, user, ""), *kr_path = secure_path(dir, key, user, ".kr");
    if (remove(path) != 0 && errno != ENOENT) {
      if (ok) snprintf(why, wl, "secure.delete: %s", strerror(errno));
      ok = 0;
    }
    if (use_keyring) {
      char said[256] = "";
      char *slot = NULL;
      int mark = MARK_NONE;
      int cleared = kr_slot_for(dir, kr_path, &slot, &mark, "secure.delete", said, sizeof said) == 0;
      // what this directory's slot held before (linux_core.c's marker over none of its own may be the shared items')
      int had = cleared && slot ? kr->count(slot, key, user, said, sizeof said) : 1;
      // cleared only once nothing is left there, locked items too: else the marker stays, and the call fails
      cleared = cleared && had >= 0 && kr->clear(slot, key, user, said, sizeof said) > 0 &&
                kr_none_there(slot, key, user, "secure.delete", said, sizeof said);
      if (cleared && had == 0 && kr_shared_holds(slot, mark, key, user, "secure.delete", said, sizeof said)) cleared = 0;
      free(slot);
      if (!cleared) {
        if (ok) snprintf(why, wl, "%s", said);
        ok = 0;
      } else if (remove(kr_path) != 0 && errno != ENOENT) {
        if (ok) snprintf(why, wl, "secure.delete: %s", strerror(errno));
        ok = 0;
      }
    } else if (access(kr_path, F_OK) == 0) {
      if (ok) snprintf(why, wl, "secure.delete: Secret Service unavailable");
      ok = 0;
    } else if (errno != ENOENT) {
      if (ok) snprintf(why, wl, "secure.delete: %s", strerror(errno));
      ok = 0;
    }
    free(kr_path);
    free(path);
  }
  return ok;
}

// ── the secure thread: keyed calls answered in the order made, off the core's thread ──

typedef enum { CS_GET, CS_GET_MANY, CS_SET, CS_DELETE } cs_op;

typedef struct cs_job {
  struct cs_job *next;
  cs_op op;
  int64_t id;
  uint64_t gen;
  char *dir;  // <data>/secure of the call's snapshot
  char *key;  // getMany: the keys, each NUL-ended, one after another
  size_t keys_len;
  int user;
  uint8_t *bytes;
  size_t blen;
} cs_job;

static void run_get(cs_job *j) {
  char why[300] = "";
  uint8_t *out = NULL;
  size_t len = 0;
  int got = secure_get(j->dir, j->key, j->user, &out, &len, why, sizeof why);
  if (got > 0) cs_answer(j->gen, j->id, "{}", NULL, out, len, 1);
  else if (got == 0) cs_answer(j->gen, j->id, "{\"none\":true}", NULL, NULL, 0, 0);
  else cs_answer(j->gen, j->id, NULL, why, NULL, 0, 0);
  if (out) cs_wipe(out, len), free(out);
}

static void run_get_many(cs_job *j) {
  const char **keys = NULL;
  int64_t n = cs_split_keys(j->key, (int64_t)j->keys_len, &keys);
  char why[300] = "";
  uint8_t **vals = (uint8_t **)calloc((size_t)n + 1, sizeof *vals);
  size_t *lens = (size_t *)calloc((size_t)n + 1, sizeof *lens);
  int *got = (int *)calloc((size_t)n + 1, sizeof *got);
  if (!vals || !lens || !got) abort();
  int failed = 0;
  size_t total = 0;
  for (int64_t i = 0; i < n && !failed; i++) {
    int g = secure_get(j->dir, keys[i], j->user, &vals[i], &lens[i], why, sizeof why);
    if (g < 0) failed = 1;
    else if (g > 0) got[i] = 1, total += lens[i];
  }
  if (failed) {
    cs_answer(j->gen, j->id, NULL, why, NULL, 0, 0);
  } else {
    uint8_t *all = (uint8_t *)malloc(total ? total : 1);
    if (!all) abort();
    size_t at = 0;
    for (int64_t i = 0; i < n; i++)
      if (got[i] && lens[i]) memcpy(all + at, vals[i], lens[i]), at += lens[i];
    char *json = cs_sizes_json((size_t)n, lens, got);
    cs_answer(j->gen, j->id, json, NULL, all, total, 1);
    free(json);
    cs_wipe(all, total);
    free(all);
  }
  for (int64_t i = 0; i < n; i++)
    if (vals[i]) cs_wipe(vals[i], lens[i]), free(vals[i]);
  free(vals);
  free(lens);
  free(got);
  free(keys);
}

static void run_job(cs_job *j) {
  // a call made before a close or another open is not done at all: its answer would be dropped, and what it changes
  // belongs to a directory no longer this core's
  if (cs_now_gen() != j->gen) return;
  char why[300] = "";
  switch (j->op) {
    case CS_GET:
      run_get(j);
      break;
    case CS_GET_MANY:
      run_get_many(j);
      break;
    case CS_SET:
      if (secure_set(j->dir, j->key, j->user, j->bytes, j->blen, why, sizeof why)) cs_answer(j->gen, j->id, "{}", NULL, NULL, 0, 0);
      else cs_answer(j->gen, j->id, NULL, why, NULL, 0, 0);
      break;
    case CS_DELETE:
      if (secure_delete(j->dir, j->key, why, sizeof why)) cs_answer(j->gen, j->id, "{}", NULL, NULL, 0, 0);
      else cs_answer(j->gen, j->id, NULL, why, NULL, 0, 0);
      break;
  }
}

static void free_job(cs_job *j) {
  if (j->bytes) cs_wipe(j->bytes, j->blen), free(j->bytes);
  free(j->key);
  free(j->dir);
  free(j);
}

static pthread_mutex_t q_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t q_more = PTHREAD_COND_INITIALIZER;
static cs_job *q_first, *q_last;
static pthread_once_t q_once = PTHREAD_ONCE_INIT;
static int q_running;

static void *secure_thread(void *arg) {
  (void)arg;
  for (;;) {
    pthread_mutex_lock(&q_lock);
    while (!q_first) pthread_cond_wait(&q_more, &q_lock);
    cs_job *j = q_first;
    q_first = j->next;
    if (!q_first) q_last = NULL;
    pthread_mutex_unlock(&q_lock);
    run_job(j);
    free_job(j);
  }
  return NULL;
}

static void q_start(void) {
  pthread_t t;
  pthread_attr_t a;
  if (pthread_attr_init(&a) != 0) return;
  pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
  q_running = pthread_create(&t, &a, secure_thread, NULL) == 0;
  pthread_attr_destroy(&a);
}

// The call queued for the secure thread (done here, on the caller's, where no thread could be made).
static void submit(cs_job *j) {
  pthread_once(&q_once, q_start);
  if (!q_running) {
    run_job(j);
    free_job(j);
    return;
  }
  j->next = NULL;
  pthread_mutex_lock(&q_lock);
  if (q_last) q_last->next = j;
  else q_first = j;
  q_last = j;
  pthread_cond_signal(&q_more);
  pthread_mutex_unlock(&q_lock);
}

// A job for call `id` on the snapshot it was made under, or NULL once its fault (a bad key, no directory) is answered.
static cs_job *job_for(cs_op op, int64_t id, const char *name, const char *key, int64_t key_len) {
  uint64_t gen = 0;
  char *dir = secure_dir(&gen);
  int fault = op == CS_GET_MANY ? 0 : cs_key_fault(key, key_len);
  const char *no = refused();
  char why[64];
  if (fault) {
    snprintf(why, sizeof why, "%s: %s", name, fault == 1 ? "no key" : "bad key");
    cs_answer(gen, id, NULL, why, NULL, 0, 0);
  } else if (no) {
    cs_answer(gen, id, NULL, no, NULL, 0, 0);
  } else if (!dir) {
    cs_answer(gen, id, NULL, CS_NO_DIR, NULL, 0, 0);
  }
  if (fault || no || !dir) {
    free(dir);
    return NULL;
  }
  cs_job *j = (cs_job *)calloc(1, sizeof *j);
  if (!j) abort();
  j->op = op;
  j->id = id;
  j->gen = gen;
  j->dir = dir;
  if (op != CS_GET_MANY) j->key = cs_str(key, key_len);
  return j;
}

void pion_core_secure_get(int64_t id, const char *key, int64_t key_len, int32_t user, const char *reason, int64_t reason_len) {
  (void)reason;
  (void)reason_len;
  cs_job *j = job_for(CS_GET, id, "secure.get", key, key_len);
  if (!j) return;
  j->user = user != 0;
  submit(j);
}

void pion_core_secure_get_many(int64_t id, const char *keys, int64_t keys_len, int32_t user, const char *reason, int64_t reason_len) {
  (void)reason;
  (void)reason_len;
  const char **split = NULL;
  if (cs_split_keys(keys, keys_len, &split) < 0) {
    uint64_t gen = cs_now_gen();
    cs_answer(gen, id, NULL, "secure.getMany: bad key", NULL, 0, 0);
    return;
  }
  free(split);
  cs_job *j = job_for(CS_GET_MANY, id, "secure.getMany", NULL, 0);
  if (!j) return;
  size_t n = keys && keys_len > 0 ? (size_t)keys_len : 0;
  j->key = (char *)malloc(n + 1);
  if (!j->key) abort();
  if (n) memcpy(j->key, keys, n);
  j->key[n] = 0;
  j->keys_len = n;
  j->user = user != 0;
  submit(j);
}

void pion_core_secure_set(int64_t id, const char *key, int64_t key_len, int32_t user, const uint8_t *bytes, int64_t bytes_len) {
  cs_job *j = job_for(CS_SET, id, "secure.set", key, key_len);
  if (!j) return;
  j->user = user != 0;
  j->blen = bytes && bytes_len > 0 ? (size_t)bytes_len : 0;
  j->bytes = (uint8_t *)malloc(j->blen ? j->blen : 1);
  if (!j->bytes) abort();
  if (j->blen) memcpy(j->bytes, bytes, j->blen);
  submit(j);
}

void pion_core_secure_delete(int64_t id, const char *key, int64_t key_len) {
  cs_job *j = job_for(CS_DELETE, id, "secure.delete", key, key_len);
  if (!j) return;
  submit(j);
}

void pion_core_secure_past(int64_t id, const char *key_p, int64_t key_len) {
  uint64_t gen = 0;
  char *dir = secure_dir(&gen);
  int fault = cs_key_fault(key_p, key_len);
  const char *no = refused();
  char why[64];
  if (fault) {
    snprintf(why, sizeof why, "secure.past: %s", fault == 1 ? "no key" : "bad key");
    cs_answer(gen, id, NULL, why, NULL, 0, 0);
  } else if (no) {
    cs_answer(gen, id, NULL, no, NULL, 0, 0);
  } else if (!dir) {
    cs_answer(gen, id, NULL, CS_NO_DIR, NULL, 0, 0);
  } else {
    cs_answer(gen, id, "{\"sizes\":[]}", NULL, NULL, 0, 1);
  }
  free(dir);
}

void pion_core_secure_ask(int64_t id, const char *reason, int64_t reason_len) {
  (void)reason;
  (void)reason_len;
  const char *no = refused();
  cs_answer(cs_now_gen(), id, no ? NULL : "{}", no, NULL, 0, 0);
}

// kept.read, listen.* and picked.* (core_app_calls.h): linux_core.c's, a saved file read on the core's thread.
#include "core_app_calls.h"
