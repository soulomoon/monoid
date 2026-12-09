// The still.fail client core in Hermes, for the macOS and iOS hosts (core_api.h): the same engine
// still.fail's Android app runs it in (React Native 0.81.4's Hermes, its JSI; apps/android/core/src/main/cpp/engine.cpp,
// whose loop this is, without JNI), on the same Rust shell (client/shell), the same bytecode (core.hbc: scripts/core.sh
// hermes). Built by scripts/core.sh engine into out/core/<target>/libmbui_core.a (Objective-C++, ARC), which the apps
// with the core link with Hermes's framework (scripts/core.sh hermes-apple fetches it).
//
// One thread runs the core, with 8 MB of stack (the core's parsers recurse; Android's engine gives Hermes the same): the
// runtime, its tasks (what the UI says, the shell's answers, the host's own answers) in order, its timers on
// CLOCK_MONOTONIC (which on Apple's systems goes on while the machine sleeps, as Android's CLOCK_BOOTTIME: a 10 s wait
// begun before a sleep is over after it), and the microtasks drained after each.
//
// The script's `__native` is still.fail's HermesNative (hosts/hermes-globals.ts; bytes as ArrayBuffers both ways), its calls
// going to the shell (HTTP, still.fail cloud's socket, files and the accounts' SQLite, TCP, iroh), whose answers come
// from its threads and are posted here as tasks. What only an app can do is not the shell's: `listen.*` (a login's
// loopback listener) is answered here, on apple_listen.m; `secure.*` here too (the Keychain, or files for a build that
// can't use it). A JS error that escapes, or a bug the core reports, ends the core as on Android: `{"fatal": …}` to the
// UI, and the host starts another.
#import <Foundation/Foundation.h>
#import <AVFoundation/AVFoundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>
#include <pthread.h>
#include <sys/sysctl.h>
#include <unistd.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <algorithm>
#include <cmath>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <atomic>
#include <chrono>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include <hermes/hermes.h>
#include <jsi/jsi.h>

#include "core_api.h"
#include "listen_api.h"
#include "electron_sealed.h"
#include "apple_collate.h"
#include "engine/fatal.h"
#include "engine/ready_queue.h"

namespace jsi = facebook::jsi;

extern "C" {
typedef void (*sf_complete)(void *, uint64_t, const uint8_t *, size_t, const uint8_t *, size_t, const uint8_t *, size_t, uint8_t);
void *sf_shell_start(const char *data_dir, sf_complete complete, void *ctx);
void sf_shell_call(const void *shell, uint64_t id, const char *op, const uint8_t *json, size_t json_len, const uint8_t *bytes, size_t bytes_len, uint8_t has_bytes);
uint8_t *sf_shell_call_sync(const void *shell, const char *op, const uint8_t *json, size_t json_len, size_t *out_len);
void sf_free(uint8_t *ptr, size_t len);
void sf_shell_stop(void *shell);
void sf_shell_set_say(const void *shell, void (*say)(void *, const uint8_t *, size_t, const uint8_t *, size_t), void *ctx);
void sf_shell_set_media(const void *shell, uint8_t (*media)(void *, uint64_t, uint8_t, uint8_t, uint64_t, uint64_t, const uint8_t *, size_t), void *ctx);
uint8_t sf_shell_screen_ack(const void *shell, uint64_t call, double ts);
uint8_t sf_shell_screen_ack_wait(const void *shell, uint64_t call, double ts, uint32_t wait_us);
uint8_t sf_shell_screen_input(const void *shell, uint64_t call, const uint8_t *json, size_t len);
uint8_t *sf_shell_stats(size_t *out_len);
int32_t sf_utc_offset_min(double at_ms);
}

// Whether the device's performance record is kept (ios_app.m's, the person's 性能记录): the core's thread then times
// each of its tasks by what it was (perf_task). None kept where the host has none (these defaults: a Mac, a test).
extern "C" __attribute__((weak)) int mb_perf_on(void) { return 0; }
// A line into the performance record (ios_app.m), where the host keeps one.
extern "C" __attribute__((weak)) void mb_perf_note(const char *text) { (void)text; }
// Held picked files (ios_app.m): weak fallbacks for hosts that read every picked file whole.
extern "C" __attribute__((weak)) int mb_host_picked_read(int32_t file, int64_t start, int64_t end, uint8_t **out, size_t *out_len) {
  (void)file;
  (void)start;
  (void)end;
  (void)out;
  (void)out_len;
  return -1;
}
extern "C" __attribute__((weak)) int mb_host_picked_hash(int32_t file, char out_hex[65]) {
  (void)file;
  (void)out_hex;
  return -1;
}
extern "C" __attribute__((weak)) void mb_host_picked_release(int32_t file) { (void)file; }
// MBUI_PROBE_JS's seconds (probe_js, below), 0 none.
static int probe_js_seconds(void) {
  static const int s = getenv("MBUI_PROBE_JS") ? atoi(getenv("MBUI_PROBE_JS")) : 0;
  return s;
}
// Whether the core's thread times its tasks by what they were: the record kept, or MBUI_PROBE (its `PROBE core js:`
// line every 5 s, probe_taps: on a Mac, which keeps no record, the only way to see what the core is busy with).
static bool core_timed(void) {
  static const bool probe = getenv("MBUI_PROBE") != nullptr;
  return probe || mb_perf_on() != 0;
}

#if TARGET_OS_IPHONE
static const char *const kOS = "ios";
#else
static const char *const kOS = "macos";
#endif

namespace {

double clock_ms(clockid_t c) {
  timespec t{};
  clock_gettime(c, &t);
  return double(t.tv_sec) * 1000.0 + double(t.tv_nsec) / 1e6;
}

/// The timers' clock: on Darwin CLOCK_MONOTONIC counts the time asleep too.
double timer_ms() { return clock_ms(CLOCK_MONOTONIC); }

/// While the performance record is kept: what the core's thread spent its time on, by what each task was (`app:<call>`
/// or `app:sub <topic>`, asked by the app; `shell:<op>`, the shell's answer to what the core asked of it; `timer`; `say`,
/// what the shell said itself; `task` else), each its count and ms, since mb_core_tap_line last took them. The task
/// running's what is set as it starts (core thread); the shell's ops by the id they were asked with, until answered.
struct PerfTasks {
  std::mutex mutex;
  std::unordered_map<std::string, std::pair<long, double>> by;
};
PerfTasks perf_tasks;
std::string perf_task = "task";
std::unordered_map<uint64_t, std::string> perf_ops;

void perf_tally(const std::string &what, double ms) {
  std::lock_guard<std::mutex> lock(perf_tasks.mutex);
  auto &e = perf_tasks.by[what];
  e.first += 1;
  e.second += ms;
}

/// The name of what the app asks in `json` (`{"id":…,"call":"name",…}` or `{"id":…,"subscribe":{"topic":"name",…}}`),
/// looked for as text: not parsed, the core does that.
std::string perf_asked(const std::string &json) {
  auto at = [&](const char *key) -> std::string {
    size_t k = json.find(key);
    if (k == std::string::npos) return "";
    k += strlen(key);
    size_t e = json.find('"', k);
    return e == std::string::npos ? "" : json.substr(k, std::min<size_t>(e - k, 60));
  };
  std::string call = at("\"call\":\"");
  if (!call.empty()) return "app:" + call;
  std::string topic = at("\"topic\":\"");
  if (!topic.empty()) return "app:sub " + topic;
  return json.find("\"unsubscribe\"") != std::string::npos ? "app:unsubscribe" : "app:?";
}

/// A JSON string literal of `s` (for `{"fatal": …}`).
std::string quote(const std::string &s) {
  std::string out = "\"";
  for (unsigned char c : s) {
    switch (c) {
      case '"': out += "\\\""; break;
      case '\\': out += "\\\\"; break;
      case '\n': out += "\\n"; break;
      case '\r': out += "\\r"; break;
      case '\t': out += "\\t"; break;
      default:
        if (c < 0x20) {
          char buf[8];
          snprintf(buf, sizeof buf, "\\u%04x", c);
          out += buf;
        } else out += char(c);
    }
  }
  return out + "\"";
}

/// Bytes the runtime keeps as its script.
class Bytes : public jsi::Buffer {
 public:
  explicit Bytes(std::string data) : data_(std::move(data)) {}
  size_t size() const override { return data_.size(); }
  const uint8_t *data() const override { return reinterpret_cast<const uint8_t *>(data_.data()); }

