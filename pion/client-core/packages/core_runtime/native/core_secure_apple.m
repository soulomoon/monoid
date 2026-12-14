// still.fail's `secure.*` for the Pion core on macOS and iOS (core_secure.h), as apps/mbui/src/host/apple_core.mm
// answers them for the Hermes core, kept where that one keeps them so either app reads what the other kept:
// What the core keeps out of the files it syncs (the lock's signing seed, a vault's key): in the Keychain, as a
// generic password of service `fail.still.mbui.core` per data directory and key (account "<dir, from the home
// on>\n<key>[\nuser]"), readable once the device is unlocked after a restart and never with a Keychain dialog (none
// can be answered on a station's locked screen: it fails instead). MBUI_KEYS_IN_FILES=1 keeps them as files of
// `<data>/secure` instead (0600, the key's UTF-8 in hex, `.user` after a `user` one's), for unsigned development
// builds: the Keychain refuses an unsigned build the keys another build kept (it fails, it never asks), so such a build runs
// with MBUI_KEYS_IN_FILES=1 and a data directory of its own (MBUI_CORE_DATA).
// `user` (a vault's box key): given only once the person said yes to LocalAuthentication's device owner policy (Touch
// ID, Face ID or the device's password, the core's `reason` in it), one prompt at a time off the core's thread
// (person_queue). A `user` value is kept under an account (a file) of its own, so it is read only as it was kept.
// A key the Keychain does not have yet is taken from what was kept under the data directory's whole path before
// (past_accounts; iOS moves an app's home when it updates it), else from still.fail's desktop app (Electron's) sealed
// file beside the data directory (electron_sealed.h, included as it is), and kept here again. A key deleted here
// leaves a mark (`<data>/secure/<hex>[.user].deleted`, 0600) so neither brings it back: the desktop app's file stays
// as it is (that app may still be run), and a later secure.set of the key takes the mark away.
// Each call works on the data directory and generation it was made under (cs_snapshot): what asks the person checks
// the generation again before it asks and before it writes, so a call made before a close or another open never
// prompts nor writes into another directory.
#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>

#include "electron_sealed.h"
#include "core_secure.h"

#include <errno.h>
#include <sys/stat.h>

// (tests name their own service, so they never touch what an app kept)
#ifndef CORE_SECURE_SERVICE
#define CORE_SECURE_SERVICE @"fail.still.mbui.core"
#endif

int32_t pion_core_secure_open(const char *dir, int64_t dir_len) { return cs_open(dir, dir_len); }

// `<data>/secure` of the call's snapshot (nil when no data directory is named), and its generation.
static NSString *snapshot(uint64_t *gen) {
  char *d = cs_snapshot(gen);
  if (!d) return nil;
  NSString *s = [NSString stringWithUTF8String:d];
  free(d);
  return s.length ? [s stringByAppendingPathComponent:@"secure"] : nil;
}

static BOOL live(uint64_t gen) { return gen == cs_now_gen(); }

// (a test's own step between a migration's read and its write-back: nothing outside tests)
#ifndef CORE_SECURE_BEFORE_WRITE_BACK
#define CORE_SECURE_BEFORE_WRITE_BACK(sdir, key, user)
#endif


// A key's file under `sdir`: its UTF-8 in hex, `.user` after a `user` one's, then `suffix`.
static NSString *secure_path(NSString *sdir, NSString *key, BOOL user, NSString *suffix) {
  NSMutableString *hex = [NSMutableString string];
  NSData *k = [key dataUsingEncoding:NSUTF8StringEncoding];
  const uint8_t *b = (const uint8_t *)k.bytes;
  for (NSUInteger i = 0; i < k.length; i++) [hex appendFormat:@"%02x", b[i]];
  if (user) [hex appendString:@".user"];
  [hex appendString:suffix];
  return [sdir stringByAppendingPathComponent:hex];
}

static BOOL keys_in_files(void) {
  const char *v = getenv("MBUI_KEYS_IN_FILES");
  return v && *v && strcmp(v, "0") != 0;
}

// `data` written whole under `path` (0600, its directory 0700): nil once done, else why not.
static NSString *write_private(NSString *sdir, NSString *path, NSData *data, NSString *op) {
  NSError *e = nil;
  if (![[NSFileManager defaultManager] createDirectoryAtPath:sdir withIntermediateDirectories:YES
                                                  attributes:@{NSFilePosixPermissions : @0700} error:&e])
    return [NSString stringWithFormat:@"%@: not written (%@)", op, e.localizedDescription ?: @"no directory"];
  if (![data writeToFile:path options:NSDataWritingAtomic error:&e])
    return [NSString stringWithFormat:@"%@: not written (%@)", op, e.localizedDescription ?: @"?"];
  if (![[NSFileManager defaultManager] setAttributes:@{NSFilePosixPermissions : @0600} ofItemAtPath:path error:&e])
    return [NSString stringWithFormat:@"%@: not kept private (%@)", op, e.localizedDescription ?: @"?"];
  return nil;
}

