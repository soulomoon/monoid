// Unit tests for macOS "Move to Applications" decision logic, version downgrade protection,
// LaunchServices / pending-updater guards, stale-temp cleanup, 5-language copy, quarantine
// stripping, and atomic bundle installation/replacement.
// Run on macOS (and in pipeline.yml `check-mac`):
//   clang -fobjc-arc -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-function -fsanitize=address,undefined \
//     -framework Foundation -framework AppKit \
//     pion/app/packages/stillfail_host/native/stillfail_move_applications_mac_test.m -o /tmp/move_apps_test
//   /tmp/move_apps_test
#define SF_MOVE_APPS_PURE
#include "stillfail_move_applications_mac.m"
#include <stdio.h>

static int bad = 0;

static void check(int cond, const char *what) {
  if (!cond) {
    printf("stillfail_move_applications_mac_test: FAIL: %s\n", what);
    bad++;
  }
}

static void check_eq(NSString *got, NSString *want, const char *what) {
  if ((got == nil && want == nil) || (got != nil && want != nil && [got isEqualToString:want])) return;
  printf("stillfail_move_applications_mac_test: FAIL: %s\n  got : %s\n  want: %s\n", what,
         got ? got.UTF8String : "(null)", want ? want.UTF8String : "(null)");
  bad++;
}

static void check_contains(NSString *haystack, NSString *needle, const char *what) {
  if (haystack && [haystack rangeOfString:needle].location != NSNotFound) return;
  printf("stillfail_move_applications_mac_test: FAIL: %s\n  missing : %s\n  in      : %s\n", what,
         needle.UTF8String, haystack ? haystack.UTF8String : "(null)");
  bad++;
}

static NSDictionary<NSString *, NSString *> *g_fake_env = nil;
static const char *fake_getenv(const char *name) {
  if (!name || !g_fake_env) return NULL;
  NSString *v = g_fake_env[@(name)];
  return v ? v.UTF8String : NULL;
}

static void test_path_checks(void) {
  NSArray<NSString *> *appDirs = @[
    @"/Applications",
    @"/Users/alice/Applications",
    @"/System/Applications",
  ];
  check(sf_move_is_in_applications_dir(@"/Applications/Monoid.app", appDirs), "in /Applications");
  check(sf_move_is_in_applications_dir(@"/Applications/Tools/Monoid.app", appDirs), "nested in /Applications");
  check(sf_move_is_in_applications_dir(@"/Users/alice/Applications/Monoid.app", appDirs), "in ~/Applications");
  check(!sf_move_is_in_applications_dir(@"/ApplicationsExtra/Monoid.app", appDirs), "sibling prefix is not /Applications");
  check(!sf_move_is_in_applications_dir(@"/Users/alice/Downloads/Monoid.app", appDirs), "Downloads not in Applications");
  check(!sf_move_is_in_applications_dir(@"/Users/alice/Desktop/Monoid.app", appDirs), "Desktop not in Applications");

  check(sf_move_is_dev_build_path(@"/Users/dev/Library/Developer/Xcode/DerivedData/App/Monoid.app"), "DerivedData skipped");
  check(sf_move_is_dev_build_path(@"/Users/dev/monoid/pion/app/out/mac/monoid.app"), "pion/app/out skipped");
  check(sf_move_is_dev_build_path(@"/Users/dev/monoid/apps/mbui/out/mac/still.fail.app"), "apps/mbui/out skipped");
  check(!sf_move_is_dev_build_path(@"/Users/alice/Downloads/monoid.app"), "Downloads not dev build");
  check(!sf_move_is_dev_build_path(@"/Volumes/Monoid/Monoid.app"), "Volumes not dev build");

  check(sf_move_is_bundle_path(@"/Users/alice/Downloads/monoid.app"), ".app is bundle");
  check(sf_move_is_bundle_path(@"/Users/alice/Downloads/Monoid.APP"), ".APP is bundle");
  check(!sf_move_is_bundle_path(@"/Users/alice/Downloads/stillfail"), "bare binary is not bundle");
  check(!sf_move_is_bundle_path(@""), "empty path is not bundle");
}

