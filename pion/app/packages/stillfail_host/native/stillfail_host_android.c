/* Android host glue for the pure-Pion client core (STILLFAIL_CORE=pion):
 *
 * - Resolves `dev.mbui.CoreHost` on the UI/GL thread (`stillfail_host_android_init`, called from
 *   `pion_stillfail_host_attach` before `mb_core_start` spawns the core worker thread). Finding `CoreHost`
 *   there also runs its static initializer (`MBUI_DEVICE_MODEL`, `MBUI_LOCALE`, `MBUI_DEVICE_NAME`) and lets us:
 *     1. Hand `CoreHost` to `core_secure_android.c` via `pion_core_secure_android_use(env, cls)` so the core's
 *        worker thread (whose system class loader cannot find app classes) can reach Keystore / BiometricPrompt.
 *     2. Initialize `libstillfail_shell.so`'s Android DNS resolver once via `sf_shell_init_android(vm, app_ctx)`
 *        with `CoreHost.context()` promoted to a process-lifetime global ref (matching `apps/mbui/src/host/android_core.c`).
 *        Resolved dynamically via `dlsym` so `check-native-host.sh`'s stub link does not need to export it.
 * - Supplies the core's writable data directory (`stillfail_host_android_data_dir`, called by
 *   `stillfail_host_data_dir`), honoring `MBUI_CORE_DATA` first and otherwise asking `CoreHost.dataDir()`
 *   (`<files>/core`, compatible with existing installs and `core_secure_android.c`). Fails closed (returns NULL)
 *   if unavailable rather than falling back to unwritable `/tmp/stillfail-core`.
 *
 * Compiled only for Android (`packages/stillfail_host/pion.toml` `[link.android]`, and `packages/stillfail_host_dual`'s
 * with `-DSTILLFAIL_CORE_DUAL`) and by `stillfail_host_android_test.c` against a fake JavaVM; never compiled for
 * `STILLFAIL_CORE=ts`.
 *
 * `STILLFAIL_CORE_DUAL` (`STILLFAIL_CORE=dual`): the app carries both cores, the Pion core's `mb_core_*` and the
 * Hermes one's `client/hermes-host/android_core.c` as `hermes_mb_core_*` / `hermes_android_*`. Which one a process runs
 * is chosen once, by the first of `invar_main`, `CoreHost.startAlone` and the app's start
 * (`pion/app/native/core_mode_switch.h`: the person's switch, the channel's default, a build that fell back), and every
 * call of this file goes to that one: a push's core and the app's are always the same engine, one `.core.lock` owner.
 * Over Hermes nothing of the Pion core's is touched (no Keystore binding, no shell DNS init, no MT mode: Hermes's
 * `core_init` does its own). Over Pion, what happens to its core is told to `core_mode_switch.c` (started, `fatal`,
 * stopped, the UI's `boot_ready`), which falls back to Hermes for the next start where it does not come up. */

#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif

#include <dlfcn.h>
#include <errno.h>
#include <jni.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

#ifdef STILLFAIL_CORE_DUAL
#include "core_mode_switch.h"
#endif

#ifdef __ANDROID__
#include <android/log.h>
#define HOST_ANDROID_LOGW(fmt, ...) __android_log_print(ANDROID_LOG_WARN, "StillFailCore", fmt, ##__VA_ARGS__)
#else
#define HOST_ANDROID_LOGW(fmt, ...) ((void)0)
#endif

/* Exported by invar's android_host.c (and stubbed by stillfail_host_android_test.c). */
extern JavaVM *mb_android_vm(void);

/* Exported by pion/client-core/packages/core_runtime/native/core_secure_android.c. */
extern int32_t pion_core_secure_android_use(JNIEnv *env, jclass core_host);

typedef void (*host_shell_init_android_fn)(void *jvm, void *context);

#ifndef STILLFAIL_HOST_ANDROID_SHELL_INIT_LOOKUP
static host_shell_init_android_fn host_android_lookup_shell_init(void **out_handle) {
  *out_handle = NULL;
  void *sym = dlsym(RTLD_DEFAULT, "sf_shell_init_android");
  if (!sym) {
    void *h = dlopen("libstillfail_shell.so", RTLD_LAZY | RTLD_NOLOAD);
    if (h) {
      sym = dlsym(h, "sf_shell_init_android");
      if (sym) {
        *out_handle = h;
      } else {
        dlclose(h);
      }
    }
  }
  host_shell_init_android_fn fn = NULL;
  if (sym) memcpy(&fn, &sym, sizeof(fn));
  return fn;
}
#endif

static pthread_mutex_t g_host_lock = PTHREAD_MUTEX_INITIALIZER;
static pthread_once_t g_host_detach_once = PTHREAD_ONCE_INIT;
static pthread_key_t g_host_detach_key;
static int g_host_detach_key_ok = 0;

static jclass g_host_core_cls = NULL;
static jmethodID g_host_data_dir_mid = NULL;
static jmethodID g_host_context_mid = NULL;
static jclass g_host_string_cls = NULL;
static jmethodID g_host_get_bytes_mid = NULL;
static jstring g_host_utf8_name = NULL;

static int g_host_secure_bound = 0;
static int g_host_shell_inited = 0;
static char *g_host_cached_dir = NULL;

static void host_android_detach_thread(void *vm_ptr) {
  JavaVM *vm = (JavaVM *)vm_ptr;
  if (vm) (*vm)->DetachCurrentThread(vm);
}

static void host_android_make_detach_key(void) {
  g_host_detach_key_ok = pthread_key_create(&g_host_detach_key, host_android_detach_thread) == 0;
}

static JNIEnv *host_android_env(JavaVM **out_vm) {
  JavaVM *vm = mb_android_vm();
  if (out_vm) *out_vm = vm;
  if (!vm) return NULL;
  JNIEnv *env = NULL;
  jint r = (*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6);
  if (r == JNI_OK && env) return env;
  if (r != JNI_EDETACHED) return NULL;
  if ((*vm)->AttachCurrentThread(vm, (void *)&env, NULL) != JNI_OK || !env) return NULL;
  pthread_once(&g_host_detach_once, host_android_make_detach_key);
  if (g_host_detach_key_ok) pthread_setspecific(g_host_detach_key, vm);
  return env;
}

static int host_android_cleared(JNIEnv *env) {
  if (!(*env)->ExceptionCheck(env)) return 0;
  (*env)->ExceptionDescribe(env);
  (*env)->ExceptionClear(env);
  return 1;
}

