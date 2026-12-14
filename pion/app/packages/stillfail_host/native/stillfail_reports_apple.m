// Apple (macOS + iOS) crash, hang, MetricKit and preference reporting for pure-Pion `stillfail_host`
// MetricKit and the watchdog keep reports locally. The app reads a summary at launch for Cloud Trace.
// Bare test executables do not start collectors or read the device's reporting preference.
//
// SF_REPORTS_PURE (`stillfail_reports_apple_test.m`) leaves only the pure Foundation formatting and state-machine
// logic so macOS unit tests can exercise it without AppKit/MetricKit/Metal.
#import <CommonCrypto/CommonDigest.h>
#import <Foundation/Foundation.h>
#include <string.h>

// `boot_ready` (`packages/stillfail`'s `run_app`, once the core answered `accounts` with no fatal) marks the app
// ready for invar's macOS updater (`mb_host_update_mark_ready` in `invar/packages/host/native/mac_app.m`, what
// `ui::update_mark_ready()` forwards to), so the trial build's first frame commits its health instead of being rolled
// back after the helper's 20 s timeout. iOS has no updater.
#if !TARGET_OS_IPHONE && !defined(SF_REPORTS_PURE)
extern void mb_host_update_mark_ready(void);
#define MB_SF_ON_BOOT_READY() mb_host_update_mark_ready()
#endif

/// Maximum frames to keep for a crash or watchdog hang.
static const NSUInteger SF_FRAMES = 64;

static NSString *sf_hex(const unsigned char *b, size_t n) {
  NSMutableString *s = [NSMutableString stringWithCapacity:n * 2];
  for (size_t i = 0; i < n; i++) [s appendFormat:@"%02x", b[i]];
  return s;
}

