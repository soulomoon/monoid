// Unit tests for Apple (macOS/iOS) Cloud Trace details (MemoryRunaway's, a kept crash's and watchdog hang's), their
// persistence state machines and `crash_pending`'s once-only scan of kept reports.
// Run on macOS (and in pipeline.yml `check-mac`):
//   clang -fobjc-arc -Wall -Wextra -Werror -Wno-unused-parameter -Wno-unused-function -fsanitize=address,undefined \
//     -framework Foundation pion/app/packages/stillfail_host/native/stillfail_reports_apple_test.m -o /tmp/apple_reports_test
//   /tmp/apple_reports_test
#define SF_REPORTS_PURE
#include "stillfail_reports_apple.m"
#include <stdio.h>

static int bad = 0;

static void check(int cond, const char *what) {
  if (!cond) {
    printf("stillfail_reports_apple_test: FAIL: %s\n", what);
    bad++;
  }
}

static void check_eq(NSString *got, NSString *want, const char *what) {
  if ((got == nil && want == nil) || (got != nil && want != nil && [got isEqualToString:want])) return;
  printf("stillfail_reports_apple_test: FAIL: %s\n  got : %s\n  want: %s\n", what,
         got ? got.UTF8String : "(null)", want ? want.UTF8String : "(null)");
  bad++;
}

static void check_contains(NSString *haystack, NSString *needle, const char *what) {
  if (haystack && [haystack rangeOfString:needle].location != NSNotFound) return;
  printf("stillfail_reports_apple_test: FAIL: %s\n  missing : %s\n  in      : %s\n", what,
         needle.UTF8String, haystack ? haystack.UTF8String : "(null)");
  bad++;
}

static void test_trace_summary_trigger_and_full(void) {
  const uint64_t MiB = 1024ULL * 1024ULL;
  NSDictionary *nativeBefore = @{
    @"phys_footprint" : @(1600ULL * MiB),
    @"internal" : @(900ULL * MiB),
    @"compressed" : @(200ULL * MiB),
    @"external" : @(100ULL * MiB),
    @"metal_allocated" : @(320ULL * MiB),
    @"malloc_in_use" : @(450ULL * MiB),
    @"vm_tags_bytes" : @{
      @"anon_0" : @(500ULL * MiB),
      @"iokit" : @(300ULL * MiB),
      @"malloc_large" : @(200ULL * MiB),
    },
  };
  NSString *trig = sf_memory_runaway_trace_summary(
      @"a1b2c3d4", 1600ULL * MiB, 1600ULL * MiB, 0, nil, nil, nil, nil, nativeBefore);
  check_contains(trig, @"id=a1b2c3d4", "trigger includes runId");
  check_contains(trig, @"fp=1600MB (trigger)", "trigger marks immediate snapshot");
  check_contains(trig, @"metal=320MB", "trigger includes metal");
  check_contains(trig, @"malloc=450MB", "trigger includes malloc");
  check_contains(trig, @"tags=anon_0:500MB,iokit:300MB,malloc_large:200MB", "trigger includes top VM tags");
  check([trig rangeOfString:@"shell="].location == NSNotFound, "trigger omits shell section");
  check([trig rangeOfString:@"js="].location == NSNotFound, "trigger omits js section");

  // Full 15s delta with 20 VM tags, 10 shell ops, and negative malloc delta + positive metal delta.
  NSMutableDictionary *tagsAfter = [NSMutableDictionary dictionary];
  for (int i = 0; i < 20; i++) {
    tagsAfter[[NSString stringWithFormat:@"tag_%02d", i]] = @((uint64_t)(10 + i) * MiB);
  }
  tagsAfter[@"anon_0"] = @(650ULL * MiB);
  tagsAfter[@"iokit"] = @(420ULL * MiB);
  tagsAfter[@"iosurface"] = @(260ULL * MiB);
  tagsAfter[@"malloc_large"] = @(190ULL * MiB);
  tagsAfter[@"coregraphics"] = @(110ULL * MiB);
  tagsAfter[@"layerkit"] = @(95ULL * MiB);
  tagsAfter[@"sqlite"] = @(80ULL * MiB);  // 7th largest -> truncated by top-6 cap

  NSDictionary *nativeAfter = @{
    @"phys_footprint" : @(1900ULL * MiB),
    @"internal" : @(1050ULL * MiB),
    @"compressed" : @(210ULL * MiB),
    @"external" : @(120ULL * MiB),
    @"metal_allocated" : @(470ULL * MiB),
    @"malloc_in_use" : @(430ULL * MiB),
    @"vm_tags_bytes" : tagsAfter,
  };
  NSMutableDictionary *callsBefore = [NSMutableDictionary dictionary];
  NSMutableDictionary *callsAfter = [NSMutableDictionary dictionary];
  for (int i = 0; i < 10; i++) {
    NSString *op = [NSString stringWithFormat:@"op_%02d", i];
    callsBefore[op] = @[ @(10) ];
    callsAfter[op] = @[ @(10 + (i + 1) * 5) ];
  }
  NSDictionary *jsHot = @{
    @"busy_percent" : @(62),
    @"functions" : @{
      @"renderFrame@120:4" : @(41),
      @"syncTopic@88:2" : @(19),
      @"idle@1:1" : @(2),
    },
  };
  NSString *full = sf_memory_runaway_trace_summary(
      @"a1b2c3d4", 1600ULL * MiB, 1900ULL * MiB, 15000,
      @{@"calls" : callsBefore}, @{@"calls" : callsAfter}, jsHot, nativeBefore, nativeAfter);
  check_contains(full, @"id=a1b2c3d4", "full includes runId");
  check_contains(full, @"fp=1600->1900MB (+1200MB/m, 15s)", "full computes signed growth rate");
  check_contains(full, @"metal=470MB(+150)", "full includes positive metal delta");
  check_contains(full, @"malloc=430MB(-20)", "full includes negative malloc delta");
  check_contains(full, @"anon_0:650MB(+150)", "full includes VM tag delta");
  check_contains(full, @"iokit:420MB(+120)", "full includes iokit delta");
  check([full rangeOfString:@"sqlite:"].location == NSNotFound, "full caps VM tags at top 6");
  check_contains(full, @"shell=op_09:50,op_08:45,op_07:40,op_06:35,op_05:30", "full caps shell ops at top 5");
  check([full rangeOfString:@"op_04:"].location == NSNotFound, "6th shell op omitted");
  check_contains(full, @"js=62% renderFrame@120:4(41%),syncTopic@88:2(19%)", "full caps js functions at top 2");
  check([full rangeOfString:@"idle@1:1"].location == NSNotFound, "3rd js function omitted");

  // Footprint drop produces negative rate.
  NSString *drop = sf_memory_runaway_trace_summary(
      nil, 1800ULL * MiB, 1650ULL * MiB, 15000, nil, nil, nil, nil, nil);
  check_eq(drop, @"fp=1800->1650MB (-600MB/m, 15s)", "negative growth rate formatted cleanly");
}