static jobject host_android_global(JNIEnv *env, jobject local) {
  if (!local) return NULL;
  jobject g = (*env)->NewGlobalRef(env, local);
  if (!g) host_android_cleared(env);
  (*env)->DeleteLocalRef(env, local);
  return g;
}

static int host_android_ensure_utf8_helpers(JNIEnv *env, jmethodID *out_mid, jstring *out_charset) {
  pthread_mutex_lock(&g_host_lock);
  if (g_host_get_bytes_mid && g_host_utf8_name) {
    *out_mid = g_host_get_bytes_mid;
    *out_charset = g_host_utf8_name;
    pthread_mutex_unlock(&g_host_lock);
    return 1;
  }
  pthread_mutex_unlock(&g_host_lock);

  jclass str_local = (*env)->FindClass(env, "java/lang/String");
  if (host_android_cleared(env) || !str_local) {
    if (str_local) (*env)->DeleteLocalRef(env, str_local);
    return 0;
  }
  jmethodID mid = (*env)->GetMethodID(env, str_local, "getBytes", "(Ljava/lang/String;)[B");
  if (host_android_cleared(env) || !mid) {
    (*env)->DeleteLocalRef(env, str_local);
    return 0;
  }
  jstring utf8_local = (*env)->NewStringUTF(env, "UTF-8");
  if (host_android_cleared(env) || !utf8_local) {
    if (utf8_local) (*env)->DeleteLocalRef(env, utf8_local);
    (*env)->DeleteLocalRef(env, str_local);
    return 0;
  }
  jclass str_global = (jclass)host_android_global(env, str_local);
  jstring utf8_global = (jstring)host_android_global(env, utf8_local);
  if (!str_global || !utf8_global) {
    if (str_global) (*env)->DeleteGlobalRef(env, str_global);
    if (utf8_global) (*env)->DeleteGlobalRef(env, utf8_global);
    return 0;
  }

  pthread_mutex_lock(&g_host_lock);
  if (g_host_get_bytes_mid && g_host_utf8_name) {
    *out_mid = g_host_get_bytes_mid;
    *out_charset = g_host_utf8_name;
    pthread_mutex_unlock(&g_host_lock);
    (*env)->DeleteGlobalRef(env, str_global);
    (*env)->DeleteGlobalRef(env, utf8_global);
    return 1;
  }
  g_host_string_cls = str_global;
  g_host_get_bytes_mid = mid;
  g_host_utf8_name = utf8_global;
  *out_mid = mid;
  *out_charset = utf8_global;
  pthread_mutex_unlock(&g_host_lock);
  return 1;
}

/* Convert a Java String to true UTF-8 (via String.getBytes("UTF-8"), avoiding Modified UTF-8). */
static char *host_android_utf8(JNIEnv *env, jstring s) {
  if (!s) return NULL;
  jmethodID get_bytes = NULL;
  jstring utf8 = NULL;
  if (!host_android_ensure_utf8_helpers(env, &get_bytes, &utf8)) return NULL;
  jbyteArray bytes = (jbyteArray)(*env)->CallObjectMethod(env, s, get_bytes, utf8);
  if (host_android_cleared(env) || !bytes) {
    if (bytes) (*env)->DeleteLocalRef(env, bytes);
    return NULL;
  }
  jsize n = (*env)->GetArrayLength(env, bytes);
  if (n < 0) {
    (*env)->DeleteLocalRef(env, bytes);
    return NULL;
  }
  char *out = (char *)malloc((size_t)n + 1);
  if (!out) {
    (*env)->DeleteLocalRef(env, bytes);
    return NULL;
  }
  if (n > 0) {
    (*env)->GetByteArrayRegion(env, bytes, 0, n, (jbyte *)out);
    if (host_android_cleared(env)) {
      free(out);
      (*env)->DeleteLocalRef(env, bytes);
      return NULL;
    }
  }
  out[n] = '\0';
  (*env)->DeleteLocalRef(env, bytes);
  return out;
}

static void host_android_mkdir_p(const char *path) {
  if (!path || !*path) return;
  size_t len = strlen(path);
  char *buf = (char *)malloc(len + 1);
  if (!buf) return;
  memcpy(buf, path, len + 1);
  for (char *p = buf + 1; *p; p++) {
    if (*p == '/') {
      *p = '\0';
      (void)mkdir(buf, 0700);
      *p = '/';
    }
  }
  (void)mkdir(buf, 0700);
  free(buf);
}

static jclass host_android_ensure_core_host(JNIEnv *env, jmethodID *out_data_dir, jmethodID *out_context) {
  pthread_mutex_lock(&g_host_lock);
  if (g_host_core_cls) {
    jclass cls = g_host_core_cls;
    if (out_data_dir) *out_data_dir = g_host_data_dir_mid;
    if (out_context) *out_context = g_host_context_mid;
    pthread_mutex_unlock(&g_host_lock);
    return cls;
  }
  pthread_mutex_unlock(&g_host_lock);

  jclass local_cls = (*env)->FindClass(env, "dev/mbui/CoreHost");
  if (host_android_cleared(env) || !local_cls) {
    if (local_cls) (*env)->DeleteLocalRef(env, local_cls);
    HOST_ANDROID_LOGW("dev.mbui.CoreHost not found");
    return NULL;
  }
  jmethodID data_dir_mid = (*env)->GetStaticMethodID(env, local_cls, "dataDir", "()Ljava/lang/String;");
  if (host_android_cleared(env)) data_dir_mid = NULL;
  jmethodID context_mid = (*env)->GetStaticMethodID(env, local_cls, "context", "()Landroid/content/Context;");
  if (host_android_cleared(env)) context_mid = NULL;

  jclass global_cls = (jclass)host_android_global(env, local_cls);
  if (!global_cls) return NULL;

  pthread_mutex_lock(&g_host_lock);
  if (g_host_core_cls) {
    jclass existing = g_host_core_cls;
    if (out_data_dir) *out_data_dir = g_host_data_dir_mid;
    if (out_context) *out_context = g_host_context_mid;
    pthread_mutex_unlock(&g_host_lock);
    (*env)->DeleteGlobalRef(env, global_cls);
    return existing;
  }
  g_host_core_cls = global_cls;
  g_host_data_dir_mid = data_dir_mid;
  g_host_context_mid = context_mid;
  if (out_data_dir) *out_data_dir = data_dir_mid;
  if (out_context) *out_context = context_mid;
  pthread_mutex_unlock(&g_host_lock);
  return global_cls;
}

static void host_android_bind_adb(JNIEnv *env);

