// iOS's silent push for the Pion core (`STILLFAIL_CORE=pion`), 1:1 with the Hermes core's apple_core.mm
// (`mb_core_start` taking a push's core, `mb_core_start_alone`, `mb_core_stop_alone`, `mb_core_ask`, `push_from_core`,
// `asks_failed`, `mb_core_pushed`): what a push is about brought onto the device while the app is behind (invar's
// ios_app.m `didReceiveRemoteNotification` calls `mb_core_pushed`, whose weak no-op this replaces), over the one
// `core_api.h` core of the process (`pion/client-core`'s `core_pion.c`).
//
// One core a process: started for a push with no app's client yet (`mb_core_start_alone`), said to nobody until the
// app takes it (`stillfail_host_ios_core_start`, bound by `stillfail_host_glue.c` in `mb_core_start`'s place, which
// asks for its sign-in again: `client.syncAuth`), one that said `fatal` never taken but started anew; what a push asks
// goes on the UI's client under ids of its own (`STILLFAIL_PUSH_FIRST` on, below the microphone's), their answers
// handed to the push, never to the app, and answered as failed where the core stops first. `mb_core_pushed`: nothing
// before the device's first unlock (the core's files closed), the core told how long the app was away
// (`client.wake`), then `notice.bring`; `finish` called exactly once, on the main thread, after the core it started
// was stopped (off the main thread: its thread joined), `PUSH_BRING_NS` at most.
//
// Built for iOS (and, with `STILLFAIL_HOST_PUSHED_TEST`, on a Mac for `stillfail_host_pushed_apple_test.m`).
#import <Foundation/Foundation.h>
#include <TargetConditionals.h>

#if TARGET_OS_IPHONE || defined(STILLFAIL_HOST_PUSHED_TEST)

#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>


typedef void (*stillfail_core_message_fn)(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx);
/* `pion/client-core/packages/core_abi/native/core_api.h`, as `core_pion.c` answers it. */
extern void mb_core_start(const char *data_dir, const char *cloud_origin, int beta, stillfail_core_message_fn on_message,
                          void *ctx);
extern void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen);
extern void mb_core_stop(void);
/* invar's ios_app.m: the performance record's line (a weak no-op on a Mac: apple_render.m). */
extern void mb_perf_note(const char *text);
/* `stillfail_host_apple.m`: the core's files. */
extern const char *stillfail_host_apple_data_dir(void);

/// The ids of what a push asks (`mb_core_ask`): past the app's, before the microphone's.
#define STILLFAIL_PUSH_FIRST 2147483648.0
#define STILLFAIL_MIC_FIRST (2147483648.0 + 1073741824.0)
/// How long a push's work may take: iOS gives a woken app about 30 s, and suspends or ends one that has not said it is
/// done.
#ifndef STILLFAIL_PUSH_BRING_NS
#define STILLFAIL_PUSH_BRING_NS (25 * NSEC_PER_SEC)
#endif

static pthread_mutex_t g_alone_lock = PTHREAD_MUTEX_INITIALIZER;
static int g_running = 0;
static int g_alone = 0;  // started for a push (mb_core_start_alone), no app's yet; under g_alone_lock
static atomic_int g_dead = 0;
static _Atomic(stillfail_core_message_fn) g_app = NULL;  // the app's, once it took the core
static void *_Atomic g_app_ctx = NULL;

static pthread_mutex_t g_asks_lock = PTHREAD_MUTEX_INITIALIZER;
static NSMutableDictionary<NSNumber *, void (^)(int)> *g_asks;
static double g_next_ask = STILLFAIL_PUSH_FIRST;

// `json_id`: the id of what the core said, -1 where it names none in its head. Read within `len` alone (what the core
// hands over is no C string: nothing past it is read), its digits as a whole number.
static double pushed_json_id(const char *json, size_t len) {
  size_t head = len < 24 ? len : 24;
  for (size_t i = 0; i + 5 <= head; i++) {
    if (memcmp(json + i, "\"id\":", 5) != 0) continue;
    size_t at = i + 5;
    while (at < len && json[at] == ' ') at++;
    double id = 0;
    size_t digits = 0;
    for (; at < len && json[at] >= '0' && json[at] <= '9' && digits < 17; at++, digits++) id = id * 10 + (json[at] - '0');
    return digits > 0 ? id : -1;
  }
  return -1;
}