static void test_trace_summary_caps_and_utf8(void) {
  const uint64_t MiB = 1024ULL * 1024ULL;
  // Individual JS function name capped at 64 chars while preserving trailing @line:col.
  NSMutableString *longName = [NSMutableString string];
  for (int i = 0; i < 120; i++) [longName appendString:@"x"];
  NSString *longKey = [longName stringByAppendingString:@"@912:18"];
  NSString *capped = sf_cap_js_fn(longKey, 64);
  check(capped.length <= 64, "single JS function key capped at 64 chars");
  check([capped hasSuffix:@"@912:18"], "single JS function cap preserves @line:col");
  check([capped rangeOfString:@"..."].location != NSNotFound, "single JS function cap adds ellipsis");

  // Overall 900-char cap with CJK + emoji characters stays valid UTF-8 and ends with "...".
  NSMutableDictionary *hugeCallsAfter = [NSMutableDictionary dictionary];
  for (int i = 0; i < 5; i++) {
    NSMutableString *op = [NSMutableString stringWithFormat:@"op%d_", i];
    for (int j = 0; j < 80; j++) [op appendString:@"测😀"];
    hugeCallsAfter[op] = @[ @(100 + i) ];
  }
  NSString *over = sf_memory_runaway_trace_summary(
      @"deadbeef", 1600ULL * MiB, 1700ULL * MiB, 15000,
      @{@"calls" : @{}}, @{@"calls" : hugeCallsAfter}, nil, nil, nil);
  check(over.length <= 900, "total summary capped at 900 UTF-16 units");
  check([over hasSuffix:@"..."], "truncated summary ends with ellipsis");
  NSData *utf8 = [over dataUsingEncoding:NSUTF8StringEncoding];
  check(utf8 != nil && utf8.length > 0, "truncated summary encodes to valid UTF-8");
  NSString *roundtrip = [[NSString alloc] initWithData:utf8 encoding:NSUTF8StringEncoding];
  check_eq(roundtrip, over, "truncated CJK/emoji summary survives UTF-8 roundtrip without split surrogate");
}

static void test_state_machine_crash_before_snapshot(void) {
  // Process killed right after `begin` (before `sf_native_mem_snapshot()` finishes): marker is on disk with no detail,
  // so next launch still reports `memory_runaway` and falls back to `detected_on_launch` in reports.pion.
  NSMutableDictionary *disk = [NSMutableDictionary dictionary];
  SFMemRunawayTracker *run1 = [SFMemRunawayTracker new];
  sf_mem_runaway_consume_launch(run1, disk);
  sf_mem_runaway_begin(run1, disk);
  check([disk[@"memory_runaway_pending"] boolValue], "begin persists pending before snapshot");
  check(disk[@"memory_runaway_detail"] == nil, "begin leaves no stale detail");

  SFMemRunawayTracker *run2 = [SFMemRunawayTracker new];
  check(sf_mem_runaway_consume_launch(run2, disk), "next launch detects pending marker");
  check(disk[@"memory_runaway_pending"] == nil, "consume_launch clears persisted pending");
  check(sf_mem_runaway_take_launch_detail(run2) == nil, "missing detail yields nil for detected_on_launch fallback");
  check(!sf_mem_runaway_consume_launch(run2, disk), "second consume_launch returns NO");
}