 private:
  std::string data_;
};

/// What the shell answers through. Stopping the shell (tokio's shutdown_background) does not wait for what it is
/// doing, so an answer can come after the core is gone: the shell holds this, not the core, and stopping closes it
/// under its lock (as the Android engine's Gate). Never freed: a few bytes per restart.
struct Gate {
  std::mutex mutex;
  bool open = true;
};

using Task = std::function<void(jsi::Runtime &)>;

/// The one core. `queue` and `stopping` under `mutex`; the rest is the core thread's, but for what
/// mb_core_start sets before the thread starts and mb_core_stop reads after it ended.
struct Core {
  pthread_t thread{};
  bool running = false;
  Gate *gate = nullptr;
  void *shell = nullptr;
  std::mutex mutex;
  std::condition_variable wake;
  ReadyQueue<Task> queue;
  bool stopping = false;
  std::atomic<bool> dead{false};  // set from any thread (fatalNoThrow)
  std::atomic<mb_core_message_fn> on_message{nullptr};  // set after ctx: a core started for a push is taken while it runs
  bool alone = false;  // started for a push (mb_core_start_alone), no app's yet; under alone_mutex
  int alone_users = 0; // active push leases holding the core; under alone_mutex
  void *ctx = nullptr;
  std::string dataDir, cloud;
  bool beta = false;
  double client = 1;  // the UI's, as `connect` gave it (the core's thread)
};

Core C;

bool screen_mic_from_core(const char *json, size_t len);
bool push_from_core(const char *json, size_t len);

void say(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  // (the answers to the microphone's own calls are not the app's: screen_mic_from_core)
  if (screen_mic_from_core(json, len)) return;
  // (nor those to a push's: mb_core_ask)
  if (push_from_core(json, len)) return;
  if (mb_core_message_fn on_message = C.on_message.load(std::memory_order_acquire)) on_message(json, len, bytes, blen, C.ctx);
}

/// `{"fatal": …}` (cut to 256 bytes) with nothing allocated, straight to the app (a fatal is no push's or microphone's
/// answer).
void say_fatal_fixed(const char *reason) noexcept {
  if (!reason || !*reason) reason = "the core failed";
  char buf[256];
  size_t n = sf_fatal_json(buf, sizeof buf, reason);
  fprintf(stderr, "[core] fatal: %s\n", reason);
  if (mb_core_message_fn on_message = C.on_message.load(std::memory_order_acquire)) on_message(buf, n, nullptr, 0, C.ctx);
}

/// The core ended (any thread, under any shortage): said from a fixed buffer, once (as engine.cpp's fatalNoThrow).
void fatalNoThrow(const char *reason) noexcept {
  if (C.dead.exchange(true)) return;
  say_fatal_fixed(reason);
}

/// The core ended with `reason`, said in full; where that cannot be allocated, as fatalNoThrow says it.
void fatal(const char *reason) noexcept {
  if (C.dead.exchange(true)) return;
  if (!reason || !*reason) reason = "the core failed";
  bool said = sf_guard([&] {
    fprintf(stderr, "[core] fatal: %s\n", reason);
    std::string json = "{\"fatal\":" + quote(reason) + "}";
    say(json.data(), json.size(), nullptr, 0);
  }, [](const char *) {});
  if (!said) say_fatal_fixed(reason);
}

void fatal(const std::string &reason) noexcept { fatal(reason.c_str()); }

/// A task for the core's thread, in order with the others; from any thread. Dropped once the core is stopping.
void post(Task task) {
  {
    std::lock_guard<std::mutex> lock(C.mutex);
    if (C.stopping || !C.running) return;
    C.queue.post(std::move(task), timer_ms());
  }
  C.wake.notify_one();
}

jsi::Object stillfail(jsi::Runtime &rt) { return rt.global().getPropertyAsObject(rt, "__stillfail"); }

jsi::Object array_buffer(jsi::Runtime &rt, const void *data, size_t size) {
  jsi::Object buffer = rt.global().getPropertyAsFunction(rt, "ArrayBuffer").callAsConstructor(rt, double(size)).asObject(rt);
  if (size > 0) std::memcpy(buffer.getArrayBuffer(rt).data(rt), data, size);
  return buffer;
}

/// MB_CORE_TRACE=1: each operation and its answer on stderr.
bool tracing() {
  static int on = -1;
  if (on < 0) on = getenv("MB_CORE_TRACE") != nullptr;
  return on != 0;
}

/// An answer to the core's call `id` (the shell's, or the host's own): a task. `error` empty when it succeeded.
void completed(uint64_t id, std::string json, std::string error, std::string bytes, bool has_bytes) {
  if (tracing())
    fprintf(stderr, "[core trace] <- %llu %s%s\n", (unsigned long long)id,
            error.empty() ? json.substr(0, 120).c_str() : ("error " + error).c_str(),
            has_bytes ? (" +" + std::to_string(bytes.size()) + " bytes").c_str() : "");
  post([id, json = std::move(json), error = std::move(error), bytes = std::move(bytes), has_bytes](jsi::Runtime &rt) {
    if (!perf_ops.empty()) {
      auto op = perf_ops.find(id);
      if (op != perf_ops.end()) {
        perf_task = "shell:" + op->second;
        perf_ops.erase(op);
      }
    }
    jsi::Value j = error.empty() ? jsi::Value(jsi::String::createFromUtf8(rt, json)) : jsi::Value::null();
    jsi::Value e = error.empty() ? jsi::Value::null() : jsi::Value(jsi::String::createFromUtf8(rt, error));
    jsi::Value b = has_bytes ? jsi::Value(array_buffer(rt, bytes.data(), bytes.size())) : jsi::Value::undefined();
    jsi::Object sf = stillfail(rt);
    sf.getPropertyAsFunction(rt, "complete").callWithThis(rt, sf, jsi::Value(double(id)), j, e, b);
  });
}

/// (on the shell's threads, from Rust: nothing thrown may leave it; an answer that cannot be kept ends the core)
void on_complete(void *ctx, uint64_t id, const uint8_t *json, size_t jl, const uint8_t *error, size_t el, const uint8_t *bytes, size_t bl, uint8_t has) noexcept {
  auto *gate = static_cast<Gate *>(ctx);
  sf_guard([&] {
    std::lock_guard<std::mutex> lock(gate->mutex);
    if (!gate->open) return;
    sf_guard([&] {
      completed(id, std::string(reinterpret_cast<const char *>(json), jl), std::string(reinterpret_cast<const char *>(error), el),
                has ? std::string(reinterpret_cast<const char *>(bytes), bl) : std::string(), has != 0);
    }, [](const char *what) { fatalNoThrow(what); });
  }, [](const char *) {});
}

/// What the shell says to the app itself (a remote screen's picture and sound: client/shell `istream.tap`), from its
/// threads, as the core says it; nothing once the core is stopping.
/// (from Rust: nothing thrown may leave it)
void shell_say(void *ctx, const uint8_t *json, size_t jl, const uint8_t *bytes, size_t bl) noexcept {
  auto *gate = static_cast<Gate *>(ctx);
  sf_guard([&] {
    std::lock_guard<std::mutex> lock(gate->mutex);
    if (!gate->open) return;
    say(reinterpret_cast<const char *>(json), jl, bytes, bl);
  }, [](const char *) {});
}

/// Where a remote screen's records are offered before they are said (mb_core_route_media): the app's host's.
std::atomic<mb_core_media_fn> media_take{nullptr};

/// A remote screen's record the shell reads itself, offered to the app's host first (client/shell `Media`): whether it
/// took it (decoded, played and acknowledged there; nothing said); nothing once the core is stopping.
/// (from Rust: nothing thrown may leave it; a record that could not be offered is the app's queue's, as untaken)
uint8_t shell_media(void *ctx, uint64_t call, uint8_t kind, uint8_t key, uint64_t seq, uint64_t ts, const uint8_t *bytes, size_t len) noexcept {
  mb_core_media_fn take = media_take.load(std::memory_order_acquire);
  if (!take) return 0;
  auto *gate = static_cast<Gate *>(ctx);
  uint8_t took = 0;
  sf_guard([&] {
    std::lock_guard<std::mutex> lock(gate->mutex);
    if (!gate->open) return;
    took = take(call, kind, key, seq, ts, bytes, len) ? 1 : 0;
  }, [](const char *) {});
  return took;
}

}  // namespace

void mb_core_route_media(mb_core_media_fn take) { media_take.store(take, std::memory_order_release); }

// ── the host's own answers, from Objective-C ──

static NSData *const_json(const char *s) { return [NSData dataWithBytes:s length:strlen(s)]; }

static std::string std_of(NSData *d) { return d ? std::string(static_cast<const char *>(d.bytes), d.length) : std::string(); }

// An answer, later on the core's thread, as the shell's come.
// From GCD's blocks and the host's threads: an answer that cannot be kept ends the core, nothing thrown out of it.
static void answer_later(double cid, NSData *json, NSString *error, NSData *bytes) {
  sf_guard([&] {
    completed(uint64_t(cid), error ? std::string() : std_of(json), error ? std::string(error.UTF8String ?: "error") : std::string(),
              std_of(bytes), !error && bytes != nil);
  }, [](const char *what) { fatalNoThrow(what); });
}

// ── secure.* (still.fail hosts/bridge.ts; Android's Keystore) ──
//   secure.get {key, user, reason} → {} + the bytes, or {none: true}; secure.set {key, user} + the bytes → {};
//   secure.delete {key} → {}; secure.ask {reason} → {} once the person said yes; secure.past {key} → {sizes} + the
//   bytes, a `user: false` key's values kept before accounts named the home (past_accounts), newest first.
// What the core keeps out of the files it syncs (the lock's signing seed, a vault's key): in the Keychain, as a
// generic password per data directory and key, readable once the device is unlocked after a restart and never with a
// Keychain dialog (none can be answered on a station's locked screen: it fails instead). MBUI_KEYS_IN_FILES=1 keeps
// them as files of `<data>/secure` instead (0600), for unsigned development builds on macOS, which a Keychain item made
// by one build would ask about when the next build reads it. (The iOS simulator's Keychain needs no signing beyond the
// ad hoc one: there it is the Keychain.)
// `user` (a vault's box key): given only once the person said yes to the system's prompt (LocalAuthentication's
// device owner policy: Touch ID, Face ID or the device's password, the core's `reason` in it), as still.fail's Electron
// app gave its own after Touch ID. The prompt is a gate before the Keychain, not the Keychain's access control: that is
// the data protection keychain's, which on macOS takes an entitlement a Developer ID app has only with a provisioning
// profile. A `user` value is kept under an account (a file) of its own, so it is read only as it was kept. Keeping one
// asks nobody, but needs the device's password set (else nothing could ask for it later: no_device_lock). The person
// takes their time: what asks is done off the core's thread, one prompt at a time (person_queue).

static NSString *secure_dir;

// A key's file under MBUI_KEYS_IN_FILES: its UTF-8 in hex, `.user` after a `user` one's.
static NSString *secure_path(NSString *key, BOOL user) {
  NSMutableString *hex = [NSMutableString string];
  NSData *k = [key dataUsingEncoding:NSUTF8StringEncoding];
  const uint8_t *b = static_cast<const uint8_t *>(k.bytes);
  for (NSUInteger i = 0; i < k.length; i++) [hex appendFormat:@"%02x", b[i]];
  if (user) [hex appendString:@".user"];
  return [secure_dir stringByAppendingPathComponent:hex];
}

static BOOL keys_in_files(void) {
  const char *v = getenv("MBUI_KEYS_IN_FILES");
  return v && *v && strcmp(v, "0") != 0;
}

// (kSecUseAuthenticationUIFail, deprecated for LAContext.interactionNotAllowed, is what also keeps macOS's legacy
// keychain from asking whether this build may read an item another build made: kept, as it was with JavaScriptCore)
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static NSMutableDictionary *keychain_item(NSString *account) {
  return [@{
    (id)kSecClass : (id)kSecClassGenericPassword,
    (id)kSecAttrService : @"fail.still.mbui.core",
    (id)kSecAttrAccount : account,
    (id)kSecUseAuthenticationUI : (id)kSecUseAuthenticationUIFail,
  } mutableCopy];
}
#pragma clang diagnostic pop

// A path as it is in the Keychain's accounts: without the /private an iOS path may come with.
static NSString *unprivate(NSString *path) {
  return [path hasPrefix:@"/private/"] ? [path substringFromIndex:8] : path;
}

// The data directory as an account names it: from the home directory on ("~/Library/…"), as iOS moves an app's home
// (…/Containers/Data/Application/<UUID>) when it updates the app; else its whole path.
static NSString *secure_dir_named(void) {
  NSString *home = unprivate(NSHomeDirectory());
  NSString *dir = unprivate(secure_dir);
  return [dir hasPrefix:[home stringByAppendingString:@"/"]] ? [@"~" stringByAppendingString:[dir substringFromIndex:home.length]] : dir;
}

static NSString *account_tail(NSString *key, BOOL user) {
  return [NSString stringWithFormat:@"\n%@%@", key, user ? @"\nuser" : @""];
}

static NSMutableDictionary *keychain_query(NSString *key, BOOL user) {
  return keychain_item([secure_dir_named() stringByAppendingString:account_tail(key, user)]);
}