static void host_android_init_shell(JNIEnv *env, JavaVM *vm, jclass core_cls, jmethodID context_mid) {
  pthread_mutex_lock(&g_host_lock);
  int done = g_host_shell_inited;
  pthread_mutex_unlock(&g_host_lock);
  if (done || !context_mid) return;

  jobject local_ctx = (*env)->CallStaticObjectMethod(env, core_cls, context_mid);
  if (host_android_cleared(env) || !local_ctx) {
    if (local_ctx) (*env)->DeleteLocalRef(env, local_ctx);
    return;
  }

  void *dl_handle = NULL;
  host_shell_init_android_fn init_fn = host_android_lookup_shell_init(&dl_handle);
  if (!init_fn) {
    (*env)->DeleteLocalRef(env, local_ctx);
    return;
  }

  jobject global_ctx = host_android_global(env, local_ctx);
  if (!global_ctx) {
    if (dl_handle) dlclose(dl_handle);
    return;
  }

  /* libstillfail_shell.so retains the global Context reference for the process lifetime. Said done only once it is
   * (under g_host_init_lock, which every caller of stillfail_host_android_init holds: none goes on to start a core
   * before the shell has its Context). */
  init_fn((void *)vm, (void *)global_ctx);
  if (dl_handle) dlclose(dl_handle);
  pthread_mutex_lock(&g_host_lock);
  g_host_shell_inited = 1;
  pthread_mutex_unlock(&g_host_lock);
}

/* One init at a time, whole: the drawing thread's attach and a push's startAlone may come together, and the second must
 * not start the core before the first bound Keystore and gave the shell its Context. */
static pthread_mutex_t g_host_init_lock = PTHREAD_MUTEX_INITIALIZER;

static void host_android_init_locked(void);
#ifdef STILLFAIL_CORE_DUAL
static int host_android_beta_env(void);
static core_engine host_android_engine(int beta);
static void host_android_bind_front(JNIEnv *env);
#endif

void stillfail_host_android_init(void) {
#ifdef STILLFAIL_CORE_DUAL
  /* (over Hermes, its own core_init binds CoreHost, the shell's Context and AdbCore: none of the Pion core's here) */
  if (host_android_engine(host_android_beta_env()) != CORE_ENGINE_PION) return;
#endif
  pthread_mutex_lock(&g_host_init_lock);
  host_android_init_locked();
  pthread_mutex_unlock(&g_host_init_lock);
}

static void host_android_init_locked(void) {
  JavaVM *vm = NULL;
  JNIEnv *env = host_android_env(&vm);
  if (!env || !vm) return;

  jmethodID context_mid = NULL;
  jclass core_cls = host_android_ensure_core_host(env, NULL, &context_mid);
  if (!core_cls) return;

  pthread_mutex_lock(&g_host_lock);
  int secure_bound = g_host_secure_bound;
  pthread_mutex_unlock(&g_host_lock);
  if (!secure_bound) {
    if (pion_core_secure_android_use(env, core_cls)) {
      pthread_mutex_lock(&g_host_lock);
      g_host_secure_bound = 1;
      pthread_mutex_unlock(&g_host_lock);
    }
  }

  host_android_init_shell(env, vm, core_cls, context_mid);
  host_android_bind_adb(env);
#ifdef STILLFAIL_CORE_DUAL
  host_android_bind_front(env);
#endif
}

static const char *host_android_cache_dir(char *dir) {
  host_android_mkdir_p(dir);
  pthread_mutex_lock(&g_host_lock);
  if (g_host_cached_dir) {
    const char *existing = g_host_cached_dir;
    pthread_mutex_unlock(&g_host_lock);
    free(dir);
    return existing;
  }
  g_host_cached_dir = dir;
  pthread_mutex_unlock(&g_host_lock);
  return dir;
}

const char *stillfail_host_android_data_dir(void) {
  pthread_mutex_lock(&g_host_lock);
  if (g_host_cached_dir) {
    const char *cached = g_host_cached_dir;
    pthread_mutex_unlock(&g_host_lock);
    return cached;
  }
  pthread_mutex_unlock(&g_host_lock);

  const char *env_dir = getenv("MBUI_CORE_DATA");
  if (env_dir && *env_dir) {
    char *copy = strdup(env_dir);
    if (!copy) return NULL;
    return host_android_cache_dir(copy);
  }

  JavaVM *vm = NULL;
  JNIEnv *env = host_android_env(&vm);
  if (!env || !vm) return NULL;

  jmethodID data_dir_mid = NULL;
  jclass core_cls = host_android_ensure_core_host(env, &data_dir_mid, NULL);
  if (!core_cls || !data_dir_mid) return NULL;

  jstring s = (jstring)(*env)->CallStaticObjectMethod(env, core_cls, data_dir_mid);
  if (host_android_cleared(env) || !s) {
    if (s) (*env)->DeleteLocalRef(env, s);
    return NULL;
  }
  char *path = host_android_utf8(env, s);
  (*env)->DeleteLocalRef(env, s);
  if (!path || !*path) {
    free(path);
    return NULL;
  }
  return host_android_cache_dir(path);
}

/* ── The core started ahead of the app or for a push, and the app taking it (client/hermes-host/android_core.c) ──
 *
 * `CoreHost.startAlone` / `stopAlone` / `running` (Push.Service on FCM's thread, StillfailApp.startAhead) and
 * `AdbCore.send` / `AdbCore.bound` (共享调试's own client, NativeViews.Direct's parts) as android_core.c answers them,
 * over the one `core_api.h` core of this process (`pion/client-core`'s `core_pion.c`): one core a process, started with
 * this file's own `on_message`, which hands what the core says to the app once it took the core
 * (`stillfail_host_android_core_start`, bound by `stillfail_host_glue.c` in `mb_core_start`'s place) and what it says
 * to the app's Java (an id from `HOST_JAVA_IDS` on) to `AdbCore.says`.
 *
 * Pion's package constants are set by the program's entry, which only the app's activity runs (invar's
 * `Java_dev_invar_Native_start` -> `invar_main`): a process a push started has none. `invar_main` here sets the core's
 * (`core_runtime`'s package and every one it depends on, in MT mode) under one lock before Pion's own entry
 * (`stillfail_pion_main`, `build-stillfail.sh android`) sets the rest, and `startAlone` sets them under the same lock
 * where it comes first, so neither thread ever runs a package's initializer the other runs. */

/* Exported by `libpionrt.a`. */
extern void pion_enter_mt(void);
/* `core_runtime`'s package initializer, guarded by pionc so it runs once, every package it depends on first. pionc
 * names it after the package and, in a workspace's build, a hash of where it is (`pion_pkg_0L25_core_uruntime_u_u<8
 * hex>_init_consts`): the link names it this (`link-stillfail.sh android`'s `--defsym`, found in the library). */