static void test_state_machine_trigger_crash_and_single_shot(void) {
  NSMutableDictionary *disk = [NSMutableDictionary dictionary];
  SFMemRunawayTracker *run1 = [SFMemRunawayTracker new];
  sf_mem_runaway_consume_launch(run1, disk);
  sf_mem_runaway_begin(run1, disk);
  sf_mem_runaway_save_trigger(run1, disk, @"id=1111; fp=1600MB (trigger)");

  // Killed during 15s window -> next launch consumes trigger detail exactly once.
  SFMemRunawayTracker *run2 = [SFMemRunawayTracker new];
  check(sf_mem_runaway_consume_launch(run2, disk), "next launch sees trigger crash");
  check_eq(sf_mem_runaway_take_launch_detail(run2), @"id=1111; fp=1600MB (trigger)", "launch pops trigger detail");
  check(sf_mem_runaway_take_launch_detail(run2) == nil, "launch detail is single-shot");
  check(disk[@"memory_runaway_pending"] == nil && disk[@"memory_runaway_detail"] == nil, "disk cleared after consume");
}

static void test_state_machine_live_and_deferred_clear(void) {
  NSMutableDictionary *disk = [NSMutableDictionary dictionary];
  SFMemRunawayTracker *run1 = [SFMemRunawayTracker new];
  sf_mem_runaway_consume_launch(run1, disk);
  sf_mem_runaway_begin(run1, disk);
  sf_mem_runaway_save_trigger(run1, disk, @"id=2222; fp=1600MB (trigger)");
  sf_mem_runaway_save_full(run1, disk, @"id=2222; fp=1600->1850MB (+1000MB/m, 15s)");

  uint64_t gen = 0;
  NSString *live = sf_mem_runaway_take_live_detail(run1, &gen);
  check_eq(live, @"id=2222; fp=1600->1850MB (+1000MB/m, 15s)", "live pop returns full 15s summary");
  check(gen == 1, "live pop returns generation");
  check(sf_mem_runaway_take_live_detail(run1, NULL) == nil, "live detail is single-shot");
  // Persisted marker stays on disk during the deferred export window (at-least-once if OOM killed during export).
  check([disk[@"memory_runaway_pending"] boolValue], "pending stays on disk until deferred clear runs");
  check_eq(disk[@"memory_runaway_detail"], @"id=2222; fp=1600->1850MB (+1000MB/m, 15s)",
           "full detail stays on disk during export window");

  // Stale generation must not clear disk.
  sf_mem_runaway_finish_live_clear(run1, disk, gen + 1);
  check([disk[@"memory_runaway_pending"] boolValue], "mismatched gen does not clear disk");

  // Matching generation clears disk -> next launch will NOT double-report.
  sf_mem_runaway_finish_live_clear(run1, disk, gen);
  check(disk[@"memory_runaway_pending"] == nil && disk[@"memory_runaway_detail"] == nil,
        "deferred clear removes persisted marker");
  SFMemRunawayTracker *run2 = [SFMemRunawayTracker new];
  check(!sf_mem_runaway_consume_launch(run2, disk), "next launch after deferred clear does not double-report");
}

static void test_state_machine_late_signin_isolation(void) {
  // Case 1: Late sign-in with NO previous-run crash. Current process triggers runaway before `crash_pending` runs.
  NSMutableDictionary *disk = [NSMutableDictionary dictionary];
  SFMemRunawayTracker *run1 = [SFMemRunawayTracker new];
  sf_mem_runaway_begin(run1, disk);
  sf_mem_runaway_save_trigger(run1, disk, @"id=3333; fp=1600MB (trigger)");
  check(!sf_mem_runaway_consume_launch(run1, disk), "late sign-in does not misreport current run as launch crash");
  check(sf_mem_runaway_take_launch_detail(run1) == nil, "late sign-in leaves launch detail nil");
  check([disk[@"memory_runaway_pending"] boolValue], "late sign-in preserves current run disk marker");

  sf_mem_runaway_save_full(run1, disk, @"id=3333; fp=1600->1750MB (+600MB/m, 15s)");
  uint64_t gen = 0;
  check_eq(sf_mem_runaway_take_live_detail(run1, &gen), @"id=3333; fp=1600->1750MB (+600MB/m, 15s)",
           "current run still delivers live full summary once");
  sf_mem_runaway_finish_live_clear(run1, disk, gen);
  check(disk[@"memory_runaway_pending"] == nil, "current run cleans up after deferred clear");

  // Case 2: Late sign-in WITH un-reported previous-run crash. Current run must not lose previous-run detail.
  NSMutableDictionary *disk2 = [NSMutableDictionary dictionaryWithDictionary:@{
    @"memory_runaway_pending" : @YES,
    @"memory_runaway_detail" : @"id=prev; fp=1700MB (trigger)",
  }];
  SFMemRunawayTracker *run2 = [SFMemRunawayTracker new];
  sf_mem_runaway_begin(run2, disk2);
  sf_mem_runaway_save_trigger(run2, disk2, @"id=curr; fp=1650MB (trigger)");
  check(sf_mem_runaway_consume_launch(run2, disk2), "late sign-in still reports preserved previous-run crash");
  check_eq(sf_mem_runaway_take_launch_detail(run2), @"id=prev; fp=1700MB (trigger)",
           "late sign-in delivers previous-run detail, not current-run trigger");
  check_eq(disk2[@"memory_runaway_detail"], @"id=curr; fp=1650MB (trigger)",
           "late sign-in leaves current-run persisted detail intact");
}

// What a `host_tell` of JSON goes up as: Android's Reports.java's names, an app carrying both cores' fallback too.

