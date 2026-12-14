// The Pion core opening still.fail's desktop app's (Electron's) data directory whole, macOS
// (`pion/client-core/test/electron-data-dir.test.mjs` builds and drives it): the real `core_runtime`, `core_pion.c`,
// the real Rust shell (its SQLite) and `core_secure_apple.m` as an app built in the desktop app's place links it, on
// `<userData>/core`, with the Keychain answered from memory (`SecItem*`, under a service of the test's own, so it never
// reads or writes what anybody kept) and the desktop app's Safe Storage password given by the test
// (`CORE_E2E_SAFE_STORAGE`): everything else (the sealed files read beside the data directory and opened, a key taken
// once and kept in the Keychain again, a deleted key's mark, the accounts file, the account's database as the
// TypeScript core wrote it) is what an app does.
//
// A line on stdin is sent to the core (as `core_runtime_stdio.c` does); what the core says goes to stdout, a line each.
// The Keychain starts as a run before left it (`CORE_E2E_KEYCHAIN_IN`, else empty). At stdin's end the core is stopped
// and, past it, what the Keychain holds is written to `CORE_E2E_KEYCHAIN_OUT` as JSON
// (`{account: base64}`), with the `user` key `CORE_E2E_USER_KEY` read as `secure.get` reads it once the person said yes
// (`kept_get`, which asks nobody: the person's yes is LocalAuthentication's, not this file's) under `"user"`.
#import <Foundation/Foundation.h>
#import <Security/Security.h>

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

// ── the Keychain, in memory ──

static NSMutableDictionary<NSString *, NSData *> *e2e_items;
static pthread_mutex_t e2e_lock = PTHREAD_MUTEX_INITIALIZER;

static NSString *e2e_key(CFDictionaryRef q) {
  NSDictionary *d = (__bridge NSDictionary *)q;
  return [NSString stringWithFormat:@"%@\t%@", d[(id)kSecAttrService] ?: @"", d[(id)kSecAttrAccount] ?: @""];
}

// Every Keychain call here must run with the legacy keychain's user interaction off (core_secure_apple.m's kc_quiet).
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static void e2e_quiet(void) {
  Boolean allowed = true;
  if (SecKeychainGetUserInteractionAllowed(&allowed) != errSecSuccess || allowed) {
    fprintf(stderr, "core_runtime_electron_e2e: a Keychain call ran with user interaction allowed\n");
    abort();
  }
}
#pragma clang diagnostic pop

static OSStatus e2e_copy(CFDictionaryRef q, CFTypeRef *out) {
  e2e_quiet();
  if (out) *out = NULL;
  NSDictionary *d = (__bridge NSDictionary *)q;
  pthread_mutex_lock(&e2e_lock);
  OSStatus st = errSecItemNotFound;
  if (d[(id)kSecMatchLimit] == (id)kSecMatchLimitAll && d[(id)kSecReturnAttributes]) {
    // (the accounts kept under the service: `past_accounts`)
    NSMutableArray *found = [NSMutableArray array];
    NSString *prefix = [NSString stringWithFormat:@"%@\t", d[(id)kSecAttrService] ?: @""];
    for (NSString *k in e2e_items)
      if ([k hasPrefix:prefix]) [found addObject:@{(id)kSecAttrAccount : [k substringFromIndex:prefix.length]}];
    if (found.count) {
      if (out) *out = CFBridgingRetain(found);
      st = errSecSuccess;
    }
  } else {
    NSData *v = e2e_items[e2e_key(q)];
    if (v) {
      if (out) *out = CFBridgingRetain([v copy]);
      st = errSecSuccess;
    }
  }
  pthread_mutex_unlock(&e2e_lock);
  return st;
}

static OSStatus e2e_add(CFDictionaryRef q, CFTypeRef *out) {
  (void)out;
  e2e_quiet();
  NSDictionary *d = (__bridge NSDictionary *)q;
  pthread_mutex_lock(&e2e_lock);
  OSStatus st = errSecDuplicateItem;
  if (!e2e_items[e2e_key(q)]) {
    e2e_items[e2e_key(q)] = [d[(id)kSecValueData] copy];
    st = errSecSuccess;
  }
  pthread_mutex_unlock(&e2e_lock);
  return st;
}

static OSStatus e2e_update(CFDictionaryRef q, CFDictionaryRef change) {
  e2e_quiet();
  NSDictionary *c = (__bridge NSDictionary *)change;
  pthread_mutex_lock(&e2e_lock);
  OSStatus st = errSecItemNotFound;
  if (e2e_items[e2e_key(q)]) {
    e2e_items[e2e_key(q)] = [c[(id)kSecValueData] copy];
    st = errSecSuccess;
  }
  pthread_mutex_unlock(&e2e_lock);
  return st;
}