/// A report's id: its kind and what MetricKit said of it (its JSON, keys sorted: the same report given again, by
/// pastDiagnosticPayloads or after an early exit, is the same id), hashed: the first 16 bytes of SHA-256, as hex. (None on
/// macOS, which keeps no MetricKit report.)
__attribute__((unused)) static NSString *sf_report_id(NSString *kind, NSDictionary *diagnostic) {
  NSData *json = [NSJSONSerialization dataWithJSONObject:diagnostic options:NSJSONWritingSortedKeys error:nil];
  if (!json) return nil;
  NSMutableData *all = [[kind stringByAppendingString:@"\n"] dataUsingEncoding:NSUTF8StringEncoding].mutableCopy;
  [all appendData:json];
  unsigned char h[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256(all.bytes, (CC_LONG)all.length, h);
  return sf_hex(h, 16);
}

static NSString *sf_iso(double ms) {
  NSDateFormatter *f = [NSDateFormatter new];
  f.locale = [NSLocale localeWithLocaleIdentifier:@"en_US_POSIX"];
  f.timeZone = [NSTimeZone timeZoneWithAbbreviation:@"UTC"];
  f.dateFormat = @"yyyy-MM-dd'T'HH:mm:ss.SSS'Z'";
  return [f stringFromDate:[NSDate dateWithTimeIntervalSince1970:ms / 1000.0]];
}

static NSString *sf_signal_name(long sig) {
  switch (sig) {
    case 4: return @"SIGILL";
    case 5: return @"SIGTRAP";
    case 6: return @"SIGABRT";
    case 7: return @"SIGEMT";
    case 8: return @"SIGFPE";
    case 9: return @"SIGKILL";
    case 10: return @"SIGBUS";
    case 11: return @"SIGSEGV";
    case 12: return @"SIGSYS";
    case 13: return @"SIGPIPE";
    case 15: return @"SIGTERM";
    default: return [NSString stringWithFormat:@"signal %ld", sig];
  }
}

/// A Mach exception's name, as a crash log says it.
static NSString *sf_mach_name(long type) {
  switch (type) {
    case 1: return @"EXC_BAD_ACCESS";
    case 2: return @"EXC_BAD_INSTRUCTION";
    case 3: return @"EXC_ARITHMETIC";
    case 4: return @"EXC_EMULATION";
    case 5: return @"EXC_SOFTWARE";
    case 6: return @"EXC_BREAKPOINT";
    case 7: return @"EXC_SYSCALL";
    case 8: return @"EXC_MACH_SYSCALL";
    case 9: return @"EXC_RPC_ALERT";
    case 10: return @"EXC_CRASH";
    case 11: return @"EXC_RESOURCE";
    case 12: return @"EXC_GUARD";
    case 13: return @"EXC_CORPSE_NOTIFY";
    default: return [NSString stringWithFormat:@"exception %ld", type];
  }
}

static NSString *sf_string(id v) {
  if ([v isKindOfClass:NSString.class]) return [(NSString *)v length] ? v : nil;
  if ([v isKindOfClass:NSNumber.class]) return [v stringValue];
  return nil;
}

static NSDictionary *sf_dict(id v) { return [v isKindOfClass:NSDictionary.class] ? v : nil; }
static NSArray *sf_array(id v) { return [v isKindOfClass:NSArray.class] ? v : nil; }

/// The crashing thread's frames, innermost first (a hang's: the main thread's), from a report's callStackTree: the
/// thread MetricKit attributes it to (threadAttributed), else its first. A crash's stack is a chain: each frame's
/// caller its first subframe.
static NSArray<NSDictionary *> *sf_frames(NSDictionary *tree) {
  NSArray *stacks = sf_array(tree[@"callStacks"]);
  NSDictionary *stack = nil;
  for (id s in stacks)
    if ([sf_dict(s)[@"threadAttributed"] boolValue]) {
      stack = s;
      break;
    }
  if (!stack) stack = sf_dict(stacks.firstObject);
  NSMutableArray *out = [NSMutableArray array];
  NSDictionary *f = sf_dict(sf_array(stack[@"callStackRootFrames"]).firstObject);
  while (f && out.count < SF_FRAMES) {
    NSMutableDictionary *frame = [NSMutableDictionary dictionary];
    frame[@"binary"] = sf_string(f[@"binaryName"]) ?: @"???";
    if (sf_string(f[@"binaryUUID"])) frame[@"uuid"] = f[@"binaryUUID"];
    if ([f[@"offsetIntoBinaryTextSegment"] isKindOfClass:NSNumber.class]) frame[@"offset"] = f[@"offsetIntoBinaryTextSegment"];
    if ([f[@"address"] isKindOfClass:NSNumber.class]) frame[@"address"] = f[@"address"];
    [out addObject:frame];
    f = sf_dict(sf_array(f[@"subFrames"]).firstObject);
  }
  return out;
}

/// Sanitizes watchdog-captured frames (array of {binary, offset, optional address/uuid/symbol/symbol_offset/func_offset})
/// up to SF_FRAMES.
static NSArray<NSDictionary *> *sf_wd_frames(id raw) {
  NSArray *list = sf_array(raw);
  if (!list.count) return @[];
  NSMutableArray<NSDictionary *> *out = [NSMutableArray array];
  for (id item in list) {
    if (out.count >= SF_FRAMES) break;
    NSDictionary *d = sf_dict(item);
    if (!d) continue;
    NSString *binary = sf_string(d[@"binary"]);
    if (!binary.length) continue;
    NSMutableDictionary *f = [NSMutableDictionary dictionary];
    f[@"binary"] = binary;
    f[@"offset"] = [d[@"offset"] isKindOfClass:NSNumber.class] ? d[@"offset"] : @0;
    if ([d[@"func_offset"] isKindOfClass:NSNumber.class]) f[@"func_offset"] = d[@"func_offset"];
    if ([d[@"address"] isKindOfClass:NSNumber.class]) f[@"address"] = d[@"address"];
    NSString *uuid = sf_string(d[@"uuid"]);
    if (uuid) f[@"uuid"] = uuid;
    NSString *sym = sf_string(d[@"symbol"]);
    if (sym) {
      f[@"symbol"] = sym;
      if ([d[@"symbol_offset"] isKindOfClass:NSNumber.class]) f[@"symbol_offset"] = d[@"symbol_offset"];
    }
    [out addObject:f];
  }
  return out;
}

/// Pure main-thread watchdog state machine (tested under SF_REPORTS_PURE): fires once per stall when the app is
/// foreground/active, at least 2 consecutive probes went unanswered, and awake uptime (CLOCK_UPTIME_RAW) elapsed
/// >= 2000 ms; rate-limited to at most 5 reports per 10-minute sliding window.
static const uint64_t SF_WD_THRESHOLD_MS = 2000;
static const int SF_WD_MIN_MISSES = 2;
static const uint64_t SF_WD_WINDOW_MS = 10ULL * 60ULL * 1000ULL;
#define SF_WD_MAX_PER_WINDOW 5

typedef struct {
  uint64_t ping_seq;
  uint64_t last_pong_seq;
  uint64_t stall_start_ms;
  int consecutive_misses;
  int reported_this_stall;
  uint64_t report_times_ms[SF_WD_MAX_PER_WINDOW];
  int report_count;
} sf_wd_state;

/// Advances one watchdog probe tick. Sets `*out_send_ping = 1` when the caller should dispatch a new main-queue ping
/// with sequence `st->ping_seq`. Returns 1 (and sets `*out_hang_ms`) when a main-thread hang should be reported.
static int sf_wd_tick(sf_wd_state *st, int active, uint64_t now_uptime_ms, uint64_t current_pong_seq, int *out_send_ping,
                      uint64_t *out_hang_ms) {
  if (out_send_ping) *out_send_ping = 0;
  if (out_hang_ms) *out_hang_ms = 0;
  if (!active) {
    st->consecutive_misses = 0;
    st->stall_start_ms = 0;
    st->reported_this_stall = 0;
    st->last_pong_seq = current_pong_seq;
    return 0;
  }
  if (st->ping_seq == 0 || current_pong_seq >= st->ping_seq) {
    st->last_pong_seq = current_pong_seq;
    st->consecutive_misses = 0;
    st->reported_this_stall = 0;
    st->ping_seq++;
    st->stall_start_ms = now_uptime_ms;
    if (out_send_ping) *out_send_ping = 1;
    return 0;
  }
  if (st->stall_start_ms == 0) st->stall_start_ms = now_uptime_ms;
  st->consecutive_misses++;
  uint64_t elapsed = now_uptime_ms >= st->stall_start_ms ? (now_uptime_ms - st->stall_start_ms) : 0;
  if (st->consecutive_misses >= SF_WD_MIN_MISSES && elapsed >= SF_WD_THRESHOLD_MS && !st->reported_this_stall) {
    int kept = 0;
    for (int i = 0; i < st->report_count; i++) {
      if (now_uptime_ms >= st->report_times_ms[i] && (now_uptime_ms - st->report_times_ms[i]) < SF_WD_WINDOW_MS) {
        st->report_times_ms[kept++] = st->report_times_ms[i];
      }
    }
    st->report_count = kept;
    st->reported_this_stall = 1;
    if (st->report_count < SF_WD_MAX_PER_WINDOW) {
      st->report_times_ms[st->report_count++] = now_uptime_ms;
      if (out_hang_ms) *out_hang_ms = elapsed;
      return 1;
    }
  }
  return 0;
}

/// A Hermes `.cpuprofile` frame's short name (`name@funcLine:funcColumn`, stripping `(...)` suffix), matching Android's
/// `MemoryWatch.shortName`.
__attribute__((unused)) static NSString *sf_js_short_name(NSDictionary *frame) {
  NSString *name = [frame[@"name"] isKindOfClass:NSString.class] ? frame[@"name"] : @"";
  NSRange p = [name rangeOfString:@"("];
  if (p.location != NSNotFound) name = [name substringToIndex:p.location];
  if (!name.length) name = @"(anonymous)";
  id line = frame[@"funcLine"];
  if (line && line != NSNull.null) {
    NSString *l = sf_string(line) ?: @"";
    id col = frame[@"funcColumn"];
    NSString *c = (col && col != NSNull.null) ? (sf_string(col) ?: @"") : @"";
    return [NSString stringWithFormat:@"%@@%@:%@", name, l, c];
  }
  return name;
}

/// Summarizes a Hermes `.cpuprofile` JSON trace into `{busy_percent, functions, stacks}` (top 25 inclusive functions,
/// top 8 stacks capped at 12 frames joined by `" < "`): matches Android's `MemoryWatch.hottest`.
__attribute__((unused)) static NSDictionary *sf_hottest_js(NSData *traceData) {
  if (!traceData.length) return nil;
  NSDictionary *trace = sf_dict([NSJSONSerialization JSONObjectWithData:traceData options:0 error:nil]);
  NSDictionary *frames = sf_dict(trace[@"stackFrames"]);
  NSArray *samples = sf_array(trace[@"samples"]);
  if (!frames || !samples) return nil;
  NSMutableDictionary<NSString *, NSNumber *> *inclusive = [NSMutableDictionary dictionary];
  NSMutableDictionary<NSString *, NSNumber *> *stacks = [NSMutableDictionary dictionary];
  NSInteger busy = 0;
  for (id s in samples) {
    NSDictionary *sample = sf_dict(s);
    NSString *fid = sample ? sf_string(sample[@"sf"]) : nil;
    NSMutableArray<NSString *> *real = [NSMutableArray array];
    NSMutableSet<NSString *> *seenIds = [NSMutableSet set];
    while (fid && ![seenIds containsObject:fid] && seenIds.count < 256) {
      [seenIds addObject:fid];
      NSDictionary *frame = sf_dict(frames[fid]);
      if (!frame) break;
      NSString *n = sf_js_short_name(frame);
      if (![n isEqualToString:@"[root]"]) [real addObject:n];
      fid = sf_string(frame[@"parent"]);
    }
    if (!real.count) continue;
    busy++;
    for (NSString *n in [NSSet setWithArray:real]) inclusive[n] = @([inclusive[n] integerValue] + 1);
    NSUInteger depth = MIN((NSUInteger)12, real.count);
    NSString *key = [[real subarrayWithRange:NSMakeRange(0, depth)] componentsJoinedByString:@" < "];
    stacks[key] = @([stacks[key] integerValue] + 1);
  }
  NSInteger all = MAX((NSInteger)1, (NSInteger)samples.count);
  NSArray<NSString *> *fnKeys = [inclusive.allKeys sortedArrayUsingComparator:^NSComparisonResult(NSString *a, NSString *b) {
    NSComparisonResult c = [inclusive[b] compare:inclusive[a]];
    return c != NSOrderedSame ? c : [a compare:b];
  }];
  NSMutableDictionary<NSString *, NSNumber *> *functions = [NSMutableDictionary dictionary];
  for (NSUInteger i = 0; i < fnKeys.count && i < 25; i++) {
    NSString *k = fnKeys[i];
    functions[k] = @(([inclusive[k] integerValue] * 100) / all);
  }
  NSArray<NSString *> *stKeys = [stacks.allKeys sortedArrayUsingComparator:^NSComparisonResult(NSString *a, NSString *b) {
    NSComparisonResult c = [stacks[b] compare:stacks[a]];
    return c != NSOrderedSame ? c : [a compare:b];
  }];
  NSMutableArray<NSDictionary *> *top = [NSMutableArray array];
  for (NSUInteger i = 0; i < stKeys.count && i < 8; i++) {
    NSString *k = stKeys[i];
    [top addObject:@{@"percent" : @(([stacks[k] integerValue] * 100) / all), @"stack" : k}];
  }
  return @{
    @"busy_percent" : @((busy * 100) / all),
    @"functions" : functions,
    @"stacks" : top,
  };
}

static NSDictionary *sf_native_mem_props(NSDictionary *before, NSDictionary *after, NSString **headline);
static NSString *sf_pion_slab_summary(NSDictionary *before, NSDictionary *after);

/// Truncates `s` to at most `maxChars` UTF-16 units without splitting a composed character sequence or surrogate pair.
static NSString *sf_cap_text(NSString *s, NSUInteger maxChars) {
  if (!s || s.length <= maxChars) return s ?: @"";
  if (maxChars <= 3) return [s substringToIndex:maxChars];
  NSUInteger cut = [s rangeOfComposedCharacterSequenceAtIndex:maxChars - 3].location;
  return [[s substringToIndex:cut] stringByAppendingString:@"..."];
}

/// Truncates a Hermes `name@line:col` key to `maxChars` while preserving a short trailing `@line:col` suffix when
/// present so a single long symbol name cannot crowd out the rest of the `js=` segment.
static NSString *sf_cap_js_fn(NSString *fnKey, NSUInteger maxChars) {
  if (!fnKey || fnKey.length <= maxChars) return fnKey ?: @"";
  NSRange at = [fnKey rangeOfString:@"@" options:NSBackwardsSearch];
  if (at.location != NSNotFound && at.location > 0) {
    NSString *suffix = [fnKey substringFromIndex:at.location];
    if (suffix.length <= 16 && maxChars > suffix.length + 4) {
      return [sf_cap_text([fnKey substringToIndex:at.location], maxChars - suffix.length)
          stringByAppendingString:suffix];
    }
  }
  return sf_cap_text(fnKey, maxChars);
}

/// Compact, PII-free single-line breakdown of a macOS `memory_runaway` trigger for GCP Cloud Trace (`client.error`
/// `message`, capped at 900 chars). Only carries an optional short dedup `runId`, numeric sizes/rates, known Mach VM
/// tag names, shell op names, and capped Hermes `name@line:col` short names.
__attribute__((unused)) static NSString *sf_memory_runaway_trace_summary(
    NSString *runId, uint64_t footprintBeforeBytes, uint64_t footprintAfterBytes, int64_t windowMs,
    NSDictionary *statsBefore, NSDictionary *statsAfter, NSDictionary *jsHot,
    NSDictionary *nativeBefore, NSDictionary *nativeAfter) {
  static const NSUInteger kMaxChars = 900;
  static const NSUInteger kMaxJsFnChars = 64;
  NSMutableArray<NSString *> *parts = [NSMutableArray array];
  if (runId.length > 0) [parts addObject:[@"id=" stringByAppendingString:sf_cap_text(runId, 16)]];
  int64_t fpBeforeMb = (int64_t)(footprintBeforeBytes / (1024ULL * 1024ULL));
  int64_t fpAfterMb = (int64_t)(footprintAfterBytes / (1024ULL * 1024ULL));
  if (windowMs <= 0) {
    [parts addObject:[NSString stringWithFormat:@"fp=%lldMB (trigger)", fpBeforeMb]];
  } else {
    int64_t diffBytes = (int64_t)footprintAfterBytes - (int64_t)footprintBeforeBytes;
    int64_t grewMbPerMin = (int64_t)(((__int128)diffBytes * 60000) / windowMs) / (1024LL * 1024LL);
    int64_t windowS = (windowMs + 500) / 1000;
    [parts addObject:[NSString stringWithFormat:@"fp=%lld->%lldMB (%+lldMB/m, %llds)",
                                                fpBeforeMb, fpAfterMb, grewMbPerMin, windowS]];
  }
  if (nativeAfter) {
    NSString *headline = nil;
    NSDictionary *nm = sf_native_mem_props(nativeBefore, nativeAfter, &headline);
    NSMutableArray<NSString *> *mem = [NSMutableArray array];
    if (nm[@"internal_mb"]) [mem addObject:[NSString stringWithFormat:@"int=%@MB", nm[@"internal_mb"]]];
    if (nm[@"compressed_mb"]) [mem addObject:[NSString stringWithFormat:@"comp=%@MB", nm[@"compressed_mb"]]];
    if (nm[@"external_mb"]) [mem addObject:[NSString stringWithFormat:@"ext=%@MB", nm[@"external_mb"]]];
    if (nm[@"metal_mb"]) {
      int64_t md = [nm[@"metal_delta_mb"] longLongValue];
      if (nm[@"metal_delta_mb"] && md != 0)
        [mem addObject:[NSString stringWithFormat:@"metal=%@MB(%+lld)", nm[@"metal_mb"], md]];
      else
        [mem addObject:[NSString stringWithFormat:@"metal=%@MB", nm[@"metal_mb"]]];
    }
    if (nm[@"malloc_in_use_mb"]) {
      int64_t md = [nm[@"malloc_delta_mb"] longLongValue];
      if (nm[@"malloc_delta_mb"] && md != 0)
        [mem addObject:[NSString stringWithFormat:@"malloc=%@MB(%+lld)", nm[@"malloc_in_use_mb"], md]];
      else
        [mem addObject:[NSString stringWithFormat:@"malloc=%@MB", nm[@"malloc_in_use_mb"]]];
    }
    if (mem.count) [parts addObject:[mem componentsJoinedByString:@" "]];

    NSDictionary<NSString *, NSNumber *> *tagsMb = sf_dict(nm[@"vm_tags_mb"]);
    NSDictionary<NSString *, NSNumber *> *tagsDelta = sf_dict(nm[@"vm_tags_delta_mb"]);
    if (tagsMb.count) {
      NSArray<NSString *> *keys = [tagsMb.allKeys sortedArrayUsingComparator:^NSComparisonResult(NSString *a, NSString *b) {
        NSComparisonResult c = [tagsMb[b] compare:tagsMb[a]];
        return c != NSOrderedSame ? c : [a compare:b];
      }];
      NSMutableArray<NSString *> *tagItems = [NSMutableArray array];
      for (NSUInteger i = 0; i < keys.count && i < 6; i++) {
        NSString *k = keys[i];
        int64_t d = [tagsDelta[k] longLongValue];
        if (d > 0)
          [tagItems addObject:[NSString stringWithFormat:@"%@:%@MB(+%lld)", k, tagsMb[k], d]];
        else
          [tagItems addObject:[NSString stringWithFormat:@"%@:%@MB", k, tagsMb[k]]];
      }
      if (tagItems.count) [parts addObject:[@"tags=" stringByAppendingString:[tagItems componentsJoinedByString:@","]]];
    }
    NSString *slab = sf_pion_slab_summary(sf_dict(nativeBefore[@"pion_slab"]), sf_dict(nativeAfter[@"pion_slab"]));
    if (slab) [parts addObject:slab];
  }
  if (windowMs > 0 && statsAfter) {
    NSDictionary *csBefore = sf_dict(statsBefore[@"calls"]);
    NSDictionary *csAfter = sf_dict(statsAfter[@"calls"]);
    NSMutableDictionary<NSString *, NSNumber *> *deltaMap = [NSMutableDictionary dictionary];
    for (id rawOp in csAfter) {
      NSString *op = sf_string(rawOp);
      if (!op) continue;
      NSArray *vAfter = sf_array(csAfter[rawOp]);
      int64_t totalAfter = (vAfter.count > 0 && [vAfter[0] isKindOfClass:NSNumber.class]) ? [vAfter[0] longLongValue] : 0;
      NSArray *vBefore = sf_array(csBefore[rawOp]);
      int64_t totalBefore = (vBefore.count > 0 && [vBefore[0] isKindOfClass:NSNumber.class]) ? [vBefore[0] longLongValue] : 0;
      int64_t d = totalAfter - totalBefore;
      if (d > 0) deltaMap[op] = @(d);
    }
    NSArray<NSString *> *busiest = [deltaMap.allKeys sortedArrayUsingComparator:^NSComparisonResult(NSString *a, NSString *b) {
      NSComparisonResult c = [deltaMap[b] compare:deltaMap[a]];
      return c != NSOrderedSame ? c : [a compare:b];
    }];
    NSMutableArray<NSString *> *ops = [NSMutableArray array];
    for (NSUInteger i = 0; i < busiest.count && i < 5; i++) {
      [ops addObject:[NSString stringWithFormat:@"%@:%@", busiest[i], deltaMap[busiest[i]]]];
    }
    if (ops.count) [parts addObject:[@"shell=" stringByAppendingString:[ops componentsJoinedByString:@","]]];
  }
  if (jsHot) {
    NSNumber *busy = [jsHot[@"busy_percent"] isKindOfClass:NSNumber.class] ? jsHot[@"busy_percent"] : nil;
    NSDictionary<NSString *, NSNumber *> *fns = sf_dict(jsHot[@"functions"]);
    NSArray<NSString *> *fnKeys = [fns.allKeys sortedArrayUsingComparator:^NSComparisonResult(NSString *a, NSString *b) {
      NSComparisonResult c = [fns[b] compare:fns[a]];
      return c != NSOrderedSame ? c : [a compare:b];
    }];
    NSMutableArray<NSString *> *fnItems = [NSMutableArray array];
    for (NSUInteger i = 0; i < fnKeys.count && i < 2; i++) {
      [fnItems addObject:[NSString stringWithFormat:@"%@(%@%%)", sf_cap_js_fn(fnKeys[i], kMaxJsFnChars), fns[fnKeys[i]]]];
    }
    if (busy || fnItems.count) {
      NSString *jsStr = busy ? [NSString stringWithFormat:@"js=%@%%", busy] : @"js=";
      if (fnItems.count) jsStr = [jsStr stringByAppendingFormat:@" %@", [fnItems componentsJoinedByString:@","]];
      [parts addObject:jsStr];
    }
  }
  NSString *out = [parts componentsJoinedByString:@"; "];
  return sf_cap_text(out, kMaxChars);
}

/// Pure Foundation state machine for persisting and delivering macOS MemoryRunaway Cloud Trace details across both
/// in-process live delivery and next-launch crash_pending delivery. Callers hold `state_lock`.
/// Delivery is at-least-once (deduplicated downstream by `id=<hex>` in the summary): exiting within the 10s deferred
/// clear window may emit both live and next-launch spans with the same `id`, and an un-signed-in run holds a previous
/// run's preserved detail in memory only (single-slot disk state).
@interface SFMemRunawayTracker : NSObject {
 @public
  BOOL launchConsumed;
  BOOL triggeredThisRun;
  BOOL prevRunSaved;
  BOOL prevRunPending;
  NSString *prevRunDetail;
  NSString *launchDetail;
  NSString *liveDetail;
  uint64_t liveGen;
}
@end
@implementation SFMemRunawayTracker
@end

/// Marks `memory_runaway_pending` immediately upon crossing `SF_MEM_LIMIT` (before the Mach VM walk). If
/// `launchConsumed` is NO (late sign-in or concurrent launch scan), preserves any previous run's pending state in
/// memory under `state_lock` so it is neither overwritten nor confused with this run's trigger snapshot.
__attribute__((unused)) static void sf_mem_runaway_begin(
    SFMemRunawayTracker *t, NSMutableDictionary *state) {
  if (!t->launchConsumed && !t->triggeredThisRun) {
    t->prevRunPending = [state[@"memory_runaway_pending"] boolValue];
    t->prevRunDetail = t->prevRunPending ? sf_string(state[@"memory_runaway_detail"]) : nil;
    t->prevRunSaved = YES;
  }
  t->triggeredThisRun = YES;
  state[@"memory_runaway_pending"] = @YES;
  [state removeObjectForKey:@"memory_runaway_detail"];
}

/// Persists the immediate `(trigger)` native memory snapshot right after `sf_native_mem_snapshot()`.
__attribute__((unused)) static void sf_mem_runaway_save_trigger(
    SFMemRunawayTracker *t, NSMutableDictionary *state, NSString *detail) {
  (void)t;
  state[@"memory_runaway_pending"] = @YES;
  if (detail.length > 0) state[@"memory_runaway_detail"] = detail;
}

/// Persists the full 15s delta summary and stages it for non-blocking live trace delivery.
__attribute__((unused)) static void sf_mem_runaway_save_full(
    SFMemRunawayTracker *t, NSMutableDictionary *state, NSString *detail) {
  if (detail.length == 0) return;
  state[@"memory_runaway_pending"] = @YES;
  state[@"memory_runaway_detail"] = detail;
  t->liveDetail = detail;
  t->liveGen++;
}

/// Consumes any previous run's pending MemoryRunaway marker for `crash_pending`. When this run has already triggered
/// (late sign-in or concurrent launch scan), reads only the preserved previous-run state without touching this run's
/// persisted marker.
__attribute__((unused)) static BOOL sf_mem_runaway_consume_launch(
    SFMemRunawayTracker *t, NSMutableDictionary *state) {
  if (t->launchConsumed) return NO;
  t->launchConsumed = YES;
  if (t->triggeredThisRun) {
    if (!t->prevRunSaved || !t->prevRunPending) return NO;
    t->launchDetail = t->prevRunDetail;
    t->prevRunPending = NO;
    t->prevRunDetail = nil;
    return YES;
  }
  if (![state[@"memory_runaway_pending"] boolValue]) return NO;
  t->launchDetail = sf_string(state[@"memory_runaway_detail"]);
  [state removeObjectForKey:@"memory_runaway_pending"];
  [state removeObjectForKey:@"memory_runaway_detail"];
  return YES;
}

/// Pops the previous run's launch detail once (`host_detail("memory_runaway")`).
__attribute__((unused)) static NSString *sf_mem_runaway_take_launch_detail(SFMemRunawayTracker *t) {
  NSString *out = t->launchDetail;
  t->launchDetail = nil;
  return out;
}

/// Pops the current run's live 15s detail once without disk I/O (`host_detail("memory_runaway_live")`).
__attribute__((unused)) static NSString *sf_mem_runaway_take_live_detail(
    SFMemRunawayTracker *t, uint64_t *outGen) {
  if (t->liveDetail.length == 0) return nil;
  NSString *out = t->liveDetail;
  t->liveDetail = nil;
  if (outGen) *outGen = t->liveGen;
  return out;
}

/// Off-thread deferred clear run after the 3s trace export window so an OOM kill right after live pop still falls back
/// to next-launch delivery, while surviving processes do not double-report on normal restart.
__attribute__((unused)) static void sf_mem_runaway_finish_live_clear(
    SFMemRunawayTracker *t, NSMutableDictionary *state, uint64_t gen) {
  if (t->liveGen != gen || t->liveDetail != nil) return;
  [state removeObjectForKey:@"memory_runaway_pending"];
  [state removeObjectForKey:@"memory_runaway_detail"];
}

/// What Cloud Trace is told of one kept report (`host_detail("native_crash")`, `host_detail("watchdog_hang")`), as
/// Windows' `sf_win_format_trace_detail` says it, so one parser reads both: `key=value` words split by spaces, no path,
/// user name or other personal data (module base names and offsets, the exception's, signal's and termination's names
/// and codes, a hang's length), at most SF_DETAIL_MAX bytes, at most SF_DETAIL_FRAMES frames (from the crashing frame
/// out), frames left out whole where they do not fit.
///   crash:          exc=EXC_BAD_ACCESS(0x1) sig=SIGSEGV at=stillfail+0x12ab0 frames=stillfail+0x12ab0,libsystem_c.dylib+0x45f0
///                   exc=EXC_CRASH(0x0) sig=SIGABRT objc=NSInvalidArgumentException term=SIGNAL:0x6 at=... frames=...
///   watchdog_hang:  hang_ms=5200 frames=stillfail+0x12ab0,CoreFoundation+0x1f00
/// Each also says the app's version and build that crashed or hung (`app=0.1.163(163)`, `app=0.1.163`, `app=(163)`): a
/// crash comes the next start, perhaps in a newer app, and its offsets are read against its own build's binary.
/// (`sig`, `objc`, `term`, `app`, `at` and `frames` only where said; none at all: nil, and the app says
/// `detected_on_launch`.)
static const NSUInteger SF_DETAIL_MAX = 480;
static const NSUInteger SF_DETAIL_FRAMES = 6;

/// A module's base name of `[A-Za-z0-9._+-]` alone (anything else `_`), at most 48 bytes; "unknown" for none.
static NSString *sf_detail_module(id name) {
  NSString *s = sf_string(name);
  NSRange slash = [s rangeOfString:@"/" options:NSBackwardsSearch];
  if (slash.location != NSNotFound) s = [s substringFromIndex:slash.location + 1];
  if (!s.length || [s isEqual:@"???"]) return @"unknown";
  NSMutableString *out = [NSMutableString string];
  for (NSUInteger i = 0; i < s.length && out.length < 48; i++) {
    unichar c = [s characterAtIndex:i];
    BOOL ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' ||
              c == '+' || c == '-';
    [out appendFormat:@"%C", (unichar)(ok ? c : '_')];
  }
  return out;
}

/// A name of `[A-Za-z0-9_.]` alone (anything else `_`; upper-cased with `upper`), at most `most` bytes; nil for none.
static NSString *sf_detail_token(id v, BOOL upper, NSUInteger most) {
  NSString *s = sf_string(v);
  if (!s.length) return nil;
  NSMutableString *out = [NSMutableString string];
  for (NSUInteger i = 0; i < s.length && out.length < most; i++) {
    unichar c = [s characterAtIndex:i];
    if (upper && c >= 'a' && c <= 'z') c = (unichar)(c - 'a' + 'A');
    BOOL ok = (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || (!upper && ((c >= 'a' && c <= 'z') || c == '.'));
    [out appendFormat:@"%C", (unichar)(ok ? c : '_')];
  }
  return out;
}

/// A termination reason's namespace and code alone ("Namespace SPRINGBOARD, Code 0x8badf00d" → "SPRINGBOARD:0x8badf00d"),
/// nil for one not said so: the rest of its text may name other processes or the person's things.
static NSString *sf_detail_term(id reason) {
  NSString *s = sf_string(reason);
  if (!s.length) return nil;
  static NSRegularExpression *re;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    re = [NSRegularExpression regularExpressionWithPattern:@"Namespace\\s+([A-Za-z_]+),\\s*Code\\s+(0x[0-9A-Fa-f]+|[0-9]+)"
                                                   options:0
                                                     error:nil];
  });
  NSTextCheckingResult *m = [re firstMatchInString:s options:0 range:NSMakeRange(0, s.length)];
  if (!m) return nil;
  NSString *ns = sf_detail_token([s substringWithRange:[m rangeAtIndex:1]], YES, 24);
  NSString *code = [[s substringWithRange:[m rangeAtIndex:2]] lowercaseString];
  if (code.length > 18) code = [code substringToIndex:18];
  return [NSString stringWithFormat:@"%@:%@", ns, code];
}