// A MetricKit crash diagnostic as `sf_keep` keeps it: its metadata and the crashed thread's chain of `frames`
// ({binaryName, offsetIntoBinaryTextSegment}), innermost first, on the thread MetricKit attributes it to.
static NSDictionary *crash_kept(NSDictionary *meta, NSArray<NSArray *> *frames, double at) {
  NSDictionary *chain = nil;
  for (NSArray *f in frames.reverseObjectEnumerator) {
    NSMutableDictionary *d = [@{@"binaryName" : f[0], @"offsetIntoBinaryTextSegment" : f[1], @"address" : @(0x100000000ULL),
                                @"binaryUUID" : @"7E1A0D33-0000-0000-0000-000000000000"} mutableCopy];
    if (chain) d[@"subFrames"] = @[ chain ];
    chain = d;
  }
  NSMutableDictionary *diag = [NSMutableDictionary dictionary];
  if (meta) diag[@"diagnosticMetaData"] = meta;
  diag[@"callStackTree"] = @{
    @"callStacks" : @[
      @{@"threadAttributed" : @NO, @"callStackRootFrames" : @[ @{@"binaryName" : @"other", @"offsetIntoBinaryTextSegment" : @1} ]},
      @{@"threadAttributed" : @YES, @"callStackRootFrames" : chain ? @[ chain ] : @[]},
    ]
  };
  return @{@"kind" : @"crash", @"at" : @(at), @"diagnostic" : diag};
}

