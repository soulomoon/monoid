// core_secure_apple.m's own test (macOS), the file included whole so its statics are at hand, under a service of the
// test's own (CORE_SECURE_SERVICE) so it never touches what an app kept:
//   1. electron_sealed.h opens still.fail's desktop app's sealed files (apps/mbui/core/sealed_test.m's vectors: Node's
//      crypto as Electron's safeStorage seals, PBKDF2-SHA1 "saltysalt" 1003, AES-128-CBC) to their value, and nothing
//      asked with the other `user`, with the outer `user` byte changed, or with another password;
//   2. MBUI_KEYS_IN_FILES=1: secure.set → get (the same bytes, a 0600 file named by the key's hex) → get as the
//      person's ({none}) → getMany ({sizes:[n,-1]}) → delete → get ({none}), each answer taken as the core takes it
//      (pion_core_secure_take, after mb_core_wake);
//   3. a desktop app's sealed file there that does not open (its Safe Storage password locked or asked about, gone, or
//      another; the file cut short, not read, a directory) is an error, never none: only no file, or one kept with the
//      other `user` (its password then not asked for), is none; a file of MBUI_KEYS_IN_FILES=1 there but not read is
//      an error too; and the Safe Storage read runs with the legacy keychain's user interaction off, restored after;
//   4. with CORE_SECURE_TEST_KEYCHAIN=1 (a login Keychain unlocked: run by hand, never in CI), the Keychain: a key the
//      Keychain lacks is taken from the desktop app's sealed file beside the data directory (its password in
//      "<userData> Safe Storage") and kept in the Keychain again, read from there once the sealed file is gone, and
//      none once deleted.
// cc -Wall -Wextra -Werror -fobjc-arc -I apps/mbui/src/host core_secure_apple_test.m -framework Foundation
//    -framework Security -framework LocalAuthentication
#define CORE_SECURE_SERVICE @"fail.still.pion.core.secure-test"
// A delete made between a migration's read and its write-back, once, when a test arms it.
static void (*before_write_back)(void);
#define CORE_SECURE_BEFORE_WRITE_BACK(sdir, key, user) \
  do {                                                 \
    void (*f)(void) = before_write_back;               \
    before_write_back = NULL;                          \
    if (f) f();                                        \
  } while (0)
// The desktop app's Safe Storage password as the test says the Keychain gives it (electron_sealed's one Keychain
// read), and how many times it was asked for.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
// (only while `safe_storage_stub` is on, in sealed_errors: else the real Keychain, as CORE_SECURE_TEST_KEYCHAIN=1 needs)
static BOOL safe_storage_stub = NO;
static OSStatus safe_storage_status = errSecItemNotFound;
static NSData *safe_storage_password;
static int safe_storage_asked;
// The legacy keychain's user interaction as it was when the stub was called (-1: not called yet).
static int safe_storage_interaction = -1;
// (SecKeychain's user interaction is all there is to turn the legacy keychain's prompt off by: deprecated)
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static int keychain_interaction(void) {
  Boolean allowed = true;
  return SecKeychainGetUserInteractionAllowed(&allowed) == errSecSuccess ? (allowed ? 1 : 0) : -2;
}
static void keychain_interaction_set(int on) { SecKeychainSetUserInteractionAllowed(on != 0); }
#pragma clang diagnostic pop
static OSStatus safe_storage_copy(CFDictionaryRef query, CFTypeRef *out) {
  if (!safe_storage_stub) return SecItemCopyMatching(query, out);
  safe_storage_asked++;
  safe_storage_interaction = keychain_interaction();
  *out = NULL;
  if (safe_storage_status == errSecSuccess) *out = CFBridgingRetain(safe_storage_password);
  return safe_storage_status;
}
#define CORE_SECURE_SAFE_STORAGE_COPY(query, out) safe_storage_copy((query), (out))
#include "core_secure_apple.m"

#include <sys/stat.h>
#include <unistd.h>

static NSData *account_value(NSString *account) {
  OSStatus st;
  return account_value_status(account, &st);
}

static int wakes;
static dispatch_semaphore_t woken;
// (from the person's queue too: counted where the core's thread would be woken)
void mb_core_wake(void) {
  __atomic_add_fetch(&wakes, 1, __ATOMIC_SEQ_CST);
  dispatch_semaphore_signal(woken);
}

// The answer of a call answered off this thread (the person's queue): taken once it woke the core.
static void *take_woken(int64_t *n) {
  dispatch_semaphore_wait(woken, DISPATCH_TIME_FOREVER);
  return pion_core_secure_take(n);
}