// Whether `key` (`user`'s or not) was deleted here: 1 marked, 0 not (no mark, no directory), -1 the mark could not be
// looked at (`*error`): never taken as no mark.
static int marked_deleted(NSString *sdir, NSString *key, BOOL user, NSString **error) {
  struct stat st;
  if (stat(secure_path(sdir, key, user, @".deleted").fileSystemRepresentation, &st) == 0) return 1;
  if (errno == ENOENT || errno == ENOTDIR) return 0;
  *error = [NSString stringWithFormat:@"secure.get: the deleted mark not read (%s)", strerror(errno)];
  return -1;
}

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
// Every SecItem call goes through here, so a kept key never shows a Keychain dialog. kSecUseAuthenticationUIFail is kept,
// but macOS's legacy keychain ignores it for an item whose ACL names another build and asks the person anyway: its user
// interaction is off around each call instead, so such an item is refused (errSecAuthFailed / errSecInteractionNotAllowed),
// never asked about. iOS has no legacy keychain: called through.
// A leaf lock around the single call, never held while the person is asked.
#if TARGET_OS_OSX
static pthread_mutex_t kc_lock = PTHREAD_MUTEX_INITIALIZER;
#endif
static OSStatus kc_quiet(OSStatus (^call)(void)) {
#if TARGET_OS_OSX
  pthread_mutex_lock(&kc_lock);
  Boolean was = true;
  // interaction is turned off only where it can be turned back to what it was: if it can't be read, or can't be turned
  // off, the call fails closed and is never run with the person to be asked
  OSStatus st = SecKeychainGetUserInteractionAllowed(&was);
  if (st == errSecSuccess) st = SecKeychainSetUserInteractionAllowed(false);
  if (st == errSecSuccess) {
    st = call();
    SecKeychainSetUserInteractionAllowed(was);
  }
  pthread_mutex_unlock(&kc_lock);
  return st;
#else
  return call();
#endif
}
static OSStatus kc_copy(CFDictionaryRef q, CFTypeRef *out) { return kc_quiet(^{ return SecItemCopyMatching(q, out); }); }
static OSStatus kc_add(CFDictionaryRef q) { return kc_quiet(^{ return SecItemAdd(q, NULL); }); }
static OSStatus kc_update(CFDictionaryRef q, CFDictionaryRef change) { return kc_quiet(^{ return SecItemUpdate(q, change); }); }
static OSStatus kc_delete(CFDictionaryRef q) { return kc_quiet(^{ return SecItemDelete(q); }); }
#pragma clang diagnostic pop

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static NSMutableDictionary *keychain_item(NSString *account) {
  return [@{
    (id)kSecClass : (id)kSecClassGenericPassword,
    (id)kSecAttrService : CORE_SECURE_SERVICE,
    (id)kSecAttrAccount : account,
    (id)kSecUseAuthenticationUI : (id)kSecUseAuthenticationUIFail,
  } mutableCopy];
}
#pragma clang diagnostic pop

// A path as it is in the Keychain's accounts: without the /private an iOS path may come with.
static NSString *unprivate(NSString *path) {
  return [path hasPrefix:@"/private/"] ? [path substringFromIndex:8] : path;
}

// The data directory as an account names it: from the home directory on ("~/Library/…"), else its whole path.
static NSString *secure_dir_named(NSString *sdir) {
  NSString *home = unprivate(NSHomeDirectory());
  NSString *dir = unprivate(sdir);
  return [dir hasPrefix:[home stringByAppendingString:@"/"]] ? [@"~" stringByAppendingString:[dir substringFromIndex:home.length]] : dir;
}

static NSString *account_tail(NSString *key, BOOL user) {
  return [NSString stringWithFormat:@"\n%@%@", key, user ? @"\nuser" : @""];
}

static NSMutableDictionary *keychain_query(NSString *sdir, NSString *key, BOOL user) {
  return keychain_item([secure_dir_named(sdir) stringByAppendingString:account_tail(key, user)]);
}