// The accounts `key` was kept under before they named the data directory from the home on (its whole path), newest
// first: this home's, and (iOS) an earlier install's, whose home iOS has moved since: a path that is this one's from
// the home on, under another …/Containers/Data/Application/<UUID>.
static NSArray<NSString *> *past_accounts(NSString *key, BOOL user) {
  NSString *tail = account_tail(key, user);
  NSString *dir = unprivate(secure_dir), *named = secure_dir_named();
  NSMutableDictionary *q = keychain_item(@"");
  [q removeObjectForKey:(id)kSecAttrAccount];
  q[(id)kSecReturnAttributes] = @YES;
  q[(id)kSecMatchLimit] = (id)kSecMatchLimitAll;
  CFTypeRef out = NULL;
  if (SecItemCopyMatching((__bridge CFDictionaryRef)q, &out) != errSecSuccess) return @[];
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

// The value under `account`, not asking anyone: nil when none is, or it can't be read.
static NSData *account_value(NSString *account) {
  NSMutableDictionary *q = keychain_item(account);
  q[(id)kSecReturnData] = @YES;
  q[(id)kSecMatchLimit] = (id)kSecMatchLimitOne;
  CFTypeRef out = NULL;
  return SecItemCopyMatching((__bridge CFDictionaryRef)q, &out) == errSecSuccess ? (__bridge_transfer NSData *)out : nil;
}

// What was kept under `key` before (past_accounts), newest first: what a `user: false` one may be, the core picking
// (the lock's signing key: the one the lock names).
static NSArray<NSData *> *kept_past(NSString *key, BOOL user) {
  NSMutableArray<NSData *> *values = [NSMutableArray array];
  if (keys_in_files()) return values;
  for (NSString *a in past_accounts(key, user)) {
    NSData *v = account_value(a);
    if (v) [values addObject:v];
  }
  return values;
}

// A key still.fail's desktop app (Electron's) kept, where this app is built in its place and so keeps its data where
// that one did (src/sfcore/apple_engine.m: <that app's userData>/core): its file in userData/sealed, opened with the
// password Electron's safeStorage keeps in the Keychain ("<app> Safe Storage", the userData's name being the app's),
// which this app reads unasked as its designated requirement is that app's; asked about otherwise, it is not read
// (kSecUseAuthenticationUIFail) and the key is none (electron_sealed.h). nil when there is none, or it was kept with
// the other `user`.
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static NSData *electron_sealed(NSString *key, BOOL user) {
  NSString *user_data = [[secure_dir stringByDeletingLastPathComponent] stringByDeletingLastPathComponent];
  NSString *file = [[user_data stringByAppendingPathComponent:@"sealed"] stringByAppendingPathComponent:electron_sealed_name(key)];
  NSData *blob = [NSData dataWithContentsOfFile:file];
  if (!blob) return nil;
  NSDictionary *q = @{
    (id)kSecClass : (id)kSecClassGenericPassword,
    (id)kSecAttrService : [user_data.lastPathComponent stringByAppendingString:@" Safe Storage"],
    (id)kSecReturnData : @YES,
    (id)kSecMatchLimit : (id)kSecMatchLimitOne,
    (id)kSecUseAuthenticationUI : (id)kSecUseAuthenticationUIFail,
  };
  CFTypeRef out = NULL;
  if (SecItemCopyMatching((__bridge CFDictionaryRef)q, &out) != errSecSuccess) return nil;
  NSData *password = (__bridge_transfer NSData *)out;
  return electron_sealed_open(blob, password, user);
}
#pragma clang diagnostic pop

// `value` kept under `key` (`user`'s or not): nil once done, else why not.
static NSString *kept_set(NSString *key, BOOL user, NSData *value) {
  if (keys_in_files()) {
    NSString *path = secure_path(key, user);
    [[NSFileManager defaultManager] createDirectoryAtPath:secure_dir withIntermediateDirectories:YES
                                               attributes:@{NSFilePosixPermissions : @0700} error:nil];
    if (![value writeToFile:path options:NSDataWritingAtomic error:nil]) return @"secure.set: not written";
    [[NSFileManager defaultManager] setAttributes:@{NSFilePosixPermissions : @0600} ofItemAtPath:path error:nil];
    return nil;
  }
  SecItemDelete((__bridge CFDictionaryRef)keychain_query(key, user));
  NSMutableDictionary *q = keychain_query(key, user);
  q[(id)kSecValueData] = value;
  q[(id)kSecAttrAccessible] = (id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
  OSStatus st = SecItemAdd((__bridge CFDictionaryRef)q, NULL);
  return st == errSecSuccess ? nil : [NSString stringWithFormat:@"secure.set: Keychain %d", (int)st];
}

// The value kept under `key` (`user`'s or not), not asking anyone: nil when none is, or it can't be read (`*error`).
static NSData *kept_get(NSString *key, BOOL user, NSString **error) {
  if (keys_in_files()) return [NSData dataWithContentsOfFile:secure_path(key, user)];
  NSMutableDictionary *q = keychain_query(key, user);
  q[(id)kSecReturnData] = @YES;
  q[(id)kSecMatchLimit] = (id)kSecMatchLimitOne;
  CFTypeRef out = NULL;
  OSStatus st = SecItemCopyMatching((__bridge CFDictionaryRef)q, &out);
  if (st == errSecSuccess) return (__bridge_transfer NSData *)out;
  if (st != errSecItemNotFound) {
    *error = [NSString stringWithFormat:@"secure.get: Keychain %d", (int)st];
    return nil;
  }
  // none here yet: the newest kept before accounts named the home (left as it is, for secure.past), kept here again;
  // else still.fail's desktop app's, where this app is built in its place, sealed here again
  NSData *old = kept_past(key, user).firstObject ?: electron_sealed(key, user);
  if (old) kept_set(key, user, old);
  return old;
}

// Both values under `key`, whichever there is. Missing entries are idempotent; real deletion failures propagate.
static BOOL kept_delete(NSString *key, NSString **error) {
  BOOL ok = YES;
  for (BOOL user : {NO, YES}) {
    if (keys_in_files()) {
      NSError *fe = nil;
      if (![[NSFileManager defaultManager] removeItemAtPath:secure_path(key, user) error:&fe]) {
        if (!([fe.domain isEqualToString:NSCocoaErrorDomain] && fe.code == NSFileNoSuchFileError)) {
          if (error && !*error) *error = [NSString stringWithFormat:@"secure.delete: %@", fe.localizedDescription ?: @"remove failed"];
          ok = NO;
        }
      }
    } else {
      OSStatus st = SecItemDelete((__bridge CFDictionaryRef)keychain_query(key, user));
      if (st != errSecSuccess && st != errSecItemNotFound) {
        if (error && !*error) *error = [NSString stringWithFormat:@"secure.delete: Keychain %d", (int)st];
        ok = NO;
      }
      // and those kept before, else a get would bring one back
      for (NSString *a in past_accounts(key, user)) {
        OSStatus pst = SecItemDelete((__bridge CFDictionaryRef)keychain_item(a));
        if (pst != errSecSuccess && pst != errSecItemNotFound) {
          if (error && !*error) *error = [NSString stringWithFormat:@"secure.delete: Keychain %d", (int)pst];
          ok = NO;
        }
      }
    }
  }
  return ok;
}

// What LocalAuthentication said, as the core's hosts say it (host.ts `secureGet`): the person turned it down (or failed
// it), the device has no password, the app has no screen to ask on; else its code.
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

// The person asked, `reason` in the system's prompt (what it is for: "“still.fail” is trying to <reason>"), their
// answer waited for (so only on person_queue): nil once they said yes, else why not.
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
  dispatch_once(&once, ^{ q = dispatch_queue_create("fail.still.mbui.core.person", DISPATCH_QUEUE_SERIAL); });
  return q;
}

// One secure.* operation, done here and now: its answer's JSON and bytes, or why not (`*error`).
static void secure_do(NSString *op, NSDictionary *a, NSData *bytes, NSData **json_out, NSData **bytes_out, NSString **error) {
  *json_out = nil;
  *bytes_out = nil;
  *error = nil;
  if (![a isKindOfClass:[NSDictionary class]]) a = @{};
  NSString *reason = [a[@"reason"] isKindOfClass:[NSString class]] ? a[@"reason"] : @"";
  if ([op isEqualToString:@"secure.ask"]) {
    if (!(*error = person_ask(reason))) *json_out = const_json("{}");
    return;
  }
  BOOL user = [a[@"user"] isKindOfClass:[NSNumber class]] && [a[@"user"] boolValue];
  if ([op isEqualToString:@"secure.getMany"]) {
    NSArray *keys = [a[@"keys"] isKindOfClass:[NSArray class]] ? a[@"keys"] : nil;
    if (!keys) {
      *error = @"secure.getMany: no keys";
      return;
    }
    NSMutableArray *vals = [NSMutableArray arrayWithCapacity:keys.count];
    BOOL any = NO;
    for (id item in keys) {
      if (![item isKindOfClass:[NSString class]] || [(NSString *)item length] == 0) {
        *error = @"secure.getMany: bad key";
        return;
      }
      NSData *v = kept_get((NSString *)item, user, error);
      if (*error) return;
      if (v) any = YES;
      [vals addObject:v ?: [NSNull null]];
    }
    if (any && user && (*error = person_ask(reason))) return;
    NSMutableData *all = [NSMutableData data];
    NSMutableArray<NSNumber *> *sizes = [NSMutableArray arrayWithCapacity:vals.count];
    for (id v in vals) {
      if ([v isKindOfClass:[NSData class]]) {
        NSData *d = (NSData *)v;
        [sizes addObject:@(d.length)];
        [all appendData:d];
      } else {
        [sizes addObject:@(-1)];
      }
    }
    *json_out = [NSJSONSerialization dataWithJSONObject:@{@"sizes" : sizes} options:0 error:nil];
    *bytes_out = all;
    return;
  }
  NSString *key = [a[@"key"] isKindOfClass:[NSString class]] ? a[@"key"] : nil;
  if (key.length == 0) {
    *error = [op stringByAppendingString:@": no key"];
    return;
  }
  if ([op isEqualToString:@"secure.get"]) {
    NSData *value = kept_get(key, user, error);
    if (*error) return;
    if (!value) {
      *json_out = const_json("{\"none\":true}");
      return;
    }
    if (user && (*error = person_ask(reason))) return;
    *json_out = const_json("{}");
    *bytes_out = value;
  } else if ([op isEqualToString:@"secure.set"]) {
    if (user && (*error = person_cannot())) return;
    if (!(*error = kept_set(key, user, bytes ?: [NSData data]))) *json_out = const_json("{}");
  } else if ([op isEqualToString:@"secure.past"]) {
    // what nobody is asked for only
    NSMutableData *all = [NSMutableData data];
    NSMutableArray<NSNumber *> *sizes = [NSMutableArray array];
    for (NSData *v in kept_past(key, NO)) {
      [sizes addObject:@(v.length)];
      [all appendData:v];
    }
    *json_out = [NSJSONSerialization dataWithJSONObject:@{@"sizes" : sizes} options:0 error:nil];
    *bytes_out = all;
  } else if ([op isEqualToString:@"secure.delete"]) {
    if (kept_delete(key, error)) *json_out = const_json("{}");
  } else {
    *error = @"unsupported";
  }
}

static void core_secure(double cid, NSString *op, NSData *json, const uint8_t *bytes, size_t blen) {
  NSDictionary *a = [NSJSONSerialization JSONObjectWithData:json options:0 error:nil];
  NSData *given = bytes ? [NSData dataWithBytes:bytes length:blen] : nil;
  void (^done)(void) = ^{
    NSData *j = nil, *b = nil;
    NSString *error = nil;
    secure_do(op, a, given, &j, &b, &error);
    answer_later(cid, j, error, b);
  };
  BOOL asks = [op isEqualToString:@"secure.ask"] || ([a isKindOfClass:[NSDictionary class]] && [a[@"user"] isKindOfClass:[NSNumber class]] && [a[@"user"] boolValue]);
  if (asks) dispatch_async(person_queue(), done);
  else done();
}

/// secure.set, secure.get (the same bytes back), secure.delete and secure.get again ({none}) done here as the core's
/// calls are (MBUI_SECURE_TEST=1 in src/coredemo; Android's CoreHost.secureTest), off the main thread, under the
/// running core's data directory (else a temporary one); the outcome on stderr as SECURE_TEST lines. Returns 1.
extern "C" int mb_core_secure_test(void) {
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    if (!secure_dir) secure_dir = [NSTemporaryDirectory() stringByAppendingPathComponent:@"mbui-secure-test"];
    double t0 = clock_ms(CLOCK_MONOTONIC);
    NSDictionary *k = @{@"key" : @"secure-test"};
    uint8_t raw[48];
    arc4random_buf(raw, sizeof raw);
    NSData *value = [NSData dataWithBytes:raw length:sizeof raw];
    NSData *j = nil, *b = nil;
    NSString *e = nil;
    BOOL ok = YES;
    secure_do(@"secure.set", k, value, &j, &b, &e);
    fprintf(stderr, "SECURE_TEST secure.set %s\n", e ? e.UTF8String : std_of(j).c_str());
    ok = ok && !e;
    secure_do(@"secure.get", k, nil, &j, &b, &e);
    BOOL same = [b isEqualToData:value];
    fprintf(stderr, "SECURE_TEST secure.get %s %lu bytes, %s\n", e ? e.UTF8String : std_of(j).c_str(), (unsigned long)b.length, same ? "the same" : "NOT the same");
    ok = ok && !e && same;
    // read only as it was kept: asked as the person's, it is none (and nobody is asked)
    secure_do(@"secure.get", @{@"key" : @"secure-test", @"user" : @YES, @"reason" : @"test"}, nil, &j, &b, &e);
    BOOL apart = !e && std_of(j) == "{\"none\":true}";
    fprintf(stderr, "SECURE_TEST secure.get as user's %s\n", e ? e.UTF8String : std_of(j).c_str());
    ok = ok && apart;
    secure_do(@"secure.getMany", @{@"keys" : @[@"secure-test", @"secure-test-missing"]}, nil, &j, &b, &e);
    BOOL many = !e && std_of(j) == "{\"sizes\":[48,-1]}" && [b isEqualToData:value];
    fprintf(stderr, "SECURE_TEST secure.getMany %s %lu bytes\n", e ? e.UTF8String : std_of(j).c_str(), (unsigned long)b.length);
    ok = ok && many;
    secure_do(@"secure.delete", k, nil, &j, &b, &e);
    fprintf(stderr, "SECURE_TEST secure.delete %s\n", e ? e.UTF8String : std_of(j).c_str());
    ok = ok && !e;
    secure_do(@"secure.get", k, nil, &j, &b, &e);
    BOOL gone = !e && std_of(j) == "{\"none\":true}";
    fprintf(stderr, "SECURE_TEST secure.get after delete %s\n", e ? e.UTF8String : std_of(j).c_str());
    ok = ok && gone;
    // kept by an install whose home iOS has moved since (an update): read, kept here again, and gone once deleted
    if ([secure_dir_named() hasPrefix:@"~/"]) {
      NSString *moved = [@"/var/mobile/Containers/Data/Application/5EC0E7E5-0000-4000-8000-000000000000" stringByAppendingString:
                            [[secure_dir_named() substringFromIndex:1] stringByAppendingString:account_tail(@"secure-test", NO)]];
      NSMutableDictionary *q = keychain_item(moved);
      q[(id)kSecValueData] = value;
      q[(id)kSecAttrAccessible] = (id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
      SecItemDelete((__bridge CFDictionaryRef)keychain_item(moved));
      OSStatus st = SecItemAdd((__bridge CFDictionaryRef)q, NULL);
      secure_do(@"secure.past", k, nil, &j, &b, &e);
      BOOL past = st == errSecSuccess && !e && [b isEqualToData:value];
      fprintf(stderr, "SECURE_TEST secure.past after a move %s %lu bytes\n", e ? e.UTF8String : std_of(j).c_str(), (unsigned long)b.length);
      secure_do(@"secure.get", k, nil, &j, &b, &e);
      BOOL found = !e && [b isEqualToData:value];
      fprintf(stderr, "SECURE_TEST secure.get after a move %s, %s\n", e ? e.UTF8String : std_of(j).c_str(), found ? "the same" : "NOT the same");
      secure_do(@"secure.delete", k, nil, &j, &b, &e);
      secure_do(@"secure.get", k, nil, &j, &b, &e);
      BOOL left = !e && std_of(j) == "{\"none\":true}" && account_value(moved) == nil;
      fprintf(stderr, "SECURE_TEST secure.get after a move and delete %s\n", e ? e.UTF8String : std_of(j).c_str());
      ok = ok && past && found && left;
    }
    fprintf(stderr, "SECURE_TEST %s in %.0f ms (%s)\n", ok ? "ok" : "FAILED", clock_ms(CLOCK_MONOTONIC) - t0,
            keys_in_files() ? "files, MBUI_KEYS_IN_FILES" : "the Keychain");
  });
  return 1;
}