static int bad;
#define CHECK(c, ...)                 \
  do {                                \
    if (!(c)) {                       \
      printf("FAIL: " __VA_ARGS__);   \
      printf("\n");                   \
      bad = 1;                        \
    }                                 \
  } while (0)

static NSData *hex(const char *s) {
  NSMutableData *d = [NSMutableData data];
  for (size_t i = 0; s[i] && s[i + 1]; i += 2) {
    unsigned v;
    sscanf(s + i, "%2x", &v);
    uint8_t c = (uint8_t)v;
    [d appendBytes:&c length:1];
  }
  return d;
}

typedef struct {
  int64_t id;
  int kind;
  NSString *text;
  NSData *bytes;
} taken;

// The one answer queued (the call's, all of them synchronous here), as the core takes it.
static taken take_next(int64_t want, BOOL last) {
  taken t = {0, -1, nil, nil};
  int64_t n = 0;
  // (answered at once: its wake already came)
  dispatch_semaphore_wait(woken, DISPATCH_TIME_NOW);
  uint8_t *f = pion_core_secure_take(&n);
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
  t.text = [[NSString alloc] initWithBytes:f + 13 length:tn encoding:NSUTF8StringEncoding];
  t.bytes = [NSData dataWithBytes:f + 13 + tn length:(NSUInteger)n - 13 - tn];
  pion_core_secure_free(f, n);
  CHECK(t.id == want, "answer id %lld, not %lld", (long long)t.id, (long long)want);
  if (last) {
    int64_t more = 0;
    CHECK(pion_core_secure_take(&more) == NULL, "a second answer queued for %lld", (long long)want);
  }
  return t;
}

static taken take_one(int64_t want) { return take_next(want, YES); }

static void open_dir(NSString *dir) {
  const char *d = dir.fileSystemRepresentation;
  CHECK(pion_core_secure_open(d, (int64_t)strlen(d)) == 1, "open %s", d);
}

#define KEY(s) s, (int64_t)strlen(s)

static void sealed_vectors(void) {
  NSData *password = [@"cGFzc3dvcmQtZm9yLXRlc3Q=" dataUsingEncoding:NSUTF8StringEncoding];
  NSData *file = hex("534653310076313095f3ab3ac370a692be22e6b09c1fcd9cb1ace3de2db8781f85792464a7c8a7ed");
  NSData *user = hex("53465331017631308549c374708465f7360f9796aa69c4de7277796a3beabdd4fbfc8940cab9f6ec");
  NSData *value = hex("61206b6579206f662074686520636f7265c3a9");
  CHECK([electron_sealed_open(file, password, NO) isEqualToData:value], "SFS1 v10 file did not open to its value");
  CHECK([electron_sealed_open(user, password, YES) isEqualToData:value], "SFS1 v10 `user` file did not open to its value");
  CHECK(!electron_sealed_open(user, password, NO) && !electron_sealed_open(file, password, YES), "opened asked with the other user");
  NSMutableData *changed = [file mutableCopy];
  ((uint8_t *)changed.mutableBytes)[4] = 1;
  CHECK(!electron_sealed_open(changed, password, YES), "opened with its outer user byte changed");
  CHECK(!electron_sealed_open(file, [@"another" dataUsingEncoding:NSUTF8StringEncoding], NO), "opened with another password");
  NSMutableData *cut = [[file subdataWithRange:NSMakeRange(0, file.length - 1)] mutableCopy];
  CHECK(!electron_sealed_open(cut, password, NO), "opened cut short");
  CHECK([electron_sealed_name(@"a b/é") isEqualToString:@"a%20b%2F%C3%A9"], "sealed name");
  printf("sealed vectors: %s\n", bad ? "FAILED" : "ok");
}

