// What still.fail's desktop app (Electron's) kept sealed, opened for the app built in its
// place (scripts/mac-app.sh's stable and beta: its id, its data). core_secure_apple.m's secure.get takes a key from it the
// first time the core asks for one the Keychain does not have, and seals it there again, as Android's CoreHost does
// the Kotlin app's. A file of that app's userData/sealed: "SFS1", the `user` byte (1: Touch ID's, opened only when
// asked for as the person's, and given once they said yes), then Electron's safeStorage sealing of "<user>:<the value
// in base64url>": Chromium's OSCrypt on macOS ("v10", then AES-128-CBC with PKCS #7 under PBKDF2-HMAC-SHA1 of the
// password safeStorage keeps in the Keychain, salt "saltysalt", 1003 rounds, 16 bytes; an IV of 16 spaces). Included
// by pion/client-core's core_secure_apple.m and electron_sealed_test.m.
#pragma once
#import <Foundation/Foundation.h>
#include <CommonCrypto/CommonCrypto.h>

// A key as Electron's file is named: letters, digits, `-` and `_` as they are, the rest %XX.
static NSString *electron_sealed_name(NSString *key) {
  NSData *k = [key dataUsingEncoding:NSUTF8StringEncoding];
  const uint8_t *b = (const uint8_t *)k.bytes;
  NSMutableString *name = [NSMutableString string];
  for (NSUInteger i = 0; i < k.length; i++) {
    uint8_t c = b[i];
    BOOL plain = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
    if (plain) [name appendFormat:@"%c", c];
    else [name appendFormat:@"%%%02X", c];
  }
  return name;
}

// Bytes that held a secret, wiped where the compiler cannot leave it out.
static void electron_sealed_wipe(void *p, size_t n) {
  volatile uint8_t *b = (volatile uint8_t *)p;
  while (n--) *b++ = 0;
}

// A file's value, opened with safeStorage's password: 1 and `*value`, 0 when it was kept with the other `user` (none
// for this one: its outer byte and its sealed text both say so), -1 when it is no such file or does not open (another
// password, a file cut short, its inner `user` not its outer one's). Only 0 is "none": a file that is there but does
// not open, or whose unsealed outer byte was changed (either way), is never taken as no key. Opening asks nobody (the
// password is read unasked), so the other `user`'s file is opened too, to tell it from a changed one.
static int electron_sealed_open_status(NSData *blob, NSData *password, BOOL user, NSData **value) {
  *value = nil;
  const uint8_t *b = (const uint8_t *)blob.bytes;
  if (blob.length < 5 || memcmp(b, "SFS1", 4) != 0 || b[4] > 1) return -1;
  BOOL outer = b[4] == 1;
  if (blob.length < 5 + 3 + kCCBlockSizeAES128) return -1;
  const uint8_t *sealed = b + 5;
  size_t n = blob.length - 5;
  if (memcmp(sealed, "v10", 3) != 0) return -1;
  uint8_t key[kCCKeySizeAES128];
  if (CCKeyDerivationPBKDF(kCCPBKDF2, (const char *)password.bytes, password.length, (const uint8_t *)"saltysalt", 9,
                           kCCPRFHmacAlgSHA1, 1003, key, sizeof key) != kCCSuccess)
    return -1;
  uint8_t iv[kCCBlockSizeAES128];
  memset(iv, ' ', sizeof iv);
  NSMutableData *plain = [NSMutableData dataWithLength:n];
  size_t got = 0;
  CCCryptorStatus cs = CCCrypt(kCCDecrypt, kCCAlgorithmAES128, kCCOptionPKCS7Padding, key, sizeof key, iv, sealed + 3,
                               n - 3, plain.mutableBytes, plain.length, &got);
  electron_sealed_wipe(key, sizeof key);
  if (cs != kCCSuccess) {
    electron_sealed_wipe(plain.mutableBytes, plain.length);
    return -1;
  }
  plain.length = got;
  NSString *s = [[NSString alloc] initWithData:plain encoding:NSUTF8StringEncoding];
  electron_sealed_wipe(plain.mutableBytes, plain.length);
  // `user` is in the sealed part too: a file whose outer byte was changed does not open
  if (![s hasPrefix:outer ? @"1:" : @"0:"]) return -1;
  if (outer != user) return 0;
  // base64url, unpadded: as base64
  NSMutableString *b64 = [[[s substringFromIndex:2] stringByReplacingOccurrencesOfString:@"-" withString:@"+"]
      mutableCopy];
  [b64 replaceOccurrencesOfString:@"_" withString:@"/" options:0 range:NSMakeRange(0, b64.length)];
  while (b64.length % 4) [b64 appendString:@"="];
  *value = [[NSData alloc] initWithBase64EncodedString:b64 options:0];
  return *value ? 1 : -1;
}

// A file's value, opened with safeStorage's password: nil when it is no such file, one kept with the other `user`, or it
// does not open (another password, a file cut short). (apple_core.mm's: electron_sealed_open_status tells them apart)
static inline NSData *electron_sealed_open(NSData *blob, NSData *password, BOOL user) {
  NSData *value = nil;
  return electron_sealed_open_status(blob, password, user, &value) == 1 ? value : nil;
}