static void test_crash_detail(void) {
  NSDictionary *meta = @{
    @"exceptionType" : @1,
    @"exceptionCode" : @1,
    @"signal" : @11,
    @"terminationReason" : @"Namespace SIGNAL, Code 0xb",
    @"virtualMemoryRegionInfo" : @"0 is not in any region /Users/lin/secret",
    @"appVersion" : @"0.1.163",
    @"appBuildVersion" : @"163",
  };
  NSDictionary *k = crash_kept(meta, @[ @[ @"stillfail", @0x12ab0 ], @[ @"libsystem_c.dylib", @0x45f0 ] ], 1000);
  check_eq(sf_crash_trace_detail(k),
           @"exc=EXC_BAD_ACCESS(0x1) sig=SIGSEGV term=SIGNAL:0xb app=0.1.163(163) at=stillfail+0x12ab0 frames=stillfail+0x12ab0,libsystem_c.dylib+0x45f0",
           "crash detail: exception, code, signal, termination, app, where and frames");

  // The app that crashed: version and build, either alone, neither; odd bytes and long ones made safe and short.
  check_eq(sf_crash_trace_detail(crash_kept(@{@"signal" : @6, @"appVersion" : @"0.1.162"}, @[], 0)), @"sig=SIGABRT app=0.1.162",
           "crash detail: version alone");
  check_eq(sf_crash_trace_detail(crash_kept(@{@"signal" : @6, @"appBuildVersion" : @162}, @[], 0)), @"sig=SIGABRT app=(162)",
           "crash detail: build alone (a number)");
  check_eq(sf_crash_trace_detail(crash_kept(@{@"signal" : @6, @"appVersion" : @"", @"appBuildVersion" : @[]}, @[], 0)), @"sig=SIGABRT",
           "crash detail: neither version nor build");
  check_eq(sf_crash_trace_detail(crash_kept(@{@"appVersion" : @"1.0", @"appBuildVersion" : @"7"}, @[], 0)), @"app=1.0(7)",
           "crash detail: the app alone");
  NSMutableString *longVersion = [NSMutableString stringWithString:@"1.0 beta/lin (x)"];
  for (int i = 0; i < 40; i++) [longVersion appendString:@"版"];
  check_eq(sf_crash_trace_detail(crash_kept(@{@"signal" : @6, @"appVersion" : longVersion, @"appBuildVersion" : @"37 (TestFlight) more and more"}, @[], 0)),
           @"sig=SIGABRT app=1.0_beta_lin__x_________(37__TestFlight__)", "crash detail: app word made safe, version 24 and build 16 at most");
  // The app's word is in the head: frames never push it out of the 480 bytes.
  NSMutableArray *wideFrames = [NSMutableArray array];
  for (int i = 0; i < 6; i++) [wideFrames addObject:@[ [@"" stringByPaddingToLength:60 withString:@"m" startingAtIndex:0], @(0xffffffffffffULL) ]];
  NSString *full = sf_crash_trace_detail(crash_kept(@{@"exceptionType" : @1, @"exceptionCode" : @1, @"signal" : @11,
                                                       @"terminationReason" : @"Namespace SPRINGBOARD, Code 0x8badf00d",
                                                       @"objectiveCexceptionReason" : @{@"exceptionName" : [@"" stringByPaddingToLength:60 withString:@"E" startingAtIndex:0]},
                                                       @"appVersion" : longVersion, @"appBuildVersion" : @"1234567890123456789"}, wideFrames, 0));
  check(full.length <= 480, "crash detail: at most 480 bytes with the app's word");
  check_contains(full, @" app=1.0_beta_lin__x_________(1234567890123456) at=", "crash detail: the app's word kept before the frames");

  // An uncaught Objective-C exception: its name, never its message.
  NSDictionary *objc = crash_kept(@{
    @"exceptionType" : @10,
    @"exceptionCode" : @0,
    @"signal" : @6,
    @"objectiveCexceptionReason" : @{@"exceptionName" : @"NSInvalidArgumentException", @"composedMessage" : @"lin@example.com is bad"},
    @"terminationReason" : @"Namespace SPRINGBOARD, Code 0x8BADF00D, process-visibility: foreground lin's iPhone",
  }, @[ @[ @"CoreFoundation", @0x10 ] ], 1000);
  check_eq(sf_crash_trace_detail(objc),
           @"exc=EXC_CRASH(0x0) sig=SIGABRT objc=NSInvalidArgumentException term=SPRINGBOARD:0x8badf00d at=CoreFoundation+0x10 frames=CoreFoundation+0x10",
           "crash detail: Objective-C exception name, termination namespace and code alone");

  // No frames: the head alone.
  check_eq(sf_crash_trace_detail(crash_kept(@{@"signal" : @6}, @[], 0)), @"sig=SIGABRT", "crash detail without frames");
  // Frames alone (no metadata): where, and the frames.
  check_eq(sf_crash_trace_detail(crash_kept(nil, @[ @[ @"stillfail", @0x20 ] ], 0)), @"at=stillfail+0x20 frames=stillfail+0x20",
           "crash detail without metadata");
  // Nothing said: none (the app says detected_on_launch).
  check_eq(sf_crash_trace_detail(crash_kept(@{}, @[], 0)), nil, "crash detail: none when MetricKit said nothing");
  check_eq(sf_crash_trace_detail(@{@"kind" : @"crash"}), nil, "crash detail: none without a diagnostic");
  check_eq(sf_crash_trace_detail(@{@"kind" : @"crash", @"diagnostic" : @"not a dictionary"}), nil, "crash detail: odd diagnostic");
  // An unknown termination reason is left out whole (its text may say anything).
  check_eq(sf_crash_trace_detail(crash_kept(@{@"signal" : @9, @"terminationReason" : @"killed by /Users/lin/bin/x"}, @[], 0)),
           @"sig=SIGKILL", "crash detail: free-text termination left out");

  // Many frames: at most 6.
  NSMutableArray *many = [NSMutableArray array];
  for (int i = 0; i < 40; i++) [many addObject:@[ [NSString stringWithFormat:@"m%d", i], @(i) ]];
  NSString *capped = sf_crash_trace_detail(crash_kept(@{@"signal" : @11}, many, 0));
  check_eq(capped, @"sig=SIGSEGV at=m0+0x0 frames=m0+0x0,m1+0x1,m2+0x2,m3+0x3,m4+0x4,m5+0x5", "crash detail: 6 frames at most");

  // Long module names, paths and odd bytes: base names of [A-Za-z0-9._+-], 48 bytes, 480 in all, whole frames only.
  NSMutableArray *longer = [NSMutableArray array];
  for (int i = 0; i < 6; i++) {
    NSMutableString *name = [NSMutableString stringWithString:@"/Users/lin/Library/"];
    for (int j = 0; j < 30; j++) [name appendString:@"模块😀"];
    [name appendFormat:@"%d", i];
    [longer addObject:@[ name, @(0xffffffffffffULL) ]];
  }
  NSString *wide = sf_crash_trace_detail(crash_kept(@{@"exceptionType" : @1, @"exceptionCode" : @(-1), @"signal" : @10}, longer, 0));
  NSData *bytes = [wide dataUsingEncoding:NSUTF8StringEncoding];
  check(bytes.length == wide.length && bytes.length <= 480, "crash detail: ASCII, at most 480 bytes");
  check([wide rangeOfString:@"/"].location == NSNotFound && [wide rangeOfString:@"lin"].location == NSNotFound,
        "crash detail: no path or user name");
  check([wide hasSuffix:@"+0xffffffffffff"], "crash detail: ends on a whole frame");
  check_contains(wide, @"exc=EXC_BAD_ACCESS(0xffffffffffffffff) sig=SIGBUS at=", "crash detail: odd code");
  for (NSString *w in [wide componentsSeparatedByString:@" "]) {
    NSRange eq = [w rangeOfString:@"="];
    check(eq.location != NSNotFound && eq.location > 0, "crash detail: every word key=value");
  }
  check_eq(sf_detail_module(@"???"), @"unknown", "module: unknown");
  check_eq(sf_detail_module(@""), @"unknown", "module: empty");
  check_eq(sf_detail_module(@"/private/var/containers/Bundle/Application/X/still.fail.app/still fail"), @"still_fail",
           "module: base name, odd bytes as _");
  check_eq(sf_detail_module(@42), @"42", "module: a number");
  check_eq(sf_detail_module(@[]), @"unknown", "module: not a string");

  // Odd types where numbers or strings are expected: no crash, those fields left out.
  NSDictionary *odd = @{
    @"kind" : @"crash",
    @"diagnostic" : @{
      @"diagnosticMetaData" : @{@"exceptionType" : @"EXC_BAD_ACCESS", @"signal" : @[], @"terminationReason" : @{}, @"objectiveCexceptionReason" : @"x"},
      @"callStackTree" : @{@"callStacks" : @[ @"x", @{@"threadAttributed" : @YES, @"callStackRootFrames" : @[ @{@"binaryName" : @[], @"offsetIntoBinaryTextSegment" : @"12"} ]} ]},
    },
  };
  check_eq(sf_crash_trace_detail(odd), @"at=unknown+0x0 frames=unknown+0x0", "crash detail: odd types");
  // An unknown exception type and signal: their numbers.
  check_eq(sf_crash_trace_detail(crash_kept(@{@"exceptionType" : @99, @"signal" : @30}, @[], 0)), @"exc=EXCEPTION_99 sig=SIGNAL_30",
           "crash detail: unknown exception and signal");
}