// ── listen.* (still.fail client/core-ts hosts/bridge.ts) ──
//   listen.open {port, host} → {id, port}, or the error (the port taken: "Address already in use")
//   listen.next {id} → {request, method, path, headers} + the body, or {end: true} once the listener is closed
//   listen.respond {id, request, status, headers: [[name, value]]} + the body → {}
//   listen.close {id} → {}
// The listeners are apple_listen.m's; what they take waits here, on the core's thread, for a listen.next.

@interface MBCoreListen : NSObject
@property(nonatomic) int lid;
@property(nonatomic) BOOL ended;
/// Requests no listen.next has taken yet: @[json, body].
@property(nonatomic, strong) NSMutableArray<NSArray<NSData *> *> *requests;
/// listen.next calls waiting for a request.
@property(nonatomic, strong) NSMutableArray<NSNumber *> *waiting;
@end

@implementation MBCoreListen
@end

// The core's listeners by id; only on the core's thread.
static NSMutableDictionary<NSNumber *, MBCoreListen *> *core_listens;

// What a listener says, from its queue: a request (handed to a waiting listen.next, else kept), or its end.
static void core_listen_took(void *ctx, const char *json, size_t len, const uint8_t *body, size_t blen) {
  if (!json) {
    MBCoreListen *l = (__bridge_transfer MBCoreListen *)ctx;
    post([l](jsi::Runtime &) {
      l.ended = YES;
      for (NSNumber *wid in l.waiting) answer_later(wid.doubleValue, const_json("{\"end\":true}"), nil, nil);
      [l.waiting removeAllObjects];
      [l.requests removeAllObjects];
      if (core_listens[@(l.lid)] == l) [core_listens removeObjectForKey:@(l.lid)];
    });
    return;
  }
  MBCoreListen *l = (__bridge MBCoreListen *)ctx;
  NSData *j = [NSData dataWithBytes:json length:len];
  NSData *b = [NSData dataWithBytes:body length:blen];
  post([l, j, b](jsi::Runtime &) {
    if (l.ended) return;
    if (l.waiting.count) {
      NSNumber *wid = l.waiting.firstObject;
      [l.waiting removeObjectAtIndex:0];
      answer_later(wid.doubleValue, j, nil, b);
    } else {
      [l.requests addObject:@[ j, b ]];
    }
  });
}

static void core_listen(double cid, NSString *op, NSData *json, const uint8_t *bytes, size_t blen) {
  NSDictionary *a = [NSJSONSerialization JSONObjectWithData:json options:0 error:nil];
  if (![a isKindOfClass:NSDictionary.class]) a = @{};
  NSNumber *which = [a[@"id"] isKindOfClass:NSNumber.class] ? a[@"id"] : nil;
  if (!core_listens) core_listens = [NSMutableDictionary dictionary];
  if ([op isEqualToString:@"listen.open"]) {
    NSNumber *port = [a[@"port"] isKindOfClass:NSNumber.class] ? a[@"port"] : nil;
    NSString *host = [a[@"host"] isKindOfClass:NSString.class] ? a[@"host"] : nil;
    if (!port || !host) { answer_later(cid, nil, @"listen.open: port and host", nil); return; }
    MBCoreListen *l = [MBCoreListen new];
    l.requests = [NSMutableArray array];
    l.waiting = [NSMutableArray array];
    char why[160] = "";
    int bound = 0;
    void *ctx = (__bridge_retained void *)l;
    int lid = mb_listen_open(host.UTF8String, port.intValue, core_listen_took, ctx, &bound, why, sizeof why);
    if (!lid) {
      CFRelease(ctx);
      answer_later(cid, nil, @(why), nil);
      return;
    }
    l.lid = lid;
    core_listens[@(lid)] = l;
    answer_later(cid, [NSJSONSerialization dataWithJSONObject:@{@"id" : @(lid), @"port" : @(bound)} options:0 error:nil], nil, nil);
    return;
  }
  if ([op isEqualToString:@"listen.next"]) {
    MBCoreListen *l = which ? core_listens[which] : nil;
    if (!l || l.ended) { answer_later(cid, const_json("{\"end\":true}"), nil, nil); return; }
    if (l.requests.count) {
      NSArray<NSData *> *r = l.requests.firstObject;
      [l.requests removeObjectAtIndex:0];
      answer_later(cid, r[0], nil, r[1]);
      return;
    }
    [l.waiting addObject:@(cid)];
    return;
  }
  if ([op isEqualToString:@"listen.respond"]) {
    NSNumber *request = [a[@"request"] isKindOfClass:NSNumber.class] ? a[@"request"] : nil;
    NSNumber *status = [a[@"status"] isKindOfClass:NSNumber.class] ? a[@"status"] : @502;
    NSMutableArray<NSString *> *kv = [NSMutableArray array];
    for (NSArray *h in [a[@"headers"] isKindOfClass:NSArray.class] ? a[@"headers"] : @[]) {
      if (![h isKindOfClass:NSArray.class] || h.count < 2 || ![h[0] isKindOfClass:NSString.class] || ![h[1] isKindOfClass:NSString.class]) continue;
      [kv addObject:h[0]];
      [kv addObject:h[1]];
    }
    const char **pairs = static_cast<const char **>(calloc(kv.count ? kv.count : 1, sizeof(char *)));
    for (NSUInteger i = 0; i < kv.count; i++) pairs[i] = kv[i].UTF8String;
    if (which && request) mb_listen_respond(which.intValue, request.longValue, status.intValue, pairs, (int)(kv.count / 2), bytes, blen);
    free(pairs);
    answer_later(cid, const_json("{}"), nil, nil);
    return;
  }
  if ([op isEqualToString:@"listen.close"]) {
    if (which) mb_listen_close(which.intValue);
    answer_later(cid, const_json("{}"), nil, nil);
    return;
  }
  answer_later(cid, nil, @"unsupported", nil);
}

// Every listener of this core closed (the core ends).
static void core_listen_close_all(void) {
  for (NSNumber *lid in core_listens.allKeys) mb_listen_close(lid.intValue);
  core_listens = nil;
}

// ── kept.read (still.fail client/core-ts hosts/bridge.ts) ──
//   kept.read {at, start, end} → {} + the bytes, or {none: true}: a file the app saved where the person keeps files
//   (its path, as the keep said it: apple_views.m keep_answer) read back, bytes start to end (the core's downloads:
//   drive-kept.ts `saved`). One exported through iOS's Files sheet is named only, out of the app's reach: none.

static void core_kept(double cid, NSString *op, NSData *json) {
  NSDictionary *a = [NSJSONSerialization JSONObjectWithData:json options:0 error:nil];
  if (![op isEqualToString:@"kept.read"] || ![a isKindOfClass:NSDictionary.class]) {
    answer_later(cid, nil, @"unsupported", nil);
    return;
  }
  NSString *at = [a[@"at"] isKindOfClass:NSString.class] ? a[@"at"] : nil;
  NSNumber *start = [a[@"start"] isKindOfClass:NSNumber.class] ? a[@"start"] : nil;
  NSNumber *end = [a[@"end"] isKindOfClass:NSNumber.class] ? a[@"end"] : nil;
  if (!at || !start || !end || end.longLongValue < start.longLongValue) {
    answer_later(cid, nil, @"kept.read: at, start and end", nil);
    return;
  }
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    NSFileHandle *f = at.isAbsolutePath ? [NSFileHandle fileHandleForReadingAtPath:at] : nil;
    NSData *d = nil;
    if (f) {
      NSError *e = nil;
      if ([f seekToOffset:start.unsignedLongLongValue error:&e]) d = [f readDataUpToLength:NSUInteger(end.longLongValue - start.longLongValue) error:&e];
      [f closeAndReturnError:nil];
    }
    post([cid, d](jsi::Runtime &) { answer_later(cid, d ? const_json("{}") : const_json("{\"none\":true}"), nil, d); });
  });
}

static void core_picked(double cid, NSString *op, NSData *json) {
  NSDictionary *a = [NSJSONSerialization JSONObjectWithData:json options:0 error:nil];
  NSNumber *fileNum = [a isKindOfClass:NSDictionary.class] && [a[@"file"] isKindOfClass:NSNumber.class] ? a[@"file"] : nil;
  if (!fileNum) {
    answer_later(cid, nil, [NSString stringWithFormat:@"%@: file", op], nil);
    return;
  }
  int32_t file = fileNum.intValue;
  if ([op isEqualToString:@"picked.read"]) {
    NSNumber *start = [a[@"start"] isKindOfClass:NSNumber.class] ? a[@"start"] : nil;
    NSNumber *end = [a[@"end"] isKindOfClass:NSNumber.class] ? a[@"end"] : nil;
    if (!start || !end || end.longLongValue < start.longLongValue) {
      answer_later(cid, nil, @"picked.read: start and end", nil);
      return;
    }
    int64_t s = start.longLongValue, e = end.longLongValue;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      @autoreleasepool {
        uint8_t *buf = nullptr;
        size_t len = 0;
        if (mb_host_picked_read(file, s, e, &buf, &len) == 0) {
          std::string bytes(reinterpret_cast<const char *>(buf ? buf : reinterpret_cast<const uint8_t *>("")), len);
          free(buf);
          completed(uint64_t(cid), "{}", "", std::move(bytes), true);
        } else {
          free(buf);
          answer_later(cid, nil, @"picked.read: not readable", nil);
        }
      }
    });
    return;
  }
  if ([op isEqualToString:@"picked.hash"]) {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      @autoreleasepool {
        char hex[65] = {0};
        if (mb_host_picked_hash(file, hex) == 0) {
          completed(uint64_t(cid), std::string("{\"sha256\":\"") + hex + "\"}", "", "", false);
        } else {
          answer_later(cid, nil, @"picked.hash: not readable", nil);
        }
      }
    });
    return;
  }
  if ([op isEqualToString:@"picked.release"]) {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      @autoreleasepool {
        mb_host_picked_release(file);
        completed(uint64_t(cid), "{}", "", "", false);
      }
    });
    return;
  }
  answer_later(cid, nil, @"unsupported", nil);
}

// ── __native ──

static NSData *ns_data(const std::string &s) { return [NSData dataWithBytes:s.data() length:s.size()]; }

