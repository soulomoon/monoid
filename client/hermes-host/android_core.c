// The still.fail client core on Android (core_api.h): the app's engine (apps/mbui/engine, its C API engine.h, prebuilt as
// libstillfail_hermes.so: Hermes 0.81.4 with its JSI, the core's thread, its tasks and timers on CLOCK_BOOTTIME,
// `__native`, on the Rust shell libstillfail_shell.so), the one Windows' app runs too. scripts/android.sh takes both
// from `node scripts/native.ts path engine|shell android-arm64` and Hermes from React Native's hermes-android, and puts
// the core, as Hermes bytecode, in the APK's assets (core.hbc: scripts/core.sh hermes).
//
// What the core says comes straight here, on the core's thread, through core_native.c into mbui's queue (mb_post),
// which asks for the frame that takes it; the calls only the app does (`secure.*`: the Android Keystore; `listen.*`: a
// loopback listener, dev.mbui.Loopback; `picked.*`: a picked file read a part at a time) go to a dev.mbui.CoreHost
// (android/), which answers on threads of its own through the engine's sf_engine_complete.
//
// A remote screen's view the core taps (client/shell `istream.tap`) is read by the shell itself: its picture's and
// sound's messages come to the app straight from the shell's threads (sf_engine_tap: shell_say, on_message as the
// core's), each record offered first to the app's host (shell_media: mbui's mb_stream_route_take, handed over by
// src/sfcore/android_engine.c), which takes those of a view the app routed to a stream (decoded, shown and
// acknowledged there, past the app's queue); the app acknowledges such a view's frames through the shell too
// (mb_core_screen_ack). MBUI_PROBE=1 (or `adb shell setprop debug.mbui.probe 1`) says what the shell did of them every
// 5 s (`PROBE core: …`).
//
// MB_CORE_TRACE=1 in the app's environment says what the core says (its first 400 bytes) and the app's calls in the
// log.
//
// mb_core_start/send/stop come from the UI's thread (MBView's app thread); on_message runs on the core's. A push delivered with no core
// running (the app's process started for it: dev.mbui.Push) starts one alone (CoreHost.startAlone, FCM's thread), which
// the app takes as its own if it starts meanwhile (its on_message set then), else is stopped once the push is handled
// (CoreHost.stopAlone), as still.fail's PushService starts its StillFailCore. The app's own activity starts one so
// too as it is made (StillfailApp coreAhead), off the UI's thread and before the window's surface: the app takes it as
// it starts.
//
// STILLFAIL_CORE_DUAL (pion/app/scripts/android-pion.sh with STILLFAIL_CORE=dual): linked beside the pure-Pion core
// (pion/client-core), which answers core_api.h's own names, so this core's are hermes_mb_core_* and its JNI natives of
// CoreHost.startAlone/stopAlone/running and AdbCore.send are hermes_android_*, which pion/app's stillfail_host_android.c
// calls where this process runs Hermes (one engine a process: pion/app/native/core_mode_switch.h).
#include <jni.h>
#include <dlfcn.h>
#include <pthread.h>
#include <stdatomic.h>
#include <android/log.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/system_properties.h>
#include <unistd.h>
#include "core_api.h"
#include "engine.h"

#define CORE_LOG(...) __android_log_print(ANDROID_LOG_INFO, "mbui", __VA_ARGS__)

// The app's classes it finds (CoreHost, AdbCore, CoreProfile) and binds (CoreHost's natives): still.fail's Java,
// dev.mbui, whichever host it is built with (mbui's, or invar's for the pure-Pion UI: STILLFAIL_UI=pion).
#define MB_CORE_CLASS(name) "dev/mbui/" name
#define MB_CORE_JNI(name) Java_dev_mbui_CoreHost_##name
#ifdef STILLFAIL_CORE_DUAL
#define MB_CORE_API(name) hermes_##name
#else
#define MB_CORE_API(name) name
#endif

JavaVM *mb_android_vm(void);  // android_host.c

static struct {
  _Atomic int ready;
  jclass core_host, string, adb_core;
  jmethodID adb_says;
  jfieldID adb_bound;  // AdbCore.bound, set by adb_bind once the core runs (NULL: the app has no AdbCore)
  jmethodID data_dir, asset, init, started, closing, string_init, secure_test, on_app, get_bytes, sync;
  jstring utf8_name;
  jobject listener;  // this core's CoreHost
  _Atomic(sf_engine *) engine;
  _Atomic mb_core_message_fn on_message;
  _Atomic int dead;  // set on fatal while running; stops mb_core_start from adopting a dead coreAhead engine
  _Atomic(void *) ctx;
  int alone;  // background holder count for the current core generation
  uint64_t gen;  // monotonic instance id incremented on each core start
  char origin[512];  // the still.fail cloud it was started with, and its channel
  int beta;
} A;

// starting, taking and stopping a core: the app's (GL) thread and a push's
static pthread_mutex_t A_lock = PTHREAD_MUTEX_INITIALIZER;
// one-time JNI class/method init (strictly nested inside or independent of A_lock, never acquires A_lock)
static pthread_mutex_t A_init_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t A_dir_lock = PTHREAD_MUTEX_INITIALIZER;
// short leaf lock guarding java_send against concurrent sf_engine_stop (never held while joining the core thread)
static pthread_mutex_t A_send_lock = PTHREAD_MUTEX_INITIALIZER;