static int pushed_has(const char *json, size_t len, size_t within, const char *what) {
  size_t n = strlen(what), head = len < within ? len : within;
  for (size_t i = 0; i + n <= head; i++)
    if (memcmp(json + i, what, n) == 0) return 1;
  return 0;
}

// `push_from_core`: an answer to what a push asked, handed to it (`done(1)` where it answered well), never to the app.
static int pushed_from_core(const char *json, size_t len) {
  double id = pushed_json_id(json, len);
  if (id < STILLFAIL_PUSH_FIRST || id >= STILLFAIL_MIC_FIRST) return 0;
  void (^done)(int) = nil;
  pthread_mutex_lock(&g_asks_lock);
  done = g_asks[@(id)];
  if (done) [g_asks removeObjectForKey:@(id)];
  pthread_mutex_unlock(&g_asks_lock);
  if (done) done(pushed_has(json, len, 40, "\"ok\":"));
  return 1;
}

// `asks_failed`: what was asked and not answered, answered as failed: the core that would have is gone.
static void pushed_asks_failed(void) {
  NSDictionary<NSNumber *, void (^)(int)> *left;
  pthread_mutex_lock(&g_asks_lock);
  left = g_asks;
  g_asks = nil;
  pthread_mutex_unlock(&g_asks_lock);
  for (NSNumber *k in left) left[k](0);
}

// What the core says (its thread): an answer to a push's ask to it, else to the app once it took the core, else to
// nobody (a core started alone says nothing until the app takes it, which asks for its sign-in again).
static void pushed_core_said(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx) {
  (void)ctx;
  if (json && len >= 8 && memcmp(json, "{\"fatal\"", 8) == 0) {
    atomic_store_explicit(&g_dead, 1, memory_order_release);
  }
  if (json && pushed_from_core(json, len)) {
    return;
  }
  stillfail_core_message_fn app = atomic_load_explicit(&g_app, memory_order_acquire);
  if (app) app(json, len, bytes, blen, atomic_load_explicit(&g_app_ctx, memory_order_acquire));
}

static void pushed_set_app(stillfail_core_message_fn fn, void *ctx) {
  atomic_store_explicit(&g_app_ctx, ctx, memory_order_release);
  atomic_store_explicit(&g_app, fn, memory_order_release);
}

// (under g_alone_lock) `core_stop_now`: its thread joined, nothing reaches the app after, what a push asked failed.
static void pushed_stop_now_locked(void) {
  if (!g_running) return;
  mb_core_stop();
  pushed_set_app(NULL, NULL);
  atomic_store_explicit(&g_dead, 0, memory_order_release);
  g_running = 0;
  pushed_asks_failed();
}

// (under g_alone_lock, none running) `core_start_now`: one that could not start, or said `fatal` before it returned,
// stopped at once, so the next starts for real.
static void pushed_start_now_locked(const char *dir, const char *origin, int beta, stillfail_core_message_fn on_message,
                                    void *ctx) {
  pushed_set_app(on_message, ctx);
  atomic_store_explicit(&g_dead, 0, memory_order_release);
  mb_core_start(dir, origin, beta, pushed_core_said, NULL);
  g_running = 1;
  if (atomic_load_explicit(&g_dead, memory_order_acquire)) pushed_stop_now_locked();
}

/* The app's `mb_core_start` (`stillfail_host_glue.c` binds it on iOS): one started for a push the app's from now on,
 * unless it failed (it said so to no one), when one starts anew. */
void stillfail_host_ios_core_start(const char *data_dir, const char *cloud_origin, int beta,
                                   stillfail_core_message_fn on_message, void *ctx) {
  pthread_mutex_lock(&g_alone_lock);
  if (g_running && g_alone && on_message) {
    if (atomic_load_explicit(&g_dead, memory_order_acquire)) {
      pushed_stop_now_locked();
    } else {
      pushed_set_app(on_message, ctx);
      g_alone = 0;
      // (the push-started core may already have said its `{ id: 0, auth }` while nobody took it: said again now)
      static const char sync_auth[] = "{\"id\":0,\"call\":\"client.syncAuth\",\"params\":{}}";
      mb_core_send(sync_auth, sizeof sync_auth - 1, NULL, 0);
      pthread_mutex_unlock(&g_alone_lock);
      return;
    }
  }
  if (!g_running) pushed_start_now_locked(data_dir, cloud_origin ? cloud_origin : "", beta, on_message, ctx);
  pthread_mutex_unlock(&g_alone_lock);
}