static void install(jsi::Runtime &rt) {
  jsi::Object native(rt);
  auto fn = [&](const char *name, unsigned args, jsi::HostFunctionType f) {
    native.setProperty(rt, name, jsi::Function::createFromHostFunction(rt, jsi::PropNameID::forAscii(rt, name), args, std::move(f)));
  };
  fn("call", 4, [](jsi::Runtime &rt, const jsi::Value &, const jsi::Value *a, size_t n) -> jsi::Value {
    uint64_t id = uint64_t(a[0].asNumber());
    std::string op = a[1].asString(rt).utf8(rt);
    std::string json = a[2].asString(rt).utf8(rt);
    const uint8_t *p = nullptr;
    size_t len = 0;
    bool has = n > 3 && a[3].isObject() && a[3].asObject(rt).isArrayBuffer(rt);
    if (has) {
      jsi::ArrayBuffer b = a[3].asObject(rt).getArrayBuffer(rt);
      p = b.data(rt);
      len = b.size(rt);
    }
    bool here = op.rfind("secure.", 0) == 0 || op.rfind("listen.", 0) == 0 || op.rfind("kept.", 0) == 0 || op.rfind("picked.", 0) == 0;
    if (tracing())
      fprintf(stderr, "[core trace] -> %llu %s %.*s%s%s\n", (unsigned long long)id, op.c_str(), (int)std::min<size_t>(json.size(), 120), json.c_str(),
              has ? (" +" + std::to_string(len) + " bytes").c_str() : "", here ? " (here)" : "");
    if (here) {
      @autoreleasepool {
        NSString *name = @(op.c_str());
        if (op[0] == 's') core_secure(double(id), name, ns_data(json), p, len);
        else if (op[0] == 'k') core_kept(double(id), name, ns_data(json));
        else if (op[0] == 'p') core_picked(double(id), name, ns_data(json));
        else core_listen(double(id), name, ns_data(json), p, len);
      }
      return jsi::Value::undefined();
    }
    if (core_timed()) perf_ops[id] = op;
    sf_shell_call(C.shell, id, op.c_str(), reinterpret_cast<const uint8_t *>(json.data()), json.size(), p, len, has ? 1 : 0);
    return jsi::Value::undefined();
  });
  // A script more, given as bytes (bytecode, or source), run in this runtime as the core's own is: mermaid's, which the
  // app carries and gives the core as a chart is first drawn (client/core-ts/src/mermaid.ts provideMermaid).
  fn("evaluate", 2, [](jsi::Runtime &rt, const jsi::Value&, const jsi::Value *a, size_t n) -> jsi::Value {
    jsi::ArrayBuffer b = a[0].asObject(rt).getArrayBuffer(rt);
    std::string bytes(reinterpret_cast<const char *>(b.data(rt)), b.size(rt));
    std::string name = n > 1 && a[1].isString() ? a[1].asString(rt).utf8(rt) : std::string("script");
    return rt.evaluateJavaScript(std::make_shared<Bytes>(std::move(bytes)), name);
  });
  fn("callSync", 2, [](jsi::Runtime &rt, const jsi::Value &, const jsi::Value *a, size_t) -> jsi::Value {
    std::string op = a[0].asString(rt).utf8(rt);
    std::string json = a[1].asString(rt).utf8(rt);
    // Synchronous operations can carry private keys, passwords and SQL values.
    if (tracing()) fprintf(stderr, "[core trace] sync %s\n", op.c_str());
    // the order people read names in: the system's (apple_collate.h), not the shell's
    if (op == "text.collate") {
      NSData *said = apple_collate_answer([NSData dataWithBytes:json.data() length:json.size()]);
      return jsi::String::createFromUtf8(rt, static_cast<const uint8_t *>(said.bytes), said.length);
    }
    size_t len = 0;
    uint8_t *out = sf_shell_call_sync(C.shell, op.c_str(), reinterpret_cast<const uint8_t *>(json.data()), json.size(), &len);
    jsi::String s = jsi::String::createFromUtf8(rt, out, len);
    sf_free(out, len);
    return s;
  });
  fn("emit", 2, [](jsi::Runtime &rt, const jsi::Value &, const jsi::Value *a, size_t) -> jsi::Value {
    std::string json = a[1].asString(rt).utf8(rt);
    say(json.data(), json.size(), nullptr, 0);
    return jsi::Value::undefined();
  });
  fn("emitBytes", 3, [](jsi::Runtime &rt, const jsi::Value &, const jsi::Value *a, size_t n) -> jsi::Value {
    static const uint8_t none = 0;
    std::string json = a[1].asString(rt).utf8(rt);
    if (n > 2 && a[2].isObject() && a[2].asObject(rt).isArrayBuffer(rt)) {
      jsi::ArrayBuffer b = a[2].asObject(rt).getArrayBuffer(rt);
      size_t len = b.size(rt);
      say(json.data(), json.size(), len ? b.data(rt) : &none, len);
    } else {
      say(json.data(), json.size(), &none, 0);
    }
    return jsi::Value::undefined();
  });
  fn("fatal", 1, [](jsi::Runtime &rt, const jsi::Value &, const jsi::Value *a, size_t) -> jsi::Value {
    fatal(a[0].isString() ? a[0].asString(rt).utf8(rt) : "the core failed");
    return jsi::Value::undefined();
  });
  fn("now", 0, [](jsi::Runtime &, const jsi::Value &, const jsi::Value *, size_t) -> jsi::Value { return jsi::Value(clock_ms(CLOCK_REALTIME)); });
  fn("monotonic", 0, [](jsi::Runtime &, const jsi::Value &, const jsi::Value *, size_t) -> jsi::Value { return jsi::Value(clock_ms(CLOCK_MONOTONIC)); });
  fn("utcOffset", 1, [](jsi::Runtime &, const jsi::Value &, const jsi::Value *a, size_t) -> jsi::Value {
    return jsi::Value(double(sf_utc_offset_min(a[0].asNumber())));
  });
  fn("random", 1, [](jsi::Runtime &rt, const jsi::Value &, const jsi::Value *a, size_t) -> jsi::Value {
    size_t n = a[0].asNumber() > 0 ? size_t(a[0].asNumber()) : 0;
    std::string bytes(n, '\0');
    if (n) arc4random_buf(bytes.data(), n);
    return array_buffer(rt, bytes.data(), n);
  });
  fn("setTimer", 2, [](jsi::Runtime &, const jsi::Value &, const jsi::Value *a, size_t) -> jsi::Value {
    uint64_t id = uint64_t(a[0].asNumber());
    std::lock_guard<std::mutex> lock(C.mutex);
    C.queue.setTimer(id, timer_ms() + std::max(0.0, a[1].asNumber()));
    return jsi::Value::undefined();
  });
  fn("clearTimer", 1, [](jsi::Runtime &, const jsi::Value &, const jsi::Value *a, size_t) -> jsi::Value {
    std::lock_guard<std::mutex> lock(C.mutex);
    C.queue.clearTimer(uint64_t(a[0].asNumber()));
    return jsi::Value::undefined();
  });
  // the performance record (the core's record.ts): whether it is kept now, and a line into it
  fn("recording", 0, [](jsi::Runtime &, const jsi::Value &, const jsi::Value *, size_t) -> jsi::Value {
    return jsi::Value(mb_perf_on() != 0);
  });
  fn("record", 1, [](jsi::Runtime &rt, const jsi::Value &, const jsi::Value *a, size_t) -> jsi::Value {
    if (mb_perf_on()) mb_perf_note(a[0].asString(rt).utf8(rt).c_str());
    return jsi::Value::undefined();
  });
  fn("log", 2, [](jsi::Runtime &rt, const jsi::Value &, const jsi::Value *a, size_t) -> jsi::Value {
    int level = int(a[0].asNumber());
    if (level >= 1 || getenv("MB_CORE_DEBUG"))
      fprintf(stderr, "[core %s] %s\n", level >= 3 ? "error" : level == 2 ? "warn" : level == 1 ? "info" : "debug", a[1].asString(rt).utf8(rt).c_str());
    return jsi::Value::undefined();
  });
  native.setProperty(rt, "os", jsi::String::createFromAscii(rt, kOS));
  rt.global().setProperty(rt, "__native", native);
}

// $MB_CORE_BUNDLE, else core.hbc in the app's resources.
static NSString *script_path(void) {
  const char *env = getenv("MB_CORE_BUNDLE");
  if (env && *env) return @(env);
  return [[NSBundle mainBundle] pathForResource:@"core" ofType:@"hbc"];
}

// How long ago this process started, in ms (-1: unknown): what a start spent before the core's thread began, the app's
// own and the system's launching it (core.start `boot.before_ms`).
static double since_process_ms(void) {
  struct kinfo_proc info;
  size_t size = sizeof(info);
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()};
  if (sysctl(mib, 4, &info, &size, nullptr, 0) != 0 || size == 0) return -1;
  const struct timeval &at = info.kp_proc.p_starttime;
  double started = at.tv_sec * 1000.0 + at.tv_usec / 1000.0;
  double now = clock_ms(CLOCK_REALTIME);
  return now >= started ? now - started : -1;
}

// Whether iOS launched this process ahead of the person (prewarming), read as it loads: the system takes the word away
// once the app has finished launching.
static bool prewarmed = false;
__attribute__((constructor)) static void read_prewarm(void) {
  const char *said = getenv("ActivePrewarm");
  prewarmed = said && strcmp(said, "1") == 0;
}

// The core's thread: the shell, the runtime, the script, then the loop until stopped.
static void run_in(std::unique_ptr<facebook::hermes::HermesRuntime> &rt) {
  @autoreleasepool {
    secure_dir = [@(C.dataDir.c_str()) stringByAppendingPathComponent:@"secure"];
    // (the process's own start alone: not a core started again in it, nor one a push started before any app, nor a
    // process the system launched ahead of the person, iOS's prewarming)
    static bool ran = false;
    bool for_push = C.on_message.load(std::memory_order_acquire) == nullptr;  // mb_core_start_alone's
    double before = ran || for_push || prewarmed ? -1 : since_process_ms();
    ran = true;
    double t0 = clock_ms(CLOCK_MONOTONIC);
    C.shell = sf_shell_start(C.dataDir.c_str(), on_complete, C.gate);
    if (!C.shell) fatal("the core's files cannot be kept: " + C.dataDir);
    // (a remote screen's frames said to the app by the shell itself, not through the core's JS)
    else {
      sf_shell_set_say(C.shell, shell_say, C.gate);
      // (its picture and sound offered to the app's host first: decoded and played there, past the app's queue)
      sf_shell_set_media(C.shell, shell_media, C.gate);
    }
    NSString *path = script_path();
    NSData *script = path ? [NSData dataWithContentsOfFile:path] : nil;
    if (C.shell && !script) fatal(std::string("no core script (MB_CORE_BUNDLE, or core.hbc in the app): ") + (path ? path.UTF8String : "-"));
    if (!C.dead) {
      auto config = ::hermes::vm::RuntimeConfig::Builder().withMicrotaskQueue(true).withEnableBlockScoping(true).withIntl(true).build();
      double t1 = clock_ms(CLOCK_MONOTONIC), t2 = t1;
      try {
        rt = facebook::hermes::makeHermesRuntime(config);
        // (on macOS always registered so MemoryWatch can sample on demand with zero idle overhead;
        // on iOS only when MBUI_PROBE_JS is set)
#if !TARGET_OS_IPHONE
        rt->registerForProfiling();
#else
        if (probe_js_seconds() > 0) rt->registerForProfiling();
#endif
        t1 = clock_ms(CLOCK_MONOTONIC);
        install(*rt);
        rt->evaluateJavaScript(std::make_shared<Bytes>(std_of(script)), path.lastPathComponent.UTF8String ?: "core.hbc");
        t2 = clock_ms(CLOCK_MONOTONIC);
        jsi::Object sf = stillfail(*rt);
        // (what the start spent before the core's own first step: core.start's `boot.*`)
        char boot[160];
        snprintf(boot, sizeof boot, "{\"before_ms\":%.0f,\"shell_ms\":%.0f,\"script_ms\":%.0f}", before, t1 - t0, t2 - t1);
        sf.getPropertyAsFunction(*rt, "start")
            .callWithThis(*rt, sf, jsi::String::createFromUtf8(*rt, C.cloud), jsi::Value(C.beta), jsi::String::createFromAscii(*rt, kOS),
                          jsi::String::createFromAscii(*rt, boot));
        C.client = sf.getPropertyAsFunction(*rt, "connect").callWithThis(*rt, sf).asNumber();
        rt->drainMicrotasks();
      } catch (const std::bad_alloc &e) {
        fatalNoThrow(e.what());
      } catch (const std::exception &e) {
        // (on the stack: nothing allocated inside a catch)
        char why[256];
        snprintf(why, sizeof why, "the core did not start: %s", e.what());
        fatal(why);
      } catch (...) {
        fatalNoThrow("the core did not start: unknown exception");
      }
      fprintf(stderr, "[core] Hermes: shell %.1f ms, script %.1f ms (%lu bytes), start %.1f ms\n", t1 - t0, t2 - t1, (unsigned long)script.length,
              clock_ms(CLOCK_MONOTONIC) - t2);
    }
  }

  for (;;) {
    Task task;
    uint64_t timer = 0;
    {
      std::unique_lock<std::mutex> lock(C.mutex);
      for (;;) {
        if (C.stopping) break;
        double left;
        if (C.queue.take(timer_ms(), task, timer, left)) break;
        if (left >= 0) {
          C.wake.wait_for(lock, std::chrono::microseconds(int64_t(left * 1000)));
        } else {
          C.wake.wait(lock);
        }
      }
      if (C.stopping) break;
    }
    if (C.dead || !rt) continue;
    // (the record kept: this task timed, by what it was)
    bool perf = core_timed();
    double perf_t0 = perf ? clock_ms(CLOCK_MONOTONIC) : 0;
    perf_task = task ? "task" : "timer";
    @autoreleasepool {
      try {
        if (task) task(*rt);
        else rt->global().getPropertyAsFunction(*rt, "__stillfail_timer").call(*rt, jsi::Value(double(timer)));
        rt->drainMicrotasks();
      } catch (const std::bad_alloc &e) {
        fatalNoThrow(e.what());
      } catch (const std::exception &e) {
        fatal(e.what());
      } catch (...) {
        fatalNoThrow("unknown exception");
      }
    }
    // (the record's own shortage drops the record, never the core)
    sf_guard([&] {
      if (perf) perf_tally(perf_task, clock_ms(CLOCK_MONOTONIC) - perf_t0);
      else if (!perf_ops.empty()) perf_ops.clear();
    }, [](const char *) {});
  }
}