static void files_round_trip(NSString *root) {
  setenv("MBUI_KEYS_IN_FILES", "1", 1);
  NSString *data = [root stringByAppendingPathComponent:@"files/core"];
  open_dir(data);
  uint8_t raw[48];
  arc4random_buf(raw, sizeof raw);
  NSData *value = [NSData dataWithBytes:raw length:sizeof raw];
  int before = wakes;
  pion_core_secure_set(1, KEY("secure-test"), 0, raw, sizeof raw);
  taken t = take_one(1);
  CHECK(t.kind == 0 && [t.text isEqualToString:@"{}"], "set: %d %s", t.kind, t.text.UTF8String);
  CHECK(wakes == before + 1, "set woke the core %d times", wakes - before);
  NSString *path = [[data stringByAppendingPathComponent:@"secure"] stringByAppendingPathComponent:@"7365637572652d74657374"];
  struct stat st;
  CHECK(stat(path.fileSystemRepresentation, &st) == 0 && (st.st_mode & 0777) == 0600, "kept as a 0600 file named by its hex");
  pion_core_secure_get(2, KEY("secure-test"), 0, KEY(""));
  t = take_one(2);
  CHECK(t.kind == 1 && [t.text isEqualToString:@"{}"] && [t.bytes isEqualToData:value], "get: %d %s %lu bytes", t.kind,
        t.text.UTF8String, (unsigned long)t.bytes.length);
  pion_core_secure_get(3, KEY("secure-test"), 1, KEY("test"));
  // (asks nobody when there is none: the person's queue answers it)
  int64_t n = 0;
  void *f = take_woken(&n);
  CHECK(f != NULL, "get as the person's: no answer");
  if (f) {
    CHECK(n == 13 + 13 && memcmp((uint8_t *)f + 13, "{\"none\":true}", 13) == 0, "get as the person's is not none");
    pion_core_secure_free(f, n);
  }
  const char keys[] = "secure-test\0secure-test-missing\0";
  pion_core_secure_get_many(4, keys, sizeof keys - 1, 0, KEY(""));
  t = take_one(4);
  CHECK(t.kind == 1 && [t.text isEqualToString:@"{\"sizes\":[48,-1]}"] && [t.bytes isEqualToData:value], "getMany: %s",
        t.text.UTF8String);
  pion_core_secure_get_many(5, "a\0\0", 3, 0, KEY(""));
  t = take_one(5);
  CHECK(t.kind == 2 && [t.text isEqualToString:@"secure.getMany: bad key"], "getMany of an empty key: %s", t.text.UTF8String);
  pion_core_secure_get(6, KEY(""), 0, KEY(""));
  t = take_one(6);
  CHECK(t.kind == 2 && [t.text isEqualToString:@"secure.get: no key"], "get of no key: %s", t.text.UTF8String);
  pion_core_secure_past(7, KEY("secure-test"));
  t = take_one(7);
  CHECK(t.kind == 1 && [t.text isEqualToString:@"{\"sizes\":[]}"] && t.bytes.length == 0, "past in files: %s", t.text.UTF8String);
  pion_core_secure_delete(8, KEY("secure-test"));
  t = take_one(8);
  CHECK(t.kind == 0 && [t.text isEqualToString:@"{}"], "delete: %s", t.text.UTF8String);
  pion_core_secure_delete(9, KEY("secure-test"));
  t = take_one(9);
  CHECK(t.kind == 0, "delete again (none there) is not idempotent: %s", t.text.UTF8String);
  pion_core_secure_get(10, KEY("secure-test"), 0, KEY(""));
  t = take_one(10);
  CHECK(t.kind == 0 && [t.text isEqualToString:@"{\"none\":true}"], "get after delete: %s", t.text.UTF8String);
  NSString *mark = [[data stringByAppendingPathComponent:@"secure"] stringByAppendingPathComponent:@"7365637572652d74657374.deleted"];
  CHECK(stat(mark.fileSystemRepresentation, &st) == 0 && (st.st_mode & 0777) == 0600, "delete left no 0600 mark");
  pion_core_secure_set(11, KEY("secure-test"), 0, raw, sizeof raw);
  t = take_one(11);
  CHECK(t.kind == 0 && ![NSFileManager.defaultManager fileExistsAtPath:mark], "set after delete kept the mark: %s", t.text.UTF8String);
  pion_core_secure_get(12, KEY("secure-test"), 0, KEY(""));
  t = take_one(12);
  CHECK(t.kind == 1 && [t.bytes isEqualToData:value], "set after delete not read back");
  // a key with a line break could name another key's `user` account: refused everywhere
  pion_core_secure_get(13, KEY("secure-test\nuser"), 0, KEY(""));
  t = take_one(13);
  CHECK(t.kind == 2 && [t.text isEqualToString:@"secure.get: bad key"], "get of a key with \\n: %s", t.text.UTF8String);
  pion_core_secure_set(14, KEY("a\rb"), 0, raw, sizeof raw);
  t = take_one(14);
  CHECK(t.kind == 2 && [t.text isEqualToString:@"secure.set: bad key"], "set of a key with \\r: %s", t.text.UTF8String);
  pion_core_secure_delete(15, "a\0b", 3);
  t = take_one(15);
  CHECK(t.kind == 2 && [t.text isEqualToString:@"secure.delete: bad key"], "delete of a key with NUL: %s", t.text.UTF8String);
  pion_core_secure_get_many(16, "ok\0a\nb\0", 7, 0, KEY(""));
  t = take_one(16);
  CHECK(t.kind == 2 && [t.text isEqualToString:@"secure.getMany: bad key"], "getMany of a key with \\n: %s", t.text.UTF8String);
  pion_core_secure_past(17, KEY("x\ny"));
  t = take_one(17);
  CHECK(t.kind == 2 && [t.text isEqualToString:@"secure.past: bad key"], "past of a key with \\n: %s", t.text.UTF8String);
  pion_core_secure_delete(18, KEY("secure-test"));
  t = take_one(18);
  // an answer to a call made before close is dropped
  pion_core_secure_close();
  // (the answers just above woke it already)
  int64_t left = 0;
  CHECK(pion_core_secure_take(&left) == NULL, "an answer left after close");
  unsetenv("MBUI_KEYS_IN_FILES");
  printf("files round trip: %s\n", bad ? "FAILED" : "ok");
}