static void test_env_and_launch_skip(void) {
  g_fake_env = @{};
  check(!sf_move_should_skip_env(fake_getenv), "empty env does not skip");
  check(!sf_move_should_skip_launch(1, fake_getenv), "ppid == 1 (LaunchServices) prompts");
  check(sf_move_should_skip_launch(4242, fake_getenv), "ppid != 1 (terminal/CI/script) skips");

  g_fake_env = @{@"MBUI_FORCE_MOVE_PROMPT" : @"1"};
  check(!sf_move_should_skip_launch(4242, fake_getenv), "MBUI_FORCE_MOVE_PROMPT=1 allows terminal testing");

  g_fake_env = @{@"MBUI_NO_MOVE_PROMPT" : @"0"};
  check(!sf_move_should_skip_env(fake_getenv), "MBUI_NO_MOVE_PROMPT=0 does not skip");

  g_fake_env = @{@"MBUI_NO_MOVE_PROMPT" : @"1"};
  check(sf_move_should_skip_env(fake_getenv), "MBUI_NO_MOVE_PROMPT=1 skips");
  check(sf_move_should_skip_launch(1, fake_getenv), "MBUI_NO_MOVE_PROMPT=1 skips even with ppid == 1");

  NSArray<NSString *> *vars = @[
    @"MBUI_PROBE", @"MBUI_FILM", @"MBUI_SCRIPT", @"MBUI_RECORD", @"MBUI_LATENCY",
    @"MBUI_WINDOW", @"MBUI_TEST_FPS", @"MBUI_A11Y_SELFCHECK", @"MBUI_CORE_TRACE",
    @"MBUI_CORE_DATA", @"MBUI_AUTH_DRY", @"MBUI_HEADLESS", @"MBUI_DRIVE", @"MBUI_DRIVE_B64",
    @"MBUI_SHOT_DIR", @"MBUI_BENCH", @"MBUI_SAFE", @"STILLFAIL_UPDATER_NONCE",
    @"CI", @"GITHUB_ACTIONS",
  ];
  for (NSString *k in vars) {
    g_fake_env = @{k : @"1"};
    check(sf_move_should_skip_env(fake_getenv), k.UTF8String);
    check(sf_move_should_skip_launch(1, fake_getenv), k.UTF8String);
  }
  g_fake_env = nil;
}

static void test_version_and_mode_decision(void) {
  check(sf_move_compare_versions(@"999", @"1000") == NSOrderedAscending, "999 < 1000 numeric");
  check(sf_move_compare_versions(@"1200", @"1200") == NSOrderedSame, "1200 == 1200");
  check(sf_move_compare_versions(@"1300", @"1200") == NSOrderedDescending, "1300 > 1200");
  check(sf_move_compare_versions(@"0.1.99", @"0.1.100") == NSOrderedAscending, "0.1.99 < 0.1.100");
  check(sf_move_compare_versions(@"0.1.1200", @"0.1.1199") == NSOrderedDescending, "0.1.1200 > 0.1.1199");

  check(sf_move_decide_mode(NO, @"1200", nil, YES, YES) == SFMovePromptFresh, "missing dest -> Fresh");
  check(sf_move_decide_mode(NO, @"1200", nil, YES, NO) == SFMovePromptNone, "missing unwritable dest -> None");
  check(sf_move_decide_mode(YES, @"1300", @"1200", YES, YES) == SFMovePromptReplace, "newer current -> Replace");
  check(sf_move_decide_mode(YES, @"1200", @"1200", YES, YES) == SFMovePromptOpenExisting, "equal version -> OpenExisting (no overwrite)");
  check(sf_move_decide_mode(YES, @"1100", @"1200", YES, YES) == SFMovePromptOpenExisting, "older current -> OpenExisting (prevents downgrade)");
  check(sf_move_decide_mode(YES, @"1200", nil, YES, YES) == SFMovePromptReplace, "broken dest with no version -> Replace");
  check(sf_move_decide_mode(YES, @"1300", @"1200", YES, NO) == SFMovePromptNone, "unwritable older system copy must not downgrade newer download");
  check(sf_move_decide_mode(YES, @"1200", @"1200", YES, NO) == SFMovePromptOpenExisting, "unwritable equal system copy -> OpenExisting");
  check(sf_move_decide_mode(YES, @"1100", @"1200", YES, NO) == SFMovePromptOpenExisting, "unwritable newer system copy -> OpenExisting");
  check(sf_move_decide_mode(YES, @"1300", @"1200", NO, YES) == SFMovePromptNone, "unrelated bundle ID at dest -> None");
}