// What the shell says and offers of a tapped view, from its threads (shell_say, shell_media), while a core runs:
// `tap_open` under T_lock, closed before the engine stops, so nothing reaches the app after.
static pthread_mutex_t T_lock = PTHREAD_MUTEX_INITIALIZER;
static int tap_open;
static mb_core_media_fn media_take;

// A thread this attached to the VM (the core's, as it first calls the app) is detached as it ends: a thread that ends
// attached aborts the process.
static pthread_key_t A_attached;
static pthread_once_t A_attached_once = PTHREAD_ONCE_INIT;

static void detach_thread(void *unused) {
  (void)unused;
  JavaVM *vm = mb_android_vm();
  (*vm)->DetachCurrentThread(vm);
}

static void attached_key(void) { pthread_key_create(&A_attached, detach_thread); }

static JNIEnv *core_env(void) {
  JavaVM *vm = mb_android_vm();
  JNIEnv *env = NULL;
  if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) != JNI_OK) {
    (*vm)->AttachCurrentThread(vm, &env, NULL);
    pthread_once(&A_attached_once, attached_key);
    pthread_setspecific(A_attached, (void *)1);
  }
  return env;
}

static int cleared(JNIEnv *env) {
  if (!(*env)->ExceptionCheck(env)) return 0;
  (*env)->ExceptionDescribe(env);
  (*env)->ExceptionClear(env);
  return 1;
}

// A Java String of UTF-8 (NewStringUTF takes modified UTF-8, which an emoji is not).
static jstring jstring_utf8(JNIEnv *env, const char *p, size_t n) {
  jbyteArray b = (*env)->NewByteArray(env, (jsize)n);
  (*env)->SetByteArrayRegion(env, b, 0, (jsize)n, (const jbyte *)p);
  jstring s = (jstring)(*env)->NewObject(env, A.string, A.string_init, b, A.utf8_name);
  (*env)->DeleteLocalRef(env, b);
  return s;
}

// A Java String's UTF-8 (its getBytes("UTF-8"): GetStringUTFChars is modified UTF-8), malloc'd, NUL-terminated.
static char *utf8_of(JNIEnv *env, jstring s, size_t *len) {
  jbyteArray b = (jbyteArray)(*env)->CallObjectMethod(env, s, A.get_bytes, A.utf8_name);
  if (cleared(env) || !b) {
    *len = 0;
    return NULL;
  }
  jsize n = (*env)->GetArrayLength(env, b);
  char *out = malloc((size_t)n + 1);
  if (out) {
    (*env)->GetByteArrayRegion(env, b, 0, n, (jbyte *)out);
    out[n] = 0;
  }
  (*env)->DeleteLocalRef(env, b);
  *len = out ? (size_t)n : 0;
  return out;
}

static jbyteArray jbytes(JNIEnv *env, const void *p, size_t n) {
  jbyteArray b = (*env)->NewByteArray(env, (jsize)n);
  if (n) (*env)->SetByteArrayRegion(env, b, 0, (jsize)n, (const jbyte *)p);
  return b;
}

// ── what the engine calls back, on the core's thread (sf_engine_host) ──

static int tracing(void) {
  const char *t = getenv("MB_CORE_TRACE");
  return t && t[0] == '1';
}

// The app's Java (dev.mbui.AdbCore: 共享调试's service, which goes on while the app is behind and its frames stop)
// asks the core on the UI's own client with ids of its own, from java_ids on; what the core says to those (it writes
// the id first: client/core-ts protocol.ts) goes to AdbCore.says, not to the app.
#define JAVA_IDS 1000000000LL

static int java_said(const char *p, size_t n) {
  static const char head[] = "{\"id\":";
  size_t h = sizeof head - 1;
  if (n <= h || memcmp(p, head, h) != 0) return 0;
  long long id = 0;
  size_t i = h;
  if (i < n && p[i] == '-') return 0;
  for (; i < n && p[i] >= '0' && p[i] <= '9' && i < h + 19; i++) id = id * 10 + (p[i] - '0');
  return id >= JAVA_IDS;
}

// What the core said to the app's Java, the bytes beside it (NULL: none), to AdbCore.says on the core's thread.
static void to_java(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  if (!A.adb_core) return;
  JNIEnv *env = core_env();
  jbyteArray j = jbytes(env, json, len);
  jbyteArray b = bytes ? jbytes(env, bytes, blen) : NULL;
  (*env)->CallStaticVoidMethod(env, A.adb_core, A.adb_says, j, b);
  cleared(env);
  (*env)->DeleteLocalRef(env, j);
  if (b) (*env)->DeleteLocalRef(env, b);
}

// What the core says: to the app, or (an answer to the app's Java: 共享调试's calls, a video's parts its player reads
// past the app, NativeViews.Direct) to AdbCore; a frame's bytes beside its JSON.
static void engine_say(void *ctx, const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)ctx;
  static const uint8_t none = 0;
  if (!bytes && tracing()) CORE_LOG("core says %.*s%s", len < 400 ? (int)len : 400, json, len > 400 ? "…" : "");
  if (!bytes && len >= 9 && memcmp(json, "{\"fatal\":", 9) == 0) {
    atomic_store_explicit(&A.dead, 1, memory_order_release);
  }
  if (java_said(json, len)) {
    to_java(json, len, bytes, blen);
    return;
  }
  mb_core_message_fn fn = atomic_load_explicit(&A.on_message, memory_order_acquire);
  void *app_ctx = atomic_load_explicit(&A.ctx, memory_order_acquire);
  if (bytes) {
    if (fn) fn(json, len, blen ? bytes : &none, blen, app_ctx);
    return;
  }
  if (fn) fn(json, len, NULL, 0, app_ctx);
}