extern void stillfail_core_runtime_init_consts(void);
/* `core_runtime_bridge.c`: binds `core_pion.c`'s driver to the Pion core. */
extern void mb_core_attach_pion_runtime(void);
/* pionc's entry of this program (`--entry-symbol stillfail_pion_main`). */
extern int stillfail_pion_main(int argc, char **argv);

/* `client/hermes-host/core_api.h`, as `core_pion.c` answers it. */
typedef void (*host_core_message_fn)(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx);
extern void mb_core_start(const char *data_dir, const char *cloud_origin, int beta, host_core_message_fn on_message,
                          void *ctx);
extern void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen);
extern void mb_core_stop(void);

#ifdef STILLFAIL_CORE_DUAL
typedef int (*host_core_media_fn)(uint64_t call, int kind, int key, uint64_t seq, uint64_t ts, const uint8_t *bytes,
                                  size_t len);
extern int mb_core_screen_ack(double call, double ts);
extern int mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us);
extern int mb_core_screen_input(double call, const uint8_t *json, size_t len);
extern void mb_core_route_media(host_core_media_fn take);
/* `client/hermes-host/android_core.c` built with `-DSTILLFAIL_CORE_DUAL`: the Hermes core under names of its own. */
extern void hermes_mb_core_start(const char *data_dir, const char *cloud_origin, int beta,
                                 host_core_message_fn on_message, void *ctx);
extern void hermes_mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen);
extern void hermes_mb_core_stop(void);
extern const char *hermes_mb_core_data_dir(void);
extern int hermes_mb_core_screen_ack(double call, double ts);
extern int hermes_mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us);
extern int hermes_mb_core_screen_input(double call, const uint8_t *json, size_t len);
extern void hermes_mb_core_route_media(host_core_media_fn take);
extern jboolean hermes_android_start_alone(JNIEnv *env, jstring cloud, jboolean beta);
extern void hermes_android_stop_alone(void);
extern jlong hermes_android_acquire_alone(JNIEnv *env, jstring cloud, jboolean beta);
extern void hermes_android_release_alone(jlong token);
extern jboolean hermes_android_running(void);
extern void hermes_android_adb_send(JNIEnv *env, jstring json);

/* Whether this process was chosen to run Hermes (undecided: not, the Pion path's own answers stand). */
static int host_android_hermes(void) { return core_mode_rt_engine() == CORE_ENGINE_TS; }
#endif

static pthread_mutex_t g_host_pion_lock = PTHREAD_MUTEX_INITIALIZER;
static int g_host_pion_ready = 0;

/* The core's package constants set and its driver bound, once, whichever thread comes first. */
static void host_android_pion_core_ready(void) {
  pthread_mutex_lock(&g_host_pion_lock);
  if (!g_host_pion_ready) {
    /* (before any object is made: a core thread and the app's share them) */
    pion_enter_mt();
    stillfail_core_runtime_init_consts();
    mb_core_attach_pion_runtime();
    g_host_pion_ready = 1;
  }
  pthread_mutex_unlock(&g_host_pion_lock);
}

static atomic_int g_host_invar_main_entered = 0;

/* invar's android_host.c starts the app here (`Java_dev_invar_Native_start`, on its drawing thread). */
int invar_main(int argc, char **argv) {
  atomic_store_explicit(&g_host_invar_main_entered, 1, memory_order_release);
#ifdef STILLFAIL_CORE_DUAL
  /* (over Hermes, Pion stays single-threaded, as STILLFAIL_CORE=ts keeps it: only the UI's thread runs Pion) */
  if (host_android_engine(host_android_beta_env()) == CORE_ENGINE_PION) {
    core_mode_rt_foreground_enter();
    host_android_pion_core_ready();
  }
#else
  host_android_pion_core_ready();
#endif
  return stillfail_pion_main(argc, argv);
}

/* What the core says to the app's Java (AdbCore, 共享调试's own client): ids from here on (android_core.c JAVA_IDS). */
#define HOST_JAVA_IDS 1000000000LL

static pthread_mutex_t g_host_core_lock = PTHREAD_MUTEX_INITIALIZER;
static int g_host_core_running = 0;
static int g_host_core_alone = 0; /* background holder count for the current core generation */
static uint64_t g_host_core_gen = 0; /* monotonic instance id incremented on each core start */
static int g_host_core_beta = 0;
static char *g_host_core_origin = NULL;
static _Atomic(host_core_message_fn) g_host_core_app = NULL; /* the app's, once it took the core */
static void *_Atomic g_host_core_app_ctx = NULL;
static atomic_int g_host_core_dead = 0; /* said `fatal`: never taken by the app as it is */

/* dev.mbui.AdbCore, where the app has it: `says` for its answers, `bound` while a core runs to take what it sends. */
static jclass g_host_adb_cls = NULL;
static jmethodID g_host_adb_says = NULL;
static jfieldID g_host_adb_bound = NULL;

/* AdbCore found once, from a thread the app's classes are found on (the app's drawing thread, or a Java caller's). */
static void host_android_bind_adb(JNIEnv *env) {
  pthread_mutex_lock(&g_host_lock);
  int done = g_host_adb_cls != NULL;
  pthread_mutex_unlock(&g_host_lock);
  if (done || !env) return;
  jclass local = (*env)->FindClass(env, "dev/mbui/AdbCore");
  if (host_android_cleared(env) || !local) {
    if (local) (*env)->DeleteLocalRef(env, local);
    return;
  }
  jmethodID says = (*env)->GetStaticMethodID(env, local, "says", "([B[B)V");
  if (host_android_cleared(env) || !says) {
    (*env)->DeleteLocalRef(env, local);
    return;
  }
  jfieldID bound = (*env)->GetStaticFieldID(env, local, "bound", "Z");
  if (host_android_cleared(env)) bound = NULL;
  jclass global = (jclass)host_android_global(env, local);
  if (!global) return;
  pthread_mutex_lock(&g_host_lock);
  if (g_host_adb_cls) {
    pthread_mutex_unlock(&g_host_lock);
    (*env)->DeleteGlobalRef(env, global);
    return;
  }
  g_host_adb_cls = global;
  g_host_adb_says = says;
  g_host_adb_bound = bound;
  pthread_mutex_unlock(&g_host_lock);
}

#ifdef STILLFAIL_HOST_ANDROID_TEST
/* (the test's: what happens on another thread just before a write of AdbCore.bound takes its lock) */
static void host_android_test_before_bound(jboolean on);
#endif