static void test_pending_updater_guard(void) {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSString *tmp = [NSTemporaryDirectory()
      stringByAppendingPathComponent:[NSString stringWithFormat:@"sf-move-upd-%@", NSUUID.UUID.UUIDString]];
  [fm createDirectoryAtPath:tmp withIntermediateDirectories:YES attributes:nil error:nil];

  check(!sf_move_has_pending_updater_work(tmp), "empty updater dir does not skip");

  NSString *statePath = [tmp stringByAppendingPathComponent:@"state.json"];
  [@"{\"phase\":\"idle\"}" writeToFile:statePath atomically:YES encoding:NSUTF8StringEncoding error:nil];
  check(!sf_move_has_pending_updater_work(tmp), "idle phase does not skip");

  [@"{\"phase\":\"committed\"}" writeToFile:statePath atomically:YES encoding:NSUTF8StringEncoding error:nil];
  check(!sf_move_has_pending_updater_work(tmp), "committed phase does not skip");

  [@"{\"phase\":\"staged\"}" writeToFile:statePath atomically:YES encoding:NSUTF8StringEncoding error:nil];
  check(!sf_move_has_pending_updater_work(tmp), "staged phase does not skip");

  [@"{\"state\":\"swapping\"}" writeToFile:statePath atomically:YES encoding:NSUTF8StringEncoding error:nil];
  check(!sf_move_has_pending_updater_work(tmp), "unknown state field without phase does not trigger");

  [@"{\"phase\":\"swapping\"}" writeToFile:statePath atomically:YES encoding:NSUTF8StringEncoding error:nil];
  check(sf_move_has_pending_updater_work(tmp), "swapping phase skips");

  [@"{\"phase\":\"rolling_back\"}" writeToFile:statePath atomically:YES encoding:NSUTF8StringEncoding error:nil];
  check(sf_move_has_pending_updater_work(tmp), "rolling_back phase skips");

  [@"{\"phase\":\"trial\"}" writeToFile:statePath atomically:YES encoding:NSUTF8StringEncoding error:nil];
  check(sf_move_has_pending_updater_work(tmp), "trial phase skips");

  [fm removeItemAtPath:statePath error:nil];
  NSString *pendingPath = [tmp stringByAppendingPathComponent:@"pending-apply.json"];
  [@"{}" writeToFile:pendingPath atomically:YES encoding:NSUTF8StringEncoding error:nil];
  check(sf_move_has_pending_updater_work(tmp), "pending-apply.json skips");

  [fm removeItemAtPath:tmp error:nil];
}

static void test_bundle_name_normalization(void) {
  check_eq(sf_move_canonical_bundle_name(@"monoid", @"/Users/a/Downloads/monoid 2.app"),
           @"monoid.app", "duplicate download normalizes to CFBundleName.app");
  check_eq(sf_move_canonical_bundle_name(@"still.fail", @"/Users/a/Downloads/still.fail 3.app"),
           @"still.fail.app", "still.fail keeps dot in name");
  check_eq(sf_move_canonical_bundle_name(@"monoid.zone", @"/Users/a/Downloads/monoid.zone 2.app"),
           @"monoid.zone.app", "monoid.zone keeps dot in name");
  check_eq(sf_move_canonical_bundle_name(@"Monoid.app", @"/Users/a/Downloads/x.app"),
           @"Monoid.app", "already ending in .app does not double suffix");
  check_eq(sf_move_canonical_bundle_name(@"bad/name", @"/Users/a/Downloads/Monoid.app"),
           @"Monoid.app", "slash in CFBundleName rejected");
  check_eq(sf_move_canonical_bundle_name(nil, @"/Users/a/Downloads/youdid.wtf.app"),
           @"youdid.wtf.app", "nil CFBundleName falls back to source filename");
}