// A tapped remote screen's message for the app, from the shell's threads (sf_engine_tap), as the core's would be said.
static void shell_say(void *ctx, const uint8_t *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)ctx;
  static const uint8_t none = 0;
  pthread_mutex_lock(&T_lock);
  mb_core_message_fn fn = atomic_load_explicit(&A.on_message, memory_order_acquire);
  void *app_ctx = atomic_load_explicit(&A.ctx, memory_order_acquire);
  if (tap_open && fn) fn((const char *)json, len, bytes ? (blen ? bytes : &none) : NULL, blen, app_ctx);
  pthread_mutex_unlock(&T_lock);
}

// A tapped remote screen's record offered to the app's host before it is said (client/shell `Media`): whether it took it.
static uint8_t shell_media(void *ctx, uint64_t call, uint8_t kind, uint8_t key, uint64_t seq, uint64_t ts,
                           const uint8_t *bytes, size_t len) {
  (void)ctx;
  int took = 0;
  pthread_mutex_lock(&T_lock);
  mb_core_media_fn take = media_take;
  if (tap_open && take && atomic_load_explicit(&A.on_message, memory_order_acquire)) took = take(call, kind, key, seq, ts, bytes, len);
  pthread_mutex_unlock(&T_lock);
  return took ? 1 : 0;
}

void MB_CORE_API(mb_core_route_media)(mb_core_media_fn take) {
  pthread_mutex_lock(&T_lock);
  media_take = take;
  pthread_mutex_unlock(&T_lock);
}

int MB_CORE_API(mb_core_screen_ack)(double call, double ts) {
  sf_engine *e = atomic_load_explicit(&A.engine, memory_order_acquire);
  if (!e || call < 1) return 0;
  return sf_engine_screen_ack(e, (uint64_t)call, ts);
}

int MB_CORE_API(mb_core_screen_ack_wait)(double call, double ts, uint32_t wait_us) {
  sf_engine *e = atomic_load_explicit(&A.engine, memory_order_acquire);
  if (!e || call < 1) return 0;
  return sf_engine_screen_ack_wait(e, (uint64_t)call, ts, wait_us);
}

int MB_CORE_API(mb_core_screen_input)(double call, const uint8_t *json, size_t len) {
  sf_engine *e = atomic_load_explicit(&A.engine, memory_order_acquire);
  if (!e || call < 1 || !json || len == 0) return 0;
  return sf_engine_screen_input(e, (uint64_t)call, json, len);
}

// A call only the app does, to its CoreHost (onApp), which answers through complete; one it does not take, failed.
static void engine_app_call(void *ctx, uint64_t id, const char *op, const char *json, size_t len, const uint8_t *bytes,
                            size_t blen) {
  (void)ctx;
  JNIEnv *env = core_env();
  jstring name = (*env)->NewStringUTF(env, op);
  jbyteArray head = jbytes(env, json, len);
  jbyteArray b = bytes ? jbytes(env, bytes, blen) : NULL;
  (*env)->CallVoidMethod(env, A.listener, A.on_app, (jlong)id, name, head, b);
  (*env)->DeleteLocalRef(env, name);
  (*env)->DeleteLocalRef(env, head);
  if (b) (*env)->DeleteLocalRef(env, b);
  if (cleared(env)) {
    sf_engine *e = atomic_load_explicit(&A.engine, memory_order_acquire);
    if (e) {
      char why[160];
      int n = snprintf(why, sizeof why, "the app did not take %s", op);
      sf_engine_complete(e, id, NULL, 0, why, (size_t)n, NULL, 0);
    }
  }
}

// The core's log, as still.fail's app had it in logcat (StillFailCore).
static void engine_log(void *ctx, int level, const char *text, size_t len) {
  (void)ctx;
  int priority = level >= 3 ? ANDROID_LOG_ERROR : level == 2 ? ANDROID_LOG_WARN : level == 1 ? ANDROID_LOG_INFO : ANDROID_LOG_DEBUG;
  __android_log_print(priority, "StillFailCore", "%.*s", (int)len, text);
}

// The core's thread, attached to the VM before Hermes runs there (engine.h `thread`): Hermes answers String's
// normalize, Intl and the rest in Java, through fbjni, which takes the thread's JNIEnv as it is.
//
// Named, and put ahead of the app's own background threads (the shell's, the VM's, each at nice 0) and behind the two
// the frame is drawn by (the UI's and RenderThread, -10 while the app is in front): what the screen waits for is
// answered here. It ran at nice 0, as a thread made with no word of it does (read on an Android 15 emulator, beta
// 8471: `Thread-6`), where Apple's host says user-initiated (apple_core.mm). -4 is Android's THREAD_PRIORITY_DISPLAY.
// What it gains on a phone is not measured: an emulator's cores are all alike and idle.
static void engine_thread(void *ctx) {
  (void)ctx;
  core_env();
  pthread_setname_np(pthread_self(), "stillfail-core");
  if (setpriority(PRIO_PROCESS, (id_t)gettid(), -4) != 0) CORE_LOG("core: its thread stays at the default priority: %s", strerror(errno));
}