static void test_watchdog_detail(void) {
  NSDictionary *k = @{
    @"kind" : @"watchdog_hang",
    @"hang_ms" : @5200,
    @"frames" : @[
      @{@"binary" : @"stillfail", @"offset" : @0x12ab0, @"symbol" : @"secret_fn", @"symbol_offset" : @4, @"address" : @1},
      @{@"binary" : @"CoreFoundation", @"offset" : @0x1f00},
    ],
  };
  check_eq(sf_watchdog_trace_detail(k), @"hang_ms=5200 frames=stillfail+0x12ab0,CoreFoundation+0x1f00",
           "watchdog detail: length and frames, never symbols");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @2100.7}), @"hang_ms=2100", "watchdog detail: no frames");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @2500, @"app_version" : @"0.1.163", @"app_build" : @"163",
                                      @"frames" : @[ @{@"binary" : @"stillfail", @"offset" : @16} ]}),
           @"hang_ms=2500 app=0.1.163(163) frames=stillfail+0x10", "watchdog detail: the app that hung");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @2500, @"app_build" : @"163"}), @"hang_ms=2500 app=(163)",
           "watchdog detail: build alone");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @2500, @"app_version" : @"0.1.163"}), @"hang_ms=2500 app=0.1.163",
           "watchdog detail: version alone");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang"}), nil, "watchdog detail: none without a length");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @"5200"}), nil, "watchdog detail: length not a number");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @1e300}), nil, "watchdog detail: length out of range");
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @(-5)}), nil, "watchdog detail: negative length");
  NSMutableArray *many = [NSMutableArray array];
  for (int i = 0; i < 70; i++) [many addObject:@{@"binary" : @"m", @"offset" : @(i)}];
  check_eq(sf_watchdog_trace_detail(@{@"kind" : @"watchdog_hang", @"hang_ms" : @3000, @"frames" : many}),
           @"hang_ms=3000 frames=m+0x0,m+0x1,m+0x2,m+0x3,m+0x4,m+0x5", "watchdog detail: 6 frames at most");
}

static NSDictionary *wd_kept(double ms, double at) {
  return @{@"kind" : @"watchdog_hang", @"at" : @(at), @"hang_ms" : @(ms), @"frames" : @[ @{@"binary" : @"stillfail", @"offset" : @(ms)} ]};
}

// `crash_pending` across starts, with reports.json's state kept between them as `sf_scan_crash_pending_mask` keeps it
// Include files left by interrupted cleanup.
static void test_pending_scan_once(void) {
  NSMutableDictionary *disk = [NSMutableDictionary dictionary];
  NSMutableArray *files = [NSMutableArray arrayWithArray:@[
    @{@"id" : @"c1", @"kept" : crash_kept(@{@"signal" : @11}, @[ @[ @"old", @1 ] ], 1000)},
    @{@"id" : @"h1", @"kept" : @{@"kind" : @"hang", @"at" : @1500, @"hang_ms" : @3000, @"diagnostic" : @{}}},
    @{@"id" : @"c2", @"kept" : crash_kept(@{@"signal" : @6}, @[ @[ @"new", @2 ] ], 2000)},
    @{@"id" : @"w1", @"kept" : wd_kept(4000, 1200)},
    @{@"id" : @"x", @"kept" : @{@"kind" : @"what"}},
    @{@"id" : @"bad", @"kept" : @"not json object"},
    @"not a report",
  ]];
  // Start 1: every kind told, the latest crash's detail (c2, kept after c1, though listed first).
  [files exchangeObjectAtIndex:0 withObjectAtIndex:2];
  SFPendingScan *s1 = sf_pending_scan(files, disk[@"mirrored"]);
  check(s1->mask == (1 | 2 | 8), "start 1: crash, watchdog and MetricKit hang told");
  check_eq(s1->crashDetail, @"sig=SIGABRT at=new+0x2 frames=new+0x2", "start 1: the latest crash's detail");
  check_eq(s1->hangDetail, @"hang_ms=4000 frames=stillfail+0xfa0", "start 1: the watchdog hang's detail");
  check(s1->fresh.count == 4, "start 1: four told (unknown kinds and odd entries left)");
  sf_mirrored_add(disk, s1->fresh);

  // Start 2 finds the same files after an interrupted cleanup.
  SFPendingScan *s2 = sf_pending_scan(files, disk[@"mirrored"]);
  check(s2->mask == 0, "start 2: kept reports not told again");
  check(s2->crashDetail == nil && s2->hangDetail == nil, "start 2: no detail again");
  check(s2->fresh.count == 0, "start 2: nothing new");
  sf_mirrored_add(disk, s2->fresh);

  // Start 3: a new crash kept beside the old: it alone is told, with its own detail.
  [files addObject:@{@"id" : @"c3", @"kept" : crash_kept(@{@"exceptionType" : @1, @"exceptionCode" : @2}, @[], 3000)}];
  SFPendingScan *s3 = sf_pending_scan(files, disk[@"mirrored"]);
  check(s3->mask == 1, "start 3: only the new crash told");
  check_eq(s3->crashDetail, @"exc=EXC_BAD_ACCESS(0x2)", "start 3: the new crash's detail");
  check(s3->hangDetail == nil, "start 3: no hang detail");
  check(s3->fresh.count == 1 && [s3->fresh[0] isEqual:@"c3"], "start 3: c3 told");

  // A start that ended before remembering (no `sf_mirrored_add`) tells it again at the next: at least once.
  SFPendingScan *s4 = sf_pending_scan(files, disk[@"mirrored"]);
  check(s4->mask == 1, "start ended early: told again");
  sf_mirrored_add(disk, s4->fresh);
  check(sf_pending_scan(files, disk[@"mirrored"])->mask == 0, "after remembering: not again");

  // A new crash with nothing to say still counts (the app says detected_on_launch), and once.
  [files addObject:@{@"id" : @"c4", @"kept" : crash_kept(@{}, @[], 4000)}];
  SFPendingScan *s5 = sf_pending_scan(files, disk[@"mirrored"]);
  check(s5->mask == 1 && s5->crashDetail == nil, "start 5: a crash without detail still told");
  sf_mirrored_add(disk, s5->fresh);
  check(sf_pending_scan(files, disk[@"mirrored"])->mask == 0, "start 6: not again");

  // A corrupt `mirrored` (not a list) is read as none.
  SFPendingScan *s6 = sf_pending_scan(files, @"corrupt");
  check(s6->mask == (1 | 2 | 8), "corrupt mirrored: everything told");
  NSMutableDictionary *corrupt = [@{@"mirrored" : @{}} mutableCopy];
  sf_mirrored_add(corrupt, @[ @"a" ]);
  check([corrupt[@"mirrored"] isEqual:@[ @"a" ]], "corrupt mirrored replaced by a list");
  // Duplicate ids in one scan count once.
  SFPendingScan *dup = sf_pending_scan(@[ @{@"id" : @"d", @"kept" : wd_kept(3000, 1)}, @{@"id" : @"d", @"kept" : wd_kept(3000, 1)} ], nil);
  check(dup->fresh.count == 1, "duplicate ids told once");
}