// No data directory named (none opened yet, or an empty one): every call says so, none touches anything.
static void no_directory(void) {
  pion_core_secure_get(1, KEY("k"), 0, KEY(""));
  taken t = take_one(1);
  CHECK(t.kind == 2 && [t.text isEqualToString:@CS_NO_DIR], "get before open: %s", t.text.UTF8String);
  CHECK(pion_core_secure_open("", 0) == 0, "an empty directory opened");
  const uint8_t v[] = {1};
  pion_core_secure_set(2, KEY("k"), 1, v, 1);
  t = take_one(2);
  CHECK(t.kind == 2 && [t.text isEqualToString:@CS_NO_DIR], "set as the person's with no directory: %s", t.text.UTF8String);
  pion_core_secure_get_many(3, "k\0", 2, 0, KEY(""));
  t = take_one(3);
  CHECK(t.kind == 2 && [t.text isEqualToString:@CS_NO_DIR], "getMany with no directory: %s", t.text.UTF8String);
  pion_core_secure_delete(4, KEY("k"));
  t = take_one(4);
  CHECK(t.kind == 2 && [t.text isEqualToString:@CS_NO_DIR], "delete with no directory: %s", t.text.UTF8String);
  pion_core_secure_past(5, KEY("k"));
  t = take_one(5);
  CHECK(t.kind == 2 && [t.text isEqualToString:@CS_NO_DIR], "past with no directory: %s", t.text.UTF8String);
  printf("no data directory: %s\n", bad ? "FAILED" : "ok");
}

// A call waiting on the person's queue when the core closes and opens another directory never writes there (nor
// in its own) and is never answered. (A `user` set, not a get: a get that ran would ask the person and wait.)
static void reopened_meanwhile(NSString *root) {
  setenv("MBUI_KEYS_IN_FILES", "1", 1);
  NSString *a = [root stringByAppendingPathComponent:@"a/core"], *b = [root stringByAppendingPathComponent:@"b/core"];
  open_dir(a);
  dispatch_semaphore_t hold = dispatch_semaphore_create(0);
  dispatch_async(person_queue(), ^{ dispatch_semaphore_wait(hold, DISPATCH_TIME_FOREVER); });
  const uint8_t v[] = {4, 2};
  pion_core_secure_set(1, KEY("raced"), 1, v, sizeof v);
  pion_core_secure_close();
  open_dir(b);
  dispatch_semaphore_signal(hold);
  dispatch_sync(person_queue(), ^{});
  NSString *name = @"7261636564.user";
  for (NSString *dir in @[ a, b ]) {
    NSString *p = [[dir stringByAppendingPathComponent:@"secure"] stringByAppendingPathComponent:name];
    CHECK(![NSFileManager.defaultManager fileExistsAtPath:p], "a call from before the open wrote %s", p.UTF8String);
  }
  int64_t n = 0;
  CHECK(pion_core_secure_take(&n) == NULL, "a call from before the open was answered");
  pion_core_secure_close();
  unsetenv("MBUI_KEYS_IN_FILES");
  printf("reopened meanwhile: %s\n", bad ? "FAILED" : "ok");
}