/* Every write of AdbCore.bound, one at a time: a start's `true` and its core's `fatal`'s `false` never cross. */
static pthread_mutex_t g_host_bound_lock = PTHREAD_MUTEX_INITIALIZER;

/* AdbCore.bound: true only while a core runs to take what AdbCore sends (android_core.c adb_bind). `true` is written
 * only while no `fatal` was said (looked at under the lock its `false` takes too, which `fatal` writes after marking
 * the core dead): a core that dies as it is bound is left unbound, whichever comes first. */
static void host_android_adb_bound(jboolean on) {
  pthread_mutex_lock(&g_host_lock);
  jclass cls = g_host_adb_cls;
  jfieldID bound = g_host_adb_bound;
  pthread_mutex_unlock(&g_host_lock);
  if (!cls || !bound) return;
  JNIEnv *env = host_android_env(NULL);
  if (!env) return;
#ifdef STILLFAIL_HOST_ANDROID_TEST
  host_android_test_before_bound(on);
#endif
  pthread_mutex_lock(&g_host_bound_lock);
  if (!on || !atomic_load_explicit(&g_host_core_dead, memory_order_acquire)) {
    (*env)->SetStaticBooleanField(env, cls, bound, on);
    host_android_cleared(env);
  }
  pthread_mutex_unlock(&g_host_bound_lock);
}

/* Whether the core said this to the app's Java: its id (written first, `{"id":`) from HOST_JAVA_IDS on. */
static int host_android_java_said(const char *p, size_t n) {
  static const char head[] = "{\"id\":";
  size_t h = sizeof head - 1;
  if (!p || n <= h || memcmp(p, head, h) != 0) return 0; /* (a sign, or no digit, reads no id) */
  long long id = 0;
  size_t i = h;
  for (; i < n && p[i] >= '0' && p[i] <= '9' && i < h + 18; i++) id = id * 10 + (p[i] - '0');
  return i > h && id >= HOST_JAVA_IDS;
}

static jbyteArray host_android_bytes(JNIEnv *env, const void *p, size_t n) {
  if (n > 0x7fffffff) return NULL;
  jbyteArray a = (*env)->NewByteArray(env, (jsize)n);
  if (host_android_cleared(env) || !a) return NULL;
  if (n) (*env)->SetByteArrayRegion(env, a, 0, (jsize)n, (const jbyte *)p);
  if (host_android_cleared(env)) {
    (*env)->DeleteLocalRef(env, a);
    return NULL;
  }
  return a;
}

/* What the core said to the app's Java, the bytes beside it (NULL: none), to AdbCore.says on the core's thread. */
static void host_android_to_java(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  pthread_mutex_lock(&g_host_lock);
  jclass cls = g_host_adb_cls;
  jmethodID says = g_host_adb_says;
  pthread_mutex_unlock(&g_host_lock);
  if (!cls || !says) return;
  JNIEnv *env = host_android_env(NULL);
  if (!env) return;
  jbyteArray j = host_android_bytes(env, json, len);
  if (!j) return;
  jbyteArray b = bytes ? host_android_bytes(env, bytes, blen) : NULL;
  if (bytes && !b) {
    (*env)->DeleteLocalRef(env, j);
    return;
  }
  (*env)->CallStaticVoidMethod(env, cls, says, j, b);
  host_android_cleared(env);
  (*env)->DeleteLocalRef(env, j);
  if (b) (*env)->DeleteLocalRef(env, b);
}

/* What the core says (its thread): to the app's Java, else to the app once it took the core, else nothing (a core
 * started alone says nothing to anyone until the app takes it, which asks for its sign-in again: client.syncAuth). */
static void host_android_core_said(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx) {
  (void)ctx;
  static const char fatal[] = "{\"fatal\"";
  if (json && len >= sizeof fatal - 1 && memcmp(json, fatal, sizeof fatal - 1) == 0) {
    /* (dead as it said so: no one takes it as running, AdbCore sends it nothing, and it is stopped, its thread
     * joined, before another is started; never stopped here, on its own thread) */
    atomic_store_explicit(&g_host_core_dead, 1, memory_order_release);
    host_android_adb_bound(JNI_FALSE);
#ifdef STILLFAIL_CORE_DUAL
    /* (before it was healthy: this build falls back to Hermes from the next start) */
    core_mode_rt_fatal();
#endif
  }
  if (host_android_java_said(json, len)) {
#ifdef STILLFAIL_CORE_DUAL
    if (!atomic_load_explicit(&g_host_core_dead, memory_order_acquire) &&
        !atomic_load_explicit(&g_host_core_app, memory_order_acquire) &&
        !atomic_load_explicit(&g_host_invar_main_entered, memory_order_acquire)) {
      core_mode_rt_background_ready();
    }
#endif
    host_android_to_java(json, len, bytes, blen);
    return;
  }
  host_core_message_fn app = atomic_load_explicit(&g_host_core_app, memory_order_acquire);
  if (app) app(json, len, bytes, blen, atomic_load_explicit(&g_host_core_app_ctx, memory_order_acquire));
}

static void host_android_set_app(host_core_message_fn fn, void *ctx) {
  atomic_store_explicit(&g_host_core_app_ctx, ctx, memory_order_release);
  atomic_store_explicit(&g_host_core_app, fn, memory_order_release);
}

/* (under g_host_core_lock) */
static void host_android_core_start_locked(const char *dir, const char *origin, int beta) {
  char *kept = strdup(origin);
  if (!kept) return;
  atomic_store_explicit(&g_host_core_dead, 0, memory_order_release);
  mb_core_start(dir, origin, beta, host_android_core_said, NULL);
  /* (one that could not start, or said `fatal` as it started, before mb_core_start returned: stopped at once, its
   * thread joined where it has one, so core_pion.c starts the next for real) */
  if (atomic_load_explicit(&g_host_core_dead, memory_order_acquire)) {
    mb_core_stop();
    atomic_store_explicit(&g_host_core_dead, 0, memory_order_release);
    free(kept);
    return;
  }
  free(g_host_core_origin);
  g_host_core_origin = kept;
  g_host_core_beta = beta;
  g_host_core_gen++;
  g_host_core_running = 1;
  host_android_adb_bound(JNI_TRUE);
}

/* (under g_host_core_lock) Whether a core runs that may be taken: none that said `fatal`. */
static int host_android_core_live_locked(void) {
  return g_host_core_running && !atomic_load_explicit(&g_host_core_dead, memory_order_acquire);
}