static void test_localization(void) {
  check_eq(sf_move_lang_code(@"zh-Hans-CN"), @"zh-Hans", "zh-Hans-CN");
  check_eq(sf_move_lang_code(@"zh_CN"), @"zh-Hans", "zh_CN");
  check_eq(sf_move_lang_code(@"zh-Hant-TW"), @"zh-Hant", "zh-Hant-TW");
  check_eq(sf_move_lang_code(@"zh_HK"), @"zh-Hant", "zh_HK");
  check_eq(sf_move_lang_code(@"ja-JP"), @"ja", "ja-JP");
  check_eq(sf_move_lang_code(@"ko-KR"), @"ko", "ko-KR");
  check_eq(sf_move_lang_code(@"en-US"), @"en", "en-US");
  check_eq(sf_move_lang_code(@"fr-FR"), @"en", "fallback to en");

  NSArray<NSString *> *locales = @[ @"zh-CN", @"zh-TW", @"en-US", @"ja-JP", @"ko-KR" ];
  for (NSString *loc in locales) {
    SFMoveCopy *cFresh = sf_move_copy_for_locale(loc, @"Monoid", SFMovePromptFresh, NO);
    check_contains(cFresh.title, @"Monoid", "fresh title includes app name");
    check(cFresh.message.length > 10, "fresh non-empty message");
    check(cFresh.moveButton.length > 0 && cFresh.skipButton.length > 0 && cFresh.suppressButton.length > 0, "buttons non-empty");
    check(cFresh.errTitle.length > 0 && cFresh.errRunning.length > 0 && cFresh.errGeneric.length > 0, "errors non-empty");

    SFMoveCopy *cReplace = sf_move_copy_for_locale(loc, @"Monoid", SFMovePromptReplace, NO);
    check(![cReplace.message isEqualToString:cFresh.message], "replace message differs from fresh message");
    check_contains(cReplace.message, @"Monoid", "replace message includes app name");

    SFMoveCopy *cOpen = sf_move_copy_for_locale(loc, @"Monoid", SFMovePromptOpenExisting, NO);
    check(![cOpen.moveButton isEqualToString:cFresh.moveButton], "openExisting button differs from move button");
    check_contains(cOpen.title, @"Monoid", "openExisting title includes app name");
    check_contains(cOpen.message, @"Monoid", "openExisting message includes app name");

    SFMoveCopy *cUserFresh = sf_move_copy_for_locale(loc, @"Monoid", SFMovePromptFresh, YES);
    check_contains(cUserFresh.message, @"~/Applications", "userApps fresh message names ~/Applications");
    check_contains(cUserFresh.errRunning, @"~/Applications", "userApps errRunning names ~/Applications");

    SFMoveCopy *cUserReplace = sf_move_copy_for_locale(loc, @"Monoid", SFMovePromptReplace, YES);
    check_contains(cUserReplace.message, @"~/Applications", "userApps replace message names ~/Applications");

    SFMoveCopy *cUserOpen = sf_move_copy_for_locale(loc, @"Monoid", SFMovePromptOpenExisting, YES);
    check_contains(cUserOpen.title, @"~/Applications", "userApps openExisting title names ~/Applications");
    check_contains(cUserOpen.message, @"~/Applications", "userApps openExisting message names ~/Applications");
  }
}

static void make_fake_bundle(NSString *bundlePath, NSString *version) {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSString *contents = [bundlePath stringByAppendingPathComponent:@"Contents"];
  NSString *macos = [contents stringByAppendingPathComponent:@"MacOS"];
  NSString *fw = [contents stringByAppendingPathComponent:@"Frameworks/Demo.framework/Versions/A"];
  [fm createDirectoryAtPath:macos withIntermediateDirectories:YES attributes:nil error:nil];
  [fm createDirectoryAtPath:fw withIntermediateDirectories:YES attributes:nil error:nil];
  NSString *plist = [NSString stringWithFormat:
      @"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
       "<plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>build.monoid.desktop</string>"
       "<key>CFBundleVersion</key><string>%@</string></dict></plist>\n", version];
  [plist writeToFile:[contents stringByAppendingPathComponent:@"Info.plist"]
          atomically:YES encoding:NSUTF8StringEncoding error:nil];
  [@"#!/bin/sh\nexit 0\n" writeToFile:[macos stringByAppendingPathComponent:@"monoid"]
                           atomically:YES encoding:NSUTF8StringEncoding error:nil];
  [fm createSymbolicLinkAtPath:[contents stringByAppendingPathComponent:@"Frameworks/Demo.framework/Versions/Current"]
           withDestinationPath:@"A" error:nil];
}