static void test_mirrored_bounded(void) {
  NSMutableDictionary *disk = [@{@"reporting" : @NO} mutableCopy];
  NSMutableArray *ids = [NSMutableArray array];
  for (int i = 0; i < 250; i++) [ids addObject:[NSString stringWithFormat:@"r%03d", i]];
  sf_mirrored_add(disk, [ids subarrayWithRange:NSMakeRange(0, 150)]);
  sf_mirrored_add(disk, [ids subarrayWithRange:NSMakeRange(100, 150)]);
  NSArray *told = disk[@"mirrored"];
  check(told.count == 200, "mirrored holds at most 200 ids");
  check([told.firstObject isEqual:@"r050"] && [told.lastObject isEqual:@"r249"], "mirrored keeps the newest, in order");
  check([disk[@"reporting"] isEqual:@NO], "mirrored preserves opt-out");
  // A report remembered is not told; one forgotten (200 newer since, its file long gone) would be.
  check(sf_pending_scan(@[ @{@"id" : @"r249", @"kept" : wd_kept(3000, 1)} ], told)->mask == 0, "remembered id not told");
  check(sf_pending_scan(@[ @{@"id" : @"r000", @"kept" : wd_kept(3000, 1)} ], told)->mask == 2, "forgotten id told");
}

// The Pion slab in a snapshot (`pion_rt_allocator_stats`) and in the summary: at the trigger, over the 15 s window
// (with what its mapped pages grew, and without where they did not move), and none where the runtime has none.
static void test_trace_summary_pion_slab(void) {
  const uint64_t MiB = 1024ULL * 1024ULL;
  int64_t none[7] = {0, 65536, 0, 0, 0, 0, 0};
  check(sf_pion_slab_from_stats(none) == nil, "pion_slab: none where nothing is mapped, cached or trimmed");
  int64_t stBefore[7] = {2496, 65536, 40, 2, (int64_t)(12 * MiB), 3, 8};  // 156 MB mapped
  int64_t stAfter[7] = {2880, 65536, 42, 5, (int64_t)(12 * MiB + 4096), 3, 9};  // 180 MB mapped
  NSDictionary *slabBefore = sf_pion_slab_from_stats(stBefore);
  NSDictionary *slabAfter = sf_pion_slab_from_stats(stAfter);
  check([slabAfter[@"mapped_bytes"] longLongValue] == 2880LL * 65536LL, "pion_slab: mapped bytes are pages * page bytes");
  check([slabAfter[@"partial_pages"] longLongValue] == 42 && [slabAfter[@"remote_lists"] longLongValue] == 5,
        "pion_slab: partial pages and remote lists");
  check([slabAfter[@"tls_threads"] longLongValue] == 3 && [slabAfter[@"trim_epoch"] longLongValue] == 9,
        "pion_slab: threads and trim epoch");
  int64_t medOnly[7] = {0, 0, 0, 0, 4096, 1, 0};
  check([sf_pion_slab_from_stats(medOnly)[@"mapped_bytes"] longLongValue] == 0, "pion_slab: caches alone, none mapped");

  NSDictionary *nativeBefore = @{
    @"phys_footprint" : @(1600ULL * MiB),
    @"malloc_in_use" : @(450ULL * MiB),
    @"vm_tags_bytes" : @{@"anon_0" : @(1000ULL * MiB)},
    @"pion_slab" : slabBefore,
  };
  NSDictionary *nativeAfter = @{
    @"phys_footprint" : @(1700ULL * MiB),
    @"malloc_in_use" : @(450ULL * MiB),
    @"vm_tags_bytes" : @{@"anon_0" : @(1097ULL * MiB)},
    @"pion_slab" : slabAfter,
  };
  NSString *trig = sf_memory_runaway_trace_summary(
      @"a1b2c3d4", 1700ULL * MiB, 1700ULL * MiB, 0, nil, nil, nil, nil, nativeAfter);
  check_eq(trig, @"id=a1b2c3d4; fp=1700MB (trigger); malloc=450MB; tags=anon_0:1097MB; "
                 @"pion_slab=180MB(p=42,med=12MB,thr=3,ep=9)",
           "pion_slab: trigger says the slab without growth");
  NSString *full = sf_memory_runaway_trace_summary(
      nil, 1600ULL * MiB, 1700ULL * MiB, 15000, nil, nil, nil, nativeBefore, nativeAfter);
  check_eq(full, @"fp=1600->1700MB (+400MB/m, 15s); malloc=450MB; tags=anon_0:1097MB(+97); "
                 @"pion_slab=180MB(+24,p=42,med=12MB,thr=3,ep=9)",
           "pion_slab: the window says what its mapped pages grew");
  NSString *still = sf_memory_runaway_trace_summary(
      nil, 1600ULL * MiB, 1700ULL * MiB, 15000, nil, nil, nil, nativeAfter, nativeAfter);
  check_contains(still, @"; pion_slab=180MB(p=42,med=12MB,thr=3,ep=9)", "pion_slab: no growth said where none");
  // the window's start without it says none grew
  NSMutableDictionary *beforeNoSlab = [nativeBefore mutableCopy];
  [beforeNoSlab removeObjectForKey:@"pion_slab"];
  NSString *half = sf_memory_runaway_trace_summary(
      nil, 1600ULL * MiB, 1700ULL * MiB, 15000, nil, nil, nil, beforeNoSlab, nativeAfter);
  check_contains(half, @"; pion_slab=180MB(p=42,med=12MB,thr=3,ep=9)", "pion_slab: no growth without a start");
  // without it the summary is what it was, byte for byte
  NSMutableDictionary *afterNoSlab = [nativeAfter mutableCopy];
  [afterNoSlab removeObjectForKey:@"pion_slab"];
  NSString *plain = sf_memory_runaway_trace_summary(
      nil, 1600ULL * MiB, 1700ULL * MiB, 15000, nil, nil, nil, nativeBefore, afterNoSlab);
  check_eq(plain, @"fp=1600->1700MB (+400MB/m, 15s); malloc=450MB; tags=anon_0:1097MB(+97)",
           "pion_slab: none in the snapshot leaves the summary as it was");
  check([plain rangeOfString:@"pion_slab"].location == NSNotFound, "pion_slab: none said without it");
}