// run_in, and what ends it whatever it let out: its listeners closed and its runtime let go of (after a failure, once
// mb_core_stop asks: the app, told the core failed, stops it and starts another).
static void run(void) {
  std::unique_ptr<facebook::hermes::HermesRuntime> rt;
  if (!sf_guard([&] { run_in(rt); }, [](const char *what) { fatalNoThrow(what); })) {
    sf_guard([] {
      std::unique_lock<std::mutex> lock(C.mutex);
      while (!C.stopping) C.wake.wait(lock);
    }, [](const char *) {});
  }
  @autoreleasepool {
    sf_guard([] { core_listen_close_all(); }, [](const char *) {});
    sf_guard([&] {
#if !TARGET_OS_IPHONE
      if (rt) rt->unregisterForProfiling();
#else
      if (rt && probe_js_seconds() > 0) rt->unregisterForProfiling();
#endif
    }, [](const char *) {});
    sf_guard([&] { rt.reset(); }, [](const char *) {});
  }
}

// exit() (a host's, or AppKit's as the app quits) runs what atexit was given, the last first, then the destructors of
// this file's statics (C's mutex and queues) and Hermes's, registered as the program loaded: a core thread still in a
// task then locked a destroyed mutex (abort) or read freed memory (SIGSEGV), and the system said the app had crashed.
// So the core ends first, as mb_core_stop ends it (core/exit_test.m).
static void stop_at_exit(void) {
  if (!pthread_equal(pthread_self(), C.thread)) mb_core_stop();
}

static void probe_taps(void);

static std::atomic<bool> js_sampling{false};

// MBUI_PROBE_JS=<seconds>: the core's JS sampled for that long, from MBUI_PROBE_JS_AFTER seconds (10) after it starts
// (what it spends its time on, in the app as shipped: Android's CoreProfile, engine.cpp sf_engine_profile), written as
// a Chrome trace to MBUI_PROBE_JS_OUT (default $TMPDIR/stillfail-core-<pid>.cpuprofile). Its frames say where in the
// core's script each function is (core-hermes.js's line and column: that script, made again from the build's commit
// with its source map, names them). 0: none.
static void probe_js(void) {
  static bool asked = false;
  int seconds = probe_js_seconds();
  if (asked || seconds <= 0) return;
  asked = true;
  const char *o = getenv("MBUI_PROBE_JS_OUT");
  const char *after = getenv("MBUI_PROBE_JS_AFTER");
  int64_t wait = after ? atoi(after) : 10;
  std::string out = o ? o : std::string(NSTemporaryDirectory().UTF8String) + "stillfail-core-" + std::to_string(getpid()) + ".cpuprofile";
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, wait * NSEC_PER_SEC), dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    auto *root = jsi::castInterface<facebook::hermes::IHermesRootAPI>(facebook::hermes::makeHermesRootAPI());
    if (!root) return;
    bool expected = false;
    if (!js_sampling.compare_exchange_strong(expected, true)) return;
    root->enableSamplingProfiler();
    fprintf(stderr, "PROBE core js sampled for %d s\n", seconds);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)seconds * NSEC_PER_SEC), dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
      root->dumpSampledTraceToFile(out);
      root->disableSamplingProfiler();
      js_sampling.store(false);
      fprintf(stderr, "PROBE core js profile: %s\n", out.c_str());
    });
  });
}

#if !TARGET_OS_IPHONE
// Returns a malloc'd NUL-terminated JSON snapshot of sf_shell_stats (caller frees), or NULL when unavailable.
extern "C" char *mb_core_shell_stats(size_t *out_len) {
  if (out_len) *out_len = 0;
  if (!C.running || C.dead) return nullptr;
  size_t n = 0;
  uint8_t *out = sf_shell_stats(&n);
  if (!out) return nullptr;
  char *copy = static_cast<char *>(malloc(n + 1));
  if (copy) {
    if (n) std::memcpy(copy, out, n);
    copy[n] = '\0';
  }
  sf_free(out, n);
  if (out_len) *out_len = copy ? n : 0;
  return copy;
}

// Synchronously samples Hermes JS on the caller's background thread for `seconds` and writes a .cpuprofile to `path`.
// Returns 1 if sampled, 0 if core is not running or another sampling session is already active.
extern "C" int mb_core_sample_js(int seconds, const char *path) {
  if (!C.running || C.dead || !path || !*path || seconds <= 0) return 0;
  int sampled = 0;
  sf_guard([&] {
    auto *root = jsi::castInterface<facebook::hermes::IHermesRootAPI>(facebook::hermes::makeHermesRootAPI());
    if (!root) return;
    bool expected = false;
    if (!js_sampling.compare_exchange_strong(expected, true)) return;
    // (whatever fails, the profiler is turned off and the next sampling let in)
    sampled = sf_guard([&] {
      root->enableSamplingProfiler();
      std::this_thread::sleep_for(std::chrono::seconds(seconds));
      root->dumpSampledTraceToFile(std::string(path));
    }, [](const char *) {}) ? 1 : 0;
    sf_guard([&] { root->disableSamplingProfiler(); }, [](const char *) {});
    js_sampling.store(false);
  }, [](const char *) {});
  return sampled;
}
#endif


// ---- A screen's virtual microphone fed from this Mac's (sfpages' screen.mbt 麦克风, the core's `screen.mic`)
//
// The app shares the person's microphone into a screen's virtual one (`screen.micOn`) and the core sends what it is
// given of it only while the view drives that screen, is shared and something there records it (the state's `mic`).
// mbui's host has no microphone of its own, so this engine, which sees what the app and the core say to each other,
// opens this Mac's own (AVAudioEngine's input) only while all of that holds for a view, and lets go of it at once as
// any of it stops, so the system's recording mark (the menu bar's) shows only then. Its 20 ms packets of 48 kHz mono
// s16le go to the core as calls of its own (ids past the app's, their answers kept from the app). Never asked of the
// person here but where the app's Info.plist says why (NSMicrophoneUsageDescription: without it the system ends the
// app); not yet on iOS, whose audio session is mbui's (its screen sound's).
//
// AVFoundation is looked up by name (NSClassFromString): the programs this engine is linked into without it (scripts/
// core.sh's tests) find none and open nothing.

namespace {

/// The ids of the microphone's own calls: past the app's (the same as the web's, web/src/mbui/screen-peripherals.ts).
constexpr double kMicFirst = 2147483648.0 + 1073741824.0;
/// The ids of what a push asks (mb_core_ask): past the app's, before the microphone's.
constexpr double kPushFirst = 2147483648.0;
[[maybe_unused]] constexpr int kMicSamples = 960;

struct MicView {
  std::string view;
  std::string phase = "connecting";
  bool control = false, available = false, active = false, on = false;
  double epoch = 0;
};

struct Mic {
  std::mutex mutex;
  std::map<double, MicView> views;  // by the app's call that opened each
  double next = kMicFirst;
  std::string feeding;  // the view this Mac's microphone goes to now ("" none)
  double epoch = 0;
  AVAudioEngine *engine = nil;
  AVAudioConverter *converter = nil;
  std::vector<int16_t> pcm;
  bool asking = false;  // the person asked for the microphone, not answered yet
};

Mic M;

double json_id(const char *json, size_t len) {
  const char *k = static_cast<const char *>(memmem(json, std::min<size_t>(len, 24), "\"id\":", 5));
  return k ? strtod(k + 5, nullptr) : -1;
}

std::mutex asks_mutex;
std::map<double, void (^)(int)> asks;
double next_ask = kPushFirst;

bool push_from_core(const char *json, size_t len) {
  double id = json_id(json, len);
  if (id < kPushFirst || id >= kMicFirst) return false;
  void (^done)(int) = nil;
  {
    std::lock_guard<std::mutex> lock(asks_mutex);
    auto it = asks.find(id);
    if (it != asks.end()) {
      done = it->second;
      asks.erase(it);
    }
  }
  if (done) done(memmem(json, std::min<size_t>(len, 40), "\"ok\":", 5) != nullptr);
  return true;
}

/// What was asked and not answered, answered as failed: the core that would have is gone.
void asks_failed() {
  std::map<double, void (^)(int)> left;
  {
    std::lock_guard<std::mutex> lock(asks_mutex);
    left.swap(asks);
  }
  for (auto &[_, done] : left) done(0);
}

NSDictionary *json_object(const char *json, size_t len) {
  id o = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytesNoCopy:(void *)json length:len freeWhenDone:NO] options:0 error:nil];
  return [o isKindOfClass:NSDictionary.class] ? o : nil;
}

std::string str_of(id v) { return [v isKindOfClass:NSString.class] ? std::string([(NSString *)v UTF8String]) : std::string(); }
bool flag_of(id v) { return [v isKindOfClass:NSNumber.class] && [(NSNumber *)v boolValue]; }

/// The view the microphone goes to now, under M.mutex: driving, shared, recorded there.
const MicView *mic_wanted() {
  for (auto &[_, v] : M.views)
    if (v.phase == "live" && v.control && v.on && v.available && v.active) return &v;
  return nullptr;
}

/// A packet of the microphone's to the core, for `view` in recording `epoch`.
[[maybe_unused]] void mic_packet(const std::string &view, double epoch, const int16_t *pcm, size_t n) {
  double id;
  {
    std::lock_guard<std::mutex> lock(M.mutex);
    id = M.next++;
  }
  char head[64];
  snprintf(head, sizeof head, "{\"id\":%.0f,\"call\":\"screen.mic\",\"params\":{\"view\":", id);
  std::string j = std::string(head) + quote(view) + ",\"epoch\":" + std::to_string((long long)epoch) + "}}";
  std::string b(reinterpret_cast<const char *>(pcm), n * sizeof(int16_t));
  post([j = std::move(j), b = std::move(b)](jsi::Runtime &rt) {
    jsi::Object sf = stillfail(rt);
    sf.getPropertyAsFunction(rt, "receiveBytes").callWithThis(rt, sf, jsi::Value(C.client), jsi::String::createFromUtf8(rt, j), array_buffer(rt, b.data(), b.size()));
  });
}

/// The microphone let go of, under M.mutex: what it was taken from, to be stopped once the lock is let go of (its
/// tap waits on the lock: stopping it under the lock would wait on the tap). What it captures from now goes nowhere.
AVAudioEngine *mic_stop_locked() {
  AVAudioEngine *e = M.engine;
  M.engine = nil;
  M.converter = nil;
  M.pcm.clear();
  M.feeding.clear();
  return e;
}

/// The engine stopped: the system's recording mark out with it.
void mic_stopped(AVAudioEngine *e) {
  if (!e) return;
  [e.inputNode removeTapOnBus:0];
  [e stop];
}

void mic_sync();