// What still.fail's desktop app kept that is there but does not open is the call's failure, never none: taken as none, a
// caller would make a key anew in place of the person's (the lock's signing key).
static void sealed_errors(NSString *root) {
  NSString *user_data = [root stringByAppendingPathComponent:@"sealed-errors"];
  NSString *sdir = [[user_data stringByAppendingPathComponent:@"core"] stringByAppendingPathComponent:@"secure"];
  NSString *sealed = [user_data stringByAppendingPathComponent:@"sealed"];
  [NSFileManager.defaultManager createDirectoryAtPath:sealed withIntermediateDirectories:YES attributes:nil error:nil];
  NSString *key = @"lock-signer";
  NSString *file = [sealed stringByAppendingPathComponent:electron_sealed_name(key)];
  NSData *blob = hex("534653310076313095f3ab3ac370a692be22e6b09c1fcd9cb1ace3de2db8781f85792464a7c8a7ed");
  NSData *value = hex("61206b6579206f662074686520636f7265c3a9");
  NSData *password = [@"cGFzc3dvcmQtZm9yLXRlc3Q=" dataUsingEncoding:NSUTF8StringEncoding];
  NSString *error = nil;
  safe_storage_stub = YES;
  // no file: none, nothing asked
  safe_storage_asked = 0;
  CHECK(electron_sealed(sdir, key, NO, &error) == nil && error == nil && safe_storage_asked == 0, "no file: %s", error.UTF8String);
  // kept with the other `user`: none only once it opened and its sealed text says so too (asking nobody)
  [blob writeToFile:file atomically:YES];
  error = nil;
  CHECK(electron_sealed(sdir, key, YES, &error) == nil && error != nil, "the other `user`'s file, its password not had, taken as none");
  safe_storage_status = errSecSuccess;
  safe_storage_password = password;
  error = nil;
  CHECK(electron_sealed(sdir, key, YES, &error) == nil && error == nil, "a `false` file asked as the person's: %s", error.UTF8String);
  // the legacy keychain is told not to ask while the Safe Storage password is read, and is as it was after: whether the
  // process had it on or off before
  int initial = keychain_interaction();
  CHECK(initial >= 0, "the Keychain's user interaction not read");
  for (int start = 1; start >= 0; start--) {
    keychain_interaction_set(start);
    safe_storage_interaction = -1;
    error = nil;
    (void)electron_sealed(sdir, key, NO, &error);
    CHECK(safe_storage_interaction == 0, "started %d: the Keychain's user interaction was %d while the Safe Storage was read", start, safe_storage_interaction);
    CHECK(keychain_interaction() == start, "started %d: the Keychain's user interaction not restored (%d)", start, keychain_interaction());
  }
  keychain_interaction_set(initial);
  // its outer `user` byte flipped 0 → 1 (not sealed: changed or damaged): the key is there, never none
  NSMutableData *flipped_user = [blob mutableCopy];
  ((uint8_t *)flipped_user.mutableBytes)[4] = 1;
  [flipped_user writeToFile:file atomically:YES];
  error = nil;
  CHECK(electron_sealed(sdir, key, NO, &error) == nil && error != nil, "outer user byte 0 → 1 taken as none for `false`");
  error = nil;
  CHECK(electron_sealed(sdir, key, YES, &error) == nil && error != nil, "outer user byte 0 → 1 taken as the person's none");
  [blob writeToFile:file atomically:YES];
  // opened with its password
  error = nil;
  CHECK([electron_sealed(sdir, key, NO, &error) isEqualToData:value] && error == nil, "not opened: %s", error.UTF8String);
  // the password not given: locked (or asked about), gone, another Keychain failure
  OSStatus refusals[] = {errSecInteractionNotAllowed, errSecItemNotFound, errSecAuthFailed};
  for (size_t i = 0; i < sizeof refusals / sizeof *refusals; i++) {
    safe_storage_status = refusals[i];
    error = nil;
    NSData *got = electron_sealed(sdir, key, NO, &error);
    CHECK(got == nil && error != nil, "Safe Storage %d taken as none", (int)refusals[i]);
  }
  // another password, a file cut short or changed, one that is no sealed file
  safe_storage_status = errSecSuccess;
  safe_storage_password = [@"another" dataUsingEncoding:NSUTF8StringEncoding];
  error = nil;
  CHECK(electron_sealed(sdir, key, NO, &error) == nil && error != nil, "another password taken as none");
  safe_storage_password = password;
  NSMutableData *flipped = [blob mutableCopy];
  ((uint8_t *)flipped.mutableBytes)[flipped.length - 1] ^= 0x5a;
  NSArray<NSData *> *broken = @[
    [blob subdataWithRange:NSMakeRange(0, blob.length - 1)], [blob subdataWithRange:NSMakeRange(0, 7)], flipped,
    [@"SFS1" dataUsingEncoding:NSUTF8StringEncoding], [@"not sealed at all" dataUsingEncoding:NSUTF8StringEncoding], [NSData data],
  ];
  for (NSUInteger i = 0; i < broken.count; i++) {
    [broken[i] writeToFile:file atomically:YES];
    error = nil;
    CHECK(electron_sealed(sdir, key, NO, &error) == nil && error != nil, "broken sealed file %lu taken as none", (unsigned long)i);
  }
  // its outer `user` byte changed to the one asked for: the inner one says otherwise
  NSMutableData *other = [blob mutableCopy];
  ((uint8_t *)other.mutableBytes)[4] = 1;
  [other writeToFile:file atomically:YES];
  error = nil;
  CHECK(electron_sealed(sdir, key, YES, &error) == nil && error != nil, "outer user byte changed taken as none");
  // a file not read: a directory in its place, one not readable
  [NSFileManager.defaultManager removeItemAtPath:file error:nil];
  [NSFileManager.defaultManager createDirectoryAtPath:file withIntermediateDirectories:YES attributes:nil error:nil];
  error = nil;
  CHECK(electron_sealed(sdir, key, NO, &error) == nil && error != nil, "a directory in the sealed file's place taken as none");
  [NSFileManager.defaultManager removeItemAtPath:file error:nil];
  if (geteuid() != 0) {
    [blob writeToFile:file atomically:YES];
    chmod(file.fileSystemRepresentation, 0000);
    error = nil;
    CHECK(electron_sealed(sdir, key, NO, &error) == nil && error != nil, "an unreadable sealed file taken as none");
    chmod(file.fileSystemRepresentation, 0600);
  }
  safe_storage_status = errSecItemNotFound;
  safe_storage_password = nil;
  safe_storage_stub = NO;
  [NSFileManager.defaultManager removeItemAtPath:user_data error:nil];
  printf("sealed file errors: %s\n", bad ? "FAILED" : "ok");
}