static OSStatus e2e_delete(CFDictionaryRef q) {
  e2e_quiet();
  pthread_mutex_lock(&e2e_lock);
  OSStatus st = e2e_items[e2e_key(q)] ? errSecSuccess : errSecItemNotFound;
  [e2e_items removeObjectForKey:e2e_key(q)];
  pthread_mutex_unlock(&e2e_lock);
  return st;
}

// The desktop app's Safe Storage password, as the Keychain would give it to an app built in its place.
static OSStatus e2e_safe_storage(CFDictionaryRef q, CFTypeRef *out) {
  e2e_quiet();
  *out = NULL;
  NSDictionary *d = (__bridge NSDictionary *)q;
  const char *pw = getenv("CORE_E2E_SAFE_STORAGE");
  NSString *want = [NSString stringWithFormat:@"%s Safe Storage", getenv("CORE_E2E_APP") ?: "still.fail"];
  if (!pw || ![d[(id)kSecAttrService] isEqualToString:want]) return errSecItemNotFound;
  *out = CFBridgingRetain([NSData dataWithBytes:pw length:strlen(pw)]);
  return errSecSuccess;
}

#define SecItemCopyMatching e2e_copy
#define SecItemAdd e2e_add
#define SecItemUpdate e2e_update
#define SecItemDelete e2e_delete
#define CORE_SECURE_SAFE_STORAGE_COPY(query, out) e2e_safe_storage((query), (out))
#define CORE_SECURE_SERVICE @"fail.still.pion.core.electron-e2e"
#include "core_secure_apple.m"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "core_api.h"

extern void mb_core_attach_pion_runtime(void);

static pthread_mutex_t g_out_mu = PTHREAD_MUTEX_INITIALIZER;

static void on_host_message(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx) {
  (void)bytes, (void)blen, (void)ctx;
  pthread_mutex_lock(&g_out_mu);
  fwrite(json, 1, len, stdout);
  fputc('\n', stdout);
  fflush(stdout);
  pthread_mutex_unlock(&g_out_mu);
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: %s <data_dir> <cloud_origin>\n", argv[0]);
    return 2;
  }
  @autoreleasepool {
    e2e_items = [NSMutableDictionary dictionary];
    // (what a run before kept, as the Keychain keeps it across runs: `CORE_E2E_KEYCHAIN_IN`)
    const char *in = getenv("CORE_E2E_KEYCHAIN_IN");
    NSData *was = in ? [NSData dataWithContentsOfFile:@(in)] : nil;
    NSDictionary *items = was ? [NSJSONSerialization JSONObjectWithData:was options:0 error:nil] : nil;
    for (NSString *k in items)
      if (![k isEqualToString:@"user"]) e2e_items[k] = [[NSData alloc] initWithBase64EncodedString:items[k] options:0];
  }
  mb_core_attach_pion_runtime();
  mb_core_start(argv[1], argv[2], 1, on_host_message, NULL);
  char *line = NULL;
  size_t cap = 0;
  ssize_t nread;
  while ((nread = getline(&line, &cap, stdin)) >= 0) {
    while (nread > 0 && (line[nread - 1] == '\n' || line[nread - 1] == '\r')) nread--;
    if (nread == 0) continue;
    line[nread] = '\0';
    mb_core_send(line, (size_t)nread, NULL, 0);
  }
  free(line);
  mb_core_stop();
  @autoreleasepool {
    const char *out = getenv("CORE_E2E_KEYCHAIN_OUT");
    if (out) {
      NSMutableDictionary *dump = [NSMutableDictionary dictionary];
      const char *user_key = getenv("CORE_E2E_USER_KEY");
      if (user_key) {
        // (the data directory named again, as the core named it: kept_get works on what cs_open holds)
        cs_open(argv[1], (int64_t)strlen(argv[1]));
        uint64_t gen = 0;
        NSString *sdir = snapshot(&gen);
        NSString *error = nil;
        NSData *v = sdir ? kept_get(gen, sdir, @(user_key), YES, &error) : nil;
        dump[@"user"] = v ? [v base64EncodedStringWithOptions:0] : [NSString stringWithFormat:@"error:%@", error ?: @"none"];
      }
      // (what the Keychain holds once that read kept it again)
      pthread_mutex_lock(&e2e_lock);
      for (NSString *k in e2e_items) dump[k] = [e2e_items[k] base64EncodedStringWithOptions:0];
      pthread_mutex_unlock(&e2e_lock);
      NSData *json = [NSJSONSerialization dataWithJSONObject:dump options:NSJSONWritingSortedKeys error:nil];
      [json writeToFile:@(out) atomically:YES];
    }
  }
  return 0;
}