/// This Mac's microphone opened for what mic_wanted says, under M.mutex (as the person allowed it: asked once where
/// they have not said yet, the views looked at again as they answer).
void mic_start_locked(const MicView &v) {
#if TARGET_OS_IPHONE
  (void)v;
#else
  NSString *why = [NSBundle.mainBundle objectForInfoDictionaryKey:@"NSMicrophoneUsageDescription"];
  Class device = NSClassFromString(@"AVCaptureDevice"), engine = NSClassFromString(@"AVAudioEngine");
  if (![why isKindOfClass:NSString.class] || why.length == 0 || !device || !engine) return;
  // (AVMediaTypeAudio by its value: the symbol is AVFoundation's)
  NSString *audio = @"soun";
  AVAuthorizationStatus status = [device authorizationStatusForMediaType:audio];
  if (status == AVAuthorizationStatusNotDetermined) {
    if (M.asking) return;
    M.asking = true;
    dispatch_async(dispatch_get_main_queue(), ^{
      [device requestAccessForMediaType:audio completionHandler:^(BOOL) {
        {
          std::lock_guard<std::mutex> lock(M.mutex);
          M.asking = false;
        }
        mic_sync();
      }];
    });
    return;
  }
  if (status != AVAuthorizationStatusAuthorized) return;
  AVAudioEngine *e = [engine new];
  AVAudioInputNode *input = e.inputNode;
  AVAudioFormat *from = [input outputFormatForBus:0];
  AVAudioFormat *to = [[NSClassFromString(@"AVAudioFormat") alloc] initWithCommonFormat:AVAudioPCMFormatFloat32 sampleRate:48000 channels:1 interleaved:NO];
  AVAudioConverter *conv = from.sampleRate > 0 && from.channelCount > 0 ? [[NSClassFromString(@"AVAudioConverter") alloc] initFromFormat:from toFormat:to] : nil;
  if (!conv) return;
  M.engine = e;
  M.converter = conv;
  M.feeding = v.view;
  M.epoch = v.epoch;
  std::string view = v.view;
  Class pcm_buffer = NSClassFromString(@"AVAudioPCMBuffer");
  // (the tap with an error of its own is macOS 27's: this one on every macOS the app runs on)
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
  [input installTapOnBus:0 bufferSize:4800 format:from block:^(AVAudioPCMBuffer *buf, AVAudioTime *) {
    std::vector<std::pair<double, std::vector<int16_t>>> out;
    {
      std::lock_guard<std::mutex> lock(M.mutex);
      if (M.converter != conv || M.feeding != view) return;
      AVAudioFrameCount cap = (AVAudioFrameCount)((double)buf.frameLength * 48000.0 / from.sampleRate) + 64;
      AVAudioPCMBuffer *got = [[pcm_buffer alloc] initWithPCMFormat:to frameCapacity:cap];
      __block bool given = false;
      [conv convertToBuffer:got error:nil withInputFromBlock:^AVAudioBuffer *(AVAudioPacketCount, AVAudioConverterInputStatus *status) {
        if (given) {
          *status = AVAudioConverterInputStatus_NoDataNow;
          return nil;
        }
        given = true;
        *status = AVAudioConverterInputStatus_HaveData;
        return buf;
      }];
      const float *f = got.floatChannelData ? got.floatChannelData[0] : nullptr;
      for (AVAudioFrameCount i = 0; f && i < got.frameLength; i++) {
        float c = std::isfinite(f[i]) ? std::max(-1.0f, std::min(1.0f, f[i])) : 0.0f;
        M.pcm.push_back((int16_t)(c < 0 ? lrintf(c * 32768.0f) : lrintf(c * 32767.0f)));
        if (M.pcm.size() == kMicSamples) {
          out.emplace_back(M.epoch, std::move(M.pcm));
          M.pcm.clear();
        }
      }
    }
    for (auto &[epoch, pcm] : out) mic_packet(view, epoch, pcm.data(), pcm.size());
  }];
#pragma clang diagnostic pop
  NSError *error = nil;
  if (![e startAndReturnError:&error]) {
    fprintf(stderr, "[core] the microphone did not open: %s\n", error.localizedDescription.UTF8String ?: "");
    // (not started: nothing taps it yet)
    mic_stopped(mic_stop_locked());
  }
#endif
}

/// The microphone as the views say now: opened for the view that wants it, let go of where none does (at once).
void mic_sync() {
  AVAudioEngine *gone = nil;
  {
    std::lock_guard<std::mutex> lock(M.mutex);
    const MicView *want = mic_wanted();
    if (!want || (M.engine && M.feeding != want->view)) gone = mic_stop_locked();
    if (want) M.epoch = want->epoch;
    if (want && !M.engine) mic_start_locked(*want);
  }
  mic_stopped(gone);
}

/// What the core says to the app, read for the views' states and ends (the core's thread); whether it is the
/// microphone's own answer, kept from the app.
bool screen_mic_from_core(const char *json, size_t len) {
  double id = json_id(json, len);
  if (id >= kMicFirst) return true;
  {
    std::lock_guard<std::mutex> lock(M.mutex);
    if (M.views.empty() || !M.views.count(id)) return false;
  }
  bool state = memmem(json, len, "\"state\":", 8) != nullptr;
  bool over = !state && (memmem(json, len, "\"ok\":", 5) || memmem(json, len, "\"error\":", 8));
  if (!state && !over) return false;
  NSDictionary *m = json_object(json, len);
  if (!m) return false;
  {
    std::lock_guard<std::mutex> lock(M.mutex);
    auto it = M.views.find(id);
    if (it == M.views.end()) return false;
    if (m[@"ok"] || m[@"error"]) {
      M.views.erase(it);
    } else {
      NSDictionary *value = [m[@"value"] isKindOfClass:NSDictionary.class] ? m[@"value"] : nil;
      NSDictionary *s = [value[@"state"] isKindOfClass:NSDictionary.class] ? value[@"state"] : nil;
      if (!s) return false;
      MicView &v = it->second;
      std::string phase = str_of(s[@"phase"]);
      if (!phase.empty()) v.phase = phase;
      v.control = flag_of(s[@"control"]);
      NSDictionary *mic = [s[@"mic"] isKindOfClass:NSDictionary.class] ? s[@"mic"] : nil;
      v.available = mic && flag_of(mic[@"available"]);
      v.active = v.available && flag_of(mic[@"active"]);
      v.epoch = [mic[@"epoch"] isKindOfClass:NSNumber.class] ? [mic[@"epoch"] doubleValue] : 0;
    }
  }
  mic_sync();
  return false;
}

}  // namespace

/// What the app says to the core, read for the views and whether each shares the microphone (UI thread).
static void screen_mic_from_app(const char *json, size_t len) {
  bool view = memmem(json, len, "\"screen.view\"", 13) != nullptr, on = memmem(json, len, "\"screen.micOn\"", 14) != nullptr;
  bool cancel = memmem(json, std::min<size_t>(len, 48), "\"cancel\":true", 13) != nullptr;
  if (!view && !on && !cancel) return;
  NSDictionary *m = json_object(json, len);
  if (!m || ![m[@"id"] isKindOfClass:NSNumber.class]) return;
  double id = [m[@"id"] doubleValue];
  NSDictionary *p = [m[@"params"] isKindOfClass:NSDictionary.class] ? m[@"params"] : nil;
  {
    std::lock_guard<std::mutex> lock(M.mutex);
    if (cancel) {
      if (!M.views.erase(id)) return;
    } else if (view && [m[@"call"] isEqual:@"screen.view"]) {
      MicView v;
      v.view = str_of(p[@"view"]);
      M.views[id] = v;
      return;
    } else if (on && [m[@"call"] isEqual:@"screen.micOn"]) {
      std::string name = str_of(p[@"view"]);
      bool found = false;
      for (auto &[_, v] : M.views)
        if (v.view == name) v.on = flag_of(p[@"on"]), found = true;
      if (!found) return;
    } else {
      return;
    }
  }
  mic_sync();
}

// Starting, taking and stopping a core: the app's thread and a push's.
static std::mutex alone_mutex;
static void core_stop_now(void);
static void core_start_now(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx);

static void core_start(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx) {
  std::lock_guard<std::mutex> alone_lock(alone_mutex);
  if (C.running && C.alone && on_message) {
    // One started for a push: the app's from now on, unless it failed (it says so to no one), when one starts anew.
    if (C.dead) {
      core_stop_now();
    } else {
      C.ctx = ctx;
      C.on_message.store(on_message, std::memory_order_release);
      C.alone = false;
      // The push-started core may already have emitted its `{ id: 0, auth }` handshake while
      // `on_message` was nullptr; request a fresh authoritative snapshot now that the UI is attached.
      static const char sync_auth[] = "{\"id\":0,\"call\":\"client.syncAuth\",\"params\":{}}";
      mb_core_send(sync_auth, sizeof sync_auth - 1, nullptr, 0);
      return;
    }
  }
  if (C.running) return;
  core_start_now(data_dir, cloud_origin, beta, on_message, ctx);
}

// Under alone_mutex, no core running.
static void core_start_now(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx) {
  probe_taps();
  probe_js();
  static bool at_exit = false;
  if (!at_exit) at_exit = atexit(stop_at_exit) == 0;
  C.ctx = ctx;
  C.on_message.store(on_message, std::memory_order_release);
  C.alone = false;
  C.dead = false;
  C.dataDir = data_dir;
  C.cloud = cloud_origin;
  C.beta = beta != 0;
  C.shell = nullptr;
  C.gate = new Gate();
  {
    std::lock_guard<std::mutex> lock(C.mutex);
    C.queue.clear();
    C.stopping = false;
    C.running = true;
  }
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setstacksize(&attr, 8 << 20);
  int failed = pthread_create(&C.thread, &attr, [](void *) -> void * {
    pthread_setname_np("still.fail core");
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INITIATED, 0);
    // (an exception out of a thread's function is std::terminate: what the loop let out ends the core, said)
    sf_guard([] { run(); }, [](const char *what) { fatalNoThrow(what); });
    return nullptr;
  }, nullptr);
  pthread_attr_destroy(&attr);
  if (failed) {
    // (no thread to join: not running, the app told the core failed, which starts another)
    {
      std::lock_guard<std::mutex> lock(C.mutex);
      C.running = false;
      C.queue.clear();
    }
    fatalNoThrow("the core's thread did not start");
  }
}

// The C entries the app calls: no exception leaves them into the app's C (std::terminate there).
void mb_core_start(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx) {
  sf_guard([&] { core_start(data_dir, cloud_origin, beta, on_message, ctx); }, [on_message, ctx](const char *what) {
    // (no core to end: the app told it did not start, as a core that failed at once)
    char buf[256];
    size_t n = sf_fatal_json(buf, sizeof buf, what);
    fprintf(stderr, "[core] did not start: %s\n", what);
    if (on_message) on_message(buf, n, nullptr, 0, ctx);
  });
}

static void screen_mic_from_app(const char *json, size_t len);
static void core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen);

void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  // (a message that cannot be kept ends the core: the app starts another)
  sf_guard([&] { core_send(json, len, bytes, blen); }, [](const char *what) { fatalNoThrow(what); });
}

static void core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  screen_mic_from_app(json, len);
  std::string j(json, len);
  bool has = bytes != nullptr;
  std::string b = has ? std::string(reinterpret_cast<const char *>(bytes), blen) : std::string();
  std::string what = core_timed() ? perf_asked(j) : std::string();
  post([j = std::move(j), b = std::move(b), has, what = std::move(what)](jsi::Runtime &rt) {
    if (!what.empty()) perf_task = what;
    jsi::Object sf = stillfail(rt);
    if (has)
      sf.getPropertyAsFunction(rt, "receiveBytes").callWithThis(rt, sf, jsi::Value(C.client), jsi::String::createFromUtf8(rt, j), array_buffer(rt, b.data(), b.size()));
    else
      sf.getPropertyAsFunction(rt, "receive").callWithThis(rt, sf, jsi::Value(C.client), jsi::String::createFromUtf8(rt, j));
  });
}

int mb_core_screen_ack(double call, double ts) {
  void *shell = C.shell;
  if (!shell || !C.running || call < 1) return 0;
  return sf_shell_screen_ack(shell, (uint64_t)call, ts);
}

int mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us) {
  void *shell = C.shell;
  if (!shell || !C.running || call < 1) return 0;
  return sf_shell_screen_ack_wait(shell, (uint64_t)call, ts, wait_us);
}

int mb_core_screen_input(double call, const uint8_t *json, size_t len) {
  void *shell = C.shell;
  if (!shell || !C.running || call < 1 || !json || len == 0) return 0;
  return sf_shell_screen_input(shell, (uint64_t)call, json, len);
}