// A call only the app answers at once (engine.h `app_sync`: `text.collate`, the order people read names in), its
// CoreHost.sync's answer: malloc'd JSON, or NULL (none: the shell's).
static char *engine_app_sync(void *ctx, const char *op, const char *json, size_t len) {
  (void)ctx;
  if (!A.sync) return NULL;
  JNIEnv *env = core_env();
  jstring name = (*env)->NewStringUTF(env, op);
  jstring ask = jstring_utf8(env, json, len);
  jstring said = (jstring)(*env)->CallStaticObjectMethod(env, A.core_host, A.sync, name, ask);
  (*env)->DeleteLocalRef(env, name);
  (*env)->DeleteLocalRef(env, ask);
  if (cleared(env) || !said) return NULL;
  size_t n = 0;
  char *out = utf8_of(env, said, &n);
  (*env)->DeleteLocalRef(env, said);
  return out;
}

// What the app's Java asks the core (AdbCore.send): the UI's client, the core's thread takes it in order.
static void JNICALL java_send(JNIEnv *env, jclass cls, jstring json) {
  if (!json) return;
  size_t n = 0;
  char *s = utf8_of(env, json, &n);
  if (!s) return;
  pthread_mutex_lock(&A_send_lock);
  sf_engine *e = atomic_load_explicit(&A.engine, memory_order_acquire);
  if (e) sf_engine_receive(e, s, n, NULL, 0);
  pthread_mutex_unlock(&A_send_lock);
  free(s);
}

// CoreHost's answer to a call it was handed: `error` null when it succeeded. Never after closing (CoreHost.answer).
static void JNICALL host_complete(JNIEnv *env, jclass cls, jlong handle, jlong id, jstring json, jstring error,
                                  jbyteArray bytes) {
  sf_engine *e = (sf_engine *)(intptr_t)handle;
  if (!e) return;
  size_t jn = 0, en = 0;
  char *j = json ? utf8_of(env, json, &jn) : NULL;
  char *er = error ? utf8_of(env, error, &en) : NULL;
  jsize bn = bytes ? (*env)->GetArrayLength(env, bytes) : 0;
  jbyte *b = bytes ? (*env)->GetByteArrayElements(env, bytes, NULL) : NULL;
  static const uint8_t none = 0;
  sf_engine_complete(e, (uint64_t)id, j ? j : "", jn, er, er ? en : 0, bytes ? (b && bn ? (const uint8_t *)b : &none) : NULL,
                     (size_t)bn);
  if (b) (*env)->ReleaseByteArrayElements(env, bytes, b, JNI_ABORT);
  free(j);
  free(er);
}

// The core's JS sampled for `seconds`, its trace written to `path` (CoreProfile.sample).
static void JNICALL profile_sample(JNIEnv *env, jclass cls, jint seconds, jstring path) {
  size_t n = 0;
  char *p = utf8_of(env, path, &n);
  if (p) sf_engine_profile((int)seconds, p);
  free(p);
}

// What the shell has been asked so far, as JSON (CoreProfile.shellStats).
static jstring JNICALL profile_shell_stats(JNIEnv *env, jclass cls) {
  size_t n = 0;
  char *stats = sf_engine_shell_stats(&n);
  jstring s = stats ? jstring_utf8(env, stats, n) : NULL;
  free(stats);
  return s;
}

// Hands Android's JavaVM and a process-lifetime global ref to the Application context to libstillfail_shell.so once
// before any iroh endpoint binds, so n0-dns-resolver reads the active network's DNS servers through ConnectivityManager
// instead of falling back to public DoH resolvers. Resolved dynamically so older shell libraries remain compatible.
static void init_shell_android(JNIEnv *env) {
  static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
  static int done;
  pthread_mutex_lock(&lock);
  if (done) {
    pthread_mutex_unlock(&lock);
    return;
  }
  jmethodID get_ctx = (*env)->GetStaticMethodID(env, A.core_host, "context", "()Landroid/content/Context;");
  if (cleared(env) || !get_ctx) {
    CORE_LOG("core: Android DNS init skipped: CoreHost.context() not found");
    pthread_mutex_unlock(&lock);
    return;
  }
  jobject local = (*env)->CallStaticObjectMethod(env, A.core_host, get_ctx);
  if (cleared(env) || !local) {
    CORE_LOG("core: Android DNS init skipped: CoreHost.context() returned null");
    pthread_mutex_unlock(&lock);
    return;
  }
  void (*init_fn)(void *, void *) = (void (*)(void *, void *))dlsym(RTLD_DEFAULT, "sf_shell_init_android");
  void *lib = NULL;
  if (!init_fn) {
    lib = dlopen("libstillfail_shell.so", RTLD_LAZY | RTLD_NOLOAD);
    if (lib) init_fn = (void (*)(void *, void *))dlsym(lib, "sf_shell_init_android");
  }
  if (!init_fn) {
    CORE_LOG("core: Android DNS init skipped: sf_shell_init_android not exported");
  } else {
    jobject global = (*env)->NewGlobalRef(env, local);
    if (!global) {
      CORE_LOG("core: Android DNS init skipped: NewGlobalRef failed");
    } else {
      init_fn((void *)mb_android_vm(), (void *)global);
      done = 1;
    }
  }
  if (lib) dlclose(lib);
  (*env)->DeleteLocalRef(env, local);
  pthread_mutex_unlock(&lock);
}