// What a hang summary says of the system: the major version alone, Low Power Mode as 2 on, 1 off, 0 not known.
static void test_os_major_and_low_power(void) {
  check(sf_os_major((NSOperatingSystemVersion){15, 7, 3}) == 15, "os_major: the major alone");
  check(sf_os_major((NSOperatingSystemVersion){26, 0, 0}) == 26, "os_major: 26");
  check(sf_os_major((NSOperatingSystemVersion){0, 0, 0}) == 0, "os_major: none is 0");
  check(sf_os_major((NSOperatingSystemVersion){-1, 0, 0}) == 0, "os_major: negative is 0");
  check(sf_low_power_said(YES, YES) == 2 && sf_low_power_said(YES, NO) == 1, "low_power: 2 on, 1 off");
  check(sf_low_power_said(NO, YES) == 0 && sf_low_power_said(NO, NO) == 0, "low_power: not known is 0");
  check(sf_os_major(NSProcessInfo.processInfo.operatingSystemVersion) > 0, "os_major: this Mac's known");
  // thermal_status: 1 more than Android's THERMAL_STATUS_* of the same severity, 0 not known
  check(sf_thermal_status_said(YES, NSProcessInfoThermalStateNominal) == 1, "thermal_status: nominal is NONE (0) + 1");
  check(sf_thermal_status_said(YES, NSProcessInfoThermalStateFair) == 2, "thermal_status: fair is LIGHT (1) + 1");
  check(sf_thermal_status_said(YES, NSProcessInfoThermalStateSerious) == 4, "thermal_status: serious is SEVERE (3) + 1");
  check(sf_thermal_status_said(YES, NSProcessInfoThermalStateCritical) == 5,
        "thermal_status: critical is CRITICAL (4) + 1");
  check(sf_thermal_status_said(NO, NSProcessInfoThermalStateCritical) == 0, "thermal_status: not known is 0");
  check(sf_thermal_status_said(YES, (NSProcessInfoThermalState)9) == 0, "thermal_status: a state not known is 0");
  int32_t here = sf_thermal_status_said(YES, NSProcessInfo.processInfo.thermalState);
  check(here >= 1 && here <= 5, "thermal_status: this Mac's known");
}

int main(void) {
  @autoreleasepool {
    test_trace_summary_trigger_and_full();
    test_trace_summary_caps_and_utf8();
    test_state_machine_crash_before_snapshot();
    test_state_machine_trigger_crash_and_single_shot();
    test_state_machine_live_and_deferred_clear();
    test_state_machine_late_signin_isolation();
    test_crash_detail();
    test_watchdog_detail();
    test_pending_scan_once();
    test_mirrored_bounded();
    test_os_major_and_low_power();
    test_trace_summary_pion_slab();
    if (!bad) printf("stillfail_reports_apple_test: ok\n");
    return bad ? 1 : 0;
  }
}
