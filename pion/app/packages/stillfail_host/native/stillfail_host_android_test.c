/* Fake-JavaVM unit tests for stillfail_host_android.c:
 * exercises CoreHost lookup, pion_core_secure_android_use binding, sf_shell_init_android DNS init,
 * CoreHost.dataDir() (including UTF-8 and MBUI_CORE_DATA override), exception hygiene, local-ref
 * cleanup, worker-thread attach/detach, and fail-closed paths without an Android device; and the core started
 * alone (CoreHost.startAlone / stopAlone / running), the app taking it (stillfail_host_android_core_start / stop),
 * what it says routed to AdbCore.says or the app, AdbCore.send / bound, and Pion's constants set once whichever of
 * invar_main and startAlone comes first, against a stand-in core_api.h core.
 *
 *
 * With -DSTILLFAIL_CORE_DUAL (and -Ipion/app/native) the same cases run over the dual-core build, the Pion core chosen
 * by STILLFAIL_CORE_RUNTIME=pion, and then the cases of both cores: the engine chosen once a process (default Hermes on
 * both channels, opt-in Pion, a crash's fallback), every call routed to it (startAlone, its adoption, AdbCore.send, the app's
 * start/send/stop, screen calls, media, the data directory), the Pion core's boot_ready, health, fatal and hang told to
 * core_mode_switch.c, and the settings' host_tell/host_detail.
 *
 * Build & run (Linux / macOS, same flags as stillfail_reports_android_test.c):
 *   cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined \
 *     -I"$JAVA_HOME/include" -I"$JAVA_HOME/include/linux" \
 *     pion/app/packages/stillfail_host/native/stillfail_host_android_test.c -lpthread -o /tmp/host_android_test
 *   /tmp/host_android_test
 *   (the same with -DSTILLFAIL_CORE_DUAL -Ipion/app/native) */

#define _GNU_SOURCE
#define STILLFAIL_HOST_ANDROID_TEST
#define STILLFAIL_HOST_ANDROID_SHELL_INIT_LOOKUP

#include <assert.h>
#include <errno.h>
#include <jni.h>
#include <pthread.h>
#include <sched.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

typedef void (*host_shell_init_android_fn)(void *jvm, void *context);

static host_shell_init_android_fn g_fake_shell_lookup_fn = NULL;
static host_shell_init_android_fn host_android_lookup_shell_init(void **out_handle) {
  *out_handle = NULL;
  return g_fake_shell_lookup_fn;
}

#ifdef STILLFAIL_CORE_DUAL
#include "core_mode_switch.c"
#endif
#include "stillfail_host_android.c"

/* Case 23: the core says `fatal` just before its start's AdbCore.bound true takes the lock (as its thread would there). */
static int g_fatal_before_bind = 0;
static void core_says(const char *json, const uint8_t *bytes, size_t blen);
static void host_android_test_before_bound(jboolean on) {
  if (g_fatal_before_bind && on == JNI_TRUE) {
    g_fatal_before_bind = 0;
    core_says("{\"fatal\":\"the engine died before it was bound\"}", NULL, 0);
  }
}

/* ---------- Fake JNI state ---------- */

typedef enum {
  FK_CLS_CORE_HOST = 1,
  FK_CLS_STRING,
  FK_OBJ_CONTEXT,
  FK_OBJ_STRING,
  FK_OBJ_BYTES,
  FK_CLS_ADB,
  FK_CLS_INVAR_HOST,
} fake_kind_t;

typedef struct {
  fake_kind_t kind;
  int is_global;
  char *bytes;
  size_t len;
} fake_obj_t;

static struct JNIInvokeInterface_ g_vm_fns;
static JavaVM g_fake_vm = &g_vm_fns;
static struct JNINativeInterface_ g_env_fns;
static JNIEnv g_fake_env = &g_env_fns;

static int g_vm_present = 1;
static int g_thread_detached = 0;
static int g_attach_calls = 0;
static int g_detach_calls = 0;

static int g_core_host_missing = 0;
static int g_data_dir_throw = 0;
static int g_context_throw = 0;
static int g_context_null = 0;
static const char *g_data_dir_val = NULL;

static int g_exception_pending = 0;
static int g_exceptions_cleared = 0;
static atomic_int g_live_locals = 0;
static atomic_int g_live_globals = 0;

static int g_data_dir_calls = 0;
static int g_context_calls = 0;
static int g_secure_use_calls = 0;
static jclass g_secure_use_cls = NULL;
static int g_secure_use_return = 1;

static int g_shell_init_calls = 0;
static void *g_shell_init_vm = NULL;
static jobject g_shell_init_ctx = NULL;

static int g_mid_data_dir_tag;
static int g_mid_context_tag;
static int g_mid_build_tag;
static int g_mid_resumed_tag;
static const char *g_build_val = NULL; /* CoreHost.build() (NULL: null) */
static int g_build_calls = 0;
static jboolean g_resumed_val = JNI_TRUE; /* invar's Host.isResumed() */
static int g_resumed_calls = 0;
static int g_mid_get_bytes_tag;

static fake_obj_t *fk_alloc(fake_kind_t kind, int is_global, const char *bytes, size_t len) {
  fake_obj_t *o = (fake_obj_t *)calloc(1, sizeof(*o));
  assert(o != NULL);
  o->kind = kind;
  o->is_global = is_global;
  if (bytes) {
    o->bytes = (char *)malloc(len + 1);
    assert(o->bytes != NULL);
    memcpy(o->bytes, bytes, len);
    o->bytes[len] = '\0';
    o->len = len;
  }
  if (is_global) {
    g_live_globals++;
  } else {
    g_live_locals++;
  }
  return o;
}

static void fk_free(fake_obj_t *o) {
  if (!o) return;
  if (o->is_global) {
    assert(g_live_globals > 0);
    g_live_globals--;
  } else {
    assert(g_live_locals > 0);
    g_live_locals--;
  }
  free(o->bytes);
  free(o);
}

JavaVM *mb_android_vm(void) {
  return g_vm_present ? &g_fake_vm : NULL;
}

int32_t pion_core_secure_android_use(JNIEnv *env, jclass core_host) {
  assert(env == &g_fake_env);
  assert(core_host != NULL);
  fake_obj_t *o = (fake_obj_t *)core_host;
  assert(o->kind == FK_CLS_CORE_HOST);
  g_secure_use_calls++;
  g_secure_use_cls = core_host;
  return g_secure_use_return;
}

static int g_shell_init_bad = 0; /* given its Context while said done already, or outside the init lock */
static void fake_shell_init_android(void *jvm, void *context) {
  if (g_host_shell_inited) g_shell_init_bad = 1;
  if (pthread_mutex_trylock(&g_host_init_lock) == 0) {
    pthread_mutex_unlock(&g_host_init_lock);
    g_shell_init_bad = 1;
  }
  g_shell_init_calls++;
  g_shell_init_vm = jvm;
  g_shell_init_ctx = (jobject)context;
  assert(context != NULL);
  fake_obj_t *o = (fake_obj_t *)context;
  assert(o->kind == FK_OBJ_CONTEXT);
  assert(o->is_global == 1);
}

/* ---------- Stand-in Pion runtime, entry and core_api.h core ---------- */

static int g_adb_missing = 0;
static int g_adb_no_bound = 0;
static int g_mid_says_tag;
static int g_fid_bound_tag;
static jboolean g_adb_bound_val = JNI_FALSE;
static int g_adb_bound_sets = 0;
static int g_says_calls = 0;
static char g_says_json[256];
static size_t g_says_json_len = 0;
static int g_says_had_bytes = 0;
static char g_says_bytes[64];
static size_t g_says_bytes_len = 0;

static atomic_int g_enter_mt_calls = 0;
static atomic_int g_init_consts_calls = 0;
static atomic_int g_attach_runtime_calls = 0;
static atomic_int g_entry_calls = 0;
static atomic_int g_order_bad = 0; /* init or attach before MT, or the entry before the core's constants */

void pion_enter_mt(void) { atomic_fetch_add(&g_enter_mt_calls, 1); }
void stillfail_core_runtime_init_consts(void) {
  if (atomic_load(&g_enter_mt_calls) == 0) atomic_store(&g_order_bad, 1);
  /* (set under the lock the other thread waits on: never two at once) */
  if (pthread_mutex_trylock(&g_host_pion_lock) == 0) {
    pthread_mutex_unlock(&g_host_pion_lock);
    atomic_store(&g_order_bad, 1);
  }
  atomic_fetch_add(&g_init_consts_calls, 1);
}
void mb_core_attach_pion_runtime(void) {
  if (atomic_load(&g_init_consts_calls) == 0) atomic_store(&g_order_bad, 1);
  atomic_fetch_add(&g_attach_runtime_calls, 1);
}
int stillfail_pion_main(int argc, char **argv) {
  (void)argv;
  if (atomic_load(&g_init_consts_calls) == 0 || atomic_load(&g_attach_runtime_calls) == 0) atomic_store(&g_order_bad, 1);
  atomic_fetch_add(&g_entry_calls, 1);
  return argc + 41;
}

static atomic_int g_core_starts = 0;
static int g_core_stops = 0;
static int g_core_fail = 0;
static int g_core_fatal_inline = 0; /* its thread up, then `fatal` said before mb_core_start returns */
static int g_shell_at_start = -1;   /* how many times the shell was given its Context as the last core started */
static int g_send_unlocked = 0;     /* mb_core_send called outside g_host_core_lock */
static int g_core_up = 0;
static char g_core_dir[512];
static char g_core_origin[256];
static int g_core_beta = -1;
static host_core_message_fn g_core_fn = NULL;
static void *g_core_ctx = NULL;
static int g_sent_calls = 0;
static int g_send_tries = 0; /* (every mb_core_send, a core up or not) */
static char g_sent[256];