// The accounts `key` was kept under before they named the data directory from the home on (its whole path), newest
// first: this home's, and (iOS) an earlier install's, whose home iOS has moved since. nil when the Keychain failed
// (`*error`).
static NSArray<NSString *> *past_accounts(NSString *sdir, NSString *key, BOOL user, NSString **error) {
  NSString *tail = account_tail(key, user);
  NSString *dir = unprivate(sdir), *named = secure_dir_named(sdir);
  NSMutableDictionary *q = keychain_item(@"");
  [q removeObjectForKey:(id)kSecAttrAccount];
  q[(id)kSecReturnAttributes] = @YES;
  q[(id)kSecMatchLimit] = (id)kSecMatchLimitAll;
  CFTypeRef out = NULL;
  OSStatus st = kc_copy((__bridge CFDictionaryRef)q, &out);
  if (st == errSecItemNotFound) return @[];
  if (st != errSecSuccess) {
    *error = [NSString stringWithFormat:@"secure: Keychain %d", (int)st];
    return nil;
  }
  NSArray<NSDictionary *> *items = (__bridge_transfer NSArray *)out;
  NSMutableArray<NSDictionary *> *past = [NSMutableArray array];
  for (NSDictionary *item in items) {
    NSString *a = item[(id)kSecAttrAccount];
    if (![a isKindOfClass:[NSString class]] || ![a hasSuffix:tail]) continue;
    NSString *was = [a substringToIndex:a.length - tail.length];
    if ([was containsString:@"\n"] || [was isEqualToString:named]) continue;
    BOOL moved = NO;
    if ([named hasPrefix:@"~/"] && [was hasSuffix:[named substringFromIndex:1]]) {
      NSString *home = [was substringToIndex:was.length - (named.length - 1)];
      moved = [[home stringByDeletingLastPathComponent] hasSuffix:@"/Containers/Data/Application"];
    }
    if (moved || [was isEqualToString:dir]) [past addObject:item];
  }
  [past sortUsingComparator:^NSComparisonResult(NSDictionary *x, NSDictionary *y) {
    NSDate *a = x[(id)kSecAttrModificationDate], *b = y[(id)kSecAttrModificationDate];
    return a && b ? [b compare:a] : NSOrderedSame;
  }];
  NSMutableArray<NSString *> *accounts = [NSMutableArray array];
  for (NSDictionary *item in past) [accounts addObject:item[(id)kSecAttrAccount]];
  return accounts;
}

// The value under `account`, not asking anyone: nil when none is (`*st` errSecItemNotFound), or it can't be read
// (`*st` the Keychain's word).
static NSData *account_value_status(NSString *account, OSStatus *st) {
  NSMutableDictionary *q = keychain_item(account);
  q[(id)kSecReturnData] = @YES;
  q[(id)kSecMatchLimit] = (id)kSecMatchLimitOne;
  CFTypeRef out = NULL;
  *st = kc_copy((__bridge CFDictionaryRef)q, &out);
  return *st == errSecSuccess ? (__bridge_transfer NSData *)out : nil;
}


// What was kept under `key` before (past_accounts), newest first; nil when the Keychain failed (`*error`).
static NSArray<NSData *> *kept_past(NSString *sdir, NSString *key, BOOL user, NSString **error) {
  NSMutableArray<NSData *> *values = [NSMutableArray array];
  if (keys_in_files()) return values;
  NSArray<NSString *> *accounts = past_accounts(sdir, key, user, error);
  if (!accounts) return nil;
  for (NSString *a in accounts) {
    OSStatus st;
    NSData *v = account_value_status(a, &st);
    // one that can't be read is the call's failure: never skipped for an older one behind it
    if (!v && st != errSecItemNotFound) {
      *error = [NSString stringWithFormat:@"secure: Keychain %d (kept before)", (int)st];
      return nil;
    }
    if (v) [values addObject:v];
  }
  return values;
}