/// The app's version and build as one word (`app=0.1.163(163)`, either alone), of `[A-Za-z0-9._]`; nil for neither.
static NSString *sf_detail_app(id version, id build) {
  NSString *v = sf_detail_token(version, NO, 24), *b = sf_detail_token(build, NO, 16);
  if (!v && !b) return nil;
  return b ? [NSString stringWithFormat:@"app=%@(%@)", v ?: @"", b] : [@"app=" stringByAppendingString:v];
}

/// One frame as `module+0xoffset` (`sf_frames`', `sf_wd_frames`').
static NSString *sf_detail_frame(NSDictionary *f) {
  unsigned long long off = [f[@"offset"] isKindOfClass:NSNumber.class] ? [f[@"offset"] unsignedLongLongValue] : 0;
  return [NSString stringWithFormat:@"%@+0x%llx", sf_detail_module(f[@"binary"]), off];
}

/// `head` and then ` frames=a,b,…`, as many whole frames as fit SF_DETAIL_MAX (and SF_DETAIL_FRAMES).
static NSString *sf_detail_with_frames(NSString *head, NSArray<NSDictionary *> *frames) {
  NSMutableString *out = [(head.length > SF_DETAIL_MAX ? [head substringToIndex:SF_DETAIL_MAX] : head) mutableCopy];
  NSUInteger put = 0;
  for (NSDictionary *f in frames) {
    if (put >= SF_DETAIL_FRAMES) break;
    NSString *word = [(put == 0 ? (out.length ? @" frames=" : @"frames=") : @",") stringByAppendingString:sf_detail_frame(f)];
    if (out.length + word.length > SF_DETAIL_MAX) break;
    [out appendString:word];
    put++;
  }
  return out;
}

/// A kept MetricKit crash's detail (`{"kind": "crash", "diagnostic": …}`): its Mach exception and code, its signal, an
/// uncaught Objective-C exception's name, its termination's namespace and code (the fields `sf_report_event` reads),
/// where it crashed and the crashed thread's frames (`sf_frames`); nil when MetricKit said none of them.
static NSString *sf_crash_trace_detail(NSDictionary *kept) {
  NSDictionary *d = sf_dict(kept[@"diagnostic"]);
  if (!d) return nil;
  NSDictionary *meta = sf_dict(d[@"diagnosticMetaData"]) ?: @{};
  NSMutableArray<NSString *> *words = [NSMutableArray array];
  if ([meta[@"exceptionType"] isKindOfClass:NSNumber.class]) {
    NSString *mach = sf_detail_token(sf_mach_name([meta[@"exceptionType"] longValue]), YES, 40);
    if ([meta[@"exceptionCode"] isKindOfClass:NSNumber.class])
      [words addObject:[NSString stringWithFormat:@"exc=%@(0x%llx)", mach, [meta[@"exceptionCode"] unsignedLongLongValue]]];
    else
      [words addObject:[@"exc=" stringByAppendingString:mach]];
  }
  if ([meta[@"signal"] isKindOfClass:NSNumber.class])
    [words addObject:[@"sig=" stringByAppendingString:sf_detail_token(sf_signal_name([meta[@"signal"] longValue]), YES, 16)]];
  NSDictionary *objc = sf_dict(meta[@"objectiveCexceptionReason"]) ?: sf_dict(meta[@"exceptionReason"]);
  NSString *name = sf_detail_token(sf_string(objc[@"exceptionName"]) ?: sf_string(objc[@"className"]), NO, 40);
  if (name) [words addObject:[@"objc=" stringByAppendingString:name]];
  NSString *term = sf_detail_term(meta[@"terminationReason"]);
  if (term) [words addObject:[@"term=" stringByAppendingString:term]];
  NSString *app = sf_detail_app(meta[@"appVersion"], meta[@"appBuildVersion"]);
  if (app) [words addObject:app];
  NSArray<NSDictionary *> *frames = sf_frames(sf_dict(d[@"callStackTree"]));
  if (frames.count) [words addObject:[@"at=" stringByAppendingString:sf_detail_frame(frames.firstObject)]];
  if (!words.count) return nil;
  return sf_detail_with_frames([words componentsJoinedByString:@" "], frames);
}

/// A kept watchdog hang's detail (`{"kind": "watchdog_hang", "hang_ms": ms, "app_version", "app_build", "frames": …}`):
/// how long the main thread was held, the app that hung and its frames (`sf_wd_frames`, never their symbols); nil
/// without a length.
static NSString *sf_watchdog_trace_detail(NSDictionary *kept) {
  id raw = kept[@"hang_ms"];
  double ms = [raw isKindOfClass:NSNumber.class] ? [raw doubleValue] : 0;
  if (!(ms >= 1 && ms < 1e12)) return nil;
  NSString *head = [NSString stringWithFormat:@"hang_ms=%llu", (unsigned long long)ms];
  NSString *app = sf_detail_app(kept[@"app_version"], kept[@"app_build"]);
  if (app) head = [head stringByAppendingFormat:@" %@", app];
  return sf_detail_with_frames(head, sf_wd_frames(kept[@"frames"]));
}

/// `crash_pending`'s bit for a kept report's kind: 1 crash, 2 watchdog_hang, 4 memory_runaway, 8 hang (MetricKit's).
static int32_t sf_kept_bit(NSDictionary *kept) {
  NSString *kind = sf_string(kept[@"kind"]);
  if ([kind isEqual:@"crash"]) return 1;
  if ([kind isEqual:@"watchdog_hang"]) return 2;
  if ([kind isEqual:@"memory_runaway"]) return 4;
  if ([kind isEqual:@"hang"]) return 8;
  return 0;
}

/// Remember more ids than SF_MOST so repeated MetricKit payloads do not create new files.
static const NSUInteger SF_MIRRORED = 200;

/// What a start's `crash_pending` finds: its bits, the latest new crash's and watchdog hang's details, and the ids it
/// told (`fresh`, for `sf_mirrored_add`).
@interface SFPendingScan : NSObject {
 @public
  int32_t mask;
  NSString *crashDetail;
  NSString *hangDetail;
  NSArray<NSString *> *fresh;
}
@end
@implementation SFPendingScan
@end

/// Return each new report once, with the latest detail of each kind.
static SFPendingScan *sf_pending_scan(NSArray *reports, id mirrored) {
  SFPendingScan *out = [SFPendingScan new];
  NSMutableSet *seen = [NSMutableSet setWithArray:sf_array(mirrored) ?: @[]];
  NSMutableArray<NSDictionary *> *fresh = [NSMutableArray array];
  for (id r in sf_array(reports)) {
    NSString *rid = sf_string(sf_dict(r)[@"id"]);
    NSDictionary *kept = sf_dict(sf_dict(r)[@"kept"]);
    if (!rid || !kept || [seen containsObject:rid] || !sf_kept_bit(kept)) continue;
    [seen addObject:rid];
    [fresh addObject:@{@"id" : rid, @"kept" : kept}];
  }
  // (oldest first, by when each was kept: the latest's detail is the one left)
  [fresh sortWithOptions:NSSortStable usingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
    id x = a[@"kept"][@"at"], y = b[@"kept"][@"at"];
    double ax = [x isKindOfClass:NSNumber.class] ? [x doubleValue] : 0, by = [y isKindOfClass:NSNumber.class] ? [y doubleValue] : 0;
    return ax < by ? NSOrderedAscending : ax > by ? NSOrderedDescending : NSOrderedSame;
  }];
  NSMutableArray<NSString *> *ids = [NSMutableArray array];
  for (NSDictionary *r in fresh) {
    int32_t bit = sf_kept_bit(r[@"kept"]);
    out->mask |= bit;
    [ids addObject:r[@"id"]];
    NSString *detail = bit == 1 ? sf_crash_trace_detail(r[@"kept"]) : bit == 2 ? sf_watchdog_trace_detail(r[@"kept"]) : nil;
    if (detail.length && bit == 1) out->crashDetail = detail;
    if (detail.length && bit == 2) out->hangDetail = detail;
  }
  out->fresh = ids;
  return out;
}