/* (under g_host_core_lock) Nothing reaches the app after: core_pion.c's stop joins the core's thread. */
static void host_android_core_stop_locked(void) {
  host_android_adb_bound(JNI_FALSE);
  mb_core_stop();
#ifdef STILLFAIL_CORE_DUAL
  core_mode_rt_stopped();
#endif
  host_android_set_app(NULL, NULL);
  atomic_store_explicit(&g_host_core_dead, 0, memory_order_release);
  g_host_core_running = 0;
  g_host_core_alone = 0;
  free(g_host_core_origin);
  g_host_core_origin = NULL;
}

/* The app's `mb_core_start` (`stillfail_host_glue.c` binds it): the core started ahead or for a push taken as the
 * app's, unless it died or was started with another still.fail cloud or channel, else one started now. */
void stillfail_host_android_core_start(const char *data_dir, const char *cloud_origin, int beta,
                                       host_core_message_fn on_message, void *ctx) {
  if (!cloud_origin) cloud_origin = "";
#ifdef STILLFAIL_CORE_DUAL
  if (host_android_engine(beta) != CORE_ENGINE_PION) {
    hermes_mb_core_start(data_dir, cloud_origin, beta, on_message, ctx);
    return;
  }
#endif
  host_android_pion_core_ready();
  pthread_mutex_lock(&g_host_core_lock);
  if (g_host_core_running && !atomic_load_explicit(&g_host_core_app, memory_order_acquire) &&
      (atomic_load_explicit(&g_host_core_dead, memory_order_acquire) || !g_host_core_origin ||
       strcmp(g_host_core_origin, cloud_origin) != 0 || g_host_core_beta != beta)) {
    HOST_ANDROID_LOGW("core: the one started with %s%s stopped, the app's is %s%s",
                      g_host_core_origin ? g_host_core_origin : "", g_host_core_beta ? " (beta)" : "", cloud_origin,
                      beta ? " (beta)" : "");
    host_android_core_stop_locked();
  }
  if (!g_host_core_running) {
    host_android_set_app(on_message, ctx);
    host_android_core_start_locked(data_dir, cloud_origin, beta);
    /* (one that could not start told the app so itself: core_pion.c's `fatal`, handed on) */
    if (!g_host_core_running) host_android_set_app(NULL, NULL);
  } else if (!atomic_load_explicit(&g_host_core_app, memory_order_acquire)) {
    /* one started for a push, or ahead of the app: the app's from now on, and asked for its sign-in again, since
     * what it said of it while nobody took it went nowhere */
    host_android_set_app(on_message, ctx);
    g_host_core_alone = 0;
    static const char sync_auth[] = "{\"id\":0,\"call\":\"client.syncAuth\",\"params\":{}}";
    mb_core_send(sync_auth, sizeof sync_auth - 1, NULL, 0);
  }
#ifdef STILLFAIL_CORE_DUAL
  /* (the app's own: it says boot_ready, or its 8 s are a hang) */
  if (host_android_core_live_locked()) core_mode_rt_pion_started(1);
#endif
  pthread_mutex_unlock(&g_host_core_lock);
}

/* The app's `mb_core_stop`. */
void stillfail_host_android_core_stop(void) {
#ifdef STILLFAIL_CORE_DUAL
  if (host_android_hermes()) {
    hermes_mb_core_stop();
    return;
  }
#endif
  pthread_mutex_lock(&g_host_core_lock);
  if (g_host_core_running) host_android_core_stop_locked();
  pthread_mutex_unlock(&g_host_core_lock);
}

/* Acquire a background lease on the core:
 *   0  -> no live core (start failed)
 *  -1  -> foreground app already owns the live core (do not release/decrement any later background core)
 *  >0  -> monotonic core generation token whose background holder count was incremented */
static jlong host_android_acquire_alone_impl(JNIEnv *env, jstring cloud, jboolean beta) {
#ifdef STILLFAIL_CORE_DUAL
  if (host_android_engine(beta ? 1 : 0) != CORE_ENGINE_PION) return hermes_android_acquire_alone(env, cloud, beta);
#endif
  host_android_pion_core_ready();
  stillfail_host_android_init();
  host_android_bind_adb(env);
  pthread_mutex_lock(&g_host_core_lock);
  /* (one that died, whoever started it, stopped and its thread joined before another is started) */
  if (g_host_core_running && !host_android_core_live_locked()) host_android_core_stop_locked();
  jlong token = 0;
  if (!g_host_core_running) {
    const char *dir = stillfail_host_android_data_dir();
    char *origin = host_android_utf8(env, cloud);
    if (dir && origin) {
      host_android_core_start_locked(dir, origin, beta ? 1 : 0);
      if (host_android_core_live_locked()) {
        g_host_core_alone = 1;
        token = (jlong)g_host_core_gen;
#ifdef STILLFAIL_CORE_DUAL
        core_mode_rt_pion_started(0);
#endif
      } else if (g_host_core_running) {
        host_android_core_stop_locked();
      }
    }
    free(origin);
  } else if (host_android_core_live_locked()) {
    if (!atomic_load_explicit(&g_host_core_app, memory_order_acquire)) {
      g_host_core_alone++;
      token = (jlong)g_host_core_gen;
    } else {
      token = -1;
    }
  }
  pthread_mutex_unlock(&g_host_core_lock);
  return token;
}

static void host_android_release_alone_impl(jlong token) {
  if (token <= 0) return;
#ifdef STILLFAIL_CORE_DUAL
  if (host_android_hermes()) {
    hermes_android_release_alone(token);
    return;
  }
#endif
  pthread_mutex_lock(&g_host_core_lock);
  if (g_host_core_running && g_host_core_alone > 0 && !atomic_load_explicit(&g_host_core_app, memory_order_acquire) &&
      g_host_core_gen == (uint64_t)token) {
    g_host_core_alone--;
    if (g_host_core_alone == 0) host_android_core_stop_locked();
  }
  pthread_mutex_unlock(&g_host_core_lock);
}

JNIEXPORT jlong JNICALL Java_dev_mbui_CoreHost_acquireAlone(JNIEnv *env, jclass cls, jstring cloud, jboolean beta) {
  (void)cls;
  return host_android_acquire_alone_impl(env, cloud, beta);
}

JNIEXPORT void JNICALL Java_dev_mbui_CoreHost_releaseAlone(JNIEnv *env, jclass cls, jlong token) {
  (void)env;
  (void)cls;
  host_android_release_alone_impl(token);
}

/* A push's core (dev.mbui.Push, on FCM's thread; StillfailApp.startAhead): the one running, else one started here
 * with no app's client yet (its files where the app keeps them, still.fail cloud at `cloud`). True when one runs. */