/* The app's `mb_core_stop`. */
void stillfail_host_ios_core_stop(void) {
  pthread_mutex_lock(&g_alone_lock);
  pushed_stop_now_locked();
  g_alone = 0;
  pthread_mutex_unlock(&g_alone_lock);
}

// (under g_alone_lock) The core a push needs: the one running, else one with no app's client yet, which the app takes
// if it starts meanwhile; one started for a push that said `fatal` since (it answers nothing more) stopped, its thread
// joined, and started anew. 1 when one runs that has not died.
static int pushed_start_alone_locked(const char *data_dir, const char *cloud_origin, int beta) {
  if (g_running && g_alone && atomic_load_explicit(&g_dead, memory_order_acquire)) {
    pushed_stop_now_locked();
    g_alone = 0;
  }
  if (!g_running) {
    pushed_start_now_locked(data_dir, cloud_origin, beta, NULL, NULL);
    g_alone = g_running;
  }
  return g_running && !atomic_load_explicit(&g_dead, memory_order_acquire);
}

int mb_core_start_alone(const char *data_dir, const char *cloud_origin, int beta) {
  pthread_mutex_lock(&g_alone_lock);
  int running = pushed_start_alone_locked(data_dir, cloud_origin, beta);
  pthread_mutex_unlock(&g_alone_lock);
  return running;
}

// The push handled: the core started for it stopped, unless the app has taken it.
void mb_core_stop_alone(void) {
  pthread_mutex_lock(&g_alone_lock);
  if (g_running && g_alone) pushed_stop_now_locked();
  g_alone = 0;
  pthread_mutex_unlock(&g_alone_lock);
}

// Pushes being brought: the core started for them goes once the last is done. Counted, and the stop decided, under
// g_alone_lock with the start, so a push begun after the last one ended keeps the core its start found running: a stop
// queued by the one before sees it counted and leaves the core be.
static int g_pushes_bringing;

// A push's core taken and counted (`mb_core_start_alone`, `g_pushes_bringing++` as one): 1 when one runs.
static int pushed_bring_begin(const char *data_dir, const char *cloud_origin, int beta) {
  pthread_mutex_lock(&g_alone_lock);
  int running = pushed_start_alone_locked(data_dir, cloud_origin, beta);
  if (running) g_pushes_bringing++;
  pthread_mutex_unlock(&g_alone_lock);
  return running;
}

// A push done: the core started for pushes stopped where none is counted any more, unless the app has taken it.
static void pushed_bring_end(void) {
  pthread_mutex_lock(&g_alone_lock);
  if (g_pushes_bringing > 0) g_pushes_bringing--;
  if (g_pushes_bringing == 0) {
    if (g_running && g_alone) pushed_stop_now_locked();
    g_alone = 0;
  }
  pthread_mutex_unlock(&g_alone_lock);
}

// `call` asked of the core with `params` (JSON) on the UI's client under an id of a push's; `done(1)` when it answered
// well, `done(0)` when it failed or the core stopped first.
void mb_core_ask(const char *call, const char *params, void (^done)(int)) {
  double id;
  pthread_mutex_lock(&g_asks_lock);
  id = g_next_ask;
  g_next_ask = g_next_ask + 1 >= STILLFAIL_MIC_FIRST ? STILLFAIL_PUSH_FIRST : g_next_ask + 1;
  if (!g_asks) g_asks = [NSMutableDictionary dictionary];
  g_asks[@(id)] = [done copy];
  pthread_mutex_unlock(&g_asks_lock);
  NSString *json = [NSString stringWithFormat:@"{\"id\":%.0f,\"call\":\"%s\",\"params\":%s}", id, call, params];
  pthread_mutex_lock(&g_alone_lock);
  int running = g_running && !atomic_load_explicit(&g_dead, memory_order_acquire);
  if (running) mb_core_send(json.UTF8String, strlen(json.UTF8String), NULL, 0);
  pthread_mutex_unlock(&g_alone_lock);
  if (!running) pushed_asks_failed();
}