/// Remembers `ids` as told (reports.json's `mirrored`), the newest SF_MIRRORED.
static void sf_mirrored_add(NSMutableDictionary *state, NSArray<NSString *> *ids) {
  NSMutableArray *told = [sf_array(state[@"mirrored"]) mutableCopy] ?: [NSMutableArray array];
  for (NSString *rid in ids)
    if (![told containsObject:rid]) [told addObject:rid];
  if (told.count > SF_MIRRORED) [told removeObjectsInRange:NSMakeRange(0, told.count - SF_MIRRORED)];
  state[@"mirrored"] = told;
}

static const int64_t SF_MIB = 1024LL * 1024LL;

/// A snapshot's count of bytes (or blocks) under `key`, and whether it has one.
static BOOL sf_snap_u64(NSDictionary *snap, NSString *key, uint64_t *out) {
  id v = snap[key];
  if (![v isKindOfClass:NSNumber.class]) return NO;
  *out = [v unsignedLongLongValue];
  return YES;
}

/// The names in `mb` with the most MB first (ties by name), at most `most`, each of at least 1 MB.
static NSDictionary<NSString *, NSNumber *> *sf_top_mb(NSDictionary<NSString *, NSNumber *> *mb, NSUInteger most) {
  NSArray<NSString *> *keys = [mb.allKeys sortedArrayUsingComparator:^NSComparisonResult(NSString *a, NSString *b) {
    NSComparisonResult c = [mb[b] compare:mb[a]];
    return c != NSOrderedSame ? c : [a compare:b];
  }];
  NSMutableDictionary<NSString *, NSNumber *> *top = [NSMutableDictionary dictionary];
  for (NSString *k in keys) {
    if (top.count >= most || [mb[k] longLongValue] < 1) break;
    top[k] = mb[k];
  }
  return top;
}

/// The name of the most of `mb` (ties by name), nil if it is empty.
static NSString *sf_top_name(NSDictionary<NSString *, NSNumber *> *mb) {
  NSString *best = nil;
  for (NSString *k in mb) {
    if (!best) {
      best = k;
      continue;
    }
    NSComparisonResult c = [mb[k] compare:mb[best]];
    if (c == NSOrderedDescending || (c == NSOrderedSame && [k compare:best] == NSOrderedAscending)) best = k;
  }
  return best;
}

/// `native_mem` of a `MemoryRunaway` event: the window's end's native memory in MB (what the footprint is made of,
/// malloc's heap, Metal's, the dirty memory of each kind of VM region by its tag) and, with its start's, what grew.
/// `headline` is told the region kind that grew most (else the largest), as the event's title ends with it.
static NSDictionary *sf_native_mem_props(NSDictionary *before, NSDictionary *after, NSString **headline) {
  NSMutableDictionary *n = [NSMutableDictionary dictionary];
  uint64_t a = 0, b = 0;
  if (sf_snap_u64(before, @"phys_footprint", &b)) n[@"footprint_before_mb"] = @((int64_t)(b / SF_MIB));
  if (sf_snap_u64(after, @"phys_footprint", &a)) n[@"footprint_after_mb"] = @((int64_t)(a / SF_MIB));
  NSArray<NSArray<NSString *> *> *plain = @[
    @[ @"internal", @"internal_mb" ], @[ @"compressed", @"compressed_mb" ], @[ @"external", @"external_mb" ],
    @[ @"reusable", @"reusable_mb" ], @[ @"resident", @"resident_mb" ], @[ @"malloc_allocated", @"malloc_allocated_mb" ],
  ];
  for (NSArray<NSString *> *kv in plain)
    if (sf_snap_u64(after, kv[0], &a)) n[kv[1]] = @((int64_t)(a / SF_MIB));
  if (sf_snap_u64(after, @"malloc_blocks", &a)) n[@"malloc_blocks"] = @((int64_t)a);
  if (sf_snap_u64(after, @"malloc_in_use", &a)) {
    n[@"malloc_in_use_mb"] = @((int64_t)(a / SF_MIB));
    if (sf_snap_u64(before, @"malloc_in_use", &b)) n[@"malloc_delta_mb"] = @(((int64_t)a - (int64_t)b) / SF_MIB);
  }
  if (sf_snap_u64(after, @"metal_allocated", &a)) {
    n[@"metal_mb"] = @((int64_t)(a / SF_MIB));
    if (sf_snap_u64(before, @"metal_allocated", &b)) n[@"metal_delta_mb"] = @(((int64_t)a - (int64_t)b) / SF_MIB);
  }
  NSDictionary *tagsAfter = sf_dict(after[@"vm_tags_bytes"]);
  NSDictionary *tagsBefore = sf_dict(before[@"vm_tags_bytes"]);
  NSMutableDictionary<NSString *, NSNumber *> *afterMb = [NSMutableDictionary dictionary];
  NSMutableDictionary<NSString *, NSNumber *> *deltaMb = [NSMutableDictionary dictionary];
  for (id k in tagsAfter) {
    if (!sf_string(k) || !sf_snap_u64(tagsAfter, k, &a)) continue;
    afterMb[k] = @((int64_t)(a / SF_MIB));
    if (!tagsBefore) continue;
    b = 0;
    sf_snap_u64(tagsBefore, k, &b);
    if (a > b) deltaMb[k] = @((int64_t)((a - b) / SF_MIB));
  }
  NSDictionary<NSString *, NSNumber *> *topMb = sf_top_mb(afterMb, 12);
  n[@"vm_tags_mb"] = topMb;
  NSDictionary<NSString *, NSNumber *> *topDelta = nil;
  if (tagsBefore) n[@"vm_tags_delta_mb"] = topDelta = sf_top_mb(deltaMb, 8);
  NSString *grew = sf_top_name(topDelta);
  NSString *largest = sf_top_name(topMb);
  if (grew)
    *headline = [NSString stringWithFormat:@"%@ %@MB (+%@MB)", grew, afterMb[grew], topDelta[grew]];
  else if (largest)
    *headline = [NSString stringWithFormat:@"%@ %@MB", largest, topMb[largest]];
  return n;
}

/// The Pion runtime's allocator as `pion_rt_allocator_stats` says it (`st[0..6]`: mapped slab pages, a page's bytes,
/// partly free pages, lists other threads freed into, TLS medium caches' bytes, threads with caches, trims asked), as a
/// snapshot keeps it (`pion_slab`); nil where the runtime has none of it (no Pion slab, or no Pion runtime at all).
__attribute__((unused)) static NSDictionary *sf_pion_slab_from_stats(const int64_t st[7]) {
  if (!(st[0] > 0 || st[4] > 0 || st[5] > 0 || st[6] > 0)) return nil;
  int64_t pageBytes = st[1] > 0 ? st[1] : 0;
  int64_t mapped = st[0] > 0 && pageBytes > 0 && st[0] <= INT64_MAX / pageBytes ? st[0] * pageBytes : 0;
  return @{
    @"mapped_bytes" : @(mapped),
    @"partial_pages" : @(st[2] > 0 ? st[2] : 0),
    @"remote_lists" : @(st[3] > 0 ? st[3] : 0),
    @"med_bytes" : @(st[4] > 0 ? st[4] : 0),
    @"tls_threads" : @(st[5] > 0 ? st[5] : 0),
    @"trim_epoch" : @(st[6] > 0 ? st[6] : 0),
  };
}

/// What a summary says of the Pion slab (`sf_pion_slab_from_stats`): `pion_slab=180MB(p=42,med=12MB,thr=3,ep=9)`, with
/// what its mapped pages grew since the window began (`+24`) where both ends have it and it moved; nil with none.
static NSString *sf_pion_slab_summary(NSDictionary *before, NSDictionary *after) {
  uint64_t mapped = 0;
  if (!after || !sf_snap_u64(after, @"mapped_bytes", &mapped)) return nil;
  uint64_t partial = 0, med = 0, threads = 0, epoch = 0, mappedBefore = 0;
  sf_snap_u64(after, @"partial_pages", &partial);
  sf_snap_u64(after, @"med_bytes", &med);
  sf_snap_u64(after, @"tls_threads", &threads);
  sf_snap_u64(after, @"trim_epoch", &epoch);
  int64_t mappedMb = (int64_t)(mapped / SF_MIB);
  NSString *grew = @"";
  if (before && sf_snap_u64(before, @"mapped_bytes", &mappedBefore)) {
    int64_t d = mappedMb - (int64_t)(mappedBefore / SF_MIB);
    if (d != 0) grew = [NSString stringWithFormat:@"%+lld,", d];
  }
  return [NSString stringWithFormat:@"pion_slab=%lldMB(%@p=%llu,med=%lldMB,thr=%llu,ep=%llu)", mappedMb, grew,
                                    partial, (int64_t)(med / SF_MIB), threads, epoch];
}

#if !TARGET_OS_IPHONE
#include <mach/mach.h>
#include <mach/mach_vm.h>
#include <mach/vm_statistics.h>
#include <malloc/malloc.h>

#ifndef SF_REPORTS_PURE
/// The Pion runtime's allocator counts (`pion_rt.c`, linked into every program that builds this file but the test).
/// Called by name, never looked up: the app is linked with `-dead_strip`, which drops a symbol nothing references.
extern void pion_rt_allocator_stats(int64_t *out, int32_t count);
#endif

/// What Metal has allocated on the app's drawing device, set by the app's host (sf_mem_watch_start) where it has one:
/// the test has none.
static BOOL (*sf_metal_allocated)(uint64_t *out);

/// A Mach VM region's tag (`user_tag`: who mapped it) by its name; tags with none named `tag_<N>`. Tag 0 is what
/// nobody tagged: plain `mmap` (Hermes' heap, Rust's large allocations) and mapped files.
static NSString *sf_vm_tag_name(uint32_t tag) {
  switch (tag) {
    case 0: return @"anon_0";
    case VM_MEMORY_MALLOC: return @"malloc";
    case VM_MEMORY_MALLOC_SMALL: return @"malloc_small";
    case VM_MEMORY_MALLOC_LARGE: return @"malloc_large";
    case VM_MEMORY_MALLOC_HUGE: return @"malloc_huge";
    case VM_MEMORY_REALLOC: return @"realloc";
    case VM_MEMORY_MALLOC_TINY: return @"malloc_tiny";
    case VM_MEMORY_MALLOC_LARGE_REUSABLE: return @"malloc_large_reusable";
    case VM_MEMORY_MALLOC_LARGE_REUSED: return @"malloc_large_reused";
#ifdef VM_MEMORY_MALLOC_NANO
    case VM_MEMORY_MALLOC_NANO: return @"malloc_nano";
#endif
#ifdef VM_MEMORY_MALLOC_MEDIUM
    case VM_MEMORY_MALLOC_MEDIUM: return @"malloc_medium";
#endif
#ifdef VM_MEMORY_MALLOC_PROB_GUARD
    case VM_MEMORY_MALLOC_PROB_GUARD: return @"malloc_prob_guard";
#endif
    case VM_MEMORY_MACH_MSG: return @"mach_msg";
    case VM_MEMORY_IOKIT: return @"iokit";
    case VM_MEMORY_STACK: return @"stack";
    case VM_MEMORY_GUARD: return @"guard";
    case VM_MEMORY_DYLIB: return @"dylib";
    case VM_MEMORY_APPKIT: return @"appkit";
    case VM_MEMORY_FOUNDATION: return @"foundation";
    case VM_MEMORY_COREGRAPHICS: return @"coregraphics";
    case VM_MEMORY_LAYERKIT: return @"layerkit";
    case VM_MEMORY_CGIMAGE: return @"cgimage";
#ifdef VM_MEMORY_COREGRAPHICS_DATA
    case VM_MEMORY_COREGRAPHICS_DATA: return @"coregraphics_data";
#endif
#ifdef VM_MEMORY_COREGRAPHICS_SHARED
    case VM_MEMORY_COREGRAPHICS_SHARED: return @"coregraphics_shared";
#endif
#ifdef VM_MEMORY_COREGRAPHICS_FRAMEBUFFERS
    case VM_MEMORY_COREGRAPHICS_FRAMEBUFFERS: return @"coregraphics_framebuffers";
#endif
#ifdef VM_MEMORY_COREGRAPHICS_BACKINGSTORES
    case VM_MEMORY_COREGRAPHICS_BACKINGSTORES: return @"coregraphics_backingstores";
#endif
#ifdef VM_MEMORY_COREGRAPHICS_XALLOC
    case VM_MEMORY_COREGRAPHICS_XALLOC: return @"coregraphics_xalloc";
#endif
    case VM_MEMORY_DYLD: return @"dyld";
    case VM_MEMORY_DYLD_MALLOC: return @"dyld_malloc";
    case VM_MEMORY_SQLITE: return @"sqlite";
    case VM_MEMORY_JAVASCRIPT_CORE: return @"jsc";
    case VM_MEMORY_JAVASCRIPT_JIT_EXECUTABLE_ALLOCATOR: return @"jsc_jit";
    case VM_MEMORY_COREIMAGE: return @"coreimage";
    case VM_MEMORY_IMAGEIO: return @"imageio";
#ifdef VM_MEMORY_OS_ALLOC_ONCE
    case VM_MEMORY_OS_ALLOC_ONCE: return @"os_alloc_once";
#endif
#ifdef VM_MEMORY_LIBDISPATCH
    case VM_MEMORY_LIBDISPATCH: return @"libdispatch";
#endif
#ifdef VM_MEMORY_ACCELERATE
    case VM_MEMORY_ACCELERATE: return @"accelerate";
#endif
#ifdef VM_MEMORY_COREUI
    case VM_MEMORY_COREUI: return @"coreui";
#endif
#ifdef VM_MEMORY_IOSURFACE
    case VM_MEMORY_IOSURFACE: return @"iosurface";
#endif
#ifdef VM_MEMORY_LIBNETWORK
    case VM_MEMORY_LIBNETWORK: return @"libnetwork";
#endif
#ifdef VM_MEMORY_AUDIO
    case VM_MEMORY_AUDIO: return @"audio";
#endif
#ifdef VM_MEMORY_IOACCELERATOR
    case VM_MEMORY_IOACCELERATOR: return @"ioaccelerator";
#endif
#ifdef VM_MEMORY_COREUI_CACHED_IMAGE_DATA
    case VM_MEMORY_COREUI_CACHED_IMAGE_DATA: return @"coreui_image_data";
#endif
#ifdef VM_MEMORY_COLORSYNC
    case VM_MEMORY_COLORSYNC: return @"colorsync";
#endif
    default: return [NSString stringWithFormat:@"tag_%u", tag];
  }
}