void mb_core_start(const char *data_dir, const char *cloud_origin, int beta, host_core_message_fn on_message,
                   void *ctx) {
  atomic_fetch_add(&g_core_starts, 1);
  if (g_core_fail) {
    static const char err[] = "{\"fatal\":\"failed to start core thread\"}";
    if (on_message) on_message(err, sizeof err - 1, NULL, 0, ctx);
    return;
  }
  assert(!g_core_up);
  g_core_up = 1;
  g_shell_at_start = g_shell_init_calls;
  snprintf(g_core_dir, sizeof g_core_dir, "%s", data_dir);
  snprintf(g_core_origin, sizeof g_core_origin, "%s", cloud_origin);
  g_core_beta = beta;
  g_core_fn = on_message;
  g_core_ctx = ctx;
  if (g_core_fatal_inline) {
    static const char err[] = "{\"fatal\":\"the engine did not start\"}";
    on_message(err, sizeof err - 1, NULL, 0, ctx);
  }
}

void mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)bytes;
  (void)blen;
  g_send_tries++;
  if (pthread_mutex_trylock(&g_host_core_lock) == 0) {
    pthread_mutex_unlock(&g_host_core_lock);
    g_send_unlocked++;
  }
  if (!g_core_up) return;
  g_sent_calls++;
  assert(len < sizeof g_sent);
  memcpy(g_sent, json, len);
  g_sent[len] = '\0';
}

void mb_core_stop(void) {
  if (!g_core_up) return;
  g_core_up = 0;
  g_core_stops++;
  g_core_fn = NULL;
  g_core_ctx = NULL;
}

/* What the stand-in core says, as its thread would. */
static void core_says(const char *json, const uint8_t *bytes, size_t blen) {
  assert(g_core_fn != NULL);
  g_core_fn(json, strlen(json), bytes, blen, g_core_ctx);
}

/* The app's on_message. */
static int g_app_calls = 0;
static char g_app_last[256];
static void *g_app_ctx_seen = NULL;
static int g_app_tag;
static void app_on_message(const char *json, size_t len, const uint8_t *bytes, size_t blen, void *ctx) {
  (void)bytes;
  (void)blen;
  g_app_calls++;
  g_app_ctx_seen = ctx;
  size_t n = len < sizeof g_app_last - 1 ? len : sizeof g_app_last - 1;
  memcpy(g_app_last, json, n);
  g_app_last[n] = '\0';
}

/* ---------- Fake JavaVM callbacks ---------- */

static jint JNICALL fk_get_env(JavaVM *vm, void **penv, jint version) {
  (void)vm;
  assert(version == JNI_VERSION_1_6);
  if (g_thread_detached) {
    *penv = NULL;
    return JNI_EDETACHED;
  }
  *penv = &g_fake_env;
  return JNI_OK;
}

static jint JNICALL fk_attach(JavaVM *vm, void **penv, void *args) {
  (void)vm;
  (void)args;
  g_attach_calls++;
  g_thread_detached = 0;
  *penv = &g_fake_env;
  return JNI_OK;
}

static jint JNICALL fk_detach(JavaVM *vm) {
  (void)vm;
  g_detach_calls++;
  return JNI_OK;
}

/* ---------- Fake JNIEnv callbacks ---------- */

static jboolean JNICALL fk_exc_check(JNIEnv *env) {
  (void)env;
  return g_exception_pending ? JNI_TRUE : JNI_FALSE;
}

static void JNICALL fk_exc_describe(JNIEnv *env) {
  (void)env;
}

static void JNICALL fk_exc_clear(JNIEnv *env) {
  (void)env;
  if (g_exception_pending) {
    g_exception_pending = 0;
    g_exceptions_cleared++;
  }
}

static jclass JNICALL fk_find_class(JNIEnv *env, const char *name) {
  (void)env;
  assert(!g_exception_pending);
  if (strcmp(name, "dev/mbui/CoreHost") == 0) {
    if (g_core_host_missing) {
      g_exception_pending = 1;
      return NULL;
    }
    return (jclass)fk_alloc(FK_CLS_CORE_HOST, 0, NULL, 0);
  }
  if (strcmp(name, "java/lang/String") == 0) {
    return (jclass)fk_alloc(FK_CLS_STRING, 0, NULL, 0);
  }
  if (strcmp(name, "dev/invar/Host") == 0) {
    return (jclass)fk_alloc(FK_CLS_INVAR_HOST, 0, NULL, 0);
  }
  if (strcmp(name, "dev/mbui/AdbCore") == 0) {
    if (g_adb_missing) {
      g_exception_pending = 1;
      return NULL;
    }
    return (jclass)fk_alloc(FK_CLS_ADB, 0, NULL, 0);
  }
  g_exception_pending = 1;
  return NULL;
}

static jmethodID JNICALL fk_get_static_mid(JNIEnv *env, jclass cls, const char *name, const char *sig) {
  (void)env;
  assert(!g_exception_pending);
  fake_obj_t *c = (fake_obj_t *)cls;
  if (c && c->kind == FK_CLS_ADB) {
    if (strcmp(name, "says") == 0 && strcmp(sig, "([B[B)V") == 0) return (jmethodID)&g_mid_says_tag;
    g_exception_pending = 1;
    return NULL;
  }
  if (c && c->kind == FK_CLS_INVAR_HOST) {
    if (strcmp(name, "isResumed") == 0 && strcmp(sig, "()Z") == 0) return (jmethodID)&g_mid_resumed_tag;
    g_exception_pending = 1;
    return NULL;
  }
  assert(c && c->kind == FK_CLS_CORE_HOST);
  if (strcmp(name, "build") == 0 && strcmp(sig, "()Ljava/lang/String;") == 0) {
    return (jmethodID)&g_mid_build_tag;
  }
  if (strcmp(name, "dataDir") == 0 && strcmp(sig, "()Ljava/lang/String;") == 0) {
    return (jmethodID)&g_mid_data_dir_tag;
  }
  if (strcmp(name, "context") == 0 && strcmp(sig, "()Landroid/content/Context;") == 0) {
    return (jmethodID)&g_mid_context_tag;
  }
  g_exception_pending = 1;
  return NULL;
}

static jmethodID JNICALL fk_get_mid(JNIEnv *env, jclass cls, const char *name, const char *sig) {
  (void)env;
  assert(!g_exception_pending);
  fake_obj_t *c = (fake_obj_t *)cls;
  assert(c && c->kind == FK_CLS_STRING);
  if (strcmp(name, "getBytes") == 0 && strcmp(sig, "(Ljava/lang/String;)[B") == 0) {
    return (jmethodID)&g_mid_get_bytes_tag;
  }
  g_exception_pending = 1;
  return NULL;
}

static jstring JNICALL fk_new_string_utf(JNIEnv *env, const char *utf) {
  (void)env;
  assert(!g_exception_pending);
  return (jstring)fk_alloc(FK_OBJ_STRING, 0, utf, strlen(utf));
}

static jobject JNICALL fk_new_global_ref(JNIEnv *env, jobject obj) {
  (void)env;
  assert(obj != NULL);
  fake_obj_t *src = (fake_obj_t *)obj;
  return (jobject)fk_alloc(src->kind, 1, src->bytes, src->len);
}

static void JNICALL fk_delete_global_ref(JNIEnv *env, jobject obj) {
  (void)env;
  if (!obj) return;
  fake_obj_t *o = (fake_obj_t *)obj;
  assert(o->is_global == 1);
  fk_free(o);
}

static void JNICALL fk_delete_local_ref(JNIEnv *env, jobject obj) {
  (void)env;
  if (!obj) return;
  fake_obj_t *o = (fake_obj_t *)obj;
  assert(o->is_global == 0);
  fk_free(o);
}

static jobject JNICALL fk_call_static_obj(JNIEnv *env, jclass cls, jmethodID mid, ...) {
  (void)env;
  assert(!g_exception_pending);
  fake_obj_t *c = (fake_obj_t *)cls;
  assert(c && c->kind == FK_CLS_CORE_HOST);
  if (mid == (jmethodID)&g_mid_data_dir_tag) {
    g_data_dir_calls++;
    if (g_data_dir_throw) {
      g_exception_pending = 1;
      return NULL;
    }
    if (!g_data_dir_val) return NULL;
    return (jobject)fk_alloc(FK_OBJ_STRING, 0, g_data_dir_val, strlen(g_data_dir_val));
  }
  if (mid == (jmethodID)&g_mid_build_tag) {
    g_build_calls++;
    if (!g_build_val) return NULL;
    return (jobject)fk_alloc(FK_OBJ_STRING, 0, g_build_val, strlen(g_build_val));
  }
  if (mid == (jmethodID)&g_mid_context_tag) {
    g_context_calls++;
    if (g_context_throw) {
      g_exception_pending = 1;
      return NULL;
    }
    if (g_context_null) return NULL;
    return (jobject)fk_alloc(FK_OBJ_CONTEXT, 0, NULL, 0);
  }
  assert(0 && "unexpected static method");
  return NULL;
}

static jobject JNICALL fk_call_obj(JNIEnv *env, jobject obj, jmethodID mid, ...) {
  (void)env;
  assert(!g_exception_pending);
  assert(mid == (jmethodID)&g_mid_get_bytes_tag);
  fake_obj_t *s = (fake_obj_t *)obj;
  assert(s && s->kind == FK_OBJ_STRING);
  va_list ap;
  va_start(ap, mid);
  jstring charset = va_arg(ap, jstring);
  va_end(ap);
  fake_obj_t *cs = (fake_obj_t *)charset;
  assert(cs && cs->kind == FK_OBJ_STRING && strcmp(cs->bytes, "UTF-8") == 0);
  return (jobject)fk_alloc(FK_OBJ_BYTES, 0, s->bytes, s->len);
}

static jsize JNICALL fk_get_array_len(JNIEnv *env, jarray arr) {
  (void)env;
  fake_obj_t *b = (fake_obj_t *)arr;
  assert(b && b->kind == FK_OBJ_BYTES);
  return (jsize)b->len;
}

static void JNICALL fk_get_byte_region(JNIEnv *env, jbyteArray arr, jsize start, jsize len, jbyte *buf) {
  (void)env;
  fake_obj_t *b = (fake_obj_t *)arr;
  assert(b && b->kind == FK_OBJ_BYTES);
  assert(start >= 0 && len >= 0 && (size_t)(start + len) <= b->len);
  memcpy(buf, b->bytes + start, (size_t)len);
}