// MBUI_KEYS_IN_FILES=1: a value's file there but not read is an error, never none.
static void unreadable_files(NSString *root) {
  setenv("MBUI_KEYS_IN_FILES", "1", 1);
  NSString *data = [root stringByAppendingPathComponent:@"unreadable/core"];
  open_dir(data);
  NSString *sdir = [data stringByAppendingPathComponent:@"secure"];
  [NSFileManager.defaultManager createDirectoryAtPath:sdir withIntermediateDirectories:YES attributes:nil error:nil];
  NSString *path = secure_path(sdir, @"lock-signer", NO, @"");
  [NSFileManager.defaultManager createDirectoryAtPath:path withIntermediateDirectories:YES attributes:nil error:nil];
  pion_core_secure_get(1, KEY("lock-signer"), 0, KEY(""));
  taken t = take_one(1);
  CHECK(t.kind == 2, "a directory in a value's place taken as %s", t.text.UTF8String);
  [NSFileManager.defaultManager removeItemAtPath:path error:nil];
  if (geteuid() != 0) {
    const uint8_t v[32] = {1};
    [[NSData dataWithBytes:v length:sizeof v] writeToFile:path atomically:YES];
    chmod(path.fileSystemRepresentation, 0000);
    pion_core_secure_get(2, KEY("lock-signer"), 0, KEY(""));
    t = take_one(2);
    CHECK(t.kind == 2, "an unreadable value taken as %s", t.text.UTF8String);
    const char keys[] = "lock-signer\0";
    pion_core_secure_get_many(3, keys, sizeof keys - 1, 0, KEY(""));
    t = take_one(3);
    CHECK(t.kind == 2, "getMany of an unreadable value taken as %s", t.text.UTF8String);
    chmod(path.fileSystemRepresentation, 0600);
  }
  pion_core_secure_get(4, KEY("lock-signer-missing"), 0, KEY(""));
  t = take_one(4);
  CHECK(t.kind == 0 && [t.text isEqualToString:@"{\"none\":true}"], "no file is not none: %s", t.text.UTF8String);
  pion_core_secure_close();
  unsetenv("MBUI_KEYS_IN_FILES");
  printf("unreadable files: %s\n", bad ? "FAILED" : "ok");
}