/// Upper bound on the VM regions one snapshot walks, against a map that changes under it without end.
static const int SF_VM_REGIONS_MOST = 100000;

/// This process's native memory now, in bytes: the task's VM counts (`phys_footprint` is what macOS kills by),
/// malloc's zones, Metal's device (where the host has one), and each VM region tag's dirty and swapped-out
/// (compressed) pages, which is what makes up the footprint. Walks every region: taken only past SF_MEM_LIMIT.
__attribute__((unused)) static NSDictionary *sf_native_mem_snapshot(void) {
  NSMutableDictionary *snap = [NSMutableDictionary dictionary];
  task_vm_info_data_t vm;
  mach_msg_type_number_t vmCount = TASK_VM_INFO_COUNT;
  if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&vm, &vmCount) == KERN_SUCCESS) {
    snap[@"phys_footprint"] = @((uint64_t)vm.phys_footprint);
    snap[@"internal"] = @((uint64_t)vm.internal);
    snap[@"compressed"] = @((uint64_t)vm.compressed);
    snap[@"external"] = @((uint64_t)vm.external);
    snap[@"reusable"] = @((uint64_t)vm.reusable);
    snap[@"resident"] = @((uint64_t)vm.resident_size);
  }
  malloc_statistics_t st = {0};
  malloc_zone_statistics(NULL, &st);
  snap[@"malloc_in_use"] = @((uint64_t)st.size_in_use);
  snap[@"malloc_allocated"] = @((uint64_t)st.size_allocated);
  snap[@"malloc_blocks"] = @((uint64_t)st.blocks_in_use);
  uint64_t metal = 0;
  if (sf_metal_allocated && sf_metal_allocated(&metal)) snap[@"metal_allocated"] = @(metal);
#ifndef SF_REPORTS_PURE
  // the Pion runtime's own allocator, what of `anon_0` is its slab pages and caches
  int64_t pionSt[7] = {0};
  pion_rt_allocator_stats(pionSt, 7);
  NSDictionary *slab = sf_pion_slab_from_stats(pionSt);
  if (slab) snap[@"pion_slab"] = slab;
#endif

  uint64_t tagDirty[256] = {0};
  mach_vm_address_t addr = 0;
  natural_t depth = 0;
  for (int i = 0; i < SF_VM_REGIONS_MOST; i++) {
    mach_vm_size_t size = 0;
    vm_region_submap_info_data_64_t info;
    mach_msg_type_number_t count = VM_REGION_SUBMAP_INFO_COUNT_64;
    if (mach_vm_region_recurse(mach_task_self(), &addr, &size, &depth, (vm_region_recurse_info_t)&info, &count) !=
        KERN_SUCCESS)
      break;
    if (info.is_submap) {
      depth++;
      continue;
    }
    tagDirty[info.user_tag & 0xff] +=
        ((uint64_t)info.pages_dirtied + (uint64_t)info.pages_swapped_out) * (uint64_t)vm_page_size;
    if (size == 0 || addr > UINT64_MAX - size) break;
    addr += size;
  }
  NSMutableDictionary<NSString *, NSNumber *> *tags = [NSMutableDictionary dictionary];
  for (uint32_t t = 0; t < 256; t++) {
    if (!tagDirty[t]) continue;
    NSString *name = sf_vm_tag_name(t);
    tags[name] = @([tags[name] unsignedLongLongValue] + tagDirty[t]);
  }
  snap[@"vm_tags_bytes"] = tags;
  return snap;
}
#endif

/// The theme and last active workspace kept where mbui's iOS host reads them on launch (libs/ui's ios_app.m):
/// "light", "dark" or "system" for `mbui.theme_pref`, workspace id (or empty on sign-out) for `mbui.last_workspace`.
static NSString *const SF_THEME_KEY = @"mbui.theme_pref";
static NSString *const SF_LAST_WORKSPACE_KEY = @"mbui.last_workspace";
static NSString *const SF_LAST_LIST_QUERY_KEY = @"mbui.last_list_query";
/// Comma's look as the prefs last said it, kept so the next run's first frame is made in it.
static NSString *const SF_COMMA_LOOK_KEY = @"mbui.comma_look";

static int32_t sf_set_comma_look(NSUserDefaults *d, int64_t on) {
  if ([d boolForKey:SF_COMMA_LOOK_KEY] != (on != 0)) [d setBool:(on != 0) forKey:SF_COMMA_LOOK_KEY];
  return 1;
}

/// Comma's look kept: 1 on, 0 off or none kept.
static int32_t sf_comma_look(NSUserDefaults *d) {
  return [d boolForKey:SF_COMMA_LOOK_KEY] ? 1 : 0;
}

static int32_t sf_set_theme_pref(NSUserDefaults *d, NSString *pref) {
  if (![pref isEqualToString:@"light"] && ![pref isEqualToString:@"dark"] && ![pref isEqualToString:@"system"]) return 0;
  if (![[d stringForKey:SF_THEME_KEY] isEqualToString:pref]) [d setObject:pref forKey:SF_THEME_KEY];
  return 1;
}

/// The theme kept: 1 light, 2 dark, 0 the system's (none kept).
static int32_t sf_theme_pref(NSUserDefaults *d) {
  NSString *p = [d stringForKey:SF_THEME_KEY];
  return [p isEqualToString:@"light"] ? 1 : [p isEqualToString:@"dark"] ? 2 : 0;
}

static int32_t sf_set_last_workspace(NSUserDefaults *d, NSString *ws) {
  if (!ws || ws.length == 0) {
    if ([d objectForKey:SF_LAST_WORKSPACE_KEY] != nil) [d removeObjectForKey:SF_LAST_WORKSPACE_KEY];
#ifndef SF_REPORTS_PURE
    unsetenv("MBUI_LAST_WORKSPACE");
#endif
    return 1;
  }
  if (![[d stringForKey:SF_LAST_WORKSPACE_KEY] isEqualToString:ws]) [d setObject:ws forKey:SF_LAST_WORKSPACE_KEY];
#ifndef SF_REPORTS_PURE
  setenv("MBUI_LAST_WORKSPACE", ws.UTF8String, 1);
#endif
  return 1;
}

static int32_t sf_set_last_list_query(NSUserDefaults *d, NSString *q) {
  if (!q || q.length == 0) {
    if ([d objectForKey:SF_LAST_LIST_QUERY_KEY] != nil) [d removeObjectForKey:SF_LAST_LIST_QUERY_KEY];
#ifndef SF_REPORTS_PURE
    unsetenv("MBUI_LAST_LIST_QUERY");
#endif
    return 1;
  }
  if (![[d stringForKey:SF_LAST_LIST_QUERY_KEY] isEqualToString:q]) [d setObject:q forKey:SF_LAST_LIST_QUERY_KEY];
#ifndef SF_REPORTS_PURE
  setenv("MBUI_LAST_LIST_QUERY", q.UTF8String, 1);
#endif
  return 1;
}

#if !defined(SF_REPORTS_PURE) || defined(SF_REPORTS_CAPTURE_TEST)
#include <dlfcn.h>
#include <mach/mach.h>
#include <mach-o/loader.h>
#if __has_include(<ptrauth.h>)
#include <ptrauth.h>
#endif

#if defined(__arm64__) || defined(__aarch64__)
static inline uintptr_t sf_wd_strip_ptr(uintptr_t p) {
#if defined(__has_feature)
#if __has_feature(ptrauth_calls)
  return (uintptr_t)ptrauth_strip((void *)p, ptrauth_key_return_address);
#else
  return p & 0x00007FFFFFFFFFFFULL;
#endif
#else
  return p & 0x00007FFFFFFFFFFFULL;
#endif
}
#endif

/// Captures up to `max_frames` return addresses from another thread's live stack without taking any user-mode locks
/// (no malloc, no ObjC, no dyld) while the target thread is suspended, then resumes it immediately.
/// `*out_leaf_slot` is set to 1 (arm64 LR candidate) or 2 (x86_64 [rsp] candidate) when `out[1]` was synthesized from
/// a leaf-frame register/stack slot so post-resume symbolication can discard stale non-leaf entries.
static size_t sf_wd_capture_addrs(mach_port_t thr, uintptr_t *out, size_t max_frames, int *out_leaf_slot) {
  if (out_leaf_slot) *out_leaf_slot = 0;
  if (thr == MACH_PORT_NULL || !out || max_frames == 0) return 0;
  mach_port_t self_thr = mach_thread_self();
  int is_self = (self_thr == thr);
  mach_port_deallocate(mach_task_self(), self_thr);
  if (is_self) return 0;
  if (thread_suspend(thr) != KERN_SUCCESS) return 0;
  size_t n = 0;
  int leaf_slot = 0;
#if defined(__arm64__) || defined(__aarch64__)
  arm_thread_state64_t st;
  mach_msg_type_number_t cnt = ARM_THREAD_STATE64_COUNT;
  if (thread_get_state(thr, ARM_THREAD_STATE64, (thread_state_t)&st, &cnt) == KERN_SUCCESS) {
    uintptr_t pc = sf_wd_strip_ptr((uintptr_t)arm_thread_state64_get_pc(st));
    uintptr_t lr = sf_wd_strip_ptr((uintptr_t)arm_thread_state64_get_lr(st));
    uintptr_t fp = (uintptr_t)arm_thread_state64_get_fp(st);
    if (pc && n < max_frames) out[n++] = pc;
    uintptr_t first_rec[2] = {0, 0};
    int have_first = 0;
    if (fp && (fp & 7) == 0) {
      vm_size_t got = 0;
      if (vm_read_overwrite(mach_task_self(), (vm_address_t)fp, sizeof first_rec, (vm_address_t)first_rec, &got) ==
              KERN_SUCCESS &&
          got == sizeof first_rec) {
        have_first = 1;
      }
    }
    uintptr_t first_ret = have_first ? sf_wd_strip_ptr(first_rec[1]) : 0;
    if (lr && lr != pc && lr != first_ret && n < max_frames) {
      if (n == 1) leaf_slot = 1;
      out[n++] = lr;
    }
    while (fp && (fp & 7) == 0 && n < max_frames) {
      uintptr_t rec[2];
      if (have_first) {
        rec[0] = first_rec[0];
        rec[1] = first_rec[1];
        have_first = 0;
      } else {
        vm_size_t got = 0;
        if (vm_read_overwrite(mach_task_self(), (vm_address_t)fp, sizeof rec, (vm_address_t)rec, &got) != KERN_SUCCESS ||
            got != sizeof rec) {
          break;
        }
      }
      uintptr_t ret = sf_wd_strip_ptr(rec[1]);
      if (!ret) break;
      out[n++] = ret;
      uintptr_t next_fp = rec[0];
      if (next_fp <= fp || (next_fp - fp) > (4ULL * 1024ULL * 1024ULL)) break;
      fp = next_fp;
    }
  }
#elif defined(__x86_64__)
  x86_thread_state64_t st;
  mach_msg_type_number_t cnt = x86_THREAD_STATE64_COUNT;
  if (thread_get_state(thr, x86_THREAD_STATE64, (thread_state_t)&st, &cnt) == KERN_SUCCESS) {
    uintptr_t pc = (uintptr_t)st.__rip;
    uintptr_t rsp = (uintptr_t)st.__rsp;
    uintptr_t fp = (uintptr_t)st.__rbp;
    if (pc && n < max_frames) out[n++] = pc;
    uintptr_t first_rec[2] = {0, 0};
    int have_first = 0;
    if (fp && (fp & 7) == 0) {
      vm_size_t got = 0;
      if (vm_read_overwrite(mach_task_self(), (vm_address_t)fp, sizeof first_rec, (vm_address_t)first_rec, &got) ==
              KERN_SUCCESS &&
          got == sizeof first_rec) {
        have_first = 1;
      }
    }
    uintptr_t top_ret = 0;
    if (rsp && (rsp & 7) == 0) {
      vm_size_t got = 0;
      if (vm_read_overwrite(mach_task_self(), (vm_address_t)rsp, sizeof top_ret, (vm_address_t)&top_ret, &got) !=
              KERN_SUCCESS ||
          got != sizeof top_ret) {
        top_ret = 0;
      }
    }
    uintptr_t first_ret = have_first ? first_rec[1] : 0;
    if (top_ret && top_ret != pc && top_ret != first_ret && n < max_frames) {
      if (n == 1) leaf_slot = 2;
      out[n++] = top_ret;
    }
    while (fp && (fp & 7) == 0 && n < max_frames) {
      uintptr_t rec[2];
      if (have_first) {
        rec[0] = first_rec[0];
        rec[1] = first_rec[1];
        have_first = 0;
      } else {
        vm_size_t got = 0;
        if (vm_read_overwrite(mach_task_self(), (vm_address_t)fp, sizeof rec, (vm_address_t)rec, &got) != KERN_SUCCESS ||
            got != sizeof rec) {
          break;
        }
      }
      if (!rec[1]) break;
      out[n++] = rec[1];
      if (rec[0] <= fp || (rec[0] - fp) > (4ULL * 1024ULL * 1024ULL)) break;
      fp = rec[0];
    }
  }
#endif
  thread_resume(thr);
  if (out_leaf_slot) *out_leaf_slot = leaf_slot;
  return n;
}