// A key still.fail's desktop app (Electron's) kept, where this app is built in its place and so keeps its data where
// that one did (<that app's userData>/core): its file in userData/sealed, opened with the password Electron's
// safeStorage keeps in the Keychain ("<app> Safe Storage", the userData's name being the app's), which this app reads
// unasked as its designated requirement is that app's. nil and no `*error` only where there is none: no such file, or
// one kept with the other `user` (opened, its sealed text saying so too). A file that is there but is not read, whose
// password the Keychain does not give (gone, locked, or another build's: refused, never asked about) or that does not
// open is the call's failure (`*error`), never none: taken as none, a caller would make a key anew in place of the
// person's.
#ifndef CORE_SECURE_SAFE_STORAGE_COPY
#define CORE_SECURE_SAFE_STORAGE_COPY(query, out) SecItemCopyMatching((query), (out))
#endif
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static NSData *electron_sealed(NSString *sdir, NSString *key, BOOL user, NSString **error) {
  NSString *user_data = [[sdir stringByDeletingLastPathComponent] stringByDeletingLastPathComponent];
  NSString *file = [[user_data stringByAppendingPathComponent:@"sealed"] stringByAppendingPathComponent:electron_sealed_name(key)];
  NSError *fe = nil;
  NSData *blob = [NSData dataWithContentsOfFile:file options:0 error:&fe];
  if (!blob) {
    BOOL none = [fe.domain isEqualToString:NSCocoaErrorDomain] && fe.code == NSFileReadNoSuchFileError;
    if (!none) *error = [NSString stringWithFormat:@"secure.get: the desktop app's sealed file not read (%@)", fe.localizedDescription ?: @"?"];
    return nil;
  }
  // (kept with the other `user` is none only once it opened and its sealed text says so too: its outer byte alone is
  // not sealed, and a changed one would hide a key that is there; the password is read unasked, nobody is prompted)
  NSDictionary *q = @{
    (id)kSecClass : (id)kSecClassGenericPassword,
    (id)kSecAttrService : [user_data.lastPathComponent stringByAppendingString:@" Safe Storage"],
    (id)kSecReturnData : @YES,
    (id)kSecMatchLimit : (id)kSecMatchLimitOne,
    (id)kSecUseAuthenticationUI : (id)kSecUseAuthenticationUIFail,
  };
  __block CFTypeRef out = NULL;
  OSStatus st = kc_quiet(^{ return CORE_SECURE_SAFE_STORAGE_COPY((__bridge CFDictionaryRef)q, &out); });
  if (st != errSecSuccess) {
    if (out) CFRelease(out);
    *error = [NSString stringWithFormat:@"secure.get: Keychain %d (the desktop app's Safe Storage)", (int)st];
    return nil;
  }
  NSData *password = (__bridge_transfer NSData *)out;
  NSData *value = nil;
  int opened = electron_sealed_open_status(blob, password, user, &value);
  if (opened == 0) return nil;
  if (opened != 1) {
    *error = @"secure.get: the desktop app's sealed file does not open";
    return nil;
  }
  return value;
}
#pragma clang diagnostic pop