JNIEXPORT jboolean JNICALL Java_dev_mbui_CoreHost_startAlone(JNIEnv *env, jclass cls, jstring cloud, jboolean beta) {
  (void)cls;
  return host_android_acquire_alone_impl(env, cloud, beta) != 0 ? JNI_TRUE : JNI_FALSE;
}

/* The push handled: release one background holder; stop the core only when the last holder leaves and no app adopted it. */
JNIEXPORT void JNICALL Java_dev_mbui_CoreHost_stopAlone(JNIEnv *env, jclass cls) {
  (void)env;
  (void)cls;
#ifdef STILLFAIL_CORE_DUAL
  if (host_android_hermes()) {
    hermes_android_stop_alone();
    return;
  }
#endif
  pthread_mutex_lock(&g_host_core_lock);
  /* (alone only until the app takes it: its start clears it) */
  if (g_host_core_running && g_host_core_alone > 0 && !atomic_load_explicit(&g_host_core_app, memory_order_acquire)) {
    g_host_core_alone--;
    if (g_host_core_alone == 0) host_android_core_stop_locked();
  }
  pthread_mutex_unlock(&g_host_core_lock);
}

/* Whether a core runs in this process (the app's, or one a push started), one that said `fatal` none. */
JNIEXPORT jboolean JNICALL Java_dev_mbui_CoreHost_running(JNIEnv *env, jclass cls) {
  (void)env;
  (void)cls;
#ifdef STILLFAIL_CORE_DUAL
  if (host_android_hermes()) return hermes_android_running();
#endif
  pthread_mutex_lock(&g_host_core_lock);
  jboolean running = host_android_core_live_locked() ? JNI_TRUE : JNI_FALSE;
  pthread_mutex_unlock(&g_host_core_lock);
  return running;
}

/* What the app's Java asks the core (AdbCore.send): the UI's own client, the core's thread takes it in order. Nothing
 * where no core runs (AdbCore sends nothing until `bound`). */
JNIEXPORT void JNICALL Java_dev_mbui_AdbCore_send(JNIEnv *env, jclass cls, jstring json) {
  (void)cls;
  if (!json) return;
#ifdef STILLFAIL_CORE_DUAL
  if (host_android_hermes()) {
    hermes_android_adb_send(env, json);
    return;
  }
#endif
  char *s = host_android_utf8(env, json);
  if (!s) return;
  /* (queued under the lock a stop and a start take: to the core that runs as it is looked at, never to the next) */
  pthread_mutex_lock(&g_host_core_lock);
  if (host_android_core_live_locked()) mb_core_send(s, strlen(s), NULL, 0);
  pthread_mutex_unlock(&g_host_core_lock);
  free(s);
}

#ifdef STILLFAIL_CORE_DUAL
/* ── Which core this process runs, and what the app asks of whichever it is ── */

static int host_android_beta_env(void) {
  const char *b = getenv("MBUI_BETA");
  return b && strcmp(b, "1") == 0;
}

/* This build's number (`CoreHost.build()`, the APK's versionCode), malloc'd; NULL where it cannot be read. */
static char *host_android_build(void) {
  JNIEnv *env = host_android_env(NULL);
  if (!env) return NULL;
  jclass cls = host_android_ensure_core_host(env, NULL, NULL);
  if (!cls) return NULL;
  jmethodID mid = (*env)->GetStaticMethodID(env, cls, "build", "()Ljava/lang/String;");
  if (host_android_cleared(env) || !mid) return NULL;
  jstring s = (jstring)(*env)->CallStaticObjectMethod(env, cls, mid);
  if (host_android_cleared(env) || !s) {
    if (s) (*env)->DeleteLocalRef(env, s);
    return NULL;
  }
  char *out = host_android_utf8(env, s);
  (*env)->DeleteLocalRef(env, s);
  return out;
}

/* The engine this process runs: chosen as it is first asked (`beta`: the channel's, as the asker knows it: MBUI_BETA,
 * or startAlone's), the first choice kept for the process. STILLFAIL_CORE_RUNTIME (ts, pion) chooses with nothing read. */
static core_engine host_android_engine(int beta) {
  int e = core_mode_rt_engine();
  if (e >= 0) return (core_engine)e;
  const char *over = getenv("STILLFAIL_CORE_RUNTIME");
  if (over && (strcmp(over, "ts") == 0 || strcmp(over, "pion") == 0)) return core_mode_rt_choose(NULL, NULL, beta, over);
  const char *dir = stillfail_host_android_data_dir();
  char *build = host_android_build();
  core_engine chosen = core_mode_rt_choose(dir, build, beta, over);
  free(build);
  if (chosen == CORE_ENGINE_TS) HOST_ANDROID_LOGW("core: this process runs the Hermes core");
  return chosen;
}

/* invar's `Host.isResumed()`, found once from a thread the app's classes are found on: whether the app is in front, for
 * the watchdog's thread (a hang is counted only then). Not found: always. */
static jclass g_host_invar_cls = NULL;
static jmethodID g_host_resumed_mid = NULL;

static int host_android_front(void) {
  pthread_mutex_lock(&g_host_lock);
  jclass cls = g_host_invar_cls;
  jmethodID mid = g_host_resumed_mid;
  pthread_mutex_unlock(&g_host_lock);
  if (!cls || !mid) return 1;
  JNIEnv *env = host_android_env(NULL);
  if (!env) return 1;
  jboolean on = (*env)->CallStaticBooleanMethod(env, cls, mid);
  if (host_android_cleared(env)) return 1;
  return on ? 1 : 0;
}

static void host_android_bind_front(JNIEnv *env) {
  pthread_mutex_lock(&g_host_lock);
  int done = g_host_invar_cls != NULL;
  pthread_mutex_unlock(&g_host_lock);
  if (done || !env) return;
  jclass local = (*env)->FindClass(env, "dev/invar/Host");
  if (host_android_cleared(env) || !local) {
    if (local) (*env)->DeleteLocalRef(env, local);
    return;
  }
  jmethodID mid = (*env)->GetStaticMethodID(env, local, "isResumed", "()Z");
  if (host_android_cleared(env) || !mid) {
    (*env)->DeleteLocalRef(env, local);
    return;
  }
  jclass global = (jclass)host_android_global(env, local);
  if (!global) return;
  pthread_mutex_lock(&g_host_lock);
  if (g_host_invar_cls) {
    pthread_mutex_unlock(&g_host_lock);
    (*env)->DeleteGlobalRef(env, global);
    return;
  }
  g_host_invar_cls = global;
  g_host_resumed_mid = mid;
  pthread_mutex_unlock(&g_host_lock);
  core_mode_rt_front(host_android_front);
}