static jfieldID JNICALL fk_get_static_fid(JNIEnv *env, jclass cls, const char *name, const char *sig) {
  (void)env;
  assert(!g_exception_pending);
  fake_obj_t *c = (fake_obj_t *)cls;
  assert(c && c->kind == FK_CLS_ADB);
  if (!g_adb_no_bound && strcmp(name, "bound") == 0 && strcmp(sig, "Z") == 0) return (jfieldID)&g_fid_bound_tag;
  g_exception_pending = 1;
  return NULL;
}

/* Case 22: the core says `fatal` on its own thread just as its start binds AdbCore (after it looked, before it wrote). */
static int g_fatal_on_bind = 0;
static pthread_t g_fatal_thread;
static int g_fatal_thread_up = 0;
static void core_says(const char *json, const uint8_t *bytes, size_t blen);
static void *fatal_thread_fn(void *arg) {
  (void)arg;
  core_says("{\"fatal\":\"the engine died as it was bound\"}", NULL, 0);
  return NULL;
}

static void JNICALL fk_set_static_bool(JNIEnv *env, jclass cls, jfieldID fid, jboolean v) {
  (void)env;
  assert(!g_exception_pending);
  if (g_fatal_on_bind && v == JNI_TRUE) {
    g_fatal_on_bind = 0;
    assert(pthread_create(&g_fatal_thread, NULL, fatal_thread_fn, NULL) == 0);
    g_fatal_thread_up = 1;
    while (!atomic_load(&g_host_core_dead)) sched_yield();
    /* (where the binding holds no lock that `fatal`'s write waits on, let it write first, as it can) */
    if (pthread_mutex_trylock(&g_host_bound_lock) == 0) {
      pthread_mutex_unlock(&g_host_bound_lock);
      assert(pthread_join(g_fatal_thread, NULL) == 0);
      g_fatal_thread_up = 0;
    }
  }
  fake_obj_t *c = (fake_obj_t *)cls;
  assert(c && c->kind == FK_CLS_ADB && c->is_global);
  assert(fid == (jfieldID)&g_fid_bound_tag);
  g_adb_bound_val = v;
  g_adb_bound_sets++;
}

static jbyteArray JNICALL fk_new_byte_array(JNIEnv *env, jsize len) {
  (void)env;
  assert(!g_exception_pending);
  assert(len >= 0);
  char *zero = (char *)calloc((size_t)len + 1, 1);
  assert(zero != NULL);
  jbyteArray a = (jbyteArray)fk_alloc(FK_OBJ_BYTES, 0, zero, (size_t)len);
  free(zero);
  return a;
}

static void JNICALL fk_set_byte_region(JNIEnv *env, jbyteArray arr, jsize start, jsize len, const jbyte *buf) {
  (void)env;
  fake_obj_t *b = (fake_obj_t *)arr;
  assert(b && b->kind == FK_OBJ_BYTES);
  assert(start >= 0 && len >= 0 && (size_t)(start + len) <= b->len);
  memcpy(b->bytes + start, buf, (size_t)len);
}

static void JNICALL fk_call_static_void(JNIEnv *env, jclass cls, jmethodID mid, ...) {
  (void)env;
  assert(!g_exception_pending);
  fake_obj_t *c = (fake_obj_t *)cls;
  assert(c && c->kind == FK_CLS_ADB && c->is_global);
  assert(mid == (jmethodID)&g_mid_says_tag);
  va_list ap;
  va_start(ap, mid);
  fake_obj_t *j = (fake_obj_t *)va_arg(ap, jbyteArray);
  fake_obj_t *b = (fake_obj_t *)va_arg(ap, jbyteArray);
  va_end(ap);
  assert(j && j->kind == FK_OBJ_BYTES && j->len < sizeof g_says_json);
  g_says_calls++;
  memcpy(g_says_json, j->bytes, j->len);
  g_says_json[j->len] = '\0';
  g_says_json_len = j->len;
  g_says_had_bytes = b != NULL;
  g_says_bytes_len = 0;
  if (b) {
    assert(b->kind == FK_OBJ_BYTES && b->len <= sizeof g_says_bytes);
    memcpy(g_says_bytes, b->bytes, b->len);
    g_says_bytes_len = b->len;
  }
}

static jboolean JNICALL fk_call_static_bool(JNIEnv *env, jclass cls, jmethodID mid, ...) {
  (void)env;
  assert(!g_exception_pending);
  fake_obj_t *c = (fake_obj_t *)cls;
  assert(c && c->kind == FK_CLS_INVAR_HOST && c->is_global);
  assert(mid == (jmethodID)&g_mid_resumed_tag);
  g_resumed_calls++;
  return g_resumed_val;
}

static pthread_mutex_t g_race_jni_lock = PTHREAD_MUTEX_INITIALIZER;

static jstring fk_string(const char *s) { return (jstring)fk_alloc(FK_OBJ_STRING, 0, s, strlen(s)); }

#ifdef STILLFAIL_CORE_DUAL
static void reset_all(void);

/* ---------- Stand-in Hermes core (android_core.c's hermes_* names), Reports, and the watchdog's clock ---------- */

static int64_t g_dual_now = 0;
static int64_t dual_clock(void) { return g_dual_now; }

static int g_h_start_alone = 0, g_h_stop_alone = 0, g_h_running_calls = 0, g_h_adb_sends = 0;
static int g_h_starts = 0, g_h_sends = 0, g_h_stops = 0, g_h_acks = 0, g_h_ack_waits = 0, g_h_inputs = 0;
static int g_h_routes = 0, g_h_dirs = 0, g_h_up = 0;
static host_core_message_fn g_h_fn = NULL;
static int g_p_routes = 0, g_p_acks = 0, g_p_ack_waits = 0, g_p_inputs = 0;
static int g_tells = 0;
static char g_tell_last[64];

static void dual_reset(void) {
  g_dual_now = 0;
  g_h_start_alone = g_h_stop_alone = g_h_running_calls = g_h_adb_sends = 0;
  g_h_starts = g_h_sends = g_h_stops = g_h_acks = g_h_ack_waits = g_h_inputs = 0;
  g_h_routes = g_h_dirs = g_h_up = 0;
  g_h_fn = NULL;
  g_p_routes = g_p_acks = g_p_ack_waits = g_p_inputs = 0;
  g_tells = 0;
  g_tell_last[0] = '\0';
  unsetenv("MBUI_BETA");
  /* (the cases from before: the Pion core, as the environment chose it, with nothing kept) */
  assert(setenv("STILLFAIL_CORE_RUNTIME", "pion", 1) == 0);
}

jboolean hermes_android_start_alone(JNIEnv *env, jstring cloud, jboolean beta) {
  (void)beta;
  assert(env == &g_fake_env && cloud != NULL);
  g_h_start_alone++;
  g_h_up = 1;
  return JNI_TRUE;
}
void hermes_android_stop_alone(void) {
  g_h_stop_alone++;
  g_h_up = 0;
}
jlong hermes_android_acquire_alone(JNIEnv *env, jstring cloud, jboolean beta) {
  return hermes_android_start_alone(env, cloud, beta) ? 1 : 0;
}
void hermes_android_release_alone(jlong token) {
  if (token > 0) hermes_android_stop_alone();
}
jboolean hermes_android_running(void) {
  g_h_running_calls++;
  return g_h_up ? JNI_TRUE : JNI_FALSE;
}
void hermes_android_adb_send(JNIEnv *env, jstring json) {
  assert(env == &g_fake_env && json != NULL);
  g_h_adb_sends++;
}
void hermes_mb_core_start(const char *data_dir, const char *cloud_origin, int beta, host_core_message_fn on_message,
                          void *ctx) {
  (void)data_dir;
  (void)cloud_origin;
  (void)beta;
  (void)ctx;
  g_h_starts++;
  g_h_up = 1;
  g_h_fn = on_message;
}
void hermes_mb_core_send(const char *json, size_t len, const uint8_t *bytes, size_t blen) {
  (void)json;
  (void)len;
  (void)bytes;
  (void)blen;
  g_h_sends++;
}
void hermes_mb_core_stop(void) {
  g_h_stops++;
  g_h_up = 0;
  g_h_fn = NULL;
}
const char *hermes_mb_core_data_dir(void) {
  g_h_dirs++;
  return "/hermes/core";
}
int hermes_mb_core_screen_ack(double call, double ts) {
  (void)call;
  (void)ts;
  return ++g_h_acks;
}
int hermes_mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us) {
  (void)call;
  (void)ts;
  (void)wait_us;
  return ++g_h_ack_waits;
}
int hermes_mb_core_screen_input(double call, const uint8_t *json, size_t len) {
  (void)call;
  (void)json;
  (void)len;
  return ++g_h_inputs;
}
void hermes_mb_core_route_media(host_core_media_fn take) {
  (void)take;
  g_h_routes++;
}
/* the Pion core's own screen calls and media (core_pion.c's) */
int mb_core_screen_ack(double call, double ts) {
  (void)call;
  (void)ts;
  return ++g_p_acks;
}
int mb_core_screen_ack_wait(double call, double ts, uint32_t wait_us) {
  (void)call;
  (void)ts;
  (void)wait_us;
  return ++g_p_ack_waits;
}
int mb_core_screen_input(double call, const uint8_t *json, size_t len) {
  (void)call;
  (void)json;
  (void)len;
  return ++g_p_inputs;
}
void mb_core_route_media(host_core_media_fn take) {
  (void)take;
  g_p_routes++;
}
static int stand_in_media(uint64_t call, int kind, int key, uint64_t seq, uint64_t ts, const uint8_t *bytes, size_t len) {
  (void)call;
  (void)kind;
  (void)key;
  (void)seq;
  (void)ts;
  (void)bytes;
  (void)len;
  return 0;
}
/* stillfail_reports_android.c's: what the app tells dev.mbui.Reports */
int64_t pion_sf_android_tell(const void *what, int64_t what_len, const void *a, int64_t a_len, const void *b,
                             int64_t b_len, int64_t n, int64_t m) {
  (void)a;
  (void)a_len;
  (void)b;
  (void)b_len;
  (void)n;
  (void)m;
  g_tells++;
  size_t k = what_len < (int64_t)sizeof g_tell_last - 1 ? (size_t)what_len : sizeof g_tell_last - 1;
  memcpy(g_tell_last, what, k);
  g_tell_last[k] = '\0';
  return 7;
}