// The classes and methods, once, from the UI's thread (a thread of the app's, whose class loader finds dev.mbui.*).
static int core_init(JNIEnv *env) {
  if (atomic_load_explicit(&A.ready, memory_order_acquire)) return 1;
  pthread_mutex_lock(&A_init_lock);
  if (atomic_load_explicit(&A.ready, memory_order_acquire)) {
    pthread_mutex_unlock(&A_init_lock);
    return 1;
  }
  jclass ch = (*env)->FindClass(env, MB_CORE_CLASS("CoreHost"));
  if (cleared(env) || !ch) {
    pthread_mutex_unlock(&A_init_lock);
    return 0;
  }
  A.core_host = (*env)->NewGlobalRef(env, ch);
  init_shell_android(env);
  A.string = (*env)->NewGlobalRef(env, (*env)->FindClass(env, "java/lang/String"));
  A.string_init = (*env)->GetMethodID(env, A.string, "<init>", "([BLjava/lang/String;)V");
  A.utf8_name = (*env)->NewGlobalRef(env, (*env)->NewStringUTF(env, "UTF-8"));
  A.data_dir = (*env)->GetStaticMethodID(env, A.core_host, "dataDir", "()Ljava/lang/String;");
  A.asset = (*env)->GetStaticMethodID(env, A.core_host, "asset", "(Ljava/lang/String;)[B");
  A.init = (*env)->GetMethodID(env, A.core_host, "<init>", "(Ljava/lang/String;)V");
  A.started = (*env)->GetMethodID(env, A.core_host, "started", "(J)V");
  A.closing = (*env)->GetMethodID(env, A.core_host, "closing", "()V");
  A.secure_test = (*env)->GetStaticMethodID(env, A.core_host, "secureTest", "()V");
  A.on_app = (*env)->GetMethodID(env, A.core_host, "onApp", "(JLjava/lang/String;[B[B)V");
  A.sync = (*env)->GetStaticMethodID(env, A.core_host, "sync", "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;");
  A.get_bytes = (*env)->GetMethodID(env, A.string, "getBytes", "(Ljava/lang/String;)[B");
  JNINativeMethod natives[] = {
      {"complete", "(JJLjava/lang/String;Ljava/lang/String;[B)V", (void *)host_complete},
  };
  (*env)->RegisterNatives(env, A.core_host, natives, 1);
  if (cleared(env)) {
    pthread_mutex_unlock(&A_init_lock);
    return 0;
  }
  // 共享调试's own client (dev.mbui.AdbCore), where the app has it
  jclass adb = (*env)->FindClass(env, MB_CORE_CLASS("AdbCore"));
  if (!cleared(env) && adb) {
#ifdef STILLFAIL_CORE_DUAL
    // (AdbCore.send is the library's own export, which hands it here: hermes_android_adb_send)
    int registered = 1;
#else
    JNINativeMethod sends[] = {{"send", "(Ljava/lang/String;)V", (void *)java_send}};
    // (AdbCore sends nothing till `bound`, set by adb_bind once the core runs: before, a call of its native finds
    // nothing registered, or no engine to take it and no AdbCore.says for its answer)
    int registered = (*env)->RegisterNatives(env, adb, sends, 1) == JNI_OK;
    cleared(env);
#endif
    A.adb_says = (*env)->GetStaticMethodID(env, adb, "says", "([B[B)V");
    if (!cleared(env) && A.adb_says) {
      A.adb_core = (*env)->NewGlobalRef(env, adb);
      jfieldID bound = registered ? (*env)->GetStaticFieldID(env, adb, "bound", "Z") : NULL;
      if (!cleared(env)) A.adb_bound = bound;
    }
    (*env)->DeleteLocalRef(env, adb);
  }
  // the core's JS sampled, and what the shell was asked (the engine's):
  // dev.mbui.CoreProfile's, for CoreProfileReceiver and MemoryWatch (their `this` is the class, which neither reads)
  jclass profile = (*env)->FindClass(env, MB_CORE_CLASS("CoreProfile"));
  if (!cleared(env) && profile) {
    JNINativeMethod sampling[] = {
        {"sample", "(ILjava/lang/String;)V", (void *)profile_sample},
        {"shellStats", "()Ljava/lang/String;", (void *)profile_shell_stats},
    };
    (*env)->RegisterNatives(env, profile, sampling, 2);
    cleared(env);
    (*env)->DeleteLocalRef(env, profile);
  }
  atomic_store_explicit(&A.ready, 1, memory_order_release);
  pthread_mutex_unlock(&A_init_lock);
  return 1;
}

// AdbCore.bound: true only while an engine runs to take what AdbCore sends and AdbCore.says is there for its answers
// (core_init found both), so a call made as the app starts is told the core is not running instead of being lost.
static void adb_bind(JNIEnv *env, jboolean on) {
  if (!A.adb_core || !A.adb_bound) return;
  (*env)->SetStaticBooleanField(env, A.adb_core, A.adb_bound, on);
  cleared(env);
}

