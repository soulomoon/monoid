// core_secure_posix.c's own test (Linux, macOS). With no Secret Service: secure.set → get (the same bytes, a 0600 file
// named by the key's hex) → get as the person's ({none}) → getMany ({sizes:[n,-1]}) → delete → get ({none}); a
// value's file there but not read (a directory, unreadable, its directory not looked into) is an error, never none; a
// value kept in the Secret Service (its `.kr` marker) is refused, never read as none. With one (a stand-in for
// libsecret, as linux_core.c asks it): set leaves the marker and stores under fail.still.mbui.core {key, user} with
// the product's label, taking the plain file away; get reads it, falling back to a plain file a session without one
// wrote; delete clears both; what the Secret Service refuses fails the call, a marker this set made taken away. An
// answer to a call made before close is dropped. Each answer taken as the core takes it (pion_core_secure_take,
// after mb_core_wake), the keyed ones from the secure thread.
// cc -Wall -Wextra -Werror core_secure_posix_test.c -lpthread
// fsync as core_secure_posix.c makes it, counted, the `fail_fsync`th one failing (EIO) once.
#include <errno.h>
#include <unistd.h>
static int fsyncs, fail_fsync;
static int test_fsync(int fd) {
  fsyncs++;
  if (fail_fsync && fsyncs == fail_fsync) {
    fail_fsync = 0;
    errno = EIO;
    return -1;
  }
  return fsync(fd);
}
#define CORE_SECURE_FSYNC(fd) test_fsync(fd)
#include "core_secure_posix.c"
#include "core_data_dir.h"

#include <stdio.h>

static int bad;
// mb_core_wake's count: each answer wakes the core once, after it is queued (from the secure thread or this one)
static pthread_mutex_t woke_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t woke_more = PTHREAD_COND_INITIALIZER;
static int woken, seen;
void mb_core_wake(void) {
  pthread_mutex_lock(&woke_lock);
  woken++;
  pthread_cond_signal(&woke_more);
  pthread_mutex_unlock(&woke_lock);
}

// The Secret Service as the test has it: items by (slot, key, user), several under the same attributes as a real one
// may hold, each locked or not (a locked one is what a lookup the person did not let unlock gives nothing of, and
// what a clear leaves), and what it is made to refuse. Slot "" is linux_core.c's schema.
typedef struct {
  char slot[512];
  char key[64];
  int user;
  uint8_t bytes[64];
  size_t len;
  int used, locked;
} kept_secret;
static kept_secret secrets[16];
static int refuse_lookup, refuse_store, refuse_clear, refuse_count, stores, clears;
static char last_label[128], last_slot[512];

static int same_item(const kept_secret *k, const char *slot, const char *key, int user) {
  return k->used && k->user == user && !strcmp(k->key, key) && !strcmp(k->slot, slot ? slot : "");
}
static kept_secret *secret_of(const char *slot, const char *key, int user) {
  for (int i = 0; i < 16; i++)
    if (same_item(&secrets[i], slot, key, user)) return &secrets[i];
  return NULL;
}
static kept_secret *plant(const char *slot, const char *key, int user, const uint8_t *bytes, size_t len, int locked) {
  for (int i = 0; i < 16; i++) {
    if (secrets[i].used) continue;
    kept_secret *k = &secrets[i];
    k->used = 1;
    k->locked = locked;
    k->user = user;
    snprintf(k->slot, sizeof k->slot, "%s", slot ? slot : "");
    snprintf(k->key, sizeof k->key, "%s", key);
    memcpy(k->bytes, bytes, len);
    k->len = len;
    return k;
  }
  abort();
}
static int fake_available(char *why, size_t wl) {
  snprintf(why, wl, "asked");
  return 1;
}
static int fake_lookup(const char *slot, const char *key, int user, uint8_t **out, size_t *len, char *why, size_t wl) {
  if (refuse_lookup) {
    snprintf(why, wl, "secure.get: The collection is locked");
    return -1;
  }
  for (int i = 0; i < 16; i++) {
    kept_secret *k = &secrets[i];
    if (!same_item(k, slot, key, user) || k->locked) continue;
    *out = (uint8_t *)malloc(k->len ? k->len : 1);
    memcpy(*out, k->bytes, k->len);
    *len = k->len;
    return 1;
  }
  return 0;
}
static int fake_store(const char *slot, const char *key, int user, const char *label, const uint8_t *bytes, size_t blen, char *why,
                      size_t wl) {
  stores++;
  snprintf(last_label, sizeof last_label, "%s", label);
  snprintf(last_slot, sizeof last_slot, "%s", slot ? slot : "");
  if (refuse_store) {
    snprintf(why, wl, "secure.set: Cannot create an item in a locked collection");
    return -1;
  }
  kept_secret *k = secret_of(slot, key, user);
  if (k) {
    memcpy(k->bytes, bytes, blen);
    k->len = blen;
  } else {
    plant(slot, key, user, bytes, blen, 0);
  }
  return 1;
}
static int fake_clear(const char *slot, const char *key, int user, char *why, size_t wl) {
  clears++;
  if (refuse_clear) {
    snprintf(why, wl, "secure.delete: No such secret collection");
    return -1;
  }
  for (int i = 0; i < 16; i++)
    if (same_item(&secrets[i], slot, key, user) && !secrets[i].locked) memset(&secrets[i], 0, sizeof secrets[i]);
  return 1;
}
static int fake_count(const char *slot, const char *key, int user, char *why, size_t wl) {
  if (refuse_count) {
    snprintf(why, wl, "secure: keyring search: The name is not activatable");
    return -1;
  }
  int n = 0;
  for (int i = 0; i < 16; i++) n += same_item(&secrets[i], slot, key, user);
  return n;
}
static const cs_keyring fake_keyring = {fake_available, fake_lookup, fake_store, fake_clear, fake_count};
// linux_core.c's clear of key "pion-kept" (core_secure_hermes_clear's), on the stand-in
static int hermes_clear_kept(const char *slot, void *ctx) {
  (void)ctx;
  char why[64];
  return fake_clear(slot, "pion-kept", 0, why, sizeof why);
}