// Whether the core's files can be read: not before the device's first unlock, when a core started would find its
// database and Keychain closed and take them for empty. An empty directory has no account to bring anything for.
static BOOL pushed_files_open(const char *dir) {
  NSString *root = @(dir);
  NSDirectoryEnumerator<NSString *> *files = [NSFileManager.defaultManager enumeratorAtPath:root];
  for (NSString *name in files) {
    if (![files.fileAttributes.fileType isEqualToString:NSFileTypeRegular] || files.fileAttributes.fileSize == 0) continue;
    int fd = open([root stringByAppendingPathComponent:name].fileSystemRepresentation, O_RDONLY);
    if (fd < 0) return NO;
    char byte;
    ssize_t got = read(fd, &byte, 1);
    close(fd);
    return got == 1;
  }
  return NO;
}

static NSString *pushed_json_of(NSDictionary *value) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
  return data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"{}";
}

// What a push is about, onto the device (`notice.bring`, as Android's Push.java): the core told how long the app was
// away first, since its connections likely went while it was frozen. Replaces ios_app.m's weak one.
void mb_core_pushed(NSString *workspace, NSString *station, NSString *session, NSString *seq, double away, void (^finish)(BOOL)) {
  const char *dir = stillfail_host_apple_data_dir();
  if (!pushed_files_open(dir)) {
    mb_perf_note("push: bring skipped, files closed");
    finish(NO);
    return;
  }
  const char *cloud = getenv("MBUI_CLOUD");
  if (!cloud || !*cloud) {
    id env = NSBundle.mainBundle.infoDictionary[@"MBUIEnvironment"];
    id val = [env isKindOfClass:NSDictionary.class] ? env[@"MBUI_CLOUD"] : nil;
    if ([val isKindOfClass:NSString.class] && [val length] > 0) cloud = [val UTF8String];
  }
  const char *beta = getenv("MBUI_BETA");
  if (!pushed_bring_begin(dir, cloud && *cloud ? cloud : "https://app.still.fail", beta && !strcmp(beta, "1"))) {
    finish(NO);
    return;
  }
  uint64_t began = clock_gettime_nsec_np(CLOCK_MONOTONIC);
  __block BOOL ended = NO;
  void (^end)(BOOL, const char *) = ^(BOOL brought, const char *how) {
    if (ended) return;
    ended = YES;
    char line[80];
    snprintf(line, sizeof line, "push: bring %s %.0f ms", how, (clock_gettime_nsec_np(CLOCK_MONOTONIC) - began) / 1e6);
    mb_perf_note(line);
    // (stopping waits for the core's thread: off the main thread, the handler called once its files are let go)
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
      pushed_bring_end();
      dispatch_async(dispatch_get_main_queue(), ^{ finish(brought); });
    });
  };
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, STILLFAIL_PUSH_BRING_NS), dispatch_get_main_queue(), ^{ end(NO, "timed out"); });
  NSMutableDictionary *bring = [@{@"station" : [NSString stringWithFormat:@"%@/%@", workspace, station], @"session" : session} mutableCopy];
  NSCharacterSet *notDigits = NSCharacterSet.decimalDigitCharacterSet.invertedSet;
  if (seq.length && [seq rangeOfCharacterFromSet:notDigits].location == NSNotFound) bring[@"seq"] = @(seq.longLongValue);
  NSString *params = pushed_json_of(bring);
  void (^ask_bring)(void) = ^{
    mb_core_ask("notice.bring", params.UTF8String, ^(int ok) {
      dispatch_async(dispatch_get_main_queue(), ^{ end(ok != 0, ok ? "done" : "failed"); });
    });
  };
  if (away < 0) {
    ask_bring();
    return;
  }
  mb_core_ask("client.wake", pushed_json_of(@{@"away" : @(away), @"station" : bring[@"station"]}).UTF8String, ^(int ok) {
    (void)ok;
    dispatch_async(dispatch_get_main_queue(), ask_bring);
  });
}

#endif