// `value` kept under `key` (`user`'s or not): nil once done, else why not. The Keychain item is updated in place (added
// only where there is none), so a failed write never loses the value kept before. A mark of an earlier delete is taken
// away (left, it would change nothing a read finds: what is kept is read before the mark is looked at).
static NSString *kept_set_held(NSString *sdir, NSString *key, BOOL user, NSData *value) {
  NSString *why = nil;
  if (keys_in_files()) {
    why = write_private(sdir, secure_path(sdir, key, user, @""), value, @"secure.set");
  } else {
    NSDictionary *change = @{
      (id)kSecValueData : value,
      (id)kSecAttrAccessible : (id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    };
    OSStatus st = kc_update((__bridge CFDictionaryRef)keychain_query(sdir, key, user), (__bridge CFDictionaryRef)change);
    if (st == errSecItemNotFound) {
      NSMutableDictionary *q = keychain_query(sdir, key, user);
      [q addEntriesFromDictionary:change];
      st = kc_add((__bridge CFDictionaryRef)q);
    }
    if (st != errSecSuccess) why = [NSString stringWithFormat:@"secure.set: Keychain %d", (int)st];
  }
  if (!why) [[NSFileManager defaultManager] removeItemAtPath:secure_path(sdir, key, user, @".deleted") error:nil];
  return why;
}

// kept_set_held under cs_keep_lock, while the call's generation is live (else nothing is written: "secure: closed").
static NSString *kept_set(uint64_t gen, NSString *sdir, NSString *key, BOOL user, NSData *value) {
  pthread_mutex_lock(&cs_keep_lock);
  NSString *why = live(gen) ? kept_set_held(sdir, key, user, value) : @"secure: closed";
  pthread_mutex_unlock(&cs_keep_lock);
  return why;
}

// The value kept under `key` (`user`'s or not), not asking anyone: nil when none is, or it can't be read (`*error`).
// What it takes from before or from the desktop app is kept here again only while the call's generation is live.
static NSData *kept_get(uint64_t gen, NSString *sdir, NSString *key, BOOL user, NSString **error) {
  if (keys_in_files()) {
    NSError *fe = nil;
    NSData *v = [NSData dataWithContentsOfFile:secure_path(sdir, key, user, @"") options:0 error:&fe];
    // (only no such file is none: one there but not read is the call's failure)
    if (!v && !([fe.domain isEqualToString:NSCocoaErrorDomain] && fe.code == NSFileReadNoSuchFileError))
      *error = [NSString stringWithFormat:@"secure.get: not read (%@)", fe.localizedDescription ?: @"?"];
    return v;
  }
  NSMutableDictionary *q = keychain_query(sdir, key, user);
  q[(id)kSecReturnData] = @YES;
  q[(id)kSecMatchLimit] = (id)kSecMatchLimitOne;
  CFTypeRef out = NULL;
  OSStatus st = kc_copy((__bridge CFDictionaryRef)q, &out);
  if (st == errSecSuccess) return (__bridge_transfer NSData *)out;
  if (st != errSecItemNotFound) {
    *error = [NSString stringWithFormat:@"secure.get: Keychain %d", (int)st];
    return nil;
  }
  // deleted here: nothing from before nor from the desktop app comes back
  int marked = marked_deleted(sdir, key, user, error);
  if (marked != 0) return nil;
  // none here yet: the newest kept before accounts named the home (left as it is, for secure.past), kept here again;
  // else still.fail's desktop app's, where this app is built in its place, sealed here again
  NSArray<NSData *> *past = kept_past(sdir, key, user, error);
  if (!past) return nil;
  NSData *old = past.firstObject ?: electron_sealed(sdir, key, user, error);
  if (*error || !old) return nil;
  CORE_SECURE_BEFORE_WRITE_BACK(sdir, key, user);
  // kept here again only as one step with a delete's: a delete since the look above wins, and nothing comes back
  pthread_mutex_lock(&cs_keep_lock);
  NSString *why = nil;
  if (!live(gen)) why = @"secure: closed";
  else if ((marked = marked_deleted(sdir, key, user, &why)) == 0) why = kept_set_held(sdir, key, user, old);
  pthread_mutex_unlock(&cs_keep_lock);
  if (why || marked) {
    *error = why;
    return nil;
  }
  return old;
}

// Both values under `key`, whichever there is, marked deleted first (so a failure half way brings nothing back from
// before or from the desktop app). Missing entries are idempotent; real deletion failures propagate.
static BOOL kept_delete(NSString *sdir, NSString *key, NSString **error) {
  for (int u = 0; u < 2; u++) {
    NSString *why = write_private(sdir, secure_path(sdir, key, u == 1, @".deleted"), [NSData data], @"secure.delete");
    if (why) {
      *error = why;
      return NO;
    }
  }
  BOOL ok = YES;
  for (int u = 0; u < 2; u++) {
    BOOL user = u == 1;
    if (keys_in_files()) {
      NSError *fe = nil;
      if (![[NSFileManager defaultManager] removeItemAtPath:secure_path(sdir, key, user, @"") error:&fe]) {
        if (!([fe.domain isEqualToString:NSCocoaErrorDomain] && fe.code == NSFileNoSuchFileError)) {
          if (!*error) *error = [NSString stringWithFormat:@"secure.delete: %@", fe.localizedDescription ?: @"remove failed"];
          ok = NO;
        }
      }
    } else {
      OSStatus st = kc_delete((__bridge CFDictionaryRef)keychain_query(sdir, key, user));
      if (st != errSecSuccess && st != errSecItemNotFound) {
        if (!*error) *error = [NSString stringWithFormat:@"secure.delete: Keychain %d", (int)st];
        ok = NO;
      }
      // and those kept before, else a get would bring one back
      NSString *past_error = nil;
      NSArray<NSString *> *past = past_accounts(sdir, key, user, &past_error);
      if (!past) {
        if (!*error) *error = past_error;
        ok = NO;
      }
      for (NSString *a in past) {
        OSStatus pst = kc_delete((__bridge CFDictionaryRef)keychain_item(a));
        if (pst != errSecSuccess && pst != errSecItemNotFound) {
          if (!*error) *error = [NSString stringWithFormat:@"secure.delete: Keychain %d", (int)pst];
          ok = NO;
        }
      }
    }
  }
  return ok;
}

// What LocalAuthentication said, as the core's hosts say it (host.ts `secureGet`).
static NSString *person_said(NSError *e) {
  switch (e.code) {
    case LAErrorUserCancel:
    case LAErrorUserFallback:
    case LAErrorSystemCancel:
    case LAErrorAppCancel:
    case LAErrorAuthenticationFailed:
      return @"user_cancelled";
    case LAErrorPasscodeNotSet:
      return @"no_device_lock";
    case LAErrorNotInteractive:
      return @"not_in_front";
    default:
      return [NSString stringWithFormat:@"LocalAuthentication %ld", (long)e.code];
  }
}

// nil when the person can be asked here, else why not.
static NSString *person_cannot(void) {
  NSError *e = nil;
  return [[LAContext new] canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&e] ? nil : person_said(e);
}

// The person asked, `reason` in the system's prompt, their answer waited for (so only on person_queue): nil once they
// said yes, else why not.
static NSString *person_ask(NSString *reason) {
  NSString *cannot = person_cannot();
  if (cannot) return cannot;
  LAContext *ask = [LAContext new];
  dispatch_semaphore_t answered = dispatch_semaphore_create(0);
  __block NSString *no = nil;
  [ask evaluatePolicy:LAPolicyDeviceOwnerAuthentication localizedReason:reason.length ? reason : @"unlock"
                reply:^(BOOL yes, NSError *e) {
                  if (!yes) no = e ? person_said(e) : @"user_cancelled";
                  dispatch_semaphore_signal(answered);
                }];
  dispatch_semaphore_wait(answered, DISPATCH_TIME_FOREVER);
  return no;
}

// Where what asks the person is done: one prompt at a time, the core's thread going on meanwhile.
static dispatch_queue_t person_queue(void) {
  static dispatch_queue_t q;
  static dispatch_once_t once;
  dispatch_once(&once, ^{ q = dispatch_queue_create("fail.still.pion.core.person", DISPATCH_QUEUE_SERIAL); });
  return q;
}

// `work` now, or (`asks`) on person_queue, where it is dropped unrun once the call's generation is gone.
static void run(uint64_t gen, BOOL asks, void (^work)(void)) {
  if (!asks) {
    work();
    return;
  }
  dispatch_async(person_queue(), ^{
    if (live(gen)) work();
  });
}

static NSString *ns(const char *p, int64_t n) {
  return [[NSString alloc] initWithBytes:p length:(NSUInteger)(p && n > 0 ? n : 0) encoding:NSUTF8StringEncoding] ?: @"";
}

static void answer_error(uint64_t gen, int64_t id, NSString *why) {
  cs_answer(gen, id, NULL, why.UTF8String ?: "error", NULL, 0, 0);
}

static void answer_bytes(uint64_t gen, int64_t id, const char *json, NSData *bytes) {
  cs_answer(gen, id, json, NULL, (const uint8_t *)bytes.bytes, bytes.length, 1);
}

// The key of a call, or nil once its fault is answered.
static NSString *key_of(uint64_t gen, int64_t id, NSString *op, const char *p, int64_t n) {
  int fault = cs_key_fault(p, n);
  NSString *key = fault ? nil : [[NSString alloc] initWithBytes:p length:(NSUInteger)n encoding:NSUTF8StringEncoding];
  if (fault == 1) answer_error(gen, id, [op stringByAppendingString:@": no key"]);
  else if (!key) answer_error(gen, id, [op stringByAppendingString:@": bad key"]);
  return key;
}

void pion_core_secure_get(int64_t id, const char *key_p, int64_t key_len, int32_t user_i, const char *reason_p, int64_t reason_len) {
  @autoreleasepool {
    uint64_t gen = 0;
    NSString *sdir = snapshot(&gen);
    NSString *key = key_of(gen, id, @"secure.get", key_p, key_len);
    if (!key) return;
    if (!sdir) {
      answer_error(gen, id, @CS_NO_DIR);
      return;
    }
    NSString *reason = ns(reason_p, reason_len);
    BOOL user = user_i != 0;
    run(gen, user, ^{
      @autoreleasepool {
        NSString *error = nil;
        NSData *value = kept_get(gen, sdir, key, user, &error);
        if (error) {
          answer_error(gen, id, error);
          return;
        }
        if (!value) {
          cs_answer(gen, id, "{\"none\":true}", NULL, NULL, 0, 0);
          return;
        }
        if (user && (error = person_ask(reason))) {
          answer_error(gen, id, error);
          return;
        }
        answer_bytes(gen, id, "{}", value);
      }
    });
  }
}

void pion_core_secure_get_many(int64_t id, const char *keys_p, int64_t keys_len, int32_t user_i, const char *reason_p, int64_t reason_len) {
  @autoreleasepool {
    uint64_t gen = 0;
    NSString *sdir = snapshot(&gen);
    const char **list = NULL;
    int64_t n = cs_split_keys(keys_p, keys_len, &list);
    if (n < 0) {
      answer_error(gen, id, @"secure.getMany: bad key");
      return;
    }
    NSMutableArray<NSString *> *keys = [NSMutableArray arrayWithCapacity:(NSUInteger)n];
    for (int64_t i = 0; i < n; i++) {
      NSString *k = [NSString stringWithUTF8String:list[i]];
      if (!k) {
        free(list);
        answer_error(gen, id, @"secure.getMany: bad key");
        return;
      }
      [keys addObject:k];
    }
    free(list);
    if (!sdir) {
      answer_error(gen, id, @CS_NO_DIR);
      return;
    }
    NSString *reason = ns(reason_p, reason_len);
    BOOL user = user_i != 0;
    run(gen, user, ^{
      @autoreleasepool {
        NSString *error = nil;
        NSMutableData *all = [NSMutableData data];
        size_t *lens = calloc(keys.count + 1, sizeof *lens);
        int *got = calloc(keys.count + 1, sizeof *got);
        if (!lens || !got) abort();
        BOOL any = NO;
        for (NSUInteger i = 0; i < keys.count && !error; i++) {
          NSData *v = kept_get(gen, sdir, keys[i], user, &error);
          if (error) break;
          if (v) {
            any = YES;
            got[i] = 1;
            lens[i] = v.length;
            [all appendData:v];
          }
        }
        if (!error && any && user) error = person_ask(reason);
        if (error) {
          answer_error(gen, id, error);
        } else {
          char *json = cs_sizes_json(keys.count, lens, got);
          answer_bytes(gen, id, json, all);
          free(json);
        }
        cs_wipe(all.mutableBytes, all.length);
        free(lens);
        free(got);
      }
    });
  }
}

void pion_core_secure_set(int64_t id, const char *key_p, int64_t key_len, int32_t user_i, const uint8_t *bytes, int64_t bytes_len) {
  @autoreleasepool {
    uint64_t gen = 0;
    NSString *sdir = snapshot(&gen);
    NSString *key = key_of(gen, id, @"secure.set", key_p, key_len);
    if (!key) return;
    if (!sdir) {
      answer_error(gen, id, @CS_NO_DIR);
      return;
    }
    BOOL user = user_i != 0;
    NSData *value = [NSData dataWithBytes:bytes length:(NSUInteger)(bytes && bytes_len > 0 ? bytes_len : 0)];
    run(gen, user, ^{
      @autoreleasepool {
        NSString *error = user ? person_cannot() : nil;
        // (a close or another open meanwhile: this directory is no longer the core's to write)
        if (!error && !live(gen)) return;
        if (!error) error = kept_set(gen, sdir, key, user, value);
        if (error) answer_error(gen, id, error);
        else cs_answer(gen, id, "{}", NULL, NULL, 0, 0);
      }
    });
  }
}

void pion_core_secure_delete(int64_t id, const char *key_p, int64_t key_len) {
  @autoreleasepool {
    uint64_t gen = 0;
    NSString *sdir = snapshot(&gen);
    NSString *key = key_of(gen, id, @"secure.delete", key_p, key_len);
    if (!key) return;
    if (!sdir) {
      answer_error(gen, id, @CS_NO_DIR);
      return;
    }
    NSString *error = nil;
    pthread_mutex_lock(&cs_keep_lock);
    BOOL deleted = kept_delete(sdir, key, &error);
    pthread_mutex_unlock(&cs_keep_lock);
    if (deleted) cs_answer(gen, id, "{}", NULL, NULL, 0, 0);
    else answer_error(gen, id, error ?: @"secure.delete: failed");
  }
}

// What nobody is asked for only (a `user: false` key's values kept before accounts named the home), newest first.
void pion_core_secure_past(int64_t id, const char *key_p, int64_t key_len) {
  @autoreleasepool {
    uint64_t gen = 0;
    NSString *sdir = snapshot(&gen);
    NSString *key = key_of(gen, id, @"secure.past", key_p, key_len);
    if (!key) return;
    if (!sdir) {
      answer_error(gen, id, @CS_NO_DIR);
      return;
    }
    NSString *error = nil;
    NSArray<NSData *> *values = kept_past(sdir, key, NO, &error);
    if (!values) {
      answer_error(gen, id, error);
      return;
    }
    NSMutableData *all = [NSMutableData data];
    size_t *lens = calloc(values.count + 1, sizeof *lens);
    if (!lens) abort();
    for (NSUInteger i = 0; i < values.count; i++) {
      lens[i] = values[i].length;
      [all appendData:values[i]];
    }
    char *json = cs_sizes_json(values.count, lens, NULL);
    answer_bytes(gen, id, json, all);
    free(json);
    free(lens);
    cs_wipe(all.mutableBytes, all.length);
  }
}

void pion_core_secure_ask(int64_t id, const char *reason_p, int64_t reason_len) {
  uint64_t gen = cs_now_gen();
  NSString *reason = ns(reason_p, reason_len);
  run(gen, YES, ^{
    @autoreleasepool {
      NSString *no = person_ask(reason);
      if (no) answer_error(gen, id, no);
      else cs_answer(gen, id, "{}", NULL, NULL, 0, 0);
    }
  });
}

// ── kept.read, picked.* and listen.* (core_app_calls.h), as apple_core.mm answers them ──

// Held picked files (invar's ios_app.m): weak fallbacks for a host that reads every picked file whole (the Mac's).
__attribute__((weak)) int mb_host_picked_read(int32_t file, int64_t start, int64_t end, uint8_t **out, size_t *out_len) {
  (void)file, (void)start, (void)end, (void)out, (void)out_len;
  return -1;
}
__attribute__((weak)) int mb_host_picked_hash(int32_t file, char out_hex[65]) {
  (void)file, (void)out_hex;
  return -1;
}
__attribute__((weak)) void mb_host_picked_release(int32_t file) { (void)file; }

#define CA_OWN_KEPT 1
#define CA_OWN_PICKED 1
#include "core_app_calls.h"

// apple_core.mm `core_kept`: an absolute path alone, read off the core's thread; none where it cannot be opened or its
// start reached.
// The most one kept.read reads (core_app_calls.h's, as every platform's): its caller reads a part at a time.
#define CA_KEPT_MOST (64LL * 1024 * 1024)

void pion_core_kept_read(int64_t id, const char *at, int64_t at_len, int64_t start, int64_t end) {
  uint64_t gen = cs_now_gen();
  if (!at || at_len <= 0 || start < 0 || end < start || end - start > CA_KEPT_MOST) {
    cs_answer(gen, id, NULL, "kept.read: at, start and end", NULL, 0, 0);
    return;
  }
  NSString *path = [[NSString alloc] initWithBytes:at length:(NSUInteger)at_len encoding:NSUTF8StringEncoding];
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    @autoreleasepool {
      NSFileHandle *f = path.isAbsolutePath ? [NSFileHandle fileHandleForReadingAtPath:path] : nil;
      NSData *d = nil;
      if (f) {
        NSError *e = nil;
        if ([f seekToOffset:(unsigned long long)start error:&e]) d = [f readDataUpToLength:(NSUInteger)(end - start) error:&e];
        [f closeAndReturnError:nil];
      }
      if (d) cs_answer(gen, id, "{}", NULL, d.bytes, d.length, 1);
      else cs_answer(gen, id, "{\"none\":true}", NULL, NULL, 0, 0);
    }
  });
}