static const char *overlap_key;
static void delete_overlap(void) { pion_core_secure_delete(13, overlap_key, (int64_t)strlen(overlap_key)); }

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static void keychain_migration(NSString *root) {
  NSString *name = [NSString stringWithFormat:@"pion-secure-test-%d", getpid()];
  NSString *user_data = [root stringByAppendingPathComponent:name];
  NSString *data = [user_data stringByAppendingPathComponent:@"core"];
  NSString *sealed = [user_data stringByAppendingPathComponent:@"sealed"];
  [NSFileManager.defaultManager createDirectoryAtPath:sealed withIntermediateDirectories:YES attributes:nil error:nil];
  NSString *key = @"lock-seed-test";
  NSString *file = [sealed stringByAppendingPathComponent:electron_sealed_name(key)];
  NSData *sealed_blob = hex("534653310076313095f3ab3ac370a692be22e6b09c1fcd9cb1ace3de2db8781f85792464a7c8a7ed");
  [sealed_blob writeToFile:file atomically:YES];
  NSData *value = hex("61206b6579206f662074686520636f7265c3a9");
  NSDictionary *safe = @{
    (id)kSecClass : (id)kSecClassGenericPassword,
    (id)kSecAttrService : [name stringByAppendingString:@" Safe Storage"],
    (id)kSecAttrAccount : name,
  };
  SecItemDelete((__bridge CFDictionaryRef)safe);
  NSMutableDictionary *add = [safe mutableCopy];
  add[(id)kSecValueData] = [@"cGFzc3dvcmQtZm9yLXRlc3Q=" dataUsingEncoding:NSUTF8StringEncoding];
  OSStatus st = SecItemAdd((__bridge CFDictionaryRef)add, NULL);
  CHECK(st == errSecSuccess, "Safe Storage item not added: %d", (int)st);
  open_dir(data);
  NSString *sdir = [data stringByAppendingPathComponent:@"secure"];
  NSString *account = [secure_dir_named(sdir) stringByAppendingString:account_tail(key, NO)];
  const char *k = key.UTF8String;
  pion_core_secure_get(1, KEY(k), 0, KEY(""));
  taken t = take_one(1);
  CHECK(t.kind == 1 && [t.bytes isEqualToData:value], "Electron's sealed value not taken: %d %s", t.kind, t.text.UTF8String);
  CHECK([account_value(account) isEqualToData:value], "Electron's sealed value not kept in the Keychain again");
  pion_core_secure_get(2, KEY(k), 1, KEY("test"));
  int64_t n = 0;
  void *f = take_woken(&n);
  CHECK(f && n == 26 && memcmp((uint8_t *)f + 13, "{\"none\":true}", 13) == 0, "a `false` file was taken as the person's");
  pion_core_secure_free(f, n);
  // read from the Keychain once the desktop app's file and password are gone
  [NSFileManager.defaultManager removeItemAtPath:file error:nil];
  SecItemDelete((__bridge CFDictionaryRef)safe);
  pion_core_secure_get(3, KEY(k), 0, KEY(""));
  t = take_one(3);
  CHECK(t.kind == 1 && [t.bytes isEqualToData:value], "not read from the Keychain once the sealed file is gone");
  // the desktop app's file and password back (it may still be run): a deleted key stays deleted
  [sealed_blob writeToFile:file atomically:YES];
  st = SecItemAdd((__bridge CFDictionaryRef)add, NULL);
  CHECK(st == errSecSuccess, "Safe Storage item not added again: %d", (int)st);
  pion_core_secure_delete(4, KEY(k));
  t = take_one(4);
  CHECK(t.kind == 0, "delete: %s", t.text.UTF8String);
  CHECK(account_value(account) == nil, "the Keychain item left after delete");
  pion_core_secure_get(5, KEY(k), 0, KEY(""));
  t = take_one(5);
  CHECK(t.kind == 0 && [t.text isEqualToString:@"{\"none\":true}"], "deleted, brought back from the sealed file: %s", t.text.UTF8String);
  CHECK([NSFileManager.defaultManager fileExistsAtPath:file], "the desktop app's sealed file was not left as it was");
  open_dir(data);
  pion_core_secure_get(6, KEY(k), 0, KEY(""));
  t = take_one(6);
  CHECK(t.kind == 0 && [t.text isEqualToString:@"{\"none\":true}"], "deleted, brought back after an open: %s", t.text.UTF8String);
  // kept again by a set: read as set (the mark taken away), then gone once deleted
  const uint8_t again[] = {9, 8, 7};
  pion_core_secure_set(7, KEY(k), 0, again, sizeof again);
  t = take_one(7);
  CHECK(t.kind == 0, "set after delete: %s", t.text.UTF8String);
  pion_core_secure_get(8, KEY(k), 0, KEY(""));
  t = take_one(8);
  CHECK(t.kind == 1 && t.bytes.length == 3 && !memcmp(t.bytes.bytes, again, 3), "set after delete not read back");
  pion_core_secure_set(9, KEY(k), 0, value.bytes, (int64_t)value.length);
  t = take_one(9);
  CHECK(t.kind == 0, "a set over a kept value: %s", t.text.UTF8String);
  pion_core_secure_get(10, KEY(k), 0, KEY(""));
  t = take_one(10);
  CHECK(t.kind == 1 && [t.bytes isEqualToData:value], "a set over a kept value (SecItemUpdate) not read back");
  pion_core_secure_delete(11, KEY(k));
  t = take_one(11);
  CHECK(t.kind == 0 && account_value(account) == nil, "delete: %s", t.text.UTF8String);
  // a migration overlapped by a delete: a second key, never kept here, its sealed file and password there
  NSString *key2 = @"lock-seed-overlap";
  NSString *file2 = [sealed stringByAppendingPathComponent:electron_sealed_name(key2)];
  [sealed_blob writeToFile:file2 atomically:YES];
  NSString *account2 = [secure_dir_named(sdir) stringByAppendingString:account_tail(key2, NO)];
  overlap_key = key2.UTF8String;
  before_write_back = delete_overlap;
  pion_core_secure_get(12, KEY(overlap_key), 0, KEY(""));
  t = take_next(13, NO);  // the delete made inside the get answered first
  CHECK(t.kind == 0, "the overlapping delete: %s", t.text.UTF8String);
  t = take_one(12);
  CHECK(t.kind == 0 && [t.text isEqualToString:@"{\"none\":true}"], "a migration overlapped by a delete still took the key: %d %s",
        t.kind, t.text.UTF8String);
  CHECK(account_value(account2) == nil, "a migration overlapped by a delete wrote the Keychain");
  CHECK([NSFileManager.defaultManager fileExistsAtPath:file2], "the desktop app's sealed file was not left as it was");
  open_dir(data);
  pion_core_secure_get(14, KEY(overlap_key), 0, KEY(""));
  t = take_one(14);
  CHECK(t.kind == 0 && [t.text isEqualToString:@"{\"none\":true}"], "after another open, the overlapped key came back: %s", t.text.UTF8String);
  // a mark that can't be looked at is an error, never "not deleted"
  NSString *sdir_locked = sdir;
  chmod(sdir_locked.fileSystemRepresentation, 0000);
  pion_core_secure_get(15, KEY(overlap_key), 0, KEY(""));
  t = take_one(15);
  chmod(sdir_locked.fileSystemRepresentation, 0700);
  CHECK(t.kind == 2, "a mark that could not be looked at was taken as none: %d %s", t.kind, t.text.UTF8String);
  // (whatever failed above, nothing of the test's is left in the Keychain)
  SecItemDelete((__bridge CFDictionaryRef)safe);
  SecItemDelete((__bridge CFDictionaryRef)keychain_item(account));
  SecItemDelete((__bridge CFDictionaryRef)keychain_item(account2));
  printf("keychain electron_sealed migration: %s\n", bad ? "FAILED" : "ok");
}
#pragma clang diagnostic pop