// What the shell did of remote screens since its caller last asked (`tap.views=… tap.video=… tap.direct.video=…
// tap.audio=… tap.direct.audio=… tap.audio.undecoded=… tap.audio.resumed=… tap.acks=… tap.inputs=… istream.read=… istream.write=…`:
// those read, those of them the app's host
// took itself rather than the app's queue, and the acks it sent itself, and how many reads of streams the core asked
// meanwhile): whether the views are tapped (client/shell istream.tap) and their frames go straight to the decoder
// (mb_core_route_media). Each caller (`who`: 0 MBUI_PROBE's timer below, 1 the iOS host's performance record,
// ios_app.m) keeps its own counts; called from one thread each. Into `out` (n bytes, ended), its length (0: none).
extern "C" int mb_core_tap_line(int who, char *out, size_t n) {
  static NSDictionary *was[2];
  if (who < 0 || who > 1 || n == 0 || !C.running) return 0;
  out[0] = 0;
  size_t len = 0;
  uint8_t *got = sf_shell_stats(&len);
  if (!got) return 0;
  NSDictionary *calls = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:got length:len] options:0 error:nil][@"calls"];
  sf_free(got, len);
  if (![calls isKindOfClass:NSDictionary.class]) return 0;
  auto count = [&](NSDictionary *d, NSString *k) -> long long {
    NSArray *a = [d[k] isKindOfClass:NSArray.class] ? d[k] : nil;
    return a.count ? [a[0] longLongValue] : 0;
  };
  NSArray<NSString *> *taps = @[ @"tap.views", @"tap.video", @"tap.direct.video", @"tap.audio", @"tap.direct.audio", @"tap.audio.undecoded", @"tap.audio.resumed", @"tap.acks", @"tap.inputs", @"istream.read", @"istream.write" ];
  NSMutableString *line = [NSMutableString string];
  for (NSString *k in taps)
    [line appendFormat:@"%@%@=%lld", line.length ? @" " : @"", k, count(calls, k) - count(was[who], k)];
  // (the shell's other operations asked most since, the 6 most, as `ops: name=N …`)
  {
    NSMutableDictionary<NSString *, NSNumber *> *more = [NSMutableDictionary dictionary];
    for (NSString *k in calls) {
      long long d = count(calls, k) - count(was[who], k);
      if (d > 0 && ![taps containsObject:k]) more[k] = @(d);
    }
    NSArray<NSString *> *top = [more keysSortedByValueUsingComparator:^(NSNumber *a, NSNumber *b) { return [b compare:a]; }];
    if (top.count) [line appendString:@" ops:"];
    for (NSUInteger i = 0; i < MIN(top.count, (NSUInteger)6); i++) [line appendFormat:@" %@=%@", top[i], more[top[i]]];
  }
  was[who] = calls;
  return snprintf(out, n, "%s", line.UTF8String);
}

// What the core's thread spent its time on since last asked (the record's, perf_tally), the 6 longest, as
// `busy=N% tasks=N 120ms/30 shell:fetch | 80ms/2 app:chat.send | …` over `span_ms`; taken (counted anew from here). Its length (0: nothing ran).
static int perf_line(double span_ms, char *out, size_t n);

extern "C" int mb_core_perf_line(double span_ms, char *out, size_t n) {
  if (n) out[0] = 0;
  int said = 0;
  sf_guard([&] { said = perf_line(span_ms, out, n); }, [](const char *) {});
  return said;
}

static int perf_line(double span_ms, char *out, size_t n) {
  std::vector<std::pair<std::string, std::pair<long, double>>> all;
  {
    std::lock_guard<std::mutex> lock(perf_tasks.mutex);
    all.assign(perf_tasks.by.begin(), perf_tasks.by.end());
    perf_tasks.by.clear();
  }
  if (n == 0) return 0;
  out[0] = 0;
  if (all.empty()) return 0;
  std::sort(all.begin(), all.end(), [](auto &a, auto &b) { return a.second.second > b.second.second; });
  double ms = 0;
  long tasks = 0;
  for (auto &e : all) {
    ms += e.second.second;
    tasks += e.second.first;
  }
  int at = snprintf(out, n, "busy=%.0f%% tasks=%ld", ms * 100.0 / std::max(1.0, span_ms), tasks);
  for (size_t i = 0; i < std::min<size_t>(all.size(), 6) && at > 0 && (size_t)at < n; i++)
    at += snprintf(out + at, n - at, "%s%.0fms/%ld %s", i ? " | " : " ", all[i].second.second, all[i].second.first, all[i].first.c_str());
  return at;
}

// MBUI_PROBE=1: what the shell did of remote screens every 5 s, on the log (`PROBE core: tap.views=…`: mb_core_tap_line),
// and what the core's thread spent its time on (`PROBE core js: busy=…`: mb_core_perf_line), unless the record takes
// that (the iOS host's, while it is kept: one taker, or each would see half).
static void probe_taps(void) {
  static dispatch_source_t timer;
  if (timer || !getenv("MBUI_PROBE")) return;
  timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
  dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC), 5 * NSEC_PER_SEC, NSEC_PER_SEC);
  dispatch_source_set_event_handler(timer, ^{
    char line[512];
    if (mb_core_tap_line(0, line, sizeof line) > 0) fprintf(stderr, "PROBE core: %s\n", line);
    char js[900];
    if (!mb_perf_on() && mb_core_perf_line(5000, js, sizeof js) > 0) fprintf(stderr, "PROBE core js: %s\n", js);
  });
  dispatch_resume(timer);
}

void mb_core_stop(void) {
  sf_guard([] {
    std::lock_guard<std::mutex> alone_lock(alone_mutex);
    core_stop_now();
    C.alone = false;
  }, [](const char *what) { fprintf(stderr, "[core] stop: %s\n", what); });
}

// The core a push needs: the one running, else one with no app's client yet, which the app takes if it starts meanwhile.
// 1 when one runs.
extern "C" int mb_core_start_alone(const char *data_dir, const char *cloud_origin, int beta) {
  int runs = 0;
  sf_guard([&] {
    std::lock_guard<std::mutex> alone_lock(alone_mutex);
    if (!C.running) {
      core_start_now(data_dir, cloud_origin, beta, nullptr, nullptr);
      C.alone = C.running;
    }
    if (C.running) {
      C.alone_users++;
      runs = 1;
    }
  }, [](const char *what) { fprintf(stderr, "[core] start for a push: %s\n", what); });
  return runs;
}

// The push handled: the core started for it stopped once the last push lease releases, unless the app has taken it.
extern "C" void mb_core_stop_alone(void) {
  sf_guard([] {
    std::lock_guard<std::mutex> alone_lock(alone_mutex);
    if (C.alone_users > 0) C.alone_users--;
    if (C.alone_users == 0 && C.running && C.alone) {
      core_stop_now();
      C.alone = false;
    }
  }, [](const char *what) { fprintf(stderr, "[core] stop after a push: %s\n", what); });
}

// `call` asked of the core with `params` (JSON) on the UI's client under an id of a push's; `done(1)` when it answered
// well, `done(0)` when it failed or the core stopped first. On the core's thread, or the caller's when no core runs.
extern "C" void mb_core_ask(const char *call, const char *params, void (^done)(int)) {
  double id = -1;
  sf_guard([&] {
    {
      std::lock_guard<std::mutex> lock(asks_mutex);
      double next = next_ask;
      asks[next] = [done copy];
      id = next;
      next_ask = next_ask + 1 >= kMicFirst ? kPushFirst : next_ask + 1;
    }
    char head[96];
    snprintf(head, sizeof head, "{\"id\":%.0f,\"call\":\"%s\",\"params\":", id, call);
    std::string json = std::string(head) + params + "}";
    bool running;
    {
      std::lock_guard<std::mutex> lock(C.mutex);
      running = C.running && !C.stopping;
    }
    if (running) mb_core_send(json.data(), json.size(), nullptr, 0);
    else asks_failed();
  }, [&](const char *) {
    // (not asked: this one failed, if it is still waiting, and nothing else)
    bool waiting = id < 0;
    if (id >= 0) {
      std::lock_guard<std::mutex> lock(asks_mutex);
      waiting = asks.erase(id) > 0;
    }
    if (waiting && done) done(0);
  });
}

static void core_stop_now(void) {
  // (the views went with the core: this Mac's microphone let go of, a core started again told them anew)
  {
    std::lock_guard<std::mutex> lock(M.mutex);
    M.views.clear();
  }
  mic_sync();
  if (!C.running) return;
  {
    std::lock_guard<std::mutex> lock(C.mutex);
    C.stopping = true;
  }
  C.wake.notify_all();
  pthread_join(C.thread, nullptr);
  {
    // An answer under way finishes posting first (and is dropped); none reaches the core after.
    std::lock_guard<std::mutex> lock(C.gate->mutex);
    C.gate->open = false;
  }
  C.on_message.store(nullptr, std::memory_order_release);
  if (C.shell) sf_shell_stop(C.shell);
  C.shell = nullptr;
  {
    std::lock_guard<std::mutex> lock(C.mutex);
    C.queue.clear();
    C.running = false;
  }
  asks_failed();
}

#if TARGET_OS_IPHONE
#include <fcntl.h>

// iOS core data directory ($MBUI_CORE_DATA, else ~/Library/Application Support/<bundle id, or mbui>/core),
// matching `sfcore/apple_engine.m` `core_data_dir` and `stillfail_host_apple.m` (`STILLFAIL_CORE_TS`).
static const char *ios_core_data_dir(void) {
  static char *dir;
  if (dir) return dir;
  @autoreleasepool {
    const char *env = getenv("MBUI_CORE_DATA");
    NSString *path = env && *env ? @(env) : nil;
    if (!path) {
      NSURL *support = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory inDomains:NSUserDomainMask].firstObject;
      NSString *app = NSBundle.mainBundle.bundleIdentifier ?: @"mbui";
      path = [[support.path stringByAppendingPathComponent:app] stringByAppendingPathComponent:@"core"];
    }
    [NSFileManager.defaultManager createDirectoryAtPath:path withIntermediateDirectories:YES attributes:nil error:nil];
    dir = strdup(path.fileSystemRepresentation);
  }
  return dir;
}

// How long a push's work may take: iOS gives a woken app about 30 s, and suspends or ends one that has not said it is done.
static const int64_t PUSH_BRING_NS = 25 * NSEC_PER_SEC;
// Push notifications bring one session's latest updates while the app is not open (active leases counted in C.alone_users under alone_mutex).

// Whether the core's files can be read: not before the device's first unlock, when a core started would find its
// database and Keychain closed and take them for empty. An empty directory has no account to bring anything for.
static BOOL core_files_open(const char *dir) {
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

static NSString *push_json_of(NSDictionary *value) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
  return data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"{}";
}

// What a push is about, onto the device (`notice.bring`, as Android's Push.java): the core told how long the app was
// away first, since its connections likely went while it was frozen. Replaces ios_app.m's weak one for both
// `IOS_UI=mbui` and `IOS_UI=pion` (which both link `libmbui_core.a`).
extern "C" void mb_core_pushed(NSString *workspace, NSString *station, NSString *session, NSString *seq, double away, void (^finish)(BOOL)) {
  const char *dir = ios_core_data_dir();
  if (!core_files_open(dir)) {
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
  if (!mb_core_start_alone(dir, cloud && *cloud ? cloud : "https://app.still.fail", beta && !strcmp(beta, "1"))) {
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
      mb_core_stop_alone();
      dispatch_async(dispatch_get_main_queue(), ^{ finish(brought); });
    });
  };
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, PUSH_BRING_NS), dispatch_get_main_queue(), ^{ end(NO, "timed out"); });
  NSMutableDictionary *bring = [@{@"station" : [NSString stringWithFormat:@"%@/%@", workspace, station], @"session" : session} mutableCopy];
  NSCharacterSet *notDigits = NSCharacterSet.decimalDigitCharacterSet.invertedSet;
  if (seq.length && [seq rangeOfCharacterFromSet:notDigits].location == NSNotFound) bring[@"seq"] = @(seq.longLongValue);
  NSString *params = push_json_of(bring);
  void (^ask_bring)(void) = ^{
    mb_core_ask("notice.bring", params.UTF8String, ^(int ok) {
      dispatch_async(dispatch_get_main_queue(), ^{ end(ok != 0, ok ? "done" : "failed"); });
    });
  };
  if (away < 0) {
    ask_bring();
    return;
  }
  mb_core_ask("client.wake", push_json_of(@{@"away" : @(away), @"station" : bring[@"station"]}).UTF8String, ^(int ok) {
    (void)ok;
    dispatch_async(dispatch_get_main_queue(), ask_bring);
  });
}
#endif