static void say_fatal(const char *why) {
  atomic_store_explicit(&A.dead, 1, memory_order_release);
  char buf[512];
  int n = snprintf(buf, sizeof buf, "{\"fatal\":\"%s\"}", why);
  CORE_LOG("core: %s", why);
  mb_core_message_fn fn = atomic_load_explicit(&A.on_message, memory_order_acquire);
  void *app_ctx = atomic_load_explicit(&A.ctx, memory_order_acquire);
  if (fn) fn(buf, (size_t)n, NULL, 0, app_ctx);
}

/// The app's files' `core` directory (engine->data_dir in core_client.h): kept once asked.
const char *MB_CORE_API(mb_core_data_dir)(void) {
  static _Atomic(char *) dir;
  char *cached = atomic_load_explicit(&dir, memory_order_acquire);
  if (cached) return cached;
  pthread_mutex_lock(&A_dir_lock);
  cached = atomic_load_explicit(&dir, memory_order_acquire);
  if (cached) {
    pthread_mutex_unlock(&A_dir_lock);
    return cached;
  }
  JNIEnv *env = core_env();
  if (!core_init(env)) {
    pthread_mutex_unlock(&A_dir_lock);
    return NULL;
  }
  jstring s = (jstring)(*env)->CallStaticObjectMethod(env, A.core_host, A.data_dir);
  if (cleared(env) || !s) {
    pthread_mutex_unlock(&A_dir_lock);
    return NULL;
  }
  const char *c = (*env)->GetStringUTFChars(env, s, NULL);
  char *copy = strdup(c);
  (*env)->ReleaseStringUTFChars(env, s, c);
  (*env)->DeleteLocalRef(env, s);
  atomic_store_explicit(&dir, copy, memory_order_release);
  pthread_mutex_unlock(&A_dir_lock);
  return copy;
}

static void core_start(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message, void *ctx) {
  atomic_store_explicit(&A.dead, 0, memory_order_release);
  atomic_store_explicit(&A.ctx, ctx, memory_order_release);
  atomic_store_explicit(&A.on_message, on_message, memory_order_release);
  JNIEnv *env = core_env();
  if (!core_init(env)) {
    say_fatal("the app has no " MB_CORE_CLASS("CoreHost"));
    return;
  }
  jstring name = (*env)->NewStringUTF(env, "core.hbc");
  jbyteArray script = (jbyteArray)(*env)->CallStaticObjectMethod(env, A.core_host, A.asset, name);
  if (cleared(env) || !script) {
    (*env)->DeleteLocalRef(env, name);
    say_fatal("no core script (core.hbc in the app's assets: scripts/android.sh build with APP=coredemo)");
    return;
  }
  if (mkdir(data_dir, 0700) != 0 && errno != EEXIST) CORE_LOG("core: mkdir %s: %s", data_dir, strerror(errno));
  jstring dir = jstring_utf8(env, data_dir, strlen(data_dir));
  jobject listener = (*env)->NewObject(env, A.core_host, A.init, dir);
  A.listener = (*env)->NewGlobalRef(env, listener);
  jsize size = (*env)->GetArrayLength(env, script);
  jbyte *code = (*env)->GetByteArrayElements(env, script, NULL);
  sf_engine_host host = {NULL, engine_say, engine_app_call, engine_log, engine_thread, engine_app_sync};
  snprintf(A.origin, sizeof A.origin, "%s", cloud_origin);
  A.beta = beta;
  sf_engine *started = sf_engine_start((const uint8_t *)code, (size_t)size, "core.hbc", data_dir, cloud_origin, beta, "android", &host);
  atomic_store_explicit(&A.engine, started, memory_order_release);
  (*env)->ReleaseByteArrayElements(env, script, code, JNI_ABORT);
  if (!started) {
    (*env)->DeleteGlobalRef(env, A.listener);
    A.listener = NULL;
    say_fatal("the core's thread did not start");
  } else {
    pthread_mutex_lock(&T_lock);
    tap_open = 1;
    pthread_mutex_unlock(&T_lock);
    sf_engine_tap(started, shell_say, shell_media, NULL);
    adb_bind(env, JNI_TRUE);
    (*env)->CallVoidMethod(env, A.listener, A.started, (jlong)(intptr_t)started);
    A.gen++;
    cleared(env);
    CORE_LOG("core: started in Hermes (%d bytes of bytecode), its files in %s, cloud %s%s", (int)size, data_dir,
             cloud_origin, beta ? " (beta)" : "");
  }
  (*env)->DeleteLocalRef(env, listener);
  (*env)->DeleteLocalRef(env, script);
  (*env)->DeleteLocalRef(env, name);
  (*env)->DeleteLocalRef(env, dir);
}

static void core_stop(void);

static void probe_taps(void);