static int64_t dual_tell(const char *what, int64_t n) {
  return stillfail_host_android_dual_tell(what, (int64_t)strlen(what), "", 0, "", 0, n, 0);
}

/* What is kept in `dir`'s core_mode (asserted readable). */
static core_mode_state dual_kept(const char *dir) {
  core_mode_state st;
  assert(core_mode_load(dir, &st) == 1);
  return st;
}

/* A dual-core process from the start, the engine not chosen: its data directory `dir` (made), its build 8123. */
static void dual_process(const char *dir, int beta_env) {
  reset_all();
  unsetenv("STILLFAIL_CORE_RUNTIME");
  if (beta_env) assert(setenv("MBUI_BETA", "1", 1) == 0);
  assert(mkdir(dir, 0700) == 0 || errno == EEXIST);
  assert(setenv("MBUI_CORE_DATA", dir, 1) == 0);
  g_build_val = "8123";
}

/* Opt a dual-core test directory into the Pion core (`want=pion`, optional `pending`). */
static void dual_opt_in_pion(const char *dir, int pending) {
  core_mode_state st;
  core_mode_state_default(&st);
  st.want = CORE_WANT_PION;
  st.pending = pending;
  assert(core_mode_store(dir, &st) == 0);
}
#endif

/* ---------- Test harness helpers ---------- */

static void reset_all(void) {
  stillfail_host_android_test_reset(&g_fake_env);
  if (g_shell_init_ctx) {
    fk_delete_global_ref(&g_fake_env, g_shell_init_ctx);
    g_shell_init_ctx = NULL;
  }
  assert(g_live_locals == 0);
  assert(g_live_globals == 0);

  g_vm_present = 1;
  g_thread_detached = 0;
  g_attach_calls = 0;
  g_detach_calls = 0;
  g_core_host_missing = 0;
  g_data_dir_throw = 0;
  g_context_throw = 0;
  g_context_null = 0;
  g_data_dir_val = NULL;
  g_exception_pending = 0;
  g_exceptions_cleared = 0;
  g_data_dir_calls = 0;
  g_context_calls = 0;
  g_secure_use_calls = 0;
  g_secure_use_cls = NULL;
  g_secure_use_return = 1;
  g_shell_init_calls = 0;
  g_shell_init_vm = NULL;
  g_fake_shell_lookup_fn = fake_shell_init_android;
  unsetenv("MBUI_CORE_DATA");
  g_adb_missing = 0;
  g_adb_no_bound = 0;
  g_adb_bound_val = JNI_FALSE;
  g_adb_bound_sets = 0;
  g_says_calls = 0;
  g_says_json_len = 0;
  g_says_had_bytes = 0;
  g_says_bytes_len = 0;
  atomic_store(&g_enter_mt_calls, 0);
  atomic_store(&g_init_consts_calls, 0);
  atomic_store(&g_attach_runtime_calls, 0);
  atomic_store(&g_entry_calls, 0);
  atomic_store(&g_order_bad, 0);
  atomic_store(&g_core_starts, 0);
  g_core_stops = 0;
  g_core_fail = 0;
  g_core_fatal_inline = 0;
  g_fatal_on_bind = 0;
  g_fatal_before_bind = 0;
  g_shell_at_start = -1;
  g_send_unlocked = 0;
  g_shell_init_bad = 0;
  g_core_up = 0;
  g_core_dir[0] = '\0';
  g_core_origin[0] = '\0';
  g_core_beta = -1;
  g_core_fn = NULL;
  g_core_ctx = NULL;
  g_sent_calls = 0;
  g_send_tries = 0;
  g_sent[0] = '\0';
  g_app_calls = 0;
  g_app_last[0] = '\0';
  g_app_ctx_seen = NULL;
  g_build_val = NULL;
  g_build_calls = 0;
  g_resumed_val = JNI_TRUE;
  g_resumed_calls = 0;
#ifdef STILLFAIL_CORE_DUAL
  dual_reset();
#endif
}

static int dir_exists(const char *path) {
  struct stat st;
  return stat(path, &st) == 0 && S_ISDIR(st.st_mode);
}

static void *worker_thread_fn(void *arg) {
  (void)arg;
  g_thread_detached = 1;
  const char *d = stillfail_host_android_data_dir();
  assert(d != NULL && strcmp(d, g_data_dir_val) == 0);
  assert(g_live_locals == 0);
  return NULL;
}

static void *race_entry(void *arg) {
  (void)arg;
  char *argv[] = {"stillfail", NULL};
  assert(invar_main(1, argv) == 42);
  return NULL;
}

static void *race_init(void *arg) {
  (void)arg;
  stillfail_host_android_init();
  return NULL;
}

static void *race_alone(void *arg) {
  (void)arg;
  /* (a Java thread: the fake JNIEnv is shared, its strings made and let go of under one lock) */
  pthread_mutex_lock(&g_race_jni_lock);
  jstring c = fk_string("https://app.still.fail");
  pthread_mutex_unlock(&g_race_jni_lock);
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, c, JNI_FALSE) == JNI_TRUE);
  pthread_mutex_lock(&g_race_jni_lock);
  fk_delete_local_ref(&g_fake_env, c);
  pthread_mutex_unlock(&g_race_jni_lock);
  return NULL;
}