// apple_core.mm `core_picked`: the host's held picked files, read off the core's thread.
void pion_core_picked_read(int64_t id, int32_t file, int64_t start, int64_t end) {
  uint64_t gen = cs_now_gen();
  if (start < 0 || end < start) {
    cs_answer(gen, id, NULL, "picked.read: start and end", NULL, 0, 0);
    return;
  }
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    uint8_t *buf = NULL;
    size_t len = 0;
    if (mb_host_picked_read(file, start, end, &buf, &len) == 0) cs_answer(gen, id, "{}", NULL, buf, len, 1);
    else cs_answer(gen, id, NULL, "picked.read: not readable", NULL, 0, 0);
    free(buf);
  });
}

void pion_core_picked_hash(int64_t id, int32_t file) {
  uint64_t gen = cs_now_gen();
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    char hex[65] = {0};
    if (mb_host_picked_hash(file, hex) == 0) {
      char json[96];
      snprintf(json, sizeof json, "{\"sha256\":\"%.64s\"}", hex);
      cs_answer(gen, id, json, NULL, NULL, 0, 0);
    } else {
      cs_answer(gen, id, NULL, "picked.hash: not readable", NULL, 0, 0);
    }
  });
}

void pion_core_picked_release(int64_t id, int32_t file) {
  uint64_t gen = cs_now_gen();
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    mb_host_picked_release(file);
    cs_answer(gen, id, "{}", NULL, NULL, 0, 0);
  });
}

#import "apple_collate.h"

void *pion_core_collate_names(const char *ask, int64_t ask_len, int64_t *out_len) {
  *out_len = 0;
  if (!ask || ask_len <= 0) return NULL;
  @autoreleasepool {
    NSData *answer = apple_collate_answer([NSData dataWithBytes:ask length:(NSUInteger)ask_len]);
    if (!answer.length) return NULL;
    void *out = malloc(answer.length);
    if (!out) return NULL;
    memcpy(out, answer.bytes, answer.length);
    *out_len = (int64_t)answer.length;
    return out;
  }
}