static void test_destination_and_install_e2e(void) {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSString *tmp = [NSTemporaryDirectory()
      stringByAppendingPathComponent:[NSString stringWithFormat:@"sf-move-test-%@", NSUUID.UUID.UUIDString]];
  [fm createDirectoryAtPath:tmp withIntermediateDirectories:YES attributes:nil error:nil];

  // Destination picker: writable system dir wins; read-only system dir falls back to userApps.
  NSString *sysDir = [tmp stringByAppendingPathComponent:@"SysApps"];
  NSString *usrHome = [tmp stringByAppendingPathComponent:@"UserHome"];
  NSString *usrDir = [usrHome stringByAppendingPathComponent:@"Applications"];
  [fm createDirectoryAtPath:sysDir withIntermediateDirectories:YES attributes:nil error:nil];
  [fm createDirectoryAtPath:usrHome withIntermediateDirectories:YES attributes:nil error:nil];

  BOOL isUser = YES;
  NSString *picked = sf_move_pick_destination_dir(sysDir, usrDir, &isUser);
  check(!isUser && [picked isEqualToString:sf_move_canonical_path(sysDir)], "picks writable system Apps");

  chmod(sysDir.fileSystemRepresentation, 0555);
  picked = sf_move_pick_destination_dir(sysDir, usrDir, &isUser);
  check(isUser && [picked hasSuffix:@"/Applications"], "falls back to ~/Applications when system Apps read-only");
  chmod(sysDir.fileSystemRepresentation, 0755);

  // Stale temp cleanup: removes dead-PID staging/backup dirs, preserves current-PID dir.
  NSString *staleDead = [sysDir stringByAppendingPathComponent:@".monoid.app.install-999999-dead"];
  NSString *staleLive = [sysDir stringByAppendingPathComponent:
      [NSString stringWithFormat:@".monoid.app.old-%d-live", (int)getpid()]];
  [fm createDirectoryAtPath:staleDead withIntermediateDirectories:YES attributes:nil error:nil];
  [fm createDirectoryAtPath:staleLive withIntermediateDirectories:YES attributes:nil error:nil];
  sf_move_cleanup_stale_temps(sysDir, @"monoid.app");
  check(![fm fileExistsAtPath:staleDead], "stale temp from dead PID cleaned");
  check([fm fileExistsAtPath:staleLive], "temp owned by live PID preserved");
  [fm removeItemAtPath:staleLive error:nil];

  // Fresh install from Downloads/monoid 2.app with quarantine xattr and symlink.
  NSString *downloads = [tmp stringByAppendingPathComponent:@"Downloads"];
  NSString *srcApp = [downloads stringByAppendingPathComponent:@"monoid 2.app"];
  make_fake_bundle(srcApp, @"100");
  check_eq(sf_move_read_bundle_string_key(srcApp, @"CFBundleVersion"), @"100", "reads CFBundleVersion");
  check_eq(sf_move_read_bundle_string_key(srcApp, @"CFBundleIdentifier"), @"build.monoid.desktop", "reads CFBundleIdentifier");
  const char *qval = "0081;65550000;Safari;";
  setxattr(srcApp.fileSystemRepresentation, "com.apple.quarantine", qval, strlen(qval), 0, XATTR_NOFOLLOW);
  NSString *srcExe = [srcApp stringByAppendingPathComponent:@"Contents/MacOS/monoid"];
  setxattr(srcExe.fileSystemRepresentation, "com.apple.quarantine", qval, strlen(qval), 0, XATTR_NOFOLLOW);

  NSString *destPath = nil;
  NSString *err = nil;
  BOOL ok = sf_move_install_bundle(srcApp, sysDir, @"monoid.app", NO, NO, &destPath, &err);
  check(ok, "fresh install succeeds");
  check_eq(destPath, [sf_move_canonical_path(sysDir) stringByAppendingPathComponent:@"monoid.app"], "installed path");
  check([fm fileExistsAtPath:[destPath stringByAppendingPathComponent:@"Contents/Info.plist"]], "Info.plist copied");
  NSString *dstLink = [destPath stringByAppendingPathComponent:@"Contents/Frameworks/Demo.framework/Versions/Current"];
  check_eq([fm destinationOfSymbolicLinkAtPath:dstLink error:nil], @"A", "symlink preserved by ditto");

  // Verify com.apple.quarantine stripped from root and nested executable.
  ssize_t qRoot = getxattr(destPath.fileSystemRepresentation, "com.apple.quarantine", NULL, 0, 0, XATTR_NOFOLLOW);
  NSString *dstExe = [destPath stringByAppendingPathComponent:@"Contents/MacOS/monoid"];
  ssize_t qExe = getxattr(dstExe.fileSystemRepresentation, "com.apple.quarantine", NULL, 0, 0, XATTR_NOFOLLOW);
  check(qRoot < 0 && errno == ENOATTR, "quarantine stripped from bundle root");
  check(qExe < 0 && errno == ENOATTR, "quarantine stripped from nested executable");

  // Replace existing v100 with v200 atomically.
  NSString *srcApp2 = [downloads stringByAppendingPathComponent:@"monoid-new.app"];
  make_fake_bundle(srcApp2, @"200");
  ok = sf_move_install_bundle(srcApp2, sysDir, @"monoid.app", YES, YES, &destPath, &err);
  check(ok, "replace install succeeds");
  check_eq(sf_move_read_bundle_string_key(destPath, @"CFBundleVersion"), @"200", "replaced bundle has version 200");
  check([fm fileExistsAtPath:srcApp2], "sourceReadOnly=YES keeps source untouched");

  // Verify no leftover hidden staging/backup dirs in destDir.
  NSArray<NSString *> *entries = [fm contentsOfDirectoryAtPath:sysDir error:nil];
  check(entries.count == 1 && [entries.firstObject isEqualToString:@"monoid.app"], "no leftover staging or backup dirs");

  // Invalid source leaves existing destination intact.
  NSString *badSrc = [downloads stringByAppendingPathComponent:@"broken.app"];
  [fm createDirectoryAtPath:badSrc withIntermediateDirectories:YES attributes:nil error:nil];
  ok = sf_move_install_bundle(badSrc, sysDir, @"monoid.app", NO, NO, &destPath, &err);
  check(!ok && err.length > 0, "invalid source rejected");
  NSString *canonInstalled = [sf_move_canonical_path(sysDir) stringByAppendingPathComponent:@"monoid.app"];
  check_eq(sf_move_read_bundle_string_key(canonInstalled, @"CFBundleVersion"), @"200", "existing destination untouched after failed install");

  // Replacing a broken symlink at destination succeeds cleanly.
  NSString *brokenDest = [sf_move_canonical_path(sysDir) stringByAppendingPathComponent:@"broken-dest.app"];
  check(symlink("/nonexistent/target/broken-dest.app", brokenDest.fileSystemRepresentation) == 0, "create broken symlink");
  check(sf_move_entry_exists(brokenDest) && ![fm fileExistsAtPath:brokenDest], "lstat detects broken symlink");
  ok = sf_move_install_bundle(srcApp2, sysDir, @"broken-dest.app", YES, NO, &destPath, &err);
  check(ok, "broken symlink replaced cleanly");
  check_eq(destPath, brokenDest, "broken symlink destPath matches");
  check([fm fileExistsAtPath:[brokenDest stringByAppendingPathComponent:@"Contents/Info.plist"]], "replaced broken symlink has Info.plist");

  [fm removeItemAtPath:tmp error:nil];
}

int main(void) {
  @autoreleasepool {
    test_path_checks();
    test_env_and_launch_skip();
    test_version_and_mode_decision();
    test_pending_updater_guard();
    test_bundle_name_normalization();
    test_localization();
    test_destination_and_install_e2e();
    if (!bad) printf("stillfail_move_applications_mac_test: ok\n");
    return bad ? 1 : 0;
  }
}