int main(void) {
  g_vm_fns.GetEnv = fk_get_env;
  g_vm_fns.AttachCurrentThread = fk_attach;
  g_vm_fns.DetachCurrentThread = fk_detach;

  g_env_fns.ExceptionCheck = fk_exc_check;
  g_env_fns.ExceptionDescribe = fk_exc_describe;
  g_env_fns.ExceptionClear = fk_exc_clear;
  g_env_fns.FindClass = fk_find_class;
  g_env_fns.GetStaticMethodID = fk_get_static_mid;
  g_env_fns.GetMethodID = fk_get_mid;
  g_env_fns.NewStringUTF = fk_new_string_utf;
  g_env_fns.NewGlobalRef = fk_new_global_ref;
  g_env_fns.DeleteGlobalRef = fk_delete_global_ref;
  g_env_fns.DeleteLocalRef = fk_delete_local_ref;
  g_env_fns.CallStaticObjectMethod = fk_call_static_obj;
  g_env_fns.CallObjectMethod = fk_call_obj;
  g_env_fns.GetArrayLength = fk_get_array_len;
  g_env_fns.GetByteArrayRegion = fk_get_byte_region;
  g_env_fns.GetStaticFieldID = fk_get_static_fid;
  g_env_fns.SetStaticBooleanField = fk_set_static_bool;
  g_env_fns.NewByteArray = fk_new_byte_array;
  g_env_fns.SetByteArrayRegion = fk_set_byte_region;
  g_env_fns.CallStaticVoidMethod = fk_call_static_void;
  g_env_fns.CallStaticBooleanMethod = fk_call_static_bool;
#ifdef STILLFAIL_CORE_DUAL
  core_mode_rt_test_clock(dual_clock);
#endif

  char base_tpl[] = "/tmp/stillfail-host-android-test-XXXXXX";
  char *base = mkdtemp(base_tpl);
  assert(base != NULL);

  /* 1. Happy path: init binds CoreHost + secure + shell DNS once; data_dir returns UTF-8 path and caches it. */
  reset_all();
  char dir1[512];
  snprintf(dir1, sizeof(dir1), "%s/用户数据/core", base);
  g_data_dir_val = dir1;

  stillfail_host_android_init();
  assert(g_secure_use_calls == 1);
  assert(g_secure_use_cls == g_host_core_cls);
  assert(g_shell_init_calls == 1);
  assert(g_shell_init_vm == &g_fake_vm);
  assert(g_shell_init_ctx != NULL);
  assert(g_live_locals == 0);

  /* Idempotent second init does not re-bind secure or re-init shell. */
  stillfail_host_android_init();
  assert(g_secure_use_calls == 1);
  assert(g_shell_init_calls == 1);
  assert(g_context_calls == 1);
  assert(g_live_locals == 0);

  const char *d1 = stillfail_host_android_data_dir();
  assert(d1 != NULL && strcmp(d1, dir1) == 0);
  assert(dir_exists(dir1));
  assert(g_data_dir_calls == 1);
  assert(g_live_locals == 0);

  /* Cached on subsequent call. */
  const char *d1_again = stillfail_host_android_data_dir();
  assert(d1_again == d1);
  assert(g_data_dir_calls == 1);

  /* 2. MBUI_CORE_DATA overrides CoreHost.dataDir() and works even without a JVM. */
  reset_all();
  g_vm_present = 0;
  char dir2[512];
  snprintf(dir2, sizeof(dir2), "%s/env-override/core", base);
  assert(setenv("MBUI_CORE_DATA", dir2, 1) == 0);
  const char *d2 = stillfail_host_android_data_dir();
  assert(d2 != NULL && strcmp(d2, dir2) == 0);
  assert(dir_exists(dir2));
  assert(g_data_dir_calls == 0);

  /* 3. CoreHost.dataDir() throws: exception cleared, returns NULL (fail-closed), retries later. */
  reset_all();
  g_data_dir_throw = 1;
  assert(stillfail_host_android_data_dir() == NULL);
  assert(g_exceptions_cleared == 1);
  assert(g_live_locals == 0);

  char dir3[512];
  snprintf(dir3, sizeof(dir3), "%s/retry/core", base);
  g_data_dir_throw = 0;
  g_data_dir_val = dir3;
  const char *d3 = stillfail_host_android_data_dir();
  assert(d3 != NULL && strcmp(d3, dir3) == 0);
  assert(dir_exists(dir3));
  assert(g_live_locals == 0);

  /* 4. CoreHost.dataDir() returns NULL or empty string: fail-closed. */
  reset_all();
  g_data_dir_val = NULL;
  assert(stillfail_host_android_data_dir() == NULL);
  g_data_dir_val = "";
  assert(stillfail_host_android_data_dir() == NULL);
  assert(g_live_locals == 0);

  /* 5. Missing dev.mbui.CoreHost: clears exception, no crash, fail-closed. */
  reset_all();
  g_core_host_missing = 1;
  stillfail_host_android_init();
  assert(g_exceptions_cleared == 1);
  assert(g_secure_use_calls == 0);
  assert(g_shell_init_calls == 0);
  assert(stillfail_host_android_data_dir() == NULL);
  assert(g_exceptions_cleared == 2);
  assert(g_live_locals == 0);

  /* 6. CoreHost.context() returns NULL or throws: secure + dataDir still succeed. */
  reset_all();
  g_context_throw = 1;
  char dir6[512];
  snprintf(dir6, sizeof(dir6), "%s/ctx-throw/core", base);
  g_data_dir_val = dir6;
  stillfail_host_android_init();
  assert(g_exceptions_cleared == 1);
  assert(g_secure_use_calls == 1);
  assert(g_shell_init_calls == 0);
  assert(strcmp(stillfail_host_android_data_dir(), dir6) == 0);
  assert(g_live_locals == 0);

  reset_all();
  g_context_null = 1;
  stillfail_host_android_init();
  assert(g_secure_use_calls == 1);
  assert(g_shell_init_calls == 0);
  assert(g_live_locals == 0);

  /* 7. Missing sf_shell_init_android symbol (e.g. stub link): local Context deleted cleanly. */
  reset_all();
  g_fake_shell_lookup_fn = NULL;
  stillfail_host_android_init();
  assert(g_secure_use_calls == 1);
  assert(g_context_calls == 1);
  assert(g_shell_init_calls == 0);
  assert(g_live_locals == 0);

  /* 8. No JavaVM: init is a safe no-op, data_dir fails closed. */
  reset_all();
  g_vm_present = 0;
  stillfail_host_android_init();
  assert(stillfail_host_android_data_dir() == NULL);
  assert(g_secure_use_calls == 0);
  assert(g_shell_init_calls == 0);

  /* 9. Detached worker thread attaches via AttachCurrentThread and detaches on exit. */
  reset_all();
  char dir9[512];
  snprintf(dir9, sizeof(dir9), "%s/worker/core", base);
  g_data_dir_val = dir9;
  pthread_t th;
  assert(pthread_create(&th, NULL, worker_thread_fn, NULL) == 0);
  assert(pthread_join(th, NULL) == 0);
  assert(g_attach_calls == 1);
  assert(g_detach_calls == 1);
  assert(dir_exists(dir9));

  /* 10. invar_main sets the core's constants (MT first, then its package, then its driver) once, then Pion's entry;
   *     a later startAlone sets nothing again. */
  reset_all();
  char dir10[512];
  snprintf(dir10, sizeof(dir10), "%s/entry/core", base);
  g_data_dir_val = dir10;
  char *argv10[] = {"stillfail", NULL};
  assert(invar_main(1, argv10) == 42);
  assert(g_entry_calls == 1 && g_enter_mt_calls == 1 && g_init_consts_calls == 1 && g_attach_runtime_calls == 1);
  assert(g_order_bad == 0);
  jstring cloud10 = fk_string("https://app.still.fail");
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud10, JNI_FALSE) == JNI_TRUE);
  assert(g_enter_mt_calls == 1 && g_init_consts_calls == 1 && g_attach_runtime_calls == 1);
  Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
  fk_delete_local_ref(&g_fake_env, cloud10);
  assert(g_live_locals == 0);

  /* 11. A push's core: started alone where the app keeps its files (CoreHost bound first), told to nobody but
   *     AdbCore, bound while it runs, started once, stopped by stopAlone. */
  reset_all();
  char dir11[512];
  snprintf(dir11, sizeof(dir11), "%s/push/core", base);
  g_data_dir_val = dir11;
  jstring cloud11 = fk_string("https://youdid.wtf");
  assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE);
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud11, JNI_TRUE) == JNI_TRUE);
  assert(g_order_bad == 0 && g_init_consts_calls == 1 && g_entry_calls == 0);
  assert(g_secure_use_calls == 1 && g_shell_init_calls == 1);
  assert(g_core_starts == 1 && strcmp(g_core_dir, dir11) == 0 && strcmp(g_core_origin, "https://youdid.wtf") == 0);
  assert(g_core_beta == 1);
  assert(g_adb_bound_val == JNI_TRUE);
  assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_TRUE);
  /* Second concurrent holder (e.g. FCM overlapping AdbShare/Push): core stays up until both release. */
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud11, JNI_TRUE) == JNI_TRUE);
  assert(g_core_starts == 1);
  core_says("{\"id\":3,\"ok\":{}}", NULL, 0);
  assert(g_app_calls == 0 && g_says_calls == 0);
  Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
  assert(g_core_stops == 0 && g_adb_bound_val == JNI_TRUE);
  assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_TRUE);
  Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
  assert(g_core_stops == 1 && g_adb_bound_val == JNI_FALSE);
  assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE);
  Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
  assert(g_core_stops == 1);
  fk_delete_local_ref(&g_fake_env, cloud11);
  assert(g_live_locals == 0);

  /* 12. The app takes the core started ahead (same cloud and channel): not started again, asked for its sign-in
   *     again, told from then on; stopAlone then leaves it; the app's stop stops it. */
  reset_all();
  char dir12[512];
  snprintf(dir12, sizeof(dir12), "%s/ahead/core", base);
  g_data_dir_val = dir12;
  jstring cloud12 = fk_string("https://app.still.fail");
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud12, JNI_FALSE) == JNI_TRUE);
  core_says("{\"id\":0,\"auth\":{}}", NULL, 0);
  assert(g_app_calls == 0);
  stillfail_host_android_core_start(dir12, "https://app.still.fail", 0, app_on_message, &g_app_tag);
  assert(g_core_starts == 1 && g_core_stops == 0);
  assert(g_sent_calls == 1 && strcmp(g_sent, "{\"id\":0,\"call\":\"client.syncAuth\",\"params\":{}}") == 0);
  core_says("{\"id\":0,\"auth\":{\"signedIn\":true}}", NULL, 0);
  assert(g_app_calls == 1 && g_app_ctx_seen == &g_app_tag && strstr(g_app_last, "signedIn") != NULL);
  Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
  assert(g_core_stops == 0 && Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_TRUE);
  /* (the app's second start takes nothing more) */
  stillfail_host_android_core_start(dir12, "https://app.still.fail", 0, app_on_message, &g_app_tag);
  assert(g_core_starts == 1 && g_sent_calls == 1);
  stillfail_host_android_core_stop();
  assert(g_core_stops == 1 && g_adb_bound_val == JNI_FALSE);
  assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE);
  fk_delete_local_ref(&g_fake_env, cloud12);

  /* 13. Started ahead with another cloud, another channel, or dead: stopped, and the app's started. */
  for (int k = 0; k < 3; k++) {
    reset_all();
    g_data_dir_val = dir12;
    jstring c13 = fk_string(k == 0 ? "https://youdid.wtf" : "https://app.still.fail");
    assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, c13, k == 1 ? JNI_TRUE : JNI_FALSE) == JNI_TRUE);
    if (k == 2) core_says("{\"fatal\":\"the engine died\"}", NULL, 0);
    stillfail_host_android_core_start(dir12, "https://app.still.fail", 0, app_on_message, NULL);
    assert(g_core_starts == 2 && g_core_stops == 1 && g_sent_calls == 0);
    assert(strcmp(g_core_origin, "https://app.still.fail") == 0 && g_core_beta == 0);
    assert(g_adb_bound_val == JNI_TRUE);
    core_says("{\"id\":1,\"ok\":1}", NULL, 0);
    assert(g_app_calls == 1);
    /* (the app's core is no push's: stopAlone leaves it) */
    Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
    assert(g_core_stops == 1);
    stillfail_host_android_core_stop();
    fk_delete_local_ref(&g_fake_env, c13);
  }

  /* 14. What the core says: an id from 1e9 on to AdbCore.says (its bytes beside, or none), anything else to the app;
   *     ids short of it, negative, not first, or cut short go to the app. */
  reset_all();
  g_data_dir_val = dir12;
  stillfail_host_android_core_start(dir12, "https://app.still.fail", 0, app_on_message, NULL);
  assert(g_core_starts == 1 && g_entry_calls == 0 && g_init_consts_calls == 1);
  /* (the app's own start found no AdbCore bound yet: bound once the drawing thread bound it) */
  stillfail_host_android_init();
  static const uint8_t part[3] = {1, 0, 2};
  core_says("{\"id\":1000000000,\"value\":{}}", part, sizeof part);
  assert(g_says_calls == 1 && g_says_had_bytes && g_says_bytes_len == 3 && memcmp(g_says_bytes, part, 3) == 0);
  assert(strcmp(g_says_json, "{\"id\":1000000000,\"value\":{}}") == 0 && g_app_calls == 0);
  core_says("{\"id\":1234567890123,\"ok\":{}}", NULL, 0);
  assert(g_says_calls == 2 && !g_says_had_bytes);
  static const uint8_t none = 0;
  core_says("{\"id\":1000000001,\"ok\":{}}", &none, 0);
  assert(g_says_calls == 3 && g_says_had_bytes && g_says_bytes_len == 0);
  const char *to_app[] = {"{\"id\":999999999,\"ok\":{}}", "{\"id\":-1000000000,\"ok\":{}}",
                          "{\"sub\":1,\"id\":1000000000}", "{\"id\":", "{\"id\":x}", "{\"fatal\":\"x\"}"};
  for (size_t i = 0; i < sizeof to_app / sizeof to_app[0]; i++) core_says(to_app[i], NULL, 0);
  assert(g_says_calls == 3 && g_app_calls == 6);
  assert(g_live_locals == 0);
  stillfail_host_android_core_stop();

  /* 15. AdbCore.send: nothing with no core; to the core in UTF-8 while one runs. */
  reset_all();
  g_data_dir_val = dir12;
  jstring ask = fk_string("{\"id\":1000000005,\"call\":\"adb.state\",\"params\":{\"名\":\"调试\"}}");
  Java_dev_mbui_AdbCore_send(&g_fake_env, NULL, ask);
  Java_dev_mbui_AdbCore_send(&g_fake_env, NULL, NULL);
  assert(g_sent_calls == 0 && g_send_tries == 0);
  stillfail_host_android_core_start(dir12, "https://app.still.fail", 0, app_on_message, NULL);
  Java_dev_mbui_AdbCore_send(&g_fake_env, NULL, ask);
  assert(g_sent_calls == 1 && strcmp(g_sent, "{\"id\":1000000005,\"call\":\"adb.state\",\"params\":{\"名\":\"调试\"}}") == 0);
  assert(g_send_unlocked == 0);
  fk_delete_local_ref(&g_fake_env, ask);
  stillfail_host_android_core_stop();
  assert(g_live_locals == 0);

  /* 16. A core that cannot start: startAlone says false, nothing bound; the app is told `fatal` once (core_pion.c's)
   *     and takes nothing; one started after works. */
  reset_all();
  g_data_dir_val = dir12;
  g_core_fail = 1;
  jstring cloud16 = fk_string("https://app.still.fail");
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud16, JNI_FALSE) == JNI_FALSE);
  assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE && g_adb_bound_val == JNI_FALSE);
  stillfail_host_android_core_start(dir12, "https://app.still.fail", 0, app_on_message, NULL);
  assert(g_app_calls == 1 && strstr(g_app_last, "fatal") != NULL);
  assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE && g_adb_bound_val == JNI_FALSE);
  g_core_fail = 0;
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud16, JNI_FALSE) == JNI_TRUE);
  /* (a push's core after it: the app that failed to start takes nothing of it, and stopAlone stops it) */
  core_says("{\"id\":7,\"ok\":{}}", NULL, 0);
  assert(g_app_calls == 1);
  Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
  assert(g_core_stops == 1 && Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE);
  fk_delete_local_ref(&g_fake_env, cloud16);

  /* 17. No place for its files, a null cloud, no AdbCore (or no `bound`): startAlone fails closed or runs unbound. */
  reset_all();
  g_data_dir_val = NULL;
  jstring cloud17 = fk_string("https://app.still.fail");
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud17, JNI_FALSE) == JNI_FALSE);
  assert(g_core_starts == 0);
  g_data_dir_val = dir12;
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, NULL, JNI_FALSE) == JNI_FALSE);
  assert(g_core_starts == 0);
  fk_delete_local_ref(&g_fake_env, cloud17);
  reset_all();
  g_data_dir_val = dir12;
  g_adb_missing = 1;
  cloud17 = fk_string("https://app.still.fail");
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud17, JNI_FALSE) == JNI_TRUE);
  assert(g_adb_bound_sets == 0 && g_exceptions_cleared == 2); /* (looked for by init and by startAlone) */
  core_says("{\"id\":1000000000,\"ok\":{}}", NULL, 0);
  assert(g_says_calls == 0);
  Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
  fk_delete_local_ref(&g_fake_env, cloud17);
  reset_all();
  g_data_dir_val = dir12;
  g_adb_no_bound = 1;
  cloud17 = fk_string("https://app.still.fail");
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud17, JNI_FALSE) == JNI_TRUE);
  assert(g_adb_bound_sets == 0);
  core_says("{\"id\":1000000000,\"ok\":{}}", NULL, 0);
  assert(g_says_calls == 1);
  Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
  fk_delete_local_ref(&g_fake_env, cloud17);
  assert(g_live_locals == 0);

  /* 18. The drawing thread's invar_main, a push's startAlone and the core started ahead at once: the core's constants
   *     set once before either uses them, one core started, the app's entry run once. */
  for (int round = 0; round < 50; round++) {
    reset_all();
    g_data_dir_val = dir12;
    assert(stillfail_host_android_data_dir() != NULL);
    stillfail_host_android_init();
    pthread_t racers[3];
    assert(pthread_create(&racers[0], NULL, race_entry, NULL) == 0);
    assert(pthread_create(&racers[1], NULL, race_alone, NULL) == 0);
    assert(pthread_create(&racers[2], NULL, race_alone, NULL) == 0);
    for (int i = 0; i < 3; i++) assert(pthread_join(racers[i], NULL) == 0);
    assert(g_enter_mt_calls == 1 && g_init_consts_calls == 1 && g_attach_runtime_calls == 1);
    assert(g_entry_calls == 1 && g_order_bad == 0 && g_core_starts == 1);
    Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
    assert(g_core_stops == 0);
    Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
    assert(g_core_stops == 1);
  }

  /* 19. Its thread up, then `fatal` before mb_core_start returned: stopped at once (its thread joined), not running,
   *     nothing bound; one started after is a real start (the stand-in core refuses a start over one still up). */
  reset_all();
  g_data_dir_val = dir12;
  g_core_fatal_inline = 1;
  jstring cloud19 = fk_string("https://app.still.fail");
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud19, JNI_FALSE) == JNI_FALSE);
  assert(g_core_up == 0 && g_core_stops == 1 && Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE);
  assert(g_adb_bound_val == JNI_FALSE);
  stillfail_host_android_core_start(dir12, "https://app.still.fail", 0, app_on_message, NULL);
  assert(g_core_up == 0 && g_core_stops == 2 && g_app_calls == 1 && strstr(g_app_last, "fatal") != NULL);
  g_core_fatal_inline = 0;
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud19, JNI_FALSE) == JNI_TRUE);
  assert(g_core_up == 1 && g_core_starts == 3 && g_adb_bound_val == JNI_TRUE);
  Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
  fk_delete_local_ref(&g_fake_env, cloud19);

  /* 20. `fatal` after it started: not running for anyone, AdbCore unbound and sent nothing; the next startAlone stops
   *     it (its thread joined) and starts another; the app's start the same where it died before the app took it. */
  reset_all();
  g_data_dir_val = dir12;
  jstring cloud20 = fk_string("https://app.still.fail");
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud20, JNI_FALSE) == JNI_TRUE);
  core_says("{\"fatal\":\"the engine died\"}", NULL, 0);
  assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE && g_adb_bound_val == JNI_FALSE);
  jstring ask20 = fk_string("{\"id\":1000000009,\"call\":\"adb.state\"}");
  Java_dev_mbui_AdbCore_send(&g_fake_env, NULL, ask20);
  assert(g_send_tries == 0);
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud20, JNI_FALSE) == JNI_TRUE);
  assert(g_core_stops == 1 && g_core_starts == 2 && g_core_up == 1 && g_adb_bound_val == JNI_TRUE);
  assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_TRUE);
  Java_dev_mbui_AdbCore_send(&g_fake_env, NULL, ask20);
  assert(g_sent_calls == 1 && g_send_unlocked == 0);
  core_says("{\"fatal\":\"the engine died again\"}", NULL, 0);
  stillfail_host_android_core_start(dir12, "https://app.still.fail", 0, app_on_message, NULL);
  assert(g_core_stops == 2 && g_core_starts == 3 && g_core_up == 1);
  assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_TRUE);
  stillfail_host_android_core_stop();
  fk_delete_local_ref(&g_fake_env, ask20);
  fk_delete_local_ref(&g_fake_env, cloud20);
  assert(g_live_locals == 0);

  /* 21. Cold, nothing set up before: two startAlone and the drawing thread's init at once. CoreHost bound, Keystore
   *     handed over and the shell given its Context once, under the init lock and said done only after, and the core
   *     started once, after the shell had it. */
  for (int round = 0; round < 50; round++) {
    reset_all();
    g_data_dir_val = dir12;
    pthread_t racers[3];
    assert(pthread_create(&racers[0], NULL, race_alone, NULL) == 0);
    assert(pthread_create(&racers[1], NULL, race_alone, NULL) == 0);
    assert(pthread_create(&racers[2], NULL, race_init, NULL) == 0);
    for (int i = 0; i < 3; i++) assert(pthread_join(racers[i], NULL) == 0);
    assert(g_shell_init_calls == 1 && g_secure_use_calls == 1 && g_shell_init_bad == 0);
    assert(g_core_starts == 1 && g_shell_at_start == 1);
    Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
  }

  /* 22. `fatal` said on the core's thread between its start's look at it and its writing AdbCore.bound true: left
   *     unbound (never true after the core died), not running, and the next startAlone starts another. */
  reset_all();
  g_data_dir_val = dir12;
  jstring cloud22 = fk_string("https://app.still.fail");
  g_fatal_on_bind = 1;
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud22, JNI_FALSE) == JNI_FALSE ||
         Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE);
  if (g_fatal_thread_up) {
    assert(pthread_join(g_fatal_thread, NULL) == 0);
    g_fatal_thread_up = 0;
  }
  assert(g_adb_bound_val == JNI_FALSE && Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE);
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud22, JNI_FALSE) == JNI_TRUE);
  assert(g_core_stops == 1 && g_core_starts == 2 && g_adb_bound_val == JNI_TRUE);
  Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
  fk_delete_local_ref(&g_fake_env, cloud22);

  /* 23. `fatal` said after its start looked at it, before AdbCore.bound true took its lock: never written true. */
  reset_all();
  g_data_dir_val = dir12;
  jstring cloud23 = fk_string("https://app.still.fail");
  g_fatal_before_bind = 1;
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud23, JNI_FALSE) == JNI_FALSE);
  assert(g_adb_bound_val == JNI_FALSE && g_fatal_before_bind == 0);
  assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud23, JNI_FALSE) == JNI_TRUE);
  assert(g_adb_bound_val == JNI_TRUE);
  Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
  fk_delete_local_ref(&g_fake_env, cloud23);