/* Whether this process runs the Pion core (chosen now where it was not yet). */
int stillfail_host_android_runs_pion(void) { return host_android_engine(host_android_beta_env()) == CORE_ENGINE_PION; }

/* The app's `core_api.h` calls (`stillfail_host_glue.c` binds them), to the engine this process runs. */
const char *stillfail_host_android_core_data_dir(void) {
  if (host_android_engine(host_android_beta_env()) != CORE_ENGINE_PION) return hermes_mb_core_data_dir();
  return stillfail_host_android_data_dir();
}

void stillfail_host_android_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  if (host_android_hermes()) hermes_mb_core_send(json, len, bytes, blen);
  else mb_core_send(json, len, bytes, blen);
}

int stillfail_host_android_screen_ack(double call, double ts) {
  return host_android_hermes() ? hermes_mb_core_screen_ack(call, ts) : mb_core_screen_ack(call, ts);
}

int stillfail_host_android_screen_ack_wait(double call, double ts, uint32_t wait_us) {
  return host_android_hermes() ? hermes_mb_core_screen_ack_wait(call, ts, wait_us) : mb_core_screen_ack_wait(call, ts, wait_us);
}

int stillfail_host_android_screen_input(double call, const uint8_t *json, size_t len) {
  return host_android_hermes() ? hermes_mb_core_screen_input(call, json, len) : mb_core_screen_input(call, json, len);
}

void stillfail_host_android_route_media(host_core_media_fn take) {
  if (host_android_engine(host_android_beta_env()) != CORE_ENGINE_PION) hermes_mb_core_route_media(take);
  else mb_core_route_media(take);
}

/* `stillfail_reports_android.c`: the app's `host_tell` on Android. */
extern int64_t pion_sf_android_tell(const void *what, int64_t what_len, const void *a, int64_t a_len, const void *b,
                                    int64_t b_len, int64_t n, int64_t m);

static int host_android_is(const void *what, int64_t len, const char *word) {
  size_t n = strlen(word);
  return what && len == (int64_t)n && memcmp(what, word, n) == 0;
}

/* The app's `host_tell` (`stillfail_host_glue.c` sets it): the core's switch answered here (`core_mode_*`), the UI's
 * `boot_ready` heard here too, everything else (and `boot_ready`) to `dev.mbui.Reports` as before. */
/* (STILLFAIL_CORE_RUNTIME chose with nothing read: where the switch is kept found now, from the UI's thread, so the
 * settings' switch still keeps the next start's choice) */
static void host_android_core_mode_place(void) {
  if (!core_mode_rt_needs_place()) return;
  const char *dir = stillfail_host_android_data_dir();
  char *build = host_android_build();
  core_mode_rt_place(dir, build);
  free(build);
}

int64_t stillfail_host_android_dual_tell(const void *what, int64_t what_len, const void *a, int64_t a_len, const void *b,
                                         int64_t b_len, int64_t n, int64_t m) {
  if (what_len > 10 && memcmp(what, "core_mode_", 10) == 0) host_android_core_mode_place();
  if (host_android_is(what, what_len, "boot_ready")) {
    core_mode_rt_boot_ready();
  } else if (host_android_is(what, what_len, "core_mode_supported")) {
    return 1;
  } else if (host_android_is(what, what_len, "core_mode_status")) {
    return core_mode_rt_status();
  } else if (host_android_is(what, what_len, "core_mode_set")) {
    return core_mode_rt_set(n != 0) == 0 ? 1 : 0;
  } else if (host_android_is(what, what_len, "core_mode_notice_seen")) {
    core_mode_rt_notice_seen();
    return 1;
  }
  return pion_sf_android_tell(what, what_len, a, a_len, b, b_len, n, m);
}

/* The app's `host_detail`: this build's fallback to Hermes (`core_mode_fallback`, JSON), malloc'd; NULL none. */
char *stillfail_host_android_dual_detail(const void *what, int64_t what_len) {
  if (!host_android_is(what, what_len, "core_mode_fallback")) return NULL;
  host_android_core_mode_place();
  char buf[192];
  return core_mode_rt_fallback(buf, sizeof buf) > 0 ? strdup(buf) : NULL;
}
#endif

#ifdef STILLFAIL_HOST_ANDROID_TEST
static void stillfail_host_android_test_reset(JNIEnv *env) {
  pthread_mutex_lock(&g_host_lock);
  if (env) {
    if (g_host_core_cls) (*env)->DeleteGlobalRef(env, g_host_core_cls);
    if (g_host_string_cls) (*env)->DeleteGlobalRef(env, g_host_string_cls);
    if (g_host_utf8_name) (*env)->DeleteGlobalRef(env, g_host_utf8_name);
  }
  g_host_core_cls = NULL;
  g_host_data_dir_mid = NULL;
  g_host_context_mid = NULL;
  g_host_string_cls = NULL;
  g_host_get_bytes_mid = NULL;
  g_host_utf8_name = NULL;
  g_host_secure_bound = 0;
  g_host_shell_inited = 0;
  free(g_host_cached_dir);
  g_host_cached_dir = NULL;
  if (env && g_host_adb_cls) (*env)->DeleteGlobalRef(env, g_host_adb_cls);
  g_host_adb_cls = NULL;
  g_host_adb_says = NULL;
  g_host_adb_bound = NULL;
  pthread_mutex_unlock(&g_host_lock);
  pthread_mutex_lock(&g_host_core_lock);
  g_host_core_running = 0;
  g_host_core_alone = 0;
  g_host_core_gen = 0;
  atomic_store_explicit(&g_host_invar_main_entered, 0, memory_order_release);
  g_host_core_beta = 0;
  free(g_host_core_origin);
  g_host_core_origin = NULL;
  host_android_set_app(NULL, NULL);
  atomic_store(&g_host_core_dead, 0);
  pthread_mutex_unlock(&g_host_core_lock);
  pthread_mutex_lock(&g_host_pion_lock);
  g_host_pion_ready = 0;
  pthread_mutex_unlock(&g_host_pion_lock);
#ifdef STILLFAIL_CORE_DUAL
  pthread_mutex_lock(&g_host_lock);
  if (env && g_host_invar_cls) (*env)->DeleteGlobalRef(env, g_host_invar_cls);
  g_host_invar_cls = NULL;
  g_host_resumed_mid = NULL;
  pthread_mutex_unlock(&g_host_lock);
  core_mode_rt_reset();
#endif
}
#endif