static NSString *sf_macho_uuid(const void *fbase) {
  if (!fbase) return nil;
  const struct mach_header_64 *mh = (const struct mach_header_64 *)fbase;
  if (mh->magic != MH_MAGIC_64 || mh->ncmds > 2048 || mh->sizeofcmds > (1024u * 1024u)) return nil;
  const uint8_t *cmd = (const uint8_t *)(mh + 1);
  const uint8_t *end = cmd + mh->sizeofcmds;
  if (end < cmd) return nil;
  for (uint32_t i = 0; i < mh->ncmds; i++) {
    if (cmd + sizeof(struct load_command) > end) break;
    const struct load_command *lc = (const struct load_command *)cmd;
    if (lc->cmdsize < sizeof(struct load_command) || cmd + lc->cmdsize > end) break;
    if (lc->cmd == LC_UUID && lc->cmdsize >= sizeof(struct uuid_command)) {
      const uint8_t *u = ((const struct uuid_command *)lc)->uuid;
      return [NSString stringWithFormat:@"%02X%02X%02X%02X-%02X%02X-%02X%02X-%02X%02X-%02X%02X%02X%02X%02X%02X", u[0],
                                        u[1], u[2], u[3], u[4], u[5], u[6], u[7], u[8], u[9], u[10], u[11], u[12],
                                        u[13], u[14], u[15]];
    }
    cmd += lc->cmdsize;
  }
  return nil;
}

/// Resolves the exact function start offset (relative to `fbase`) for `rel_off` from Mach-O `LC_FUNCTION_STARTS`.
/// Survives `strip -S -x` on release builds (unlike `dladdr`'s `dli_saddr`, which collapses static functions to the
/// nearest exported symbol). Works for both standalone binaries and dyld shared cache images; returns 0 if unavailable.
static uint64_t sf_macho_func_start(const void *fbase, uint64_t rel_off) {
  if (!fbase || rel_off == 0) return 0;
  const struct mach_header_64 *mh = (const struct mach_header_64 *)fbase;
  if (mh->magic != MH_MAGIC_64 || mh->ncmds > 2048 || mh->sizeofcmds > (1024u * 1024u)) return 0;
  const uint8_t *cmd = (const uint8_t *)(mh + 1);
  const uint8_t *end = cmd + mh->sizeofcmds;
  if (end < cmd) return 0;
  const struct segment_command_64 *text_seg = NULL;
  const struct segment_command_64 *linkedit_seg = NULL;
  const struct linkedit_data_command *fn_cmd = NULL;
  for (uint32_t i = 0; i < mh->ncmds; i++) {
    if (cmd + sizeof(struct load_command) > end) break;
    const struct load_command *lc = (const struct load_command *)cmd;
    if (lc->cmdsize < sizeof(struct load_command) || cmd + lc->cmdsize > end) break;
    if (lc->cmd == LC_SEGMENT_64 && lc->cmdsize >= sizeof(struct segment_command_64)) {
      const struct segment_command_64 *seg = (const struct segment_command_64 *)lc;
      if (strncmp(seg->segname, "__TEXT", 16) == 0) text_seg = seg;
      else if (strncmp(seg->segname, "__LINKEDIT", 16) == 0) linkedit_seg = seg;
    } else if (lc->cmd == LC_FUNCTION_STARTS && lc->cmdsize >= sizeof(struct linkedit_data_command)) {
      fn_cmd = (const struct linkedit_data_command *)lc;
    }
    cmd += lc->cmdsize;
  }
  if (!text_seg || !linkedit_seg || !fn_cmd || fn_cmd->datasize == 0) return 0;
  if (linkedit_seg->vmaddr < text_seg->vmaddr) return 0;
  if ((uint64_t)fn_cmd->dataoff < linkedit_seg->fileoff) return 0;
  uint64_t off_in_le = (uint64_t)fn_cmd->dataoff - linkedit_seg->fileoff;
  if (off_in_le > linkedit_seg->vmsize || (uint64_t)fn_cmd->datasize > linkedit_seg->vmsize - off_in_le) return 0;
  uintptr_t le_addr = (uintptr_t)fbase + (uintptr_t)(linkedit_seg->vmaddr - text_seg->vmaddr) + (uintptr_t)off_in_le;
  const uint8_t *p = (const uint8_t *)le_addr;
  const uint8_t *p_end = p + fn_cmd->datasize;
  if (p_end < p) return 0;
  uint64_t cur = 0;
  uint64_t best = 0;
  while (p < p_end) {
    uint64_t delta = 0;
    unsigned shift = 0;
    uint8_t byte = 0;
    while (p < p_end) {
      byte = *p++;
      if (shift < 64) delta |= (uint64_t)(byte & 0x7fu) << shift;
      if ((byte & 0x80u) == 0) break;
      shift += 7;
    }
    if ((byte & 0x80u) != 0 || delta == 0 || delta > UINT64_MAX - cur) break;
    cur += delta;
    if (cur > rel_off) break;
    best = cur;
  }
  return best;
}

/// Resolves captured addresses after the target thread has resumed (dladdr takes dyld's lock).
/// Caller return addresses (`i >= 1`) subtract 1 before symbol/function lookup so tail/noreturn calls resolve inside
/// the caller. Function start offsets come from Mach-O `LC_FUNCTION_STARTS` (falling back to `dli_saddr`) so stripped
/// release builds still distinguish static functions accurately for both fingerprinting and leaf-slot deduplication.
static NSArray<NSDictionary *> *sf_wd_symbolize_addrs(const uintptr_t *addrs, size_t count, int leaf_slot) {
  if (!addrs || count == 0) return @[];
  NSMutableArray<NSDictionary *> *out = [NSMutableArray arrayWithCapacity:count];
  const void *frame0_fbase = NULL;
  uint64_t frame0_fn = 0;
  for (size_t i = 0; i < count; i++) {
    uintptr_t pc = addrs[i];
    uintptr_t lookup = (i > 0 && pc > 0) ? (pc - 1) : pc;
    Dl_info info;
    memset(&info, 0, sizeof info);
    int matched = (dladdr((const void *)lookup, &info) != 0 && info.dli_fbase != NULL);
    uint64_t fn_off = 0;
    if (matched) {
      uint64_t lookup_off = lookup >= (uintptr_t)info.dli_fbase ? (uint64_t)(lookup - (uintptr_t)info.dli_fbase) : 0ULL;
      fn_off = sf_macho_func_start(info.dli_fbase, lookup_off);
      if (fn_off == 0 && info.dli_saddr != NULL && (uintptr_t)info.dli_saddr >= (uintptr_t)info.dli_fbase) {
        fn_off = (uint64_t)((uintptr_t)info.dli_saddr - (uintptr_t)info.dli_fbase);
      }
    }
    if (i == 0 && matched) {
      frame0_fbase = info.dli_fbase;
      frame0_fn = fn_off;
    }
    if (i == 1 && leaf_slot != 0) {
      if (leaf_slot == 2 && !matched) continue;
      if (matched && frame0_fbase == info.dli_fbase && frame0_fn != 0 && fn_off == frame0_fn) continue;
    }
    NSMutableDictionary *f = [NSMutableDictionary dictionary];
    f[@"address"] = @((unsigned long long)pc);
    if (matched) {
      const char *fname = info.dli_fname;
      const char *slash = fname ? strrchr(fname, '/') : NULL;
      const char *base = slash ? slash + 1 : (fname && fname[0] ? fname : "???");
      f[@"binary"] = [NSString stringWithUTF8String:base] ?: @"???";
      uint64_t off = pc >= (uintptr_t)info.dli_fbase ? (uint64_t)(pc - (uintptr_t)info.dli_fbase) : 0ULL;
      f[@"offset"] = @(off);
      if (fn_off > 0) f[@"func_offset"] = @(fn_off);
      NSString *uuid = sf_macho_uuid(info.dli_fbase);
      if (uuid) f[@"uuid"] = uuid;
      if (info.dli_sname && info.dli_sname[0]) {
        NSString *sym = [NSString stringWithUTF8String:info.dli_sname];
        if (sym.length) {
          f[@"symbol"] = sym;
          if (info.dli_saddr != NULL && pc >= (uintptr_t)info.dli_saddr) {
            f[@"symbol_offset"] = @((uint64_t)(pc - (uintptr_t)info.dli_saddr));
          }
        }
      }
    } else {
      f[@"binary"] = @"???";
      f[@"offset"] = @0;
    }
    [out addObject:f];
  }
  return out;
}
#endif

/// The system's major version as a hang summary says it (`os_major`: 15, 26): the major number alone, 0 none.
static int32_t sf_os_major(NSOperatingSystemVersion os) {
  return os.majorVersion > 0 && os.majorVersion < 1000 ? (int32_t)os.majorVersion : 0;
}

/// Low Power Mode as `low_power` answers it: 2 on, 1 off, 0 not known (what every other host answers a name it does
/// not take, so the app says nothing of it there).
static int32_t sf_low_power_said(BOOL known, BOOL on) {
  return !known ? 0 : on ? 2 : 1;
}

/// The system's thermal state as `thermal_status` answers it: 1 more than Android's `PowerManager.THERMAL_STATUS_*`
/// of the same severity (Nominal NONE 0, Fair LIGHT 1, Serious SEVERE 3, Critical CRITICAL 4), 0 not known.
static int32_t sf_thermal_status_said(BOOL known, NSProcessInfoThermalState st) {
  if (!known) return 0;
  switch (st) {
    case NSProcessInfoThermalStateNominal: return 1;
    case NSProcessInfoThermalStateFair: return 2;
    case NSProcessInfoThermalStateSerious: return 4;
    case NSProcessInfoThermalStateCritical: return 5;
  }
  return 0;
}

#ifndef SF_REPORTS_PURE
/// Restores the persisted last workspace into `MBUI_LAST_WORKSPACE` before MoonBit starts (app-side so `libs/ui`
/// stays app-agnostic; does not overwrite an explicit env override).
__attribute__((constructor)) static void sf_restore_last_workspace(void) {
  @autoreleasepool {
    if (getenv("MBUI_LAST_WORKSPACE") != NULL) return;
    NSString *lastWs = [NSUserDefaults.standardUserDefaults stringForKey:SF_LAST_WORKSPACE_KEY];
    if (lastWs.length > 0) setenv("MBUI_LAST_WORKSPACE", lastWs.UTF8String, 0);
  }
}

/// Restores the persisted active chat list query into `MBUI_LAST_LIST_QUERY` before MoonBit starts (does not overwrite
/// an explicit env override).
__attribute__((constructor)) static void sf_restore_last_list_query(void) {
  @autoreleasepool {
    if (getenv("MBUI_LAST_LIST_QUERY") != NULL) return;
    NSString *lastQuery = [NSUserDefaults.standardUserDefaults stringForKey:SF_LAST_LIST_QUERY_KEY];
    if (lastQuery.length > 0) setenv("MBUI_LAST_LIST_QUERY", lastQuery.UTF8String, 0);
  }
}
#import <MetricKit/MetricKit.h>
#if TARGET_OS_IPHONE
#import <UIKit/UIKit.h>
#else
#import <AppKit/AppKit.h>
#include <sys/sysctl.h>
#include <unistd.h>
#endif
#include <stdatomic.h>
#include <time.h>
#import <Metal/Metal.h>
// (`invar/packages/host`'s drawing device, `native/apple.h`: declared here, its header carrying MoonBit's string ABI)
id<MTLDevice> mb_render_device(void);

/// Keep the newest reports until the next launch.
static const NSUInteger SF_MOST = 20;
/// A hang reported from this long on (MetricKit gives shorter ones too: a hitch, not what a person waited through).
static const double SF_HANG_MS = 2000;
static dispatch_queue_t reports_queue;

static BOOL sf_app_bundle(void) {
  NSBundle *bundle = NSBundle.mainBundle;
  return bundle.bundleIdentifier.length > 0 && [bundle.bundleURL.pathExtension isEqualToString:@"app"];
}

/// The app's files: Application Support/<bundle id>/, beside the core's (apple_engine.m core_data_dir).
static NSString *sf_files_dir(void) {
  NSURL *support = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory inDomains:NSUserDomainMask].firstObject;
  return [support.path stringByAppendingPathComponent:NSBundle.mainBundle.bundleIdentifier ?: @"mbui"];
}

static NSString *sf_kept_dir(void) { return [sf_files_dir() stringByAppendingPathComponent:@"crashes"]; }

/// reports.json stores the reporting preference, mirrored ids and memory markers under state_lock.
static NSObject *state_lock;
static SFMemRunawayTracker *mem_tracker;
static _Atomic int sf_crash_pending_read = 0;
/// Delay before clearing persisted `memory_runaway_pending` after live Cloud Trace pop: longer than core-ts's
/// `TRACE_EXPORT_MS` (3s) so delivery stays at-least-once (exiting within 10s may emit both live and next-launch spans
/// carrying the same `id=<hex>` for downstream dedup; processes surviving past 10s clear the marker off-thread).
static const int64_t SF_MEM_LIVE_CLEAR_DELAY_SEC = 10;

