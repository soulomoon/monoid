// Unit tests for Apple (macOS/iOS) MemoryRunaway Cloud Trace formatting and persistence state machine.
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

int main(void) {
  @autoreleasepool {
    test_trace_summary_trigger_and_full();
    test_trace_summary_caps_and_utf8();
    test_state_machine_crash_before_snapshot();
    test_state_machine_trigger_crash_and_single_shot();
    test_state_machine_live_and_deferred_clear();
    test_state_machine_late_signin_isolation();
    if (!bad) printf("stillfail_reports_apple_test: ok\n");
    return bad ? 1 : 0;
  }
}