#define CHECK(c, ...)               \
  do {                              \
    if (!(c)) {                     \
      printf("FAIL: " __VA_ARGS__); \
      printf("\n");                 \
      bad = 1;                      \
    }                               \
  } while (0)

typedef struct {
  int64_t id;
  int kind;
  char text[256];
  uint8_t bytes[256];
  size_t blen;
} taken;

static taken take_one(int64_t want) {
  taken t;
  memset(&t, 0, sizeof t);
  t.kind = -1;
  pthread_mutex_lock(&woke_lock);
  while (woken == seen) pthread_cond_wait(&woke_more, &woke_lock);
  seen++;
  pthread_mutex_unlock(&woke_lock);
  int64_t n = 0;
  uint8_t *f = (uint8_t *)pion_core_secure_take(&n);
  if (!f) {
    printf("FAIL: no answer for %lld\n", (long long)want);
    bad = 1;
    return t;
  }
  uint64_t id = 0;
  for (int i = 0; i < 8; i++) id |= (uint64_t)f[i] << (8 * i);
  uint32_t tn = 0;
  for (int i = 0; i < 4; i++) tn |= (uint32_t)f[9 + i] << (8 * i);
  t.id = (int64_t)id;
  t.kind = f[8];
  memcpy(t.text, f + 13, tn < 255 ? tn : 255);
  t.blen = (size_t)n - 13 - tn;
  memcpy(t.bytes, f + 13 + tn, t.blen < 256 ? t.blen : 256);
  pion_core_secure_free(f, n);
  CHECK(t.id == want, "answer id %lld, not %lld", (long long)t.id, (long long)want);
  int64_t more = 0;
  CHECK(pion_core_secure_take(&more) == NULL, "a second answer for %lld", (long long)want);
  return t;
}

#define KEY(s) s, (int64_t)strlen(s)