static NSMutableDictionary *state_read(void) {
  @synchronized(state_lock) {
    NSData *d = [NSData dataWithContentsOfFile:[sf_files_dir() stringByAppendingPathComponent:@"reports.json"]];
    NSDictionary *v = d ? sf_dict([NSJSONSerialization JSONObjectWithData:d options:0 error:nil]) : nil;
    return v ? v.mutableCopy : [NSMutableDictionary dictionary];
  }
}

static void state_change(void (^change)(NSMutableDictionary *state)) {
  @synchronized(state_lock) {
    NSMutableDictionary *state = state_read();
    [state removeObjectsForKeys:@[ @"account", @"sent" ]];
    change(state);
    NSData *d = [NSJSONSerialization dataWithJSONObject:state options:0 error:nil];
    [NSFileManager.defaultManager createDirectoryAtPath:sf_files_dir() withIntermediateDirectories:YES attributes:nil error:nil];
    [d writeToFile:[sf_files_dir() stringByAppendingPathComponent:@"reports.json"] atomically:YES];
  }
}

/// Whether reports go (reports.json's `reporting`), read once: the settings ask it as they are drawn.
static NSNumber *reporting_on;

static BOOL sf_reporting(void) {
  @synchronized(state_lock) {
    if (!reporting_on) {
      id on = state_read()[@"reporting"];
      reporting_on = @(on ? [on boolValue] : YES);
    }
    return reporting_on.boolValue;
  }
}

/// The kept reports, oldest first: {id, at, path, kept}.
static NSArray<NSDictionary *> *kept_reports(void) {
  NSMutableArray *out = [NSMutableArray array];
  for (NSString *name in [NSFileManager.defaultManager contentsOfDirectoryAtPath:sf_kept_dir() error:nil]) {
    if (![name hasSuffix:@".json"]) continue;
    NSString *path = [sf_kept_dir() stringByAppendingPathComponent:name];
    NSData *d = [NSData dataWithContentsOfFile:path];
    NSDictionary *k = d ? sf_dict([NSJSONSerialization JSONObjectWithData:d options:0 error:nil]) : nil;
    if (!k) {
      [NSFileManager.defaultManager removeItemAtPath:path error:nil];
      continue;
    }
    [out addObject:@{@"id" : [name stringByDeletingPathExtension], @"at" : @([k[@"at"] isKindOfClass:NSNumber.class] ? [k[@"at"] doubleValue] : 0), @"path" : path, @"kept" : k}];
  }
  [out sortUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) { return [a[@"at"] compare:b[@"at"]]; }];
  return out;
}

/// Keep each MetricKit report once, including those in pastDiagnosticPayloads.
static void sf_keep(NSString *kind, NSData *json, NSDate *at, double hang_ms, NSArray *sent) {
  NSDictionary *diagnostic = json ? sf_dict([NSJSONSerialization JSONObjectWithData:json options:0 error:nil]) : nil;
  NSString *rid = diagnostic ? sf_report_id(kind, diagnostic) : nil;
  if (!rid || [sent containsObject:rid]) return;
  NSString *path = [sf_kept_dir() stringByAppendingPathComponent:[rid stringByAppendingPathExtension:@"json"]];
  if ([NSFileManager.defaultManager fileExistsAtPath:path]) return;
  NSMutableDictionary *k = [@{@"kind" : kind, @"at" : @(floor((at ?: NSDate.date).timeIntervalSince1970 * 1000)), @"diagnostic" : diagnostic} mutableCopy];
  if (hang_ms > 0) k[@"hang_ms"] = @(hang_ms);
  [NSFileManager.defaultManager createDirectoryAtPath:sf_kept_dir() withIntermediateDirectories:YES attributes:nil error:nil];
  [[NSJSONSerialization dataWithJSONObject:k options:0 error:nil] writeToFile:path atomically:YES];
}

API_AVAILABLE(macos(12.0), ios(14.0))
static void keep_payloads(NSArray<MXDiagnosticPayload *> *payloads) {
  if (!sf_app_bundle() || !sf_reporting()) return;
  NSArray *sent = sf_array(state_read()[@"mirrored"]) ?: @[];
  for (MXDiagnosticPayload *payload in payloads) {
    for (MXCrashDiagnostic *c in payload.crashDiagnostics) sf_keep(@"crash", c.JSONRepresentation, payload.timeStampEnd, 0, sent);
    for (MXHangDiagnostic *h in payload.hangDiagnostics) {
      double ms = [h.hangDuration measurementByConvertingToUnit:NSUnitDuration.seconds].doubleValue * 1000;
      if (ms >= SF_HANG_MS) sf_keep(@"hang", h.JSONRepresentation, payload.timeStampEnd, ms, sent);
    }
  }
  NSArray *all = kept_reports();
  for (NSUInteger i = 0; i + SF_MOST < all.count; i++) [NSFileManager.defaultManager removeItemAtPath:all[i][@"path"] error:nil];
}

API_AVAILABLE(macos(12.0), ios(14.0))
@interface SFReports : NSObject <MXMetricManagerSubscriber>
@end

@implementation SFReports
- (void)didReceiveDiagnosticPayloads:(NSArray<MXDiagnosticPayload *> *)payloads {
  dispatch_async(reports_queue, ^{
    keep_payloads(payloads);
  });
}
@end

API_AVAILABLE(macos(12.0), ios(14.0))
static SFReports *subscriber;

static _Atomic uint64_t wd_pong = 0;
static _Atomic int wd_active = 0;
static mach_port_t wd_main_thread = MACH_PORT_NULL;
static dispatch_queue_t wd_queue;
static dispatch_source_t wd_timer;
static sf_wd_state wd_state;

static uint64_t sf_uptime_ms(void) { return clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000000ULL; }

/// Where the log stops growing: the file is moved to ui-hangs.log.1 (one kept) and a new one begun.
static const unsigned long long SF_HANG_LOG_MOST = 2ULL * 1024 * 1024;

/// A line in this device's own hang log, Library/Logs/<bundle id>/ui-hangs.log, whether or not reports are on. Nothing
/// here is sent. Written on a queue of its own, so the watchdog can write while the window thread is held.
static void sf_hang_local(NSString *line) {
  static dispatch_queue_t queue;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    queue = dispatch_queue_create("stillfail-hang-log", DISPATCH_QUEUE_SERIAL);
  });
  NSString *build = sf_string(NSBundle.mainBundle.infoDictionary[@"CFBundleVersion"]) ?: @"-";
  NSString *text = [NSString stringWithFormat:@"%@ build=%@ %@\n", sf_iso(floor(NSDate.date.timeIntervalSince1970 * 1000)), build, line];
  dispatch_async(queue, ^{
    NSFileManager *files = NSFileManager.defaultManager;
    NSURL *library = [files URLsForDirectory:NSLibraryDirectory inDomains:NSUserDomainMask].firstObject;
    NSString *dir = [[library.path stringByAppendingPathComponent:@"Logs"]
        stringByAppendingPathComponent:NSBundle.mainBundle.bundleIdentifier ?: @"mbui"];
    if (![files createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil]) return;
    NSString *path = [dir stringByAppendingPathComponent:@"ui-hangs.log"];
    if ([files attributesOfItemAtPath:path error:nil].fileSize >= SF_HANG_LOG_MOST) {
      NSString *older = [path stringByAppendingString:@".1"];
      [files removeItemAtPath:older error:nil];
      [files moveItemAtPath:path toPath:older error:nil];
    }
    FILE *f = fopen(path.fileSystemRepresentation, "a");
    if (!f) return;
    NSData *data = [text dataUsingEncoding:NSUTF8StringEncoding];
    fwrite(data.bytes, 1, data.length, f);
    fclose(f);
  });
}

/// Keep a hang marker for the next launch even if the app is force-quit during the deadlock.
static void sf_watchdog_record(uint64_t hang_ms) {
  uintptr_t addrs[64];
  size_t cap = SF_FRAMES < 64 ? (size_t)SF_FRAMES : 64;
  int leaf_slot = 0;
  size_t n = sf_wd_capture_addrs(wd_main_thread, addrs, cap, &leaf_slot);
  NSArray<NSDictionary *> *frames = sf_wd_symbolize_addrs(addrs, n, leaf_slot);
  NSMutableString *local = [NSMutableString stringWithFormat:@"watchdog: window thread held for %llu ms and still held", hang_ms];
  NSUInteger shown = frames.count < 8 ? frames.count : 8;
  for (NSUInteger i = 0; i < shown; i++) {
    NSDictionary *f = frames[i];
    NSString *sym = sf_string(f[@"symbol"]);
    if (sym && [f[@"symbol_offset"] isKindOfClass:NSNumber.class]) {
      [local appendFormat:@" | %@+0x%llx(%@+0x%llx)", f[@"binary"], [f[@"offset"] unsignedLongLongValue], sym,
                          [f[@"symbol_offset"] unsignedLongLongValue]];
    } else if (sym) {
      [local appendFormat:@" | %@+0x%llx(%@)", f[@"binary"], [f[@"offset"] unsignedLongLongValue], sym];
    } else {
      [local appendFormat:@" | %@+0x%llx", f[@"binary"], [f[@"offset"] unsignedLongLongValue]];
    }
  }
  // (said while it is still held: a hang that never ends, the app force-quit, leaves this line and no `hang` line after it)
  sf_hang_local(local);
  if (!sf_app_bundle() || !sf_reporting()) return;
  double at = floor(NSDate.date.timeIntervalSince1970 * 1000);
  NSString *rid = [[NSUUID.UUID.UUIDString stringByReplacingOccurrencesOfString:@"-" withString:@""] lowercaseString];
  NSMutableDictionary *kept = [@{@"kind" : @"watchdog_hang", @"at" : @(at), @"hang_ms" : @(hang_ms)} mutableCopy];
  if (frames.count) kept[@"frames"] = frames;
  // (the app that hung, as a MetricKit report says its own: the next start may be a newer one)
  NSDictionary *info = NSBundle.mainBundle.infoDictionary;
  if (sf_string(info[@"CFBundleShortVersionString"])) kept[@"app_version"] = info[@"CFBundleShortVersionString"];
  if (sf_string(info[@"CFBundleVersion"])) kept[@"app_build"] = info[@"CFBundleVersion"];
  NSString *path = [sf_kept_dir() stringByAppendingPathComponent:[rid stringByAppendingPathExtension:@"json"]];
  [NSFileManager.defaultManager createDirectoryAtPath:sf_kept_dir() withIntermediateDirectories:YES attributes:nil error:nil];
  NSData *data = [NSJSONSerialization dataWithJSONObject:kept options:0 error:nil];
  if (data) [data writeToFile:path atomically:YES];
  dispatch_async(reports_queue, ^{
    NSArray *all = kept_reports();
    for (NSUInteger i = 0; i + SF_MOST < all.count; i++) [NSFileManager.defaultManager removeItemAtPath:all[i][@"path"] error:nil];
  });
}

static void sf_watchdog_start(void) {
  wd_queue = dispatch_queue_create("stillfail-watchdog", DISPATCH_QUEUE_SERIAL);
  wd_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, wd_queue);
  dispatch_source_set_timer(wd_timer, dispatch_time(DISPATCH_TIME_NOW, 1 * NSEC_PER_SEC), 1 * NSEC_PER_SEC, 100 * NSEC_PER_MSEC);
  dispatch_source_set_event_handler(wd_timer, ^{
    int active = atomic_load(&wd_active);
    uint64_t pong = atomic_load(&wd_pong);
    int send_ping = 0;
    uint64_t hang_ms = 0;
    if (sf_wd_tick(&wd_state, active, sf_uptime_ms(), pong, &send_ping, &hang_ms)) {
      sf_watchdog_record(hang_ms);
    }
    if (send_ping) {
      uint64_t seq = wd_state.ping_seq;
      dispatch_async(dispatch_get_main_queue(), ^{
        atomic_store(&wd_pong, seq);
      });
    }
  });
  dispatch_resume(wd_timer);
}

#if !TARGET_OS_IPHONE
__attribute__((weak)) char *mb_core_shell_stats(size_t *out_len) {
  if (out_len) *out_len = 0;
  return NULL;
}
__attribute__((weak)) int mb_core_sample_js(int seconds, const char *path) {
  (void)seconds;
  (void)path;
  return 0;
}

/// Physical footprint past which macOS reports `MemoryRunaway` once per process (aligned with Android MemoryWatch).
static const uint64_t SF_MEM_LIMIT = 1536ULL * 1024 * 1024;
static const uint64_t SF_MEM_EVERY_SEC = 30;
static const int SF_MEM_WINDOW_SEC = 15;

static dispatch_queue_t mem_watch_queue;
static dispatch_source_t mem_watch_timer;

static uint64_t sf_phys_footprint(void) {
  task_vm_info_data_t info;
  mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
  if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&info, &count) != KERN_SUCCESS) return 0;
  return info.phys_footprint;
}

static int64_t sf_monotonic_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (int64_t)t.tv_sec * 1000 + (int64_t)(t.tv_nsec / 1000000);
}

static NSDictionary *sf_shell_stats_dict(void) {
  if (!mb_core_shell_stats) return nil;
  size_t len = 0;
  char *raw = mb_core_shell_stats(&len);
  if (!raw) return nil;
  NSData *d = [NSData dataWithBytesNoCopy:raw length:len freeWhenDone:YES];
  return sf_dict([NSJSONSerialization JSONObjectWithData:d options:0 error:nil]);
}

/// What Metal has allocated on the drawing device (`invar/packages/host`'s apple_render.m); none on a Mac without one.
static BOOL sf_render_metal_allocated(uint64_t *out) {
  id<MTLDevice> dev = mb_render_device();
  if (!dev) return NO;
  *out = (uint64_t)dev.currentAllocatedSize;
  return YES;
}