#ifdef STILLFAIL_CORE_DUAL
  {
    char dd[600];
    /* D1. both stable (no MBUI_BETA) and beta (MBUI_BETA=1) default to Hermes when nothing is kept: every call goes to
     *     Hermes, nothing of the Pion core's touched (no MT, no constants, no Keystore, no shell init), nothing written */
    for (int beta_env = 0; beta_env <= 1; beta_env++) {
      snprintf(dd, sizeof dd, "%s/dual-default-%d", base, beta_env);
      dual_process(dd, beta_env);
      jstring cloud_d1 = fk_string(beta_env ? "https://app.youdid.wtf" : "https://app.still.fail");
      assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud_d1, beta_env ? JNI_TRUE : JNI_FALSE) == JNI_TRUE);
      assert(g_h_start_alone == 1 && g_core_starts == 0 && g_build_calls == 1);
      assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_TRUE && g_h_running_calls == 1);
      jstring adb_d1 = fk_string("{\"id\":1000000001,\"call\":\"adb.list\"}");
      Java_dev_mbui_AdbCore_send(&g_fake_env, NULL, adb_d1);
      assert(g_h_adb_sends == 1 && g_send_tries == 0);
      fk_delete_local_ref(&g_fake_env, adb_d1);
      char *argv_d1[] = {"stillfail", NULL};
      assert(invar_main(1, argv_d1) == 42);
      assert(g_enter_mt_calls == 0 && g_init_consts_calls == 0 && g_attach_runtime_calls == 0 && g_entry_calls == 1);
      stillfail_host_android_init();
      assert(g_secure_use_calls == 0 && g_shell_init_calls == 0);
      assert(stillfail_host_android_runs_pion() == 0);
      assert(strcmp(stillfail_host_android_core_data_dir(), "/hermes/core") == 0 && g_h_dirs == 1);
      stillfail_host_android_core_start("/hermes/core", beta_env ? "https://app.youdid.wtf" : "https://app.still.fail",
                                        beta_env, app_on_message, &g_app_tag);
      assert(g_h_starts == 1 && g_h_fn == app_on_message && g_core_starts == 0);
      stillfail_host_android_core_send("{}", 2, NULL, 0);
      assert(g_h_sends == 1 && g_send_tries == 0);
      assert(stillfail_host_android_screen_ack(1, 2) == 1 && g_h_acks == 1 && g_p_acks == 0);
      assert(stillfail_host_android_screen_ack_wait(1, 2, 3) == 1 && g_p_ack_waits == 0);
      assert(stillfail_host_android_screen_input(1, (const uint8_t *)"{}", 2) == 1 && g_p_inputs == 0);
      stillfail_host_android_route_media(stand_in_media);
      assert(g_h_routes == 1 && g_p_routes == 0);
      Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
      assert(g_h_stop_alone == 1);
      stillfail_host_android_core_stop();
      assert(g_h_stops == 1 && g_core_stops == 0);
      /* the settings: one row, off, Hermes running; boot_ready and the rest to Reports as before */
      assert(dual_tell("core_mode_supported", 0) == 1);
      assert(dual_tell("core_mode_status", 0) == CORE_MODE_SUPPORTED);
      assert(dual_tell("boot_ready", 1) == 7 && g_tells == 1 && strcmp(g_tell_last, "boot_ready") == 0);
      assert(dual_tell("hang_summary", 0) == 7 && g_tells == 2);
      char *none = stillfail_host_android_dual_detail("core_mode_fallback", 18);
      assert(none == NULL);
      assert(stillfail_host_android_dual_detail("other", 5) == NULL);
      {
        struct stat st;
        char f[700];
        snprintf(f, sizeof f, "%s/core_mode", dd);
        assert(stat(f, &st) != 0);
      }
      /* turned on: kept for the next start (this process stays Hermes's) */
      assert(dual_tell("core_mode_set", 1) == 1);
      assert(dual_tell("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_ON));
      assert(dual_kept(dd).want == CORE_WANT_PION);
      assert(g_h_starts == 1 && g_core_starts == 0);
      fk_delete_local_ref(&g_fake_env, cloud_d1);
    }

    /* D2. opted in (`want=pion`): the Pion core chosen as the app starts (invar_main: MT and its constants first),
     *     `pending` kept; the core started ahead taken by the app, its 8 s armed; boot_ready, then 10 s: healthy */
    snprintf(dd, sizeof dd, "%s/dual-beta", base);
    dual_process(dd, 1);
    dual_opt_in_pion(dd, 0);
    g_data_dir_val = dd;
    char *argv_d2[] = {"stillfail", NULL};
    assert(invar_main(1, argv_d2) == 42);
    assert(g_enter_mt_calls == 1 && g_init_consts_calls == 1 && g_attach_runtime_calls == 1 && g_order_bad == 0);
    assert(dual_kept(dd).pending == 1);
    stillfail_host_android_init();
    assert(g_secure_use_calls == 1 && g_shell_init_calls == 1);
    assert(stillfail_host_android_runs_pion() == 1);
    jstring cloud_d2 = fk_string("https://app.youdid.wtf");
    assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud_d2, JNI_TRUE) == JNI_TRUE);
    assert(g_core_starts == 1 && g_h_start_alone == 0);
    assert(strcmp(stillfail_host_android_core_data_dir(), dd) == 0 && g_h_dirs == 0);
    stillfail_host_android_core_start(dd, "https://app.youdid.wtf", 1, app_on_message, &g_app_tag);
    assert(g_core_starts == 1 && g_h_starts == 0 && g_sent_calls == 1); /* (adopted: client.syncAuth) */
    stillfail_host_android_core_send("{}", 2, NULL, 0);
    assert(g_sent_calls == 2 && g_h_sends == 0);
    assert(stillfail_host_android_screen_ack(1, 2) == 1 && g_p_acks == 1 && g_h_acks == 0);
    stillfail_host_android_route_media(stand_in_media);
    assert(g_p_routes == 1 && g_h_routes == 0);
    jstring adb_d2 = fk_string("{\"id\":1000000002}");
    Java_dev_mbui_AdbCore_send(&g_fake_env, NULL, adb_d2);
    assert(g_h_adb_sends == 0 && g_sent_calls == 3);
    fk_delete_local_ref(&g_fake_env, adb_d2);
    assert(dual_tell("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_ACTIVE_PION | CORE_MODE_ON));
    g_dual_now = 2000;
    assert(dual_tell("boot_ready", 1) == 7 && strcmp(g_tell_last, "boot_ready") == 0);
    assert(core_mode_rt_tick(11999) == 12000 && dual_kept(dd).pending == 1);
    assert(core_mode_rt_tick(12000) == -1);
    assert(dual_kept(dd).pending == 0 && dual_kept(dd).fallback_ver[0] == '\0');
    /* (healthy: a later fatal falls back no more) */
    core_says("{\"fatal\":\"late\"}", NULL, 0);
    assert(dual_kept(dd).fallback_ver[0] == '\0');
    stillfail_host_android_core_stop();
    assert(g_core_stops == 1 && g_h_stops == 0);
    fk_delete_local_ref(&g_fake_env, cloud_d2);

    /* D3. the last process's Pion core died before healthy (`pending` left): this one falls back to Hermes at once,
     *     whichever asks first (a push's startAlone here), the person told once, then switched on again by hand */
    snprintf(dd, sizeof dd, "%s/dual-crash", base);
    dual_process(dd, 1);
    dual_opt_in_pion(dd, 1);
    jstring cloud_d3 = fk_string("https://app.youdid.wtf");
    assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud_d3, JNI_TRUE) == JNI_TRUE);
    assert(g_h_start_alone == 1 && g_core_starts == 0);
    core_mode_state st3 = dual_kept(dd);
    assert(st3.pending == 0 && st3.fallback_reason == CORE_REASON_CRASH && strcmp(st3.fallback_ver, "8123") == 0);
    char *argv_d3[] = {"stillfail", NULL};
    assert(invar_main(1, argv_d3) == 42 && g_enter_mt_calls == 0);
    stillfail_host_android_core_start("/hermes/core", "https://app.youdid.wtf", 1, app_on_message, &g_app_tag);
    assert(g_h_starts == 1 && g_core_starts == 0);
    assert(dual_tell("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_FELL_BACK | CORE_MODE_NOTICE));
    char *why = stillfail_host_android_dual_detail("core_mode_fallback", 18);
    assert(why && strcmp(why, "{\"reason\":\"crash\",\"build\":\"8123\"}") == 0);
    free(why);
    assert(dual_tell("core_mode_notice_seen", 0) == 1);
    assert(dual_tell("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_FELL_BACK));
    assert(dual_tell("core_mode_set", 1) == 1);
    assert(dual_tell("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_ON));
    assert(dual_kept(dd).fallback_ver[0] == '\0');
    fk_delete_local_ref(&g_fake_env, cloud_d3);

    /* D4. the Pion core says `fatal` before healthy: this build falls back (fatal) for the next start */
    snprintf(dd, sizeof dd, "%s/dual-fatal", base);
    dual_process(dd, 1);
    dual_opt_in_pion(dd, 0);
    g_data_dir_val = dd;
    jstring cloud_d4 = fk_string("https://app.youdid.wtf");
    assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud_d4, JNI_TRUE) == JNI_TRUE);
    assert(g_core_starts == 1);
    core_says("{\"fatal\":\"the engine died\"}", NULL, 0);
    core_mode_state st4 = dual_kept(dd);
    assert(st4.fallback_reason == CORE_REASON_FATAL && st4.pending == 0 && strcmp(st4.fallback_ver, "8123") == 0);
    assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE && g_h_running_calls == 0);
    Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
    assert(dual_kept(dd).fallback_reason == CORE_REASON_FATAL);
    fk_delete_local_ref(&g_fake_env, cloud_d4);
    dual_process(dd, 1);
    jstring cloud_d4b = fk_string("https://app.youdid.wtf");
    assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud_d4b, JNI_TRUE) == JNI_TRUE);
    assert(g_h_start_alone == 1 && g_core_starts == 0);
    fk_delete_local_ref(&g_fake_env, cloud_d4b);

    /* D5. the app's own start and no boot_ready: behind at 8 s (invar's Host.isResumed false), none of that time
     *     counted; a hang only once 8 s in front all told */
    snprintf(dd, sizeof dd, "%s/dual-hang", base);
    dual_process(dd, 1);
    dual_opt_in_pion(dd, 0);
    g_data_dir_val = dd;
    stillfail_host_android_init();
    stillfail_host_android_core_start(dd, "https://app.youdid.wtf", 1, app_on_message, &g_app_tag);
    assert(g_core_starts == 1 && dual_kept(dd).pending == 1);
    g_resumed_val = JNI_FALSE;
    assert(core_mode_rt_tick(8000) == 8000 + CORE_MODE_BEHIND_LOOK_MS && g_resumed_calls == 1);
    g_resumed_val = JNI_TRUE;
    assert(core_mode_rt_tick(12000) == 12000 + CORE_MODE_FRONT_LOOK_MS && g_resumed_calls == 2);
    for (int64_t at = 13000; at < 20000; at += CORE_MODE_FRONT_LOOK_MS) assert(core_mode_rt_tick(at) == at + CORE_MODE_FRONT_LOOK_MS);
    assert(dual_kept(dd).pending == 1 && dual_kept(dd).fallback_reason == CORE_REASON_NONE);
    assert(core_mode_rt_tick(20000) == -1);
    assert(dual_kept(dd).fallback_reason == CORE_REASON_HANG);
    stillfail_host_android_core_stop();
    assert(dual_kept(dd).fallback_reason == CORE_REASON_HANG);

    /* D6. a push's Pion core stopped cleanly (no boot_ready, no hang armed): nothing falls back */
    snprintf(dd, sizeof dd, "%s/dual-push", base);
    dual_process(dd, 1);
    dual_opt_in_pion(dd, 0);
    g_data_dir_val = dd;
    jstring cloud_d6 = fk_string("https://app.youdid.wtf");
    assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud_d6, JNI_TRUE) == JNI_TRUE);
    assert(core_mode_rt_tick(60000) == -1);
    Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
    assert(g_core_stops == 1);
    core_mode_state st6 = dual_kept(dd);
    assert(st6.pending == 0 && st6.fallback_ver[0] == '\0');
    fk_delete_local_ref(&g_fake_env, cloud_d6);

    /* D7. no build to keep a fallback by (CoreHost.build() null): Hermes even when opted in, never untracked Pion */
    snprintf(dd, sizeof dd, "%s/dual-nobuild", base);
    dual_process(dd, 1);
    dual_opt_in_pion(dd, 0);
    g_build_val = NULL;
    jstring cloud_d7 = fk_string("https://app.youdid.wtf");
    assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud_d7, JNI_TRUE) == JNI_TRUE);
    assert(g_h_start_alone == 1 && g_core_starts == 0);
    fk_delete_local_ref(&g_fake_env, cloud_d7);

    /* D8. STILLFAIL_CORE_RUNTIME=ts: Hermes even over `want=pion`, nothing read or written as it is chosen; the
     *     settings' switch still kept (its place found as the settings first ask) */
    snprintf(dd, sizeof dd, "%s/dual-env", base);
    dual_process(dd, 1);
    dual_opt_in_pion(dd, 0);
    assert(setenv("STILLFAIL_CORE_RUNTIME", "ts", 1) == 0);
    jstring cloud_d8 = fk_string("https://app.youdid.wtf");
    assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud_d8, JNI_TRUE) == JNI_TRUE);
    assert(g_h_start_alone == 1 && g_build_calls == 0);
    assert(dual_kept(dd).pending == 0);
    assert(dual_tell("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_FORCED | CORE_MODE_ON));
    assert(g_build_calls == 1);
    assert(dual_tell("core_mode_set", 0) == 1);
    assert(dual_kept(dd).want == CORE_WANT_TS && g_build_calls == 1);
    assert(dual_tell("core_mode_status", 0) == (CORE_MODE_SUPPORTED | CORE_MODE_FORCED));
    fk_delete_local_ref(&g_fake_env, cloud_d8);

    /* D9. Background-only startAlone (AdbShare/LiveWatch, no invar_main): answering a live AdbCore message clears
     *     disk `pending` so OS background kill never misclassifies Pion as crashed, while later `fatal` still falls
     *     back and later foreground adoption still re-arms `pending` + 8 s hang watchdog. */
    snprintf(dd, sizeof dd, "%s/dual-bg-ready", base);
    dual_process(dd, 1);
    dual_opt_in_pion(dd, 0);
    g_data_dir_val = dd;
    jstring cloud_d9 = fk_string("https://app.youdid.wtf");
    assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud_d9, JNI_TRUE) == JNI_TRUE);
    assert(dual_kept(dd).pending == 1);
    core_says("{\"id\":1000000001,\"value\":{\"on\":true,\"known\":true}}", NULL, 0);
    assert(dual_kept(dd).pending == 0 && dual_kept(dd).fallback_ver[0] == '\0');
    fk_delete_local_ref(&g_fake_env, cloud_d9);
    /* Simulate OS background kill without stopAlone: next process still chooses Pion. */
    dual_process(dd, 1);
    g_data_dir_val = dd;
    jstring cloud_d9b = fk_string("https://app.youdid.wtf");
    jlong tok_d9 = Java_dev_mbui_CoreHost_acquireAlone(&g_fake_env, NULL, cloud_d9b, JNI_TRUE);
    assert(tok_d9 > 0 && g_core_starts == 1 && g_h_start_alone == 0);
    core_says("{\"id\":1000000002,\"value\":{\"on\":true,\"known\":true}}", NULL, 0);
    assert(dual_kept(dd).pending == 0);
    /* Entering foreground `invar_main` re-records `pending=1` on disk before core adoption so a crash before
     * `stillfail_host_android_core_start` still falls back to Hermes on the next launch. */
    char *d9_argv[] = {"stillfail", NULL};
    assert(invar_main(1, d9_argv) == 42);
    assert(dual_kept(dd).pending == 1);
    /* Late background AdbCore reply AND final background lease release after invar_main must NOT clear foreground
     * pending before the foreground actually adopts the core. */
    core_says("{\"id\":1000000003,\"value\":{\"on\":true}}", NULL, 0);
    assert(dual_kept(dd).pending == 1);
    Java_dev_mbui_CoreHost_releaseAlone(&g_fake_env, NULL, tok_d9);
    assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE);
    assert(dual_kept(dd).pending == 1);
    fk_delete_local_ref(&g_fake_env, cloud_d9b);
    /* Simulate process death before foreground core adoption: next process falls back to Hermes. */
    dual_process(dd, 1);
    g_data_dir_val = dd;
    jstring cloud_d9c = fk_string("https://app.youdid.wtf");
    assert(Java_dev_mbui_CoreHost_startAlone(&g_fake_env, NULL, cloud_d9c, JNI_TRUE) == JNI_TRUE);
    assert(g_core_starts == 0 && g_h_start_alone == 1);
    Java_dev_mbui_CoreHost_stopAlone(&g_fake_env, NULL);
    fk_delete_local_ref(&g_fake_env, cloud_d9c);

    /* D10. Generation-bound `acquireAlone`/`releaseAlone`: FCM borrowing a foreground engine (token=-1) or an old
     *      background engine (token=gen1) never kills a later replacement background engine (gen2) after `fatal`. */
    snprintf(dd, sizeof dd, "%s/dual-lease-gen", base);
    dual_process(dd, 1);
    dual_opt_in_pion(dd, 0);
    g_data_dir_val = dd;
    jstring cloud_d10 = fk_string("https://app.youdid.wtf");
    /* Case A: FCM borrows foreground engine (-1), foreground dies (fatal), ADB starts replacement, FCM releases -1. */
    stillfail_host_android_core_start(dd, "https://app.youdid.wtf", 1, app_on_message, &g_app_tag);
    jlong fg_lease = Java_dev_mbui_CoreHost_acquireAlone(&g_fake_env, NULL, cloud_d10, JNI_TRUE);
    assert(fg_lease == -1);
    core_says("{\"fatal\":\"core stopped\"}", NULL, 0);
    jlong adb_lease = Java_dev_mbui_CoreHost_acquireAlone(&g_fake_env, NULL, cloud_d10, JNI_TRUE);
    assert(adb_lease > 0 && g_host_core_alone == 1);
    Java_dev_mbui_CoreHost_releaseAlone(&g_fake_env, NULL, fg_lease);
    assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_TRUE && g_host_core_alone == 1);
    /* Case B: replacement dies (fatal), new engine starts with newer gen, old adb_lease release is a no-op. */
    core_says("{\"fatal\":\"core stopped\"}", NULL, 0);
    jlong adb_lease2 = Java_dev_mbui_CoreHost_acquireAlone(&g_fake_env, NULL, cloud_d10, JNI_TRUE);
    assert(adb_lease2 > adb_lease && g_host_core_alone == 1);
    Java_dev_mbui_CoreHost_releaseAlone(&g_fake_env, NULL, adb_lease);
    assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_TRUE && g_host_core_alone == 1);
    Java_dev_mbui_CoreHost_releaseAlone(&g_fake_env, NULL, adb_lease2);
    assert(Java_dev_mbui_CoreHost_running(&g_fake_env, NULL) == JNI_FALSE && g_host_core_alone == 0);
    fk_delete_local_ref(&g_fake_env, cloud_d10);
  }
#endif

  reset_all();
  /* Clean up temporary directories. */
  char rm_cmd[600];
  snprintf(rm_cmd, sizeof(rm_cmd), "rm -rf '%s'", base);
  (void)system(rm_cmd);

#ifdef STILLFAIL_CORE_DUAL
  unsetenv("STILLFAIL_CORE_RUNTIME");
  printf("stillfail_host_android_test (STILLFAIL_CORE_DUAL): all 23 cases and 8 dual-core cases passed\n");
#else
  printf("stillfail_host_android_test: all 23 cases passed\n");
#endif
  return 0;
}