int main(void) {
  char root[512];
  const char *tmp = getenv("TMPDIR");
  snprintf(root, sizeof root, "%s/core-secure-posix-%d/core", tmp && *tmp ? tmp : "/tmp", (int)getpid());
  // no Secret Service first (as a session with no session bus, or no libsecret)
  kr_known = 1;
  kr_there = 0;
  pion_core_secure_get(100, KEY("k"), 0, KEY(""));
  taken t0 = take_one(100);
  CHECK(t0.kind == 2 && !strcmp(t0.text, CS_NO_DIR), "get before open: %s", t0.text);
  CHECK(pion_core_secure_open("", 0) == 0, "an empty directory opened");
  pion_core_secure_delete(101, KEY("k"));
  t0 = take_one(101);
  CHECK(t0.kind == 2 && !strcmp(t0.text, CS_NO_DIR), "delete with no directory: %s", t0.text);
  CHECK(pion_core_secure_open(KEY(root)) == 1, "open");
  const uint8_t value[] = {1, 2, 3, 250, 0, 7};
  // the parent directory's sync failing (the secure directory just made): the set fails, and the next set, finding the
  // directory there, syncs its parent again before it is said done (parent, the value, the secure directory)
  fsyncs = 0;
  fail_fsync = 1;
  pion_core_secure_set(102, KEY("parent-sync"), 0, value, sizeof value);
  t0 = take_one(102);
  CHECK(t0.kind == 2 && strstr(t0.text, "parent directory not synced") != NULL, "a parent not synced: %d %s", t0.kind, t0.text);
  fsyncs = 0;
  pion_core_secure_set(103, KEY("parent-sync"), 0, value, sizeof value);
  t0 = take_one(103);
  CHECK(t0.kind == 0 && fsyncs == 3, "the set after it: %d %s, %d fsyncs (parent, value, directory)", t0.kind, t0.text, fsyncs);
  // the secure directory's sync failing after the rename: not said done
  fsyncs = 0;
  fail_fsync = 3;
  pion_core_secure_set(104, KEY("parent-sync"), 0, value, sizeof value);
  t0 = take_one(104);
  CHECK(t0.kind == 2, "a directory not synced after the rename said done: %s", t0.text);
  pion_core_secure_delete(105, KEY("parent-sync"));
  t0 = take_one(105);
  pthread_mutex_lock(&woke_lock);
  int woken_before = woken;
  pthread_mutex_unlock(&woke_lock);
  pion_core_secure_set(1, KEY("secure-test"), 0, value, sizeof value);
  taken t = take_one(1);
  pthread_mutex_lock(&woke_lock);
  int wakes = woken - woken_before;
  pthread_mutex_unlock(&woke_lock);
  CHECK(t.kind == 0 && !strcmp(t.text, "{}") && wakes == 1, "set: %d %s (%d wakes)", t.kind, t.text, wakes);
  char path[700];
  snprintf(path, sizeof path, "%s/secure/7365637572652d74657374", root);
  struct stat st;
  CHECK(stat(path, &st) == 0 && (st.st_mode & 0777) == 0600, "kept as a 0600 file named by its hex");
  pion_core_secure_get(2, KEY("secure-test"), 0, KEY(""));
  t = take_one(2);
  CHECK(t.kind == 1 && t.blen == sizeof value && !memcmp(t.bytes, value, sizeof value), "get: %d %s", t.kind, t.text);
  pion_core_secure_get(3, KEY("secure-test"), 1, KEY("test"));
  t = take_one(3);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "get as the person's: %s", t.text);
  const char keys[] = "secure-test\0secure-test-missing\0";
  pion_core_secure_get_many(4, keys, sizeof keys - 1, 0, KEY(""));
  t = take_one(4);
  CHECK(t.kind == 1 && !strcmp(t.text, "{\"sizes\":[6,-1]}") && t.blen == 6, "getMany: %s", t.text);
  pion_core_secure_get_many(5, "a\0\0", 3, 0, KEY(""));
  t = take_one(5);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.getMany: bad key"), "getMany of an empty key: %s", t.text);
  pion_core_secure_ask(6, KEY("test"));
  t = take_one(6);
  CHECK(t.kind == 0 && !strcmp(t.text, "{}"), "ask: %s", t.text);
  pion_core_secure_delete(7, KEY("secure-test"));
  t = take_one(7);
  CHECK(t.kind == 0, "delete: %s", t.text);
  pion_core_secure_get(8, KEY("secure-test"), 0, KEY(""));
  t = take_one(8);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "get after delete: %s", t.text);
  // kept in the Secret Service by linux_core.c: refused, not none
  snprintf(path, sizeof path, "%s/secure/6b72.kr", root);
  int fd = open(path, O_WRONLY | O_CREAT, 0600);
  CHECK(fd >= 0, "marker");
  if (fd >= 0) close(fd);
  pion_core_secure_get(9, KEY("kr"), 0, KEY(""));
  t = take_one(9);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.get: Secret Service unavailable"), "marked get: %s", t.text);
  pion_core_secure_delete(10, KEY("kr"));
  t = take_one(10);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.delete: Secret Service unavailable"), "marked delete: %s", t.text);
  pion_core_secure_set(12, KEY("kr"), 0, value, sizeof value);
  t = take_one(12);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.set: Secret Service unavailable"), "marked set: %s", t.text);
  snprintf(path, sizeof path, "%s/secure/6b72", root);
  CHECK(access(path, F_OK) != 0, "a marked set wrote its value in a file");
  snprintf(path, sizeof path, "%s/secure/6b72.kr", root);
  remove(path);
  // a key with a line break, or none: refused
  pion_core_secure_set(13, KEY("k\nuser"), 0, value, sizeof value);
  t = take_one(13);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.set: bad key"), "set of a key with \\n: %s", t.text);
  pion_core_secure_get(14, KEY("k\r"), 0, KEY(""));
  t = take_one(14);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.get: bad key"), "get of a key with \\r: %s", t.text);
  pion_core_secure_get_many(15, "a\nb\0", 4, 0, KEY(""));
  t = take_one(15);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.getMany: bad key"), "getMany of a key with \\n: %s", t.text);
  pion_core_secure_delete(16, "", 0);
  t = take_one(16);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.delete: no key"), "delete of no key: %s", t.text);
  // a value's file there but not read (a directory in its place, one not readable) is an error, never none: taken
  // as none, a caller would make a key anew in place of the person's
  snprintf(path, sizeof path, "%s/secure/6c6f636b2d7369676e6572", root);
  CHECK(mkdir(path, 0700) == 0, "a directory in a value's place not made");
  pion_core_secure_get(17, KEY("lock-signer"), 0, KEY(""));
  t = take_one(17);
  CHECK(t.kind == 2, "a directory in a value's place taken as %s", t.text);
  pion_core_secure_get_many(18, "lock-signer\0", 12, 0, KEY(""));
  t = take_one(18);
  CHECK(t.kind == 2, "getMany of a directory in a value's place taken as %s", t.text);
  rmdir(path);
  if (geteuid() != 0) {
    pion_core_secure_set(19, KEY("lock-signer"), 0, value, sizeof value);
    t = take_one(19);
    CHECK(t.kind == 0, "set: %s", t.text);
    chmod(path, 0000);
    pion_core_secure_get(20, KEY("lock-signer"), 0, KEY(""));
    t = take_one(20);
    CHECK(t.kind == 2, "an unreadable value taken as %s", t.text);
    chmod(path, 0600);
    remove(path);
  }
  // the secure directory not looked into: an error, not none
  if (geteuid() != 0) {
    snprintf(path, sizeof path, "%s/secure", root);
    chmod(path, 0000);
    pion_core_secure_get(21, KEY("lock-signer"), 0, KEY(""));
    t = take_one(21);
    CHECK(t.kind == 2, "a secure directory not looked into taken as %s", t.text);
    chmod(path, 0700);
  }
  // ── with a Secret Service ──
  kr = &fake_keyring;
  kr_there = 1;
  // this directory is not linux_core.c's: its values are kept under its own real path
  char here[4096];
  CHECK(realpath(root, here) != NULL, "the data directory's real path");
  setenv("XDG_DATA_HOME", "/nonexistent-xdg", 1);
  setenv("MBUI_PRODUCT", "monoid", 1);
  // a plain file a session without one wrote: read while the Secret Service has none, then taken away by a set
  pion_core_secure_set(30, KEY("lock-signer"), 0, value, 3);
  t = take_one(30);
  CHECK(t.kind == 0 && stores == 1 && !strcmp(last_label, "monoid: lock-signer") && !strcmp(last_slot, here),
        "keyring set: %s (%d stores, %s, slot %s)", t.text, stores, last_label, last_slot);
  snprintf(path, sizeof path, "%s/secure/6c6f636b2d7369676e6572", root);
  CHECK(access(path, F_OK) != 0, "a value stored in the Secret Service left in a file");
  snprintf(path, sizeof path, "%s/secure/6c6f636b2d7369676e6572.kr", root);
  CHECK(stat(path, &st) == 0 && (st.st_mode & 0777) == 0600, "no 0600 marker beside a value in the Secret Service");
  pion_core_secure_get(31, KEY("lock-signer"), 0, KEY(""));
  t = take_one(31);
  CHECK(t.kind == 1 && t.blen == 3 && !memcmp(t.bytes, value, 3), "keyring get: %d %s", t.kind, t.text);
  // the TypeScript core's host (linux_core.c) finds it where this kept it: under this directory's slot, its plain file
  // gone (going back from the Pion build to the Hermes one keeps the device's signing key)
  {
    char secure[4200], *slot = NULL;
    snprintf(secure, sizeof secure, "%s/secure", root);
    CHECK(core_secure_hermes_slot(secure, path, &slot) == 0 && slot && !strcmp(slot, here) && secret_of(slot, "lock-signer", 0),
          "linux_core.c's slot of a key kept here: %s", slot ? slot : "(shared)");
    free(slot);
    // (one with no marker, or linux_core.c's own empty one, stays in the shared items it has always read)
    char none[4300];
    snprintf(none, sizeof none, "%s/secure/6e6f6e65.kr", root);
    CHECK(core_secure_hermes_slot(secure, none, &slot) == 0 && !slot, "no marker: the shared items");
    int ef = open(none, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    CHECK(ef >= 0, "an empty marker");
    if (ef >= 0) close(ef);
    CHECK(core_secure_hermes_slot(secure, none, &slot) == 0 && !slot, "linux_core.c's marker: the shared items");
    ef = open(none, O_WRONLY | O_TRUNC);
    CHECK(ef >= 0 && write(ef, "di", 2) == 2, "a cut marker");
    if (ef >= 0) close(ef);
    CHECK(core_secure_hermes_slot(secure, none, &slot) == -1 && !slot, "a cut marker read as a slot");
    CHECK(core_secure_hermes_clear(secure, none, hermes_clear_kept, NULL) == -1, "a cut marker cleared");
    // linux_core.c's delete of a key the Pion build kept here clears this directory's item alone, never the shared
    // one another directory's app keeps under the same key; with its own (or no) marker, the shared one alone
    int clears_before = clears;
    static const uint8_t mine[] = {1}, shared[] = {2};
    ef = open(none, O_WRONLY | O_TRUNC);
    CHECK(ef >= 0 && write(ef, "dir\n", 4) == 4, "a dir marker");
    if (ef >= 0) close(ef);
    plant(here, "pion-kept", 0, mine, 1, 0);
    plant(NULL, "pion-kept", 0, shared, 1, 0);
    CHECK(core_secure_hermes_clear(secure, none, hermes_clear_kept, NULL) == 1 && !secret_of(here, "pion-kept", 0) && secret_of(NULL, "pion-kept", 0),
          "linux_core.c's delete of a dir-marked key touched the shared item, or left its own");
    plant(here, "pion-kept", 0, mine, 1, 0);
    ef = open(none, O_WRONLY | O_TRUNC);
    if (ef >= 0) close(ef);
    CHECK(core_secure_hermes_clear(secure, none, hermes_clear_kept, NULL) == 1 && secret_of(here, "pion-kept", 0) && !secret_of(NULL, "pion-kept", 0),
          "linux_core.c's delete of its own key touched this directory's item, or left the shared one");
    memset(secret_of(here, "pion-kept", 0), 0, sizeof(kept_secret));
    clears = clears_before;
    remove(none);
  }
  pion_core_secure_get(32, KEY("lock-signer"), 1, KEY(""));
  t = take_one(32);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "keyring get as the person's: %s", t.text);
  // a file a session without one wrote, not in the Secret Service: read, never none
  snprintf(path, sizeof path, "%s/secure/66696c65", root);
  fd = open(path, O_WRONLY | O_CREAT, 0600);
  CHECK(fd >= 0 && write(fd, value, sizeof value) == (ssize_t)sizeof value, "a plain file written");
  if (fd >= 0) close(fd);
  pion_core_secure_get_many(33, "lock-signer\0file\0missing\0", 25, 0, KEY(""));
  t = take_one(33);
  CHECK(t.kind == 1 && !strcmp(t.text, "{\"sizes\":[3,6,-1]}") && t.blen == 9 && !memcmp(t.bytes + 3, value, 6), "keyring getMany: %s", t.text);
  // what it refuses fails the call, and is never none
  refuse_lookup = 1;
  pion_core_secure_get(34, KEY("lock-signer"), 0, KEY(""));
  t = take_one(34);
  CHECK(t.kind == 2 && strstr(t.text, "locked") != NULL, "a locked keyring's get: %d %s", t.kind, t.text);
  refuse_lookup = 0;
  refuse_store = 1;
  pion_core_secure_set(35, KEY("fresh"), 0, value, sizeof value);
  t = take_one(35);
  CHECK(t.kind == 2 && strstr(t.text, "locked collection") != NULL, "a refused store: %d %s", t.kind, t.text);
  snprintf(path, sizeof path, "%s/secure/6672657368.kr", root);
  CHECK(access(path, F_OK) != 0, "the marker of a value not stored left behind");
  // a refused store over a value kept before keeps that value's marker
  pion_core_secure_set(36, KEY("lock-signer"), 0, value, sizeof value);
  t = take_one(36);
  snprintf(path, sizeof path, "%s/secure/6c6f636b2d7369676e6572.kr", root);
  CHECK(t.kind == 2 && access(path, F_OK) == 0, "a refused store took away a kept value's marker: %s", t.text);
  refuse_store = 0;
  // the marker's directory not synced: not stored, not said done
  fsyncs = 0;
  fail_fsync = 3;  // the parent, the marker, the secure directory
  int stores_before = stores;
  pion_core_secure_set(37, KEY("fresh"), 0, value, sizeof value);
  t = take_one(37);
  CHECK(t.kind == 2 && strstr(t.text, "marker dir sync") != NULL && stores == stores_before, "a marker not made durable: %s", t.text);
  // delete: the Secret Service's cleared, the marker and file gone; one it refuses fails
  refuse_clear = 1;
  pion_core_secure_delete(38, KEY("lock-signer"));
  t = take_one(38);
  CHECK(t.kind == 2 && strstr(t.text, "No such secret collection") != NULL, "a refused clear: %d %s", t.kind, t.text);
  refuse_clear = 0;
  clears = 0;
  pion_core_secure_delete(39, KEY("lock-signer"));
  t = take_one(39);
  CHECK(t.kind == 0 && clears == 2 && access(path, F_OK) != 0 && secret_of(here, "lock-signer", 0) == NULL, "keyring delete: %s (%d clears)", t.text, clears);
  pion_core_secure_delete(40, KEY("file"));
  t = take_one(40);
  snprintf(path, sizeof path, "%s/secure/66696c65", root);
  CHECK(t.kind == 0 && access(path, F_OK) != 0, "keyring delete of a plain file: %s", t.text);
  pion_core_secure_get(41, KEY("lock-signer"), 0, KEY(""));
  t = take_one(41);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "keyring get after delete: %s", t.text);
  // the session after it with no Secret Service: a value kept in it is refused, never read as none
  pion_core_secure_set(42, KEY("kept"), 0, value, sizeof value);
  t = take_one(42);
  kr_there = 0;
  pion_core_secure_get(43, KEY("kept"), 0, KEY(""));
  t = take_one(43);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.get: Secret Service unavailable"), "a value in an unreachable Secret Service: %s", t.text);
  kr_there = 1;
  pion_core_secure_delete(44, KEY("kept"));
  t = take_one(44);
  CHECK(t.kind == 0, "delete: %s", t.text);
  // a locked item the person kept closed: get fails (never none, never the plain file beside it); delete fails and
  // keeps the marker, alone or beside an unlocked one it could clear
  {
    static const uint8_t plain[] = {9, 9};
    plant(here, "held", 0, value, sizeof value, 1);
    snprintf(path, sizeof path, "%s/secure/68656c64", root);
    fd = open(path, O_WRONLY | O_CREAT, 0600);
    CHECK(fd >= 0 && write(fd, plain, sizeof plain) == (ssize_t)sizeof plain, "a plain file beside a locked item");
    if (fd >= 0) close(fd);
    pion_core_secure_get(50, KEY("held"), 0, KEY(""));
    t = take_one(50);
    CHECK(t.kind == 2 && strstr(t.text, "secure.get: the keyring is locked"), "a locked item's get: %d %s", t.kind, t.text);
    pion_core_secure_get_many(51, "held\0", 5, 0, KEY(""));
    t = take_one(51);
    CHECK(t.kind == 2 && strstr(t.text, "locked"), "a locked item's getMany: %d %s", t.kind, t.text);
    remove(path);
    // its marker as a set left it, and an unlocked item beside the locked one
    plant(here, "held", 0, value, sizeof value, 0);
    snprintf(path, sizeof path, "%s/secure/68656c64.kr", root);
    fd = open(path, O_WRONLY | O_CREAT, 0600);
    CHECK(fd >= 0, "the marker");
    if (fd >= 0) close(fd);
    pion_core_secure_delete(53, KEY("held"));
    t = take_one(53);
    CHECK(t.kind == 2 && strstr(t.text, "secure.delete: the keyring is locked") && access(path, F_OK) == 0,
          "a delete leaving a locked item: %d %s, marker %s", t.kind, t.text, access(path, F_OK) == 0 ? "kept" : "GONE");
    CHECK(secret_of(here, "held", 0) && secret_of(here, "held", 0)->locked, "the locked item cleared");
    // the search failing: get and delete fail, the marker kept
    refuse_count = 1;
    pion_core_secure_get(54, KEY("nothing-here"), 0, KEY(""));
    t = take_one(54);
    CHECK(t.kind == 2 && strstr(t.text, "keyring search"), "a get whose search failed: %d %s", t.kind, t.text);
    pion_core_secure_delete(55, KEY("held"));
    t = take_one(55);
    CHECK(t.kind == 2 && access(path, F_OK) == 0, "a delete whose search failed: %d %s", t.kind, t.text);
    refuse_count = 0;
    // unlocked at last: cleared, the marker gone
    secret_of(here, "held", 0)->locked = 0;
    pion_core_secure_delete(56, KEY("held"));
    t = take_one(56);
    CHECK(t.kind == 0 && access(path, F_OK) != 0 && !secret_of(here, "held", 0), "the delete once unlocked: %d %s", t.kind, t.text);
    // a delete of nothing there at all: done
    pion_core_secure_delete(57, KEY("never"));
    t = take_one(57);
    CHECK(t.kind == 0, "a delete of nothing: %s", t.text);
  }
  // linux_core.c's default directory ($HOME/.local/share/fail.still.mbui/core) reads and writes the shared items; two
  // other XDG_DATA_HOMEs on one keyring each keep their own lock-signer and never take the shared items
  {
    char home[540], legacy[600], xa[600], xb[600], real_a[4096], real_b[4096];
    snprintf(home, sizeof home, "%s/home", root);
    snprintf(legacy, sizeof legacy, "%s/.local/share/fail.still.mbui/core", home);
    snprintf(xa, sizeof xa, "%s/xa/fail.still.mbui/core", root);
    snprintf(xb, sizeof xb, "%s/xb/fail.still.mbui/core", root);
    const char *made[] = {home, legacy, xa, xb};
    for (int i = 0; i < 4; i++) {
      char mk[1024];
      snprintf(mk, sizeof mk, "mkdir -p '%s'", made[i]);
      CHECK(system(mk) == 0, "made %s", made[i]);
    }
    CHECK(realpath(xa, real_a) && realpath(xb, real_b), "real paths");
    setenv("HOME", home, 1);
    static const uint8_t from_app[] = {0xa5, 0x5a};
    plant(NULL, "lock-signer", 0, from_app, sizeof from_app, 0);  // a shared item the app kept (for some directory)
    snprintf(path, sizeof path, "%s/xa", root);
    setenv("XDG_DATA_HOME", path, 1);
    CHECK(pion_core_secure_open(KEY(xa)) == 1, "open under one XDG_DATA_HOME");
    pion_core_secure_get(60, KEY("lock-signer"), 0, KEY(""));
    t = take_one(60);
    CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "a fresh directory read the shared item: %d %s", t.kind, t.text);
    pion_core_secure_set(61, KEY("lock-signer"), 0, value, 4);
    t = take_one(61);
    CHECK(t.kind == 0 && !strcmp(last_slot, real_a), "a's slot: %d %s %s", t.kind, t.text, last_slot);
    {
      char m[1024], got[8] = "";
      snprintf(m, sizeof m, "%s/secure/6c6f636b2d7369676e6572.kr", xa);
      int mf = open(m, O_RDONLY);
      CHECK(mf >= 0 && read(mf, got, sizeof got) == 4 && !memcmp(got, "dir\n", 4), "a's marker says dir");
      if (mf >= 0) close(mf);
    }
    pion_core_secure_set(62, KEY("lock-signer"), 0, value, 3);  // written over, its marker there
    t = take_one(62);
    CHECK(t.kind == 0 && secret_of(real_a, "lock-signer", 0)->len == 3, "a written over: %s", t.text);
    snprintf(path, sizeof path, "%s/xb", root);
    setenv("XDG_DATA_HOME", path, 1);
    CHECK(pion_core_secure_open(KEY(xb)) == 1, "open under another");
    pion_core_secure_set(63, KEY("lock-signer"), 0, value, 5);
    t = take_one(63);
    CHECK(t.kind == 0 && !strcmp(last_slot, real_b), "b's slot: %s", last_slot);
    pion_core_secure_get(64, KEY("lock-signer"), 0, KEY(""));
    t = take_one(64);
    CHECK(t.kind == 1 && t.blen == 5, "b's own: %d %zu", t.kind, t.blen);
    CHECK(pion_core_secure_open(KEY(xa)) == 1, "a again");
    pion_core_secure_get(65, KEY("lock-signer"), 0, KEY(""));
    t = take_one(65);
    CHECK(t.kind == 1 && t.blen == 3, "a's own: %d %zu", t.kind, t.blen);
    pion_core_secure_delete(66, KEY("lock-signer"));
    t = take_one(66);
    CHECK(t.kind == 0 && !secret_of(real_a, "lock-signer", 0) && secret_of(real_b, "lock-signer", 0) && secret_of(NULL, "lock-signer", 0),
          "a's delete took a's alone: %s", t.text);
    // the default directory, fresh (no marker), another directory's app item shared: never taken, written over or
    // cleared; its own kept under its own slot
    CHECK(pion_core_secure_open(KEY(legacy)) == 1, "the default directory");
    pion_core_secure_get(67, KEY("lock-signer"), 0, KEY(""));
    t = take_one(67);
    CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "a fresh default directory took a shared item: %d %s", t.kind, t.text);
    pion_core_secure_delete(68, KEY("lock-signer"));
    t = take_one(68);
    CHECK(t.kind == 0 && secret_of(NULL, "lock-signer", 0) && secret_of(NULL, "lock-signer", 0)->len == 2, "a fresh default directory's delete: %s", t.text);
    pion_core_secure_set(69, KEY("lock-signer"), 0, value, 6);
    t = take_one(69);
    char real_legacy[4096];
    CHECK(realpath(legacy, real_legacy) && t.kind == 0 && !strcmp(last_slot, real_legacy) && secret_of(NULL, "lock-signer", 0)->len == 2,
          "a fresh default directory's set: slot %s", last_slot);
    pion_core_secure_get(70, KEY("lock-signer"), 0, KEY(""));
    t = take_one(70);
    CHECK(t.kind == 1 && t.blen == 6, "its own back: %d %zu", t.kind, t.blen);
    {
      // set again over its own marker: the marker left as it is (only the parent's sync, no marker written)
      char m[1024], got[8] = "";
      snprintf(m, sizeof m, "%s/secure/6c6f636b2d7369676e6572.kr", legacy);
      fsyncs = 0;
      pion_core_secure_set(80, KEY("lock-signer"), 0, value, 6);
      t = take_one(80);
      int mf = open(m, O_RDONLY);
      CHECK(t.kind == 0 && fsyncs == 1 && mf >= 0 && read(mf, got, sizeof got) == 4 && !memcmp(got, "dir\n", 4),
            "a set over its own marker rewrote it: %d %s, %d fsyncs", t.kind, t.text, fsyncs);
      if (mf >= 0) close(mf);
      // a new key's marker cut short as it is written aside (its fsync failing): no marker, nothing aside left,
      // what was kept before still read, the shared item as it was
      char fresh_m[1024], fresh_tmp[1024];
      snprintf(fresh_m, sizeof fresh_m, "%s/secure/6e6577.kr", legacy);
      snprintf(fresh_tmp, sizeof fresh_tmp, "%s/secure/6e6577.kr.new", legacy);
      fsyncs = 0;
      fail_fsync = 2;  // the parent, then the marker written aside
      pion_core_secure_set(81, KEY("new"), 0, value, 2);
      t = take_one(81);
      CHECK(t.kind == 2 && strstr(t.text, "marker") && access(fresh_m, F_OK) != 0 && access(fresh_tmp, F_OK) != 0 && !secret_of(real_legacy, "new", 0),
            "a marker cut short: %d %s", t.kind, t.text);
      pion_core_secure_get(82, KEY("lock-signer"), 0, KEY(""));
      t = take_one(82);
      CHECK(t.kind == 1 && t.blen == 6 && secret_of(NULL, "lock-signer", 0)->len == 2, "after a marker cut short: %d %zu", t.kind, t.blen);
      // a spoilt or cut marker ("di", "junk", "dir\nx"): refused, never taken as linux_core.c's, the shared item untouched
      const char *spoilt[] = {"di", "junk", "dir\nx"};
      for (int i = 0; i < 3; i++) {
        int sf = open(m, O_WRONLY | O_TRUNC);
        CHECK(sf >= 0 && write(sf, spoilt[i], strlen(spoilt[i])) == (ssize_t)strlen(spoilt[i]), "spoilt marker written");
        if (sf >= 0) close(sf);
        pion_core_secure_get(83 + 3 * i, KEY("lock-signer"), 0, KEY(""));
        t = take_one(83 + 3 * i);
        CHECK(t.kind == 2 && strstr(t.text, "marker not read"), "get under a spoilt marker %d: %d %s", i, t.kind, t.text);
        pion_core_secure_set(84 + 3 * i, KEY("lock-signer"), 0, value, 1);
        t = take_one(84 + 3 * i);
        CHECK(t.kind == 2 && strstr(t.text, "marker not read"), "set under a spoilt marker %d: %d %s", i, t.kind, t.text);
        pion_core_secure_delete(85 + 3 * i, KEY("lock-signer"));
        t = take_one(85 + 3 * i);
        CHECK(t.kind == 2 && access(m, F_OK) == 0, "delete under a spoilt marker %d: %d %s", i, t.kind, t.text);
        CHECK(secret_of(NULL, "lock-signer", 0)->len == 2 && secret_of(real_legacy, "lock-signer", 0)->len == 6, "items touched under a spoilt marker %d", i);
      }
      int rf = open(m, O_WRONLY | O_TRUNC);
      CHECK(rf >= 0 && write(rf, "dir\n", 4) == 4, "marker put back");
      if (rf >= 0) close(rf);
    }
    pion_core_secure_delete(71, KEY("lock-signer"));
    t = take_one(71);
    CHECK(t.kind == 0 && !secret_of(real_legacy, "lock-signer", 0) && secret_of(NULL, "lock-signer", 0), "its delete left the shared item: %s", t.text);
    // the default directory the app ran on (its empty marker, its shared item): read, written and cleared in place
    {
      char m[1024];
      snprintf(m, sizeof m, "%s/secure/6c6f636b2d7369676e6572.kr", legacy);
      int mf = open(m, O_WRONLY | O_CREAT, 0600);
      CHECK(mf >= 0, "the app's marker");
      if (mf >= 0) close(mf);
      pion_core_secure_get(72, KEY("lock-signer"), 0, KEY(""));
      t = take_one(72);
      CHECK(t.kind == 1 && t.blen == 2 && !memcmp(t.bytes, from_app, 2), "the app's own item: %d %s", t.kind, t.text);
      pion_core_secure_set(73, KEY("lock-signer"), 0, value, 5);
      t = take_one(73);
      struct stat ms;
      CHECK(t.kind == 0 && !strcmp(last_slot, "") && secret_of(NULL, "lock-signer", 0)->len == 5 && stat(m, &ms) == 0 && ms.st_size == 0,
            "kept in place for the app, its marker empty: slot %s", last_slot);
      pion_core_secure_delete(74, KEY("lock-signer"));
      t = take_one(74);
      CHECK(t.kind == 0 && !secret_of(NULL, "lock-signer", 0) && access(m, F_OK) != 0, "the app's item and marker cleared: %s", t.text);
    }
    // a marker not read: refused
    {
      char m[1024];
      snprintf(m, sizeof m, "%s/secure/7a.kr", legacy);
      CHECK(mkdir(m, 0700) == 0, "a directory for a marker");
      pion_core_secure_get(75, KEY("z"), 0, KEY(""));
      t = take_one(75);
      CHECK(t.kind == 2 && strstr(t.text, "marker not read"), "a marker not read: %d %s", t.kind, t.text);
      rmdir(m);
    }
    plant(NULL, "lock-signer", 0, from_app, sizeof from_app, 0);
    // a directory whose marker says it kept a value, none under its own slot, the shared items holding one (the app kept
    // it there under that XDG_DATA_HOME): get, set and delete refused, the marker and the shared item left as they are
    CHECK(pion_core_secure_open(KEY(xb)) == 1, "b again");
    plant(NULL, "box", 1, from_app, sizeof from_app, 0);
    char marker[1024];
    snprintf(marker, sizeof marker, "%s/secure/626f78.user.kr", xb);
    int mfd = open(marker, O_WRONLY | O_CREAT, 0600);
    CHECK(mfd >= 0, "b's marker");
    if (mfd >= 0) close(mfd);
    pion_core_secure_get(169, KEY("box"), 1, KEY(""));
    t = take_one(169);
    CHECK(t.kind == 2 && strstr(t.text, "kept in the keyring for another directory"), "b's get of the app's item: %d %s", t.kind, t.text);
    pion_core_secure_set(170, KEY("box"), 1, value, 2);
    t = take_one(170);
    CHECK(t.kind == 2 && !secret_of(real_b, "box", 1) && access(marker, F_OK) == 0, "b's set over the app's item: %d %s", t.kind, t.text);
    pion_core_secure_delete(171, KEY("box"));
    t = take_one(171);
    CHECK(t.kind == 2 && access(marker, F_OK) == 0 && secret_of(NULL, "box", 1), "b's delete of the app's item: %d %s", t.kind, t.text);
    // the search of the shared items failing: refused too
    refuse_count = 1;
    pion_core_secure_get(172, KEY("box"), 1, KEY(""));
    t = take_one(172);
    CHECK(t.kind == 2, "b's get, the search failing: %d %s", t.kind, t.text);
    refuse_count = 0;
    // with no shared item left, the marker alone: none, and the delete takes the marker
    memset(secret_of(NULL, "box", 1), 0, sizeof(kept_secret));
    pion_core_secure_get(173, KEY("box"), 1, KEY(""));
    t = take_one(173);
    CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "b's marker alone: %d %s", t.kind, t.text);
    pion_core_secure_delete(174, KEY("box"));
    t = take_one(174);
    CHECK(t.kind == 0 && access(marker, F_OK) != 0, "b's delete of a marker alone: %d %s", t.kind, t.text);
    // the app's marker alone, and a set: kept under b's slot, the marker b's own from then on
    mfd = open(marker, O_WRONLY | O_CREAT, 0600);
    if (mfd >= 0) close(mfd);
    pion_core_secure_set(177, KEY("box"), 1, value, 2);
    t = take_one(177);
    {
      char got[8] = "";
      int mf = open(marker, O_RDONLY);
      CHECK(t.kind == 0 && secret_of(real_b, "box", 1) && mf >= 0 && read(mf, got, sizeof got) == 4 && !memcmp(got, "dir\n", 4),
            "the app's marker alone taken over by a set: %d %s", t.kind, t.text);
      if (mf >= 0) close(mf);
    }
    pion_core_secure_delete(178, KEY("box"));
    t = take_one(178);
    CHECK(t.kind == 0 && !secret_of(real_b, "box", 1), "b's box deleted: %s", t.text);
    pion_core_secure_delete(175, KEY("lock-signer"));
    t = take_one(175);
    CHECK(t.kind == 0 && !secret_of(real_b, "lock-signer", 0) && secret_of(NULL, "lock-signer", 0), "b's delete: %s", t.text);
    memset(secret_of(NULL, "lock-signer", 0), 0, sizeof(kept_secret));
    pion_core_secure_close();
    char rm[2048];
    snprintf(rm, sizeof rm, "rm -r '%s/home' '%s/xa' '%s/xb'", root, root, root);
    CHECK(system(rm) == 0, "cleaned");
    CHECK(pion_core_secure_open(KEY(root)) == 1, "open the first again");
  }
  // libsecret on this system, or none: either all its calls found, or no keyring
  {
    const cs_keyring *real = cs_keyring_load();
    CHECK(!real || (real->available && real->lookup && real->store && real->clear && real->count), "a half-loaded libsecret");
  }
  // answers to calls made before a close are dropped
  uint64_t old = cs_now_gen();
  pion_core_secure_close();
  cs_answer(old, 11, "{}", NULL, NULL, 0, 0);
  int64_t left = 0;
  CHECK(pion_core_secure_take(&left) == NULL, "an answer from before close");
  snprintf(path, sizeof path, "%s/secure", root);
  CHECK(rmdir(path) == 0, "files left in %s", path);
  rmdir(root);
  *strrchr(root, '/') = 0;
  rmdir(root);
  // the data directory a host gives the core (core_data_dir.h): linux_core.c's, so this core opens what the app kept,
  // and its default the one directory whose shared items are its own (cs_slot's default above)
  {
    char dir[600], want[600];
    unsetenv("MBUI_CORE_DATA");
    unsetenv("XDG_DATA_HOME");
    setenv("HOME", "/home/lin", 1);
    CHECK(pion_core_posix_data_dir(dir, sizeof dir) == 0 && !strcmp(dir, "/home/lin/.local/share/fail.still.mbui/core"), "the default: %s\n", dir);
    setenv("XDG_DATA_HOME", "/data/lin", 1);
    CHECK(pion_core_posix_data_dir(dir, sizeof dir) == 0 && !strcmp(dir, "/data/lin/fail.still.mbui/core"), "under XDG_DATA_HOME: %s\n", dir);
    setenv("XDG_DATA_HOME", "data/lin", 1);
    CHECK(pion_core_posix_data_dir(dir, sizeof dir) == 0 && !strcmp(dir, "/home/lin/.local/share/fail.still.mbui/core"), "a relative XDG_DATA_HOME ignored: %s\n", dir);
    setenv("XDG_DATA_HOME", "", 1);
    CHECK(pion_core_posix_data_dir(dir, sizeof dir) == 0 && !strcmp(dir, "/home/lin/.local/share/fail.still.mbui/core"), "an empty XDG_DATA_HOME: %s\n", dir);
    setenv("MBUI_CORE_DATA", "/srv/core", 1);
    CHECK(pion_core_posix_data_dir(dir, sizeof dir) == 0 && !strcmp(dir, "/srv/core"), "MBUI_CORE_DATA: %s\n", dir);
    unsetenv("MBUI_CORE_DATA");
    unsetenv("XDG_DATA_HOME");
    unsetenv("HOME");
    const struct passwd *pw = getpwuid(getuid());
    if (pw && pw->pw_dir && *pw->pw_dir) {
      snprintf(want, sizeof want, "%s/.local/share/fail.still.mbui/core", pw->pw_dir);
      CHECK(pion_core_posix_data_dir(dir, sizeof dir) == 0 && !strcmp(dir, want), "no HOME: the account's own: %s\n", dir);
    }
    char small[8], mid[32];
    setenv("HOME", "/home/lin", 1);
    CHECK(pion_core_posix_data_dir(small, sizeof small) == -1 && small[0] == '\0', "too long for its room, even the fallback\n");
    setenv("HOME", "/home/a-home-much-longer-than-its-room", 1);
    CHECK(pion_core_posix_data_dir(mid, sizeof mid) == -1 && !strcmp(mid, "/tmp/fail.still.mbui/core"), "too long: the fallback: %s\n", mid);
    CHECK(pion_core_posix_data_dir(NULL, 0) == -1, "no room at all\n");
  }
  printf("core_secure_posix_test: %s\n", bad ? "FAILED" : "ok");
  return bad;
}