/// Sample shell, JS and native memory for the Cloud Trace summary when footprint reaches 1.5 GiB.
static void sf_mem_watch_start(void) {
  sf_metal_allocated = sf_render_metal_allocated;
  dispatch_queue_attr_t attr = dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_BACKGROUND, 0);
  mem_watch_queue = dispatch_queue_create("stillfail-memory", attr);
  mem_watch_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, mem_watch_queue);
  dispatch_source_set_timer(mem_watch_timer,
                            dispatch_time(DISPATCH_TIME_NOW, (int64_t)SF_MEM_EVERY_SEC * NSEC_PER_SEC),
                            SF_MEM_EVERY_SEC * NSEC_PER_SEC,
                            5 * NSEC_PER_SEC);
  dispatch_source_set_event_handler(mem_watch_timer, ^{
    uint64_t fpBefore = sf_phys_footprint();
    if (fpBefore < SF_MEM_LIMIT) return;
    dispatch_source_cancel(mem_watch_timer);
    mem_watch_timer = nil;
    if (!sf_reporting()) return;
    // Persist `memory_runaway_pending` immediately before walking Mach VM regions / malloc zones so an OOM kill
    // mid-snapshot still leaves the launch marker on disk, while preserving any un-reported previous-run state.
    NSString *runId = [[NSUUID.UUID.UUIDString.lowercaseString substringToIndex:8] copy];
    state_change(^(NSMutableDictionary *state) {
      sf_mem_runaway_begin(mem_tracker, state);
    });
    NSDictionary *nativeBefore = sf_native_mem_snapshot();
    NSString *triggerDetail = sf_memory_runaway_trace_summary(
        runId, fpBefore, fpBefore, 0, nil, nil, nil, nil, nativeBefore);
    state_change(^(NSMutableDictionary *state) {
      sf_mem_runaway_save_trigger(mem_tracker, state, triggerDetail);
    });
    NSDictionary *statsBefore = sf_shell_stats_dict();
    int64_t t0 = sf_monotonic_ms();
    NSString *tmpPath = [NSTemporaryDirectory() stringByAppendingPathComponent:
        [NSString stringWithFormat:@"stillfail-memory-runaway-%d.cpuprofile", (int)getpid()]];
    [NSFileManager.defaultManager removeItemAtPath:tmpPath error:nil];
    BOOL sampled = mb_core_sample_js ? (mb_core_sample_js(SF_MEM_WINDOW_SEC, tmpPath.UTF8String) != 0) : NO;
    if (!sampled) sleep((unsigned int)SF_MEM_WINDOW_SEC);
    int64_t ms = sf_monotonic_ms() - t0;
    if (ms < 1) ms = 1;
    uint64_t fpAfter = sf_phys_footprint();
    NSDictionary *nativeAfter = sf_native_mem_snapshot();
    NSDictionary *statsAfter = sf_shell_stats_dict();
    NSDictionary *jsHot = nil;
    if (sampled) {
      NSData *traceData = [NSData dataWithContentsOfFile:tmpPath];
      if (traceData) jsHot = sf_hottest_js(traceData);
    }
    [NSFileManager.defaultManager removeItemAtPath:tmpPath error:nil];
    NSString *fullDetail = sf_memory_runaway_trace_summary(
        runId, fpBefore, fpAfter, ms, statsBefore, statsAfter, jsHot, nativeBefore, nativeAfter);
    if (fullDetail.length) {
      state_change(^(NSMutableDictionary *state) {
        sf_mem_runaway_save_full(mem_tracker, state, fullDetail);
      });
    }
  });
  dispatch_resume(mem_watch_timer);
}
#endif

__attribute__((constructor)) static void reports_start(void) {
  reports_queue = dispatch_queue_create("stillfail-reports", DISPATCH_QUEUE_SERIAL);
  state_lock = [NSObject new];
  mem_tracker = [SFMemRunawayTracker new];
  // A bare Mach-O host test must leave no files and start no collectors.
  if (!sf_app_bundle()) return;
  dispatch_async(dispatch_get_main_queue(), ^{
    if (@available(macOS 12.0, iOS 14.0, *)) {
      if ([MXMetricManager class]) {
        subscriber = [SFReports new];
        [MXMetricManager.sharedManager addSubscriber:subscriber];
        NSArray *past = MXMetricManager.sharedManager.pastDiagnosticPayloads;
        dispatch_async(reports_queue, ^{
          keep_payloads(past);
        });
      }
    }
#if TARGET_OS_IPHONE
    atomic_store(&wd_active, UIApplication.sharedApplication.applicationState == UIApplicationStateActive ? 1 : 0);
    [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidBecomeActiveNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
      (void)n;
      atomic_store(&wd_active, 1);
    }];
    [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationWillResignActiveNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
      (void)n;
      atomic_store(&wd_active, 0);
    }];
    [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidEnterBackgroundNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
      (void)n;
      atomic_store(&wd_active, 0);
    }];
#else
    atomic_store(&wd_active, NSApp && NSApp.isActive ? 1 : 0);
    [NSNotificationCenter.defaultCenter addObserverForName:NSApplicationDidBecomeActiveNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
      (void)n;
      atomic_store(&wd_active, 1);
    }];
    [NSNotificationCenter.defaultCenter addObserverForName:NSApplicationDidResignActiveNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
      (void)n;
      atomic_store(&wd_active, 0);
    }];
    [NSNotificationCenter.defaultCenter addObserverForName:NSApplicationWillHideNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
      (void)n;
      atomic_store(&wd_active, 0);
    }];
#endif
    wd_main_thread = mach_thread_self();
    sf_watchdog_start();
#if !TARGET_OS_IPHONE
    sf_mem_watch_start();
#endif
  });
}

/// The latest new crash's and watchdog hang's Cloud Trace details `crash_pending` found, each taken once
/// (`sf_take_detail`); under state_lock.
static NSString *pending_crash_detail, *pending_hang_detail;

/// Return the crash, watchdog, memory and MetricKit hang bits once per launch.
static int32_t sf_scan_crash_pending_mask(void) {
  if (!sf_app_bundle() || !sf_reporting()) return 0;
  if (atomic_exchange(&sf_crash_pending_read, 1) != 0) return 0;
  NSArray *reports = kept_reports();
  SFPendingScan *scan;
  @synchronized(state_lock) {
    scan = sf_pending_scan(reports, state_read()[@"mirrored"]);
    pending_crash_detail = scan->crashDetail;
    pending_hang_detail = scan->hangDetail;
  }
  int32_t mask = scan->mask;
  // Give the core time to export its spans. An earlier exit leaves the files for the next launch.
  // Remove only the files in this scan. MetricKit can deliver new reports during the delay.
  if (reports.count) {
    NSArray *fresh = scan->fresh;
    NSArray *paths = [reports valueForKey:@"path"];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, SF_MEM_LIVE_CLEAR_DELAY_SEC * NSEC_PER_SEC), reports_queue, ^{
      state_change(^(NSMutableDictionary *state) {
        sf_mirrored_add(state, fresh);
      });
      for (NSString *path in paths) [NSFileManager.defaultManager removeItemAtPath:path error:nil];
    });
  }
  __block BOOL hadPending = NO;
  @synchronized(state_lock) {
    if (mem_tracker->triggeredThisRun) {
      hadPending = sf_mem_runaway_consume_launch(mem_tracker, nil);
    } else if ([state_read()[@"memory_runaway_pending"] boolValue]) {
      state_change(^(NSMutableDictionary *state) {
        hadPending = sf_mem_runaway_consume_launch(mem_tracker, state);
      });
    } else {
      mem_tracker->launchConsumed = YES;
    }
  }
  if (hadPending) mask |= 4;
  return mask;
}

// borrowed UTF-8 `(ptr, len)`, not NUL-terminated, as a string of its own ("" for none or for bytes not UTF-8)
static NSString *sf_ns_utf8(const void *p, int64_t len) {
  if (!p || len <= 0) return @"";
  return [[NSString alloc] initWithBytes:p length:(NSUInteger)len encoding:NSUTF8StringEncoding] ?: @"";
}

/// What the app tells (reports.mbt, as Android's Reports.tell): what it answers. The bar's timing is Android's alone
/// (placed, built, followed, decoded: 0).
static int32_t sf_tell(NSString *what, NSString *a, int32_t n, int32_t m) {
  if ([what isEqual:@"hello"]) return sf_app_bundle() ? 1 : 0;
  // app confirmed core started and normal first frame rendered (unblocks updater health commit on macOS)
  if ([what isEqual:@"boot_ready"]) {
#ifdef MB_SF_ON_BOOT_READY
    MB_SF_ON_BOOT_READY();
#endif
    return 1;
  }
  if ([what isEqual:@"reporting"]) {
    if (!sf_app_bundle()) return -1;
    return sf_reporting() ? 1 : 0;
  }
  // turned on (n 1) or off (0) in the settings
  if ([what isEqual:@"set_reporting"]) {
    if (!sf_app_bundle()) return 0;
    state_change(^(NSMutableDictionary *state) {
      state[@"reporting"] = @(n != 0);
      reporting_on = @(n != 0);
    });
    return 0;
  }
  // a long hang as the journal says it, for this device's own log (never sent)
  if ([what isEqual:@"hang_local"]) {
    sf_hang_local([@"hang: " stringByAppendingString:a]);
    return 1;
  }
  if ([what isEqual:@"bar_switch_ready"]) return sf_app_bundle() ? 1 : 0;
  if ([what isEqual:@"crash_pending"]) return sf_scan_crash_pending_mask();
  // what a hang summary says of the system (reports.pion's hang_summary_metric_params): its major version, whether
  // Low Power Mode is on (which may hold the display at 60 Hz), and its thermal state
  if ([what isEqual:@"os_major"]) return sf_os_major(NSProcessInfo.processInfo.operatingSystemVersion);
  if ([what isEqual:@"low_power"]) {
    if (@available(iOS 9.0, macOS 12.0, *)) return sf_low_power_said(YES, NSProcessInfo.processInfo.lowPowerModeEnabled);
    return sf_low_power_said(NO, NO);
  }
  // how hot the system says it runs (it slows the CPU and GPU as it grows), on Android's scale
  if ([what isEqual:@"thermal_status"]) return sf_thermal_status_said(YES, NSProcessInfo.processInfo.thermalState);
  // the theme the person chose, kept for the window's ground as the app next starts (sf_set_theme_pref): 1 taken
  if ([what isEqual:@"set_theme_pref"]) return sf_set_theme_pref(NSUserDefaults.standardUserDefaults, a);
  if ([what isEqual:@"theme_pref"]) return sf_theme_pref(NSUserDefaults.standardUserDefaults);
  // Comma's look as the prefs last said it (n 1 on, 0 off), kept for the next run's first frame (sf_set_comma_look)
  if ([what isEqual:@"set_comma_look"]) return sf_set_comma_look(NSUserDefaults.standardUserDefaults, n);
  if ([what isEqual:@"comma_look"]) return sf_comma_look(NSUserDefaults.standardUserDefaults);
  if ([what isEqual:@"set_last_workspace"]) return sf_set_last_workspace(NSUserDefaults.standardUserDefaults, a);
  if ([what isEqual:@"set_last_list_query"]) return sf_set_last_list_query(NSUserDefaults.standardUserDefaults, a);
  return 0;
}

static NSString *sf_take_detail(NSString *what) {
  BOOL crash = [what isEqual:@"native_crash"];
  if (crash || [what isEqual:@"watchdog_hang"]) {
    @synchronized(state_lock) {
      NSString *out = crash ? pending_crash_detail : pending_hang_detail;
      if (crash) pending_crash_detail = nil;
      else pending_hang_detail = nil;
      return out;
    }
  }
  if ([what isEqual:@"memory_runaway"]) {
    @synchronized(state_lock) {
      return sf_mem_runaway_take_launch_detail(mem_tracker);
    }
  }
  if ([what isEqual:@"memory_runaway_live"]) {
    NSString *out = nil;
    uint64_t gen = 0;
    @synchronized(state_lock) {
      out = sf_mem_runaway_take_live_detail(mem_tracker, &gen);
    }
    if (out.length > 0) {
      // Never block the render thread with reports.json disk I/O, and defer clearing until after core-ts's 3s trace
      // batch export window so an immediate OOM kill still falls back to next-launch reporting.
      dispatch_queue_t q = nil;
#if !TARGET_OS_IPHONE
      q = mem_watch_queue;
#endif
      if (!q) q = dispatch_get_global_queue(QOS_CLASS_UTILITY, 0);
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, SF_MEM_LIVE_CLEAR_DELAY_SEC * NSEC_PER_SEC), q, ^{
        state_change(^(NSMutableDictionary *state) {
          sf_mem_runaway_finish_live_clear(mem_tracker, state, gen);
        });
      });
    }
    return out;
  }
  return nil;
}

int64_t pion_sf_apple_tell(
    const void *what_ptr,
    int64_t what_len,
    const void *a_ptr,
    int64_t a_len,
    const void *b_ptr,
    int64_t b_len,
    int64_t n,
    int64_t m) {
  (void)b_ptr, (void)b_len;  // (no call reads `b`, as upstream's)
  @autoreleasepool {
    return (int64_t)sf_tell(sf_ns_utf8(what_ptr, what_len), sf_ns_utf8(a_ptr, a_len), (int32_t)n, (int32_t)m);
  }
}

char *pion_sf_apple_detail(const void *what_ptr, int64_t what_len) {
  @autoreleasepool {
    NSString *s = sf_take_detail(sf_ns_utf8(what_ptr, what_len));
    if (!s.length) return NULL;
    const char *utf8 = s.UTF8String;
    return utf8 ? strdup(utf8) : NULL;
  }
}
#endif
