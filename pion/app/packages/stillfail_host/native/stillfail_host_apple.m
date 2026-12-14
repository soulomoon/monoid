// Apple (macOS + iOS) environment, data-directory, iOS `MBUIEnvironment` / App Store receipt
// detection, and iOS `ASWebAuthenticationSession` hooks for pure-Pion `stillfail_host` (the local
// station is `stillfail_station_apple.m`, crash/hang/preference reporting `stillfail_reports_apple.m`)
// (mirrors `apps/mbui/src/sfcore/apple_engine.m` + `apps/mbui/src/stillfail/core_engine.m`,
// zero Hermes / zero MoonBit).
#import <AuthenticationServices/AuthenticationServices.h>
#import <Foundation/Foundation.h>
#include <TargetConditionals.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#if TARGET_OS_IPHONE
#import <UIKit/UIKit.h>
#include <sys/utsname.h>
#else
#import <AppKit/AppKit.h>
#import <SystemConfiguration/SystemConfiguration.h>
#endif

#include "apple_product.h"
#include "pion_core_bridge.h"

const char *stillfail_host_apple_data_dir(void) {
  static char *dir = NULL;
  if (dir != NULL) {
    return dir;
  }
  @autoreleasepool {
    const char *env = getenv("MBUI_CORE_DATA");
    NSString *path = (env && *env) ? @(env) : nil;
    if (!path) {
      NSURL *support = [NSFileManager.defaultManager
          URLsForDirectory:NSApplicationSupportDirectory
                 inDomains:NSUserDomainMask]
                           .firstObject;
      // `client/core-ts`'s place, as `apps/mbui/src/sfcore/apple_engine.m` `core_data_dir` gave it, for every core
      // (the Pion core's, as the Hermes core's was): still.fail's desktop app built as itself
      // (Electron's ids) keeps its data where Electron and the Hermes core kept it, any other app under its bundle id,
      // so an installed app's data, sign-in and Keychain items stay where they were. The Pion core takes the Keychain
      // items and Electron's sealed keys as the Hermes core's `apple_core.mm` kept them (`core_secure_apple.m`,
      // `electron_sealed.h`); on iOS that is `<bundle id>/core`.
      NSString *app = NSBundle.mainBundle.bundleIdentifier ?: @"mbui";
      NSString *electron = @{@"fail.still.desktop" : @"still.fail", @"fail.still.desktop.beta" : @"youdid.wtf"}[app];
      path = [[support.path stringByAppendingPathComponent:electron ?: app]
          stringByAppendingPathComponent:@"core"];
    }
    [NSFileManager.defaultManager createDirectoryAtPath:path
                            withIntermediateDirectories:YES
                                             attributes:nil
                                                  error:nil];
    dir = strdup(path.fileSystemRepresentation);
  }
  return dir;
}

void stillfail_host_apple_init_env(void) {
  @autoreleasepool {
    NSString *lang = NSLocale.preferredLanguages.firstObject;
    if (lang.length > 0) {
      setenv("MBUI_LOCALE", lang.UTF8String, 0);
    }
#if TARGET_OS_IPHONE
    sf_product_environment(NSBundle.mainBundle.infoDictionary[@"MBUIEnvironment"]);
    const char *sim = getenv("SIMULATOR_MODEL_IDENTIFIER");
    struct utsname u;
    if (sim != NULL) {
      setenv("MBUI_DEVICE_MODEL", sim, 0);
    } else if (uname(&u) == 0) {
      setenv("MBUI_DEVICE_MODEL", u.machine, 0);
    }
#if !TARGET_OS_SIMULATOR
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    NSURL *receipt = NSBundle.mainBundle.appStoreReceiptURL;
#pragma clang diagnostic pop
    if (receipt && ![receipt.lastPathComponent isEqualToString:@"sandboxReceipt"]) {
      setenv("MBUI_STORE", "appstore", 0);
    }
#endif
#else
    CFStringRef name = SCDynamicStoreCopyComputerName(NULL, NULL);
    if (name != NULL) {
      char utf8[256];
      if (CFStringGetCString(name, utf8, sizeof(utf8), kCFStringEncodingUTF8) && utf8[0] != '\0') {
        setenv("MBUI_DEVICE_NAME", utf8, 0);
      }
      CFRelease(name);
    }
#endif
  }
}

#if TARGET_OS_IPHONE
@interface SFPionAuthAnchor : NSObject <ASWebAuthenticationPresentationContextProviding>
@end

@implementation SFPionAuthAnchor
- (ASPresentationAnchor)presentationAnchorForWebAuthenticationSession:
    (ASWebAuthenticationSession *)session {
  (void)session;
  for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
    if (![scene isKindOfClass:UIWindowScene.class]) continue;
    for (UIWindow *w in ((UIWindowScene *)scene).windows) {
      if (w.isKeyWindow) return w;
    }
  }
  for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
    if (![scene isKindOfClass:UIWindowScene.class]) continue;
    UIWindow *first = ((UIWindowScene *)scene).windows.firstObject;
    if (first != nil) return first;
  }
  return nil;
}
@end

static ASWebAuthenticationSession *g_pion_auth_session = nil;
static SFPionAuthAnchor *g_pion_auth_anchor = nil;

void stillfail_host_apple_web_auth(
    const char *url,
    const char *scheme,
    pion_mbc_auth_done_fn done,
    void *ctx) {
  NSURL *u = url ? [NSURL URLWithString:@(url)] : nil;
  NSString *s = scheme ? @(scheme) : @"stillfail";
  dispatch_async(dispatch_get_main_queue(), ^{
    if (!u) {
      done(NULL, "not a URL", ctx);
      return;
    }
    static uint64_t g_pion_auth_gen = 0;
    uint64_t my_gen = ++g_pion_auth_gen;
    if (g_pion_auth_session) {
      [g_pion_auth_session cancel];
    }
    __block int ended = 0;
    ASWebAuthenticationSession *session = [[ASWebAuthenticationSession alloc]
              initWithURL:u
        callbackURLScheme:s
        completionHandler:^(NSURL *callback, NSError *error) {
          dispatch_async(dispatch_get_main_queue(), ^{
            if (ended) return;
            ended = 1;
            if (g_pion_auth_gen == my_gen) {
              g_pion_auth_session = nil;
            }
            if (callback) {
              done(callback.absoluteString.UTF8String, NULL, ctx);
            } else {
              const char *msg = (error.code == ASWebAuthenticationSessionErrorCodeCanceledLogin)
                                    ? "cancelled"
                                    : (error.localizedDescription.UTF8String ?: "failed");
              done(NULL, msg, ctx);
            }
          });
        }];
    if (!g_pion_auth_anchor) {
      g_pion_auth_anchor = [SFPionAuthAnchor new];
    }
    session.presentationContextProvider = g_pion_auth_anchor;
    const char *dry = getenv("MBUI_AUTH_DRY");
    if (dry && *dry && strcmp(dry, "0") != 0) {
      NSString *line = [NSString
          stringWithFormat:@"dry run: would open %@://%@%@ (callback scheme %@, can start: %@)",
                           u.scheme,
                           u.host,
                           u.path,
                           s,
                           session.canStart ? @"yes" : @"no"];
      fprintf(stdout, "[auth] %s\n", line.UTF8String);
      fflush(stdout);
      done(NULL, line.UTF8String, ctx);
      return;
    }
    g_pion_auth_session = session;
    if (![session start]) {
      if (g_pion_auth_gen == my_gen) {
        g_pion_auth_session = nil;
      }
      ended = 1;
      done(NULL, "the browser session did not start", ctx);
    }
  });
}
#endif