// kept.read: a range read back off the core's thread; one past CA_KEPT_MOST refused at once, nothing read.
static void kept_read_most(NSString *root) {
  open_dir(root);
  NSString *file = [root stringByAppendingPathComponent:@"saved.bin"];
  [[NSData dataWithBytes:"0123456789" length:10] writeToFile:file atomically:YES];
  const char *at = file.fileSystemRepresentation;
  pion_core_kept_read(70, at, (int64_t)strlen(at), 2, 6);
  dispatch_semaphore_wait(woken, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC));
  dispatch_semaphore_signal(woken);
  taken t = take_one(70);
  CHECK(t.kind == 1 && [t.bytes isEqualToData:[NSData dataWithBytes:"2345" length:4]], "kept.read 2..6: %d %s", t.kind, t.text.UTF8String);
  pion_core_kept_read(71, at, (int64_t)strlen(at), 0, CA_KEPT_MOST + 1);
  t = take_one(71);
  CHECK(t.kind == 2 && [t.text containsString:@"kept.read"], "past CA_KEPT_MOST refused: %d %s", t.kind, t.text.UTF8String);
  pion_core_kept_read(72, at, (int64_t)strlen(at), 5, 5 + CA_KEPT_MOST);
  dispatch_semaphore_wait(woken, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC));
  dispatch_semaphore_signal(woken);
  t = take_one(72);
  CHECK(t.kind == 1 && t.bytes.length == 5, "CA_KEPT_MOST itself read: %d %lu", t.kind, (unsigned long)t.bytes.length);
}

int main(void) {
  woken = dispatch_semaphore_create(0);
  @autoreleasepool {
    NSString *root = [NSTemporaryDirectory() stringByAppendingPathComponent:[NSString stringWithFormat:@"core-secure-test-%d", getpid()]];
    sealed_vectors();
    no_directory();
    files_round_trip(root);
    reopened_meanwhile(root);
    sealed_errors(root);
    unreadable_files(root);
    kept_read_most(root);
    const char *kc = getenv("CORE_SECURE_TEST_KEYCHAIN");
    if (kc && strcmp(kc, "1") == 0) keychain_migration(root);
    else printf("keychain electron_sealed migration: not run (CORE_SECURE_TEST_KEYCHAIN=1 runs it)\n");
    [NSFileManager.defaultManager removeItemAtPath:root error:nil];
    printf("core_secure_apple_test: %s\n", bad ? "FAILED" : "ok");
    return bad;
  }
}