void MB_CORE_API(mb_core_start)(const char *data_dir, const char *cloud_origin, int beta, mb_core_message_fn on_message,
                                void *ctx) {
  probe_taps();
  pthread_mutex_lock(&A_lock);
  // one started ahead that died before the app attached, or with another still.fail cloud/channel: not the app's
  sf_engine *cur = atomic_load_explicit(&A.engine, memory_order_acquire);
  if (cur && !atomic_load_explicit(&A.on_message, memory_order_acquire) &&
      (atomic_load_explicit(&A.dead, memory_order_acquire) || strcmp(A.origin, cloud_origin) != 0 || A.beta != beta)) {
    CORE_LOG("core: the one started with %s%s stopped (dead=%d), the app's is %s%s", A.origin, A.beta ? " (beta)" : "",
             atomic_load_explicit(&A.dead, memory_order_acquire), cloud_origin, beta ? " (beta)" : "");
    core_stop();
    A.alone = 0;
    cur = NULL;
  }
  if (!cur) {
    core_start(data_dir, cloud_origin, beta, on_message, ctx);
  } else if (!atomic_load_explicit(&A.on_message, memory_order_acquire)) {
    // one started for a push, or ahead of the app (StillfailApp coreAhead): the app's from now on.
    // Request a fresh `{ id: 0, auth }` snapshot now that `on_message` is attached, because any
    // handshake or early auth boundary emitted while `on_message` was NULL was dropped.
    atomic_store_explicit(&A.ctx, ctx, memory_order_release);
    atomic_store_explicit(&A.on_message, on_message, memory_order_release);
    A.alone = 0;
    static const char sync_auth[] = "{\"id\":0,\"call\":\"client.syncAuth\",\"params\":{}}";
    sf_engine_receive(cur, sync_auth, sizeof sync_auth - 1, NULL, 0);
    CORE_LOG("core: the one started already (ahead, or for a push) taken by the app");
  }
  pthread_mutex_unlock(&A_lock);
}

void MB_CORE_API(mb_core_send)(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  sf_engine *e = atomic_load_explicit(&A.engine, memory_order_acquire);
  if (!e) return;
  static const uint8_t none = 0;
  sf_engine_receive(e, json, len, bytes ? (blen ? bytes : &none) : NULL, blen);
}

static void core_stop(void) {
  pthread_mutex_lock(&T_lock);
  tap_open = 0;
  pthread_mutex_unlock(&T_lock);
  JNIEnv *env = core_env();
  adb_bind(env, JNI_FALSE);
  (*env)->CallVoidMethod(env, A.listener, A.closing);
  cleared(env);
  pthread_mutex_lock(&A_send_lock);
  sf_engine *e = atomic_exchange_explicit(&A.engine, NULL, memory_order_acq_rel);
  pthread_mutex_unlock(&A_send_lock);
  if (e) sf_engine_stop(e);  // joins the core's thread
  atomic_store_explicit(&A.dead, 0, memory_order_release);
  atomic_store_explicit(&A.on_message, NULL, memory_order_release);
  (*env)->DeleteGlobalRef(env, A.listener);
  A.listener = NULL;
  CORE_LOG("core: stopped");
}

void MB_CORE_API(mb_core_stop)(void) {
  pthread_mutex_lock(&A_lock);
  if (atomic_load_explicit(&A.engine, memory_order_acquire)) core_stop();
  A.alone = 0;
  pthread_mutex_unlock(&A_lock);
}

// Acquire a background lease on the Hermes core:
//   0  -> no live core (start failed)
//  -1  -> foreground app already owns the live core (release is a no-op)
//  >0  -> monotonic core generation token whose background holder count was incremented
static jlong hermes_acquire_alone_impl(JNIEnv *env, jstring cloud, jboolean beta) {
  pthread_mutex_lock(&A_lock);
  /* Only reclaim a dead background-owned engine here; a foreground-owned engine is torn down by the UI lifecycle. */
  sf_engine *cur = atomic_load_explicit(&A.engine, memory_order_acquire);
  if (cur && !atomic_load_explicit(&A.on_message, memory_order_acquire) &&
      atomic_load_explicit(&A.dead, memory_order_acquire)) {
    core_stop();
    A.alone = 0;
    cur = NULL;
  }
  jlong token = 0;
  if (!cur) {
    const char *dir = MB_CORE_API(mb_core_data_dir)();
    const char *origin = (*env)->GetStringUTFChars(env, cloud, NULL);
    if (dir && origin) {
      core_start(dir, origin, beta ? 1 : 0, NULL, NULL);
      cur = atomic_load_explicit(&A.engine, memory_order_acquire);
      if (cur != NULL && !atomic_load_explicit(&A.dead, memory_order_acquire)) {
        A.alone = 1;
        token = (jlong)A.gen;
      } else if (cur != NULL && !atomic_load_explicit(&A.on_message, memory_order_acquire)) {
        core_stop();
        A.alone = 0;
      }
    }
    if (origin) (*env)->ReleaseStringUTFChars(env, cloud, origin);
  } else if (!atomic_load_explicit(&A.dead, memory_order_acquire)) {
    if (!atomic_load_explicit(&A.on_message, memory_order_acquire)) {
      A.alone++;
      token = (jlong)A.gen;
    } else {
      token = -1;
    }
  }
  pthread_mutex_unlock(&A_lock);
  return token;
}

static void hermes_release_alone_impl(jlong token) {
  if (token <= 0) return;
  pthread_mutex_lock(&A_lock);
  sf_engine *cur = atomic_load_explicit(&A.engine, memory_order_acquire);
  if (cur && A.alone > 0 && !atomic_load_explicit(&A.on_message, memory_order_acquire) &&
      A.gen == (uint64_t)token) {
    A.alone--;
    if (A.alone == 0) core_stop();
  } else if (!cur || atomic_load_explicit(&A.on_message, memory_order_acquire)) {
    A.alone = 0;
  }
  pthread_mutex_unlock(&A_lock);
}

#ifdef STILLFAIL_CORE_DUAL
jlong hermes_android_acquire_alone(JNIEnv *env, jstring cloud, jboolean beta) {
  return hermes_acquire_alone_impl(env, cloud, beta);
}
void hermes_android_release_alone(jlong token) { hermes_release_alone_impl(token); }
jboolean hermes_android_start_alone(JNIEnv *env, jstring cloud, jboolean beta) {
  return hermes_acquire_alone_impl(env, cloud, beta) != 0 ? JNI_TRUE : JNI_FALSE;
}
#else
JNIEXPORT jlong JNICALL MB_CORE_JNI(acquireAlone)(JNIEnv *env, jclass c, jstring cloud, jboolean beta) {
  (void)c;
  return hermes_acquire_alone_impl(env, cloud, beta);
}
JNIEXPORT void JNICALL MB_CORE_JNI(releaseAlone)(JNIEnv *env, jclass c, jlong token) {
  (void)env;
  (void)c;
  hermes_release_alone_impl(token);
}
JNIEXPORT jboolean JNICALL MB_CORE_JNI(startAlone)(JNIEnv *env, jclass c, jstring cloud, jboolean beta) {
  (void)c;
  return hermes_acquire_alone_impl(env, cloud, beta) != 0 ? JNI_TRUE : JNI_FALSE;
}
#endif

// The push handled: release one background holder; stop the core only when the last holder leaves and no app adopted it.
#ifdef STILLFAIL_CORE_DUAL
void hermes_android_stop_alone(void) {
#else
JNIEXPORT void JNICALL MB_CORE_JNI(stopAlone)(JNIEnv *env, jclass c) {
#endif
  pthread_mutex_lock(&A_lock);
  sf_engine *cur = atomic_load_explicit(&A.engine, memory_order_acquire);
  if (cur && A.alone > 0 && !atomic_load_explicit(&A.on_message, memory_order_acquire)) {
    A.alone--;
    if (A.alone == 0) core_stop();
  } else if (!cur || atomic_load_explicit(&A.on_message, memory_order_acquire)) {
    A.alone = 0;
  }
  pthread_mutex_unlock(&A_lock);
}

// Whether a core runs in this process (the app's, or one a push started).
#ifdef STILLFAIL_CORE_DUAL
jboolean hermes_android_running(void) { return atomic_load_explicit(&A.engine, memory_order_acquire) != NULL; }

// AdbCore.send, as the library's export hands it here (java_send, which the other build registers itself).
void hermes_android_adb_send(JNIEnv *env, jstring json) { java_send(env, NULL, json); }
#else
JNIEXPORT jboolean JNICALL MB_CORE_JNI(running)(JNIEnv *env, jclass c) {
  (void)env;
  (void)c;
  return atomic_load_explicit(&A.engine, memory_order_acquire) != NULL;
}
#endif

/// secure.set/get/delete round-tripped through CoreHost's own answers (MBUI_SECURE_TEST=1 in src/coredemo); the
/// outcome goes to the log (SECURE_TEST …). Returns at once: 0 when there is no CoreHost.
int MB_CORE_API(mb_core_secure_test)(void) {
  JNIEnv *env = core_env();
  if (!core_init(env)) return 0;
  (*env)->CallStaticVoidMethod(env, A.core_host, A.secure_test);
  return !cleared(env);
}

// MBUI_PROBE=1, or `adb shell setprop debug.mbui.probe 1` (a release build takes no environment of a run's): what the
// shell did of remote screens every 5 s (`PROBE core: tap.views=… tap.video=… tap.direct.video=… …`: those read, those
// the app's host took itself rather than the app's queue, the acks it sent itself, and the reads of streams the core
// asked meanwhile), as apple_core.mm's: whether the views are tapped and their frames go straight to the decoder.
static long long stat_count(const char *json, const char *key) {
  char k[64];
  snprintf(k, sizeof k, "\"%s\":[", key);
  const char *at = strstr(json, k);
  return at ? atoll(at + strlen(k)) : 0;
}

static void *probe_loop(void *unused) {
  (void)unused;
  static const char *keys[] = {"tap.views", "tap.video", "tap.direct.video", "tap.audio", "tap.direct.audio",
                               "tap.audio.undecoded", "tap.audio.resumed", "tap.acks", "tap.inputs", "istream.read", "istream.write"};
  enum { N = sizeof keys / sizeof keys[0] };
  long long was[N] = {0};
  for (;;) {
    sleep(5);
    size_t n = 0;
    char *stats = sf_engine_shell_stats(&n);
    if (!stats) continue;
    char line[512];
    int at = snprintf(line, sizeof line, "PROBE core:");
    for (int i = 0; i < N && at < (int)sizeof line; i++) {
      long long c = stat_count(stats, keys[i]);
      at += snprintf(line + at, sizeof line - (size_t)at, " %s=%lld", keys[i], c - was[i]);
      was[i] = c;
    }
    free(stats);
    CORE_LOG("%s", line);
  }
  return NULL;
}

static void probe_taps(void) {
  static int started;
  if (started) return;
  started = 1;
  const char *env = getenv("MBUI_PROBE");
  char prop[PROP_VALUE_MAX] = "";
  if (!(env && *env && strcmp(env, "0") != 0) && !(__system_property_get("debug.mbui.probe", prop) > 0 && strcmp(prop, "0") != 0)) return;
  pthread_t t;
  if (pthread_create(&t, NULL, probe_loop, NULL) == 0) pthread_detach(t);
}
