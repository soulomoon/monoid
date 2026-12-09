// still.fail's `secure.*` for the Pion core on Android (core_secure.h): the Android Keystore, through the app's own
// dev.mbui.CoreHost (apps/mbui/android/app/src/main/java/dev/mbui/CoreHost.java), the very code that answers the
// Hermes core's calls there (apps/mbui/src/host/android_core.c `engine_app_call`), unchanged:
//   `user: false`: each value a file of <data>/secure (the key's UTF-8 in hex) sealed with AES-GCM under one Keystore
//     key (StrongBox where the phone has one), its name the cipher's associated data; still.fail's former Android
//     app's key of the workspace's lock taken over on first read;
//   `user: true`: wrapped to a master pair whose private half a Keystore key `PERSON` opens only with the person
//     (BiometricPrompt over the activity, `timeout = 0`, the core's `reason` in it): user_cancelled when they say no,
//     no_device_lock without a screen lock, key_invalidated once it was taken off.
// One CoreHost a data directory (`new CoreHost(<dir>)`, `started(handle)`), made on the first call after an open and
// told `closing()` at close or the next open: its answers come back on its own thread (one, its calls in turn: the
// Keystore takes its time) to the native `CoreHost.complete`, which this file registers, and are queued for the
// core's thread (core_secure.h). Each call's JSON is what android_core.c hands `onApp`: secure.get {key, user,
// reason}, secure.getMany {keys, user, reason}, secure.set {key, user} + the bytes, secure.delete {key},
// secure.ask {reason}. secure.past answers no values (nothing was kept before here), as core_secure_posix.c does.
//
// CoreHost is looked for with the calling thread's class loader (FindClass), which on a thread the VM did not start
// finds only the system's classes: an app whose core starts on such a thread hands the class over first, from one
// whose loader finds it (`pion_core_secure_android_use`, its UI thread). Where there is none, every call fails
// closed (`secure: no dev.mbui.CoreHost`), never keeping a value anywhere else. The JNI rules kept: every call's
// exception described and cleared, every local reference deleted, a global reference never cached when NewGlobalRef
// failed, text passed as UTF-8 through `String(byte[], "UTF-8")` / `getBytes("UTF-8")` (JNI's modified UTF-8 is not
// UTF-8), lengths checked against jsize, and the value bytes this file copies wiped once answered.
// `CoreHost.complete` is bound here alone: the Pion core and the Hermes core's android_core.c (which binds it too) both
// define `mb_core_start` and the rest of core_api.h, so no program links both, and an app has one or the other.
// core_secure_android_test.c runs it over a made-up JavaVM on any OS.
#define CORE_SECURE_OWN_CLOSE
#include "core_secure.h"

#include <jni.h>

/* `invar/packages/host` (`native/android_host.c`): the process's VM. */
JavaVM *mb_android_vm(void);

int32_t pion_core_secure_open(const char *dir, int64_t dir_len) { return cs_open(dir, dir_len); }

// ── the VM ──

static pthread_key_t sa_attached;
static pthread_once_t sa_attached_once = PTHREAD_ONCE_INIT;

static void sa_detach(void *unused) {
  (void)unused;
  JavaVM *vm = mb_android_vm();
  if (vm) (*vm)->DetachCurrentThread(vm);
}

static void sa_attached_key(void) { (void)pthread_key_create(&sa_attached, sa_detach); }

// This thread's JNIEnv (attached for the rest of its life when it was not: android_core.c's `core_env`); NULL with
// no VM.
static JNIEnv *sa_env(void) {
  JavaVM *vm = mb_android_vm();
  if (!vm) return NULL;
  JNIEnv *env = NULL;
  if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) != JNI_OK) {
    // (`(void *)`: the NDK's jni.h takes `JNIEnv **` here, a JDK's `void **`)
    if ((*vm)->AttachCurrentThread(vm, (void *)&env, NULL) != JNI_OK) return NULL;
    pthread_once(&sa_attached_once, sa_attached_key);
    pthread_setspecific(sa_attached, (void *)1);
  }
  return env;
}

// Whether a Java exception was pending (described, then cleared): android_core.c's `cleared`.
static int sa_cleared(JNIEnv *env) {
  if (!(*env)->ExceptionCheck(env)) return 0;
  (*env)->ExceptionDescribe(env);
  (*env)->ExceptionClear(env);
  return 1;
}

// ── what is found once, under sa_lock ──

static pthread_mutex_t sa_lock = PTHREAD_MUTEX_INITIALIZER;
static jclass sa_class;       // dev.mbui.CoreHost (global)
static jclass sa_string;      // java.lang.String (global)
static jstring sa_utf8_name;  // "UTF-8" (global)
static jmethodID sa_init, sa_started, sa_closing, sa_close_listens, sa_on_app, sa_string_init, sa_get_bytes;
static jobject sa_host;     // the CoreHost of `sa_host_gen` (global), or NULL
static uint64_t sa_host_gen;
static jlong sa_handle;     // the handle it was started with: an answer with another is an earlier one's
static jlong sa_handles;    // handles given so far

// A global reference to `local` (the local deleted), or NULL when the VM could not make one (its OutOfMemoryError
// cleared; nothing cached then).
static jobject sa_global(JNIEnv *env, jobject local) {
  if (!local) return NULL;
  jobject g = (*env)->NewGlobalRef(env, local);
  if (!g) sa_cleared(env);
  (*env)->DeleteLocalRef(env, local);
  return g;
}

static void JNICALL sa_complete(JNIEnv *env, jclass cls, jlong handle, jlong id, jstring json, jstring error, jbyteArray bytes);

// String's `(byte[], String)` and `getBytes(String)`, and "UTF-8": 1 once found, else 0 (looked for again next time).
static int sa_strings(JNIEnv *env) {
  if (sa_get_bytes) return 1;
  jclass sc = (*env)->FindClass(env, "java/lang/String");
  if (sa_cleared(env) || !sc) return 0;
  jmethodID init = (*env)->GetMethodID(env, sc, "<init>", "([BLjava/lang/String;)V");
  if (sa_cleared(env)) init = NULL;
  jmethodID get = init ? (*env)->GetMethodID(env, sc, "getBytes", "(Ljava/lang/String;)[B") : NULL;
  if (sa_cleared(env)) get = NULL;
  jstring name = get ? (*env)->NewStringUTF(env, "UTF-8") : NULL;
  if (sa_cleared(env)) name = NULL;
  if (!name) {
    (*env)->DeleteLocalRef(env, sc);
    return 0;
  }
  jclass gsc = (jclass)sa_global(env, sc);
  if (!gsc) {
    (*env)->DeleteLocalRef(env, name);
    return 0;
  }
  jstring gname = (jstring)sa_global(env, name);
  if (!gname) {
    (*env)->DeleteGlobalRef(env, gsc);
    return 0;
  }
  sa_string = gsc;
  sa_utf8_name = gname;
  sa_string_init = init;
  sa_get_bytes = get;
  return 1;
}

// CoreHost's methods, and its `complete` bound here, for `cls` (a local or global reference the caller keeps):
// 1 once bound, else 0 (nothing kept).
static int sa_bind(JNIEnv *env, jclass cls) {
  jmethodID init = (*env)->GetMethodID(env, cls, "<init>", "(Ljava/lang/String;)V");
  if (sa_cleared(env)) return 0;
  jmethodID started = (*env)->GetMethodID(env, cls, "started", "(J)V");
  if (sa_cleared(env)) return 0;
  jmethodID closing = (*env)->GetMethodID(env, cls, "closing", "()V");
  if (sa_cleared(env)) return 0;
  jmethodID on_app = (*env)->GetMethodID(env, cls, "onApp", "(JLjava/lang/String;[B[B)V");
  if (sa_cleared(env)) return 0;
  jmethodID close_listens = (*env)->GetMethodID(env, cls, "closeListens", "()V");
  if (sa_cleared(env)) return 0;
  jclass g = (jclass)(*env)->NewGlobalRef(env, cls);
  if (!g) {
    sa_cleared(env);
    return 0;
  }
  JNINativeMethod natives[] = {
      {"complete", "(JJLjava/lang/String;Ljava/lang/String;[B)V", (void *)sa_complete},
  };
  int refused = (*env)->RegisterNatives(env, g, natives, 1) != JNI_OK;
  // (cleared whatever RegisterNatives answered: an exception it left pending is never carried into the next call)
  if (sa_cleared(env)) refused = 1;
  if (refused) {
    (*env)->DeleteGlobalRef(env, g);
    return 0;
  }
  sa_class = g;
  sa_init = init;
  sa_started = started;
  sa_closing = closing;
  sa_on_app = on_app;
  sa_close_listens = close_listens;
  return 1;
}

// dev.mbui.CoreHost found and bound (under sa_lock): 1, else 0.
static int sa_ready(JNIEnv *env) {
  if (!sa_strings(env)) return 0;
  if (sa_class) return 1;
  jclass cls = (*env)->FindClass(env, "dev/mbui/CoreHost");
  if (sa_cleared(env) || !cls) return 0;
  int ok = sa_bind(env, cls);
  (*env)->DeleteLocalRef(env, cls);
  return ok;
}

// The class handed over by a thread whose class loader finds the app's (its UI thread), before the core's thread
// looks for it: 1 once bound (or bound already), else 0.
int32_t pion_core_secure_android_use(JNIEnv *env, jclass core_host) {
  if (!env || !core_host) return 0;
  pthread_mutex_lock(&sa_lock);
  int ok = sa_strings(env) && (sa_class || sa_bind(env, core_host));
  pthread_mutex_unlock(&sa_lock);
  return ok;
}

// The CoreHost there is let go (under sa_lock): its answers from now on dropped (another handle), and it returned
// (a global reference) to be told `closing()` once sa_lock is let go. CoreHost.closing and its answer both hold its
// monitor, and its answer waits for sa_lock in `complete`: told under sa_lock, the two would wait for each other.
static jobject sa_detach_host(void) {
  jobject h = sa_host;
  sa_host = NULL;
  sa_handle = 0;
  return h;
}

// `closing()` told to a CoreHost let go, and its reference deleted (never under sa_lock).
static void sa_close_host(JNIEnv *env, jobject h) {
  if (!h) return;
  (*env)->CallVoidMethod(env, h, sa_closing);
  sa_cleared(env);
  (*env)->DeleteGlobalRef(env, h);
}

// ── calls on their way: an answer finds its call (and the generation it was made under) by the id given Java ──

typedef struct sa_call {
  struct sa_call *next;
  jlong seq;
  int64_t id;
  uint64_t gen;
  int with_bytes;  // getMany: answered with its bytes however many
} sa_call;

static sa_call *sa_calls;
static jlong sa_seqs;

// The call answered as `seq`, taken off (under sa_lock), or NULL.
static sa_call *sa_take_call(jlong seq) {
  for (sa_call **at = &sa_calls; *at; at = &(*at)->next) {
    if ((*at)->seq != seq) continue;
    sa_call *c = *at;
    *at = c->next;
    return c;
  }
  return NULL;
}

// A Java String of the `n` UTF-8 bytes at `p`, or NULL (its exception cleared).
static jstring sa_jstring(JNIEnv *env, const char *p, size_t n) {
  if (n > INT32_MAX) return NULL;
  jbyteArray b = (*env)->NewByteArray(env, (jsize)n);
  if (sa_cleared(env) || !b) return NULL;
  if (n) (*env)->SetByteArrayRegion(env, b, 0, (jsize)n, (const jbyte *)p);
  jstring s = sa_cleared(env) ? NULL : (jstring)(*env)->NewObject(env, sa_string, sa_string_init, b, sa_utf8_name);
  if (sa_cleared(env)) s = NULL;
  (*env)->DeleteLocalRef(env, b);
  return s;
}

// The CoreHost of the call's generation and directory (made now when it is not, the one before told it closes):
// a local reference, else NULL with `why` (under sa_lock). One of an earlier generation is put in `*old`, to be
// closed once sa_lock is let go. A call made under a generation no longer current (a close or open came after its
// snapshot) gets none: it must never take down the CoreHost of the generation now, nor its calls on their way.
// (sa_lock, then cs_lock inside cs_now_gen: cs_lock is never held while sa_lock is taken)
static jobject sa_host_for(JNIEnv *env, uint64_t gen, const char *dir, const char **why, jobject *old) {
  if (cs_now_gen() != gen) {
    *why = "secure: closed";
    return NULL;
  }
  if (!sa_ready(env)) {
    *why = "secure: no dev.mbui.CoreHost";
    return NULL;
  }
  if (sa_host && sa_host_gen != gen) {
    *old = sa_detach_host();
    // its calls are not answered now (another handle), nor would their answers be taken (another generation)
    for (sa_call **at = &sa_calls; *at;) {
      sa_call *c = *at;
      if (c->gen == gen) {
        at = &c->next;
        continue;
      }
      *at = c->next;
      free(c);
    }
  }
  if (!sa_host) {
    jstring d = sa_jstring(env, dir, strlen(dir));
    jobject h = d ? (*env)->NewObject(env, sa_class, sa_init, d) : NULL;
    if (sa_cleared(env)) h = NULL;
    if (d) (*env)->DeleteLocalRef(env, d);
    jobject g = sa_global(env, h);
    if (!g) {
      sa_cleared(env);
      *why = "secure: the app's CoreHost not made";
      return NULL;
    }
    jlong token = ++sa_handles;
    // (under sa_lock: started() holds the monitor of a CoreHost no other thread has seen yet, so nothing waits on it)
    (*env)->CallVoidMethod(env, g, sa_started, token);
    if (sa_cleared(env)) {
      (*env)->DeleteGlobalRef(env, g);
      *why = "secure: the app's CoreHost not started";
      return NULL;
    }
    sa_host = g;
    sa_host_gen = gen;
    sa_handle = token;
  }
  jobject local = (*env)->NewLocalRef(env, sa_host);
  if (!local) {
    sa_cleared(env);
    *why = "secure: the app's CoreHost not reached";
    return NULL;
  }
  return local;
}

// A Java String's UTF-8 (`getBytes("UTF-8")`), malloc'd and NUL-ended, or NULL (its exception cleared).
static char *sa_utf8(JNIEnv *env, jstring s, size_t *len) {
  *len = 0;
  jbyteArray b = (jbyteArray)(*env)->CallObjectMethod(env, s, sa_get_bytes, sa_utf8_name);
  if (sa_cleared(env) || !b) return NULL;
  jsize n = (*env)->GetArrayLength(env, b);
  char *out = n >= 0 ? (char *)malloc((size_t)n + 1) : NULL;
  if (out) {
    (*env)->GetByteArrayRegion(env, b, 0, n, (jbyte *)out);
    if (sa_cleared(env)) {
      free(out);
      out = NULL;
    } else {
      out[n] = 0;
      *len = (size_t)n;
    }
  }
  (*env)->DeleteLocalRef(env, b);
  return out;
}

// CoreHost's answer (`complete`, on its thread): to the call it answers, under the generation that call was made in.
// One from a CoreHost told it closes, or of a call no longer waited for, is dropped.
static void JNICALL sa_complete(JNIEnv *env, jclass cls, jlong handle, jlong seq, jstring json, jstring error, jbyteArray bytes) {
  (void)cls;
  pthread_mutex_lock(&sa_lock);
  sa_call *c = handle == sa_handle && handle != 0 ? sa_take_call(seq) : NULL;
  pthread_mutex_unlock(&sa_lock);
  if (!c) return;
  size_t jn = 0, en = 0;
  char *j = json ? sa_utf8(env, json, &jn) : NULL;
  char *er = error ? sa_utf8(env, error, &en) : NULL;
  uint8_t *b = NULL;
  size_t bn = 0, held = 0;
  int read = 1;
  if (bytes) {
    jsize n = (*env)->GetArrayLength(env, bytes);
    held = n > 0 ? (size_t)n : 0;
    b = (uint8_t *)malloc(held ? held : 1);
    if (!b) abort();
    if (n > 0) (*env)->GetByteArrayRegion(env, bytes, 0, n, (jbyte *)b);
    if (sa_cleared(env)) read = 0;
    else bn = n > 0 ? (size_t)n : 0;
  }
  if (error && !er) {
    cs_answer(c->gen, c->id, NULL, "secure: the app's error not read", NULL, 0, 0);
  } else if (er) {
    cs_answer(c->gen, c->id, NULL, *er ? er : "secure: failed", NULL, 0, 0);
  } else if ((json && !j) || !read) {
    cs_answer(c->gen, c->id, NULL, "secure: the app's answer not read", NULL, 0, 0);
  } else {
    cs_answer(c->gen, c->id, j && *j ? j : "{}", NULL, b, bn, bytes != NULL || c->with_bytes);
  }
  // (all that was taken from Java wiped, read whole or not)
  if (b) cs_wipe(b, held), free(b);
  free(j);
  free(er);
  free(c);
}

// ── calls ──

// `s` (`n` bytes) as a JSON string into `out` at `*at` (`out` NULL: only counted).
static void sa_quote(char *out, size_t *at, const char *s, size_t n) {
  static const char hex[] = "0123456789abcdef";
  if (out) out[*at] = '"';
  (*at)++;
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"' || c == '\\') {
      if (out) out[*at] = '\\', out[*at + 1] = (char)c;
      *at += 2;
    } else if (c < 0x20) {
      if (out) memcpy(out + *at, "\\u00", 4), out[*at + 4] = hex[c >> 4], out[*at + 5] = hex[c & 15];
      *at += 6;
    } else {
      if (out) out[*at] = (char)c;
      (*at)++;
    }
  }
  if (out) out[*at] = '"';
  (*at)++;
}

static void sa_put(char *out, size_t *at, const char *s) {
  size_t n = strlen(s);
  if (out) memcpy(out + *at, s, n);
  *at += n;
}

// A call's JSON (malloc'd; `len` its length): {"key"|"keys", "user", "reason"} as android_core.c hands them on.
// `keys` holds `count` NUL-ended keys one after another; `reason` NULL leaves it out, `user` < 0 too.
static char *sa_args(const char *key, size_t key_len, const char *keys, int64_t count, int user, const char *reason, size_t reason_len,
                     size_t *len) {
  char *out = NULL;
  for (int pass = 0; pass < 2; pass++) {
    size_t at = 0;
    sa_put(out, &at, "{");
    int first = 1;
    if (key) {
      sa_put(out, &at, "\"key\":");
      sa_quote(out, &at, key, key_len);
      first = 0;
    }
    if (keys) {
      sa_put(out, &at, first ? "\"keys\":[" : ",\"keys\":[");
      const char *k = keys;
      for (int64_t i = 0; i < count; i++) {
        size_t kn = strlen(k);
        if (i) sa_put(out, &at, ",");
        sa_quote(out, &at, k, kn);
        k += kn + 1;
      }
      sa_put(out, &at, "]");
      first = 0;
    }
    if (user >= 0) {
      sa_put(out, &at, first ? "" : ",");
      sa_put(out, &at, user ? "\"user\":true" : "\"user\":false");
      first = 0;
    }
    if (reason) {
      sa_put(out, &at, first ? "\"reason\":" : ",\"reason\":");
      sa_quote(out, &at, reason, reason_len);
    }
    sa_put(out, &at, "}");
    if (out) {
      out[at] = 0;
      *len = at;
      return out;
    }
    out = (char *)malloc(at + 1);
    if (!out) abort();
  }
  return out;
}

// Call `id` (made under `gen`, its data directory `dir`) handed to CoreHost's onApp as `op` with `json` and `bytes`
// (NULL: none); a failure to hand it over answered at once.
static void sa_hand(uint64_t gen, const char *dir, int64_t id, const char *op, const char *json, size_t jn, const uint8_t *bytes,
                    size_t bn, int with_bytes) {
  JNIEnv *env = sa_env();
  if (!env) {
    cs_answer(gen, id, NULL, "secure: no Java VM", NULL, 0, 0);
    return;
  }
  if (jn > INT32_MAX || bn > INT32_MAX) {
    cs_answer(gen, id, NULL, "secure: too long", NULL, 0, 0);
    return;
  }
  sa_call *c = (sa_call *)calloc(1, sizeof *c);
  if (!c) abort();
  c->id = id;
  c->gen = gen;
  c->with_bytes = with_bytes;
  const char *why = NULL;
  jobject old = NULL;
  pthread_mutex_lock(&sa_lock);
  jobject host = sa_host_for(env, gen, dir, &why, &old);
  jstring name = NULL;
  jbyteArray head = NULL, body = NULL;
  if (host) {
    name = (*env)->NewStringUTF(env, op);
    if (sa_cleared(env)) name = NULL;
    head = name ? (*env)->NewByteArray(env, (jsize)jn) : NULL;
    if (sa_cleared(env)) head = NULL;
    if (head && jn) (*env)->SetByteArrayRegion(env, head, 0, (jsize)jn, (const jbyte *)json);
    if (head && sa_cleared(env)) {
      (*env)->DeleteLocalRef(env, head);
      head = NULL;
    }
    if (head && bytes) {
      body = (*env)->NewByteArray(env, (jsize)bn);
      if (sa_cleared(env)) body = NULL;
      if (body && bn) (*env)->SetByteArrayRegion(env, body, 0, (jsize)bn, (const jbyte *)bytes);
      if (body && sa_cleared(env)) {
        (*env)->DeleteLocalRef(env, body);
        body = NULL;
      }
    }
    if (!name || !head || (bytes && !body)) why = "secure: not handed to the app (out of memory)";
  }
  int handed = 0;
  jlong seq = 0;
  if (!why) {
    // waited for before it is handed over: its answer can come back before onApp returns
    seq = c->seq = ++sa_seqs;
    c->next = sa_calls;
    sa_calls = c;
  }
  pthread_mutex_unlock(&sa_lock);
  sa_close_host(env, old);
  if (!why) {
    // (onApp only queues the call on CoreHost's thread, which answers through `complete`)
    (*env)->CallVoidMethod(env, host, sa_on_app, seq, name, head, body);
    if (sa_cleared(env)) {
      pthread_mutex_lock(&sa_lock);
      // taken off and answered here, unless its answer came first and took it
      if (!sa_take_call(seq)) c = NULL;
      pthread_mutex_unlock(&sa_lock);
      why = "secure: the app did not take it";
    } else {
      handed = 1;
    }
  }
  // (the value's Java copy is the app's now, read on its thread; this file's own bytes are the caller's)
  if (body) (*env)->DeleteLocalRef(env, body);
  if (head) (*env)->DeleteLocalRef(env, head);
  if (name) (*env)->DeleteLocalRef(env, name);
  if (host) (*env)->DeleteLocalRef(env, host);
  // (c NULL: answered already, its answer having taken it)
  if (!handed && c) {
    char said[160];
    snprintf(said, sizeof said, "%s: %s", op, why ? why : "failed");
    cs_answer(gen, id, NULL, said, NULL, 0, 0);
    free(c);
  }
}

// The call's data directory and generation, or NULL once its fault (a bad key, no directory) is answered.
static char *sa_ready_call(uint64_t *gen, int64_t id, const char *op, const char *key, int64_t key_len, int keyed) {
  char *dir = cs_snapshot(gen);
  int fault = keyed ? cs_key_fault(key, key_len) : 0;
  char why[64];
  if (fault) {
    snprintf(why, sizeof why, "%s: %s", op, fault == 1 ? "no key" : "bad key");
    cs_answer(*gen, id, NULL, why, NULL, 0, 0);
  } else if (!dir) {
    cs_answer(*gen, id, NULL, CS_NO_DIR, NULL, 0, 0);
  }
  if (fault || !dir) {
    free(dir);
    return NULL;
  }
  return dir;
}

void pion_core_secure_get(int64_t id, const char *key, int64_t key_len, int32_t user, const char *reason, int64_t reason_len) {
  uint64_t gen = 0;
  char *dir = sa_ready_call(&gen, id, "secure.get", key, key_len, 1);
  if (!dir) return;
  size_t jn = 0;
  char *json = sa_args(key, (size_t)key_len, NULL, 0, user != 0, reason ? reason : "", reason && reason_len > 0 ? (size_t)reason_len : 0, &jn);
  sa_hand(gen, dir, id, "secure.get", json, jn, NULL, 0, 0);
  free(json);
  free(dir);
}

void pion_core_secure_get_many(int64_t id, const char *keys, int64_t keys_len, int32_t user, const char *reason, int64_t reason_len) {
  const char **split = NULL;
  int64_t n = cs_split_keys(keys, keys_len, &split);
  free(split);
  if (n < 0) {
    cs_answer(cs_now_gen(), id, NULL, "secure.getMany: bad key", NULL, 0, 0);
    return;
  }
  uint64_t gen = 0;
  char *dir = sa_ready_call(&gen, id, "secure.getMany", NULL, 0, 0);
  if (!dir) return;
  size_t jn = 0;
  char *json = sa_args(NULL, 0, n ? keys : "", n, user != 0, reason ? reason : "", reason && reason_len > 0 ? (size_t)reason_len : 0, &jn);
  sa_hand(gen, dir, id, "secure.getMany", json, jn, NULL, 0, 1);
  free(json);
  free(dir);
}

void pion_core_secure_set(int64_t id, const char *key, int64_t key_len, int32_t user, const uint8_t *bytes, int64_t bytes_len) {
  uint64_t gen = 0;
  char *dir = sa_ready_call(&gen, id, "secure.set", key, key_len, 1);
  if (!dir) return;
  static const uint8_t none = 0;
  size_t jn = 0;
  char *json = sa_args(key, (size_t)key_len, NULL, 0, user != 0, NULL, 0, &jn);
  sa_hand(gen, dir, id, "secure.set", json, jn, bytes ? bytes : &none, bytes && bytes_len > 0 ? (size_t)bytes_len : 0, 0);
  free(json);
  free(dir);
}

void pion_core_secure_delete(int64_t id, const char *key, int64_t key_len) {
  uint64_t gen = 0;
  char *dir = sa_ready_call(&gen, id, "secure.delete", key, key_len, 1);
  if (!dir) return;
  size_t jn = 0;
  char *json = sa_args(key, (size_t)key_len, NULL, 0, -1, NULL, 0, &jn);
  sa_hand(gen, dir, id, "secure.delete", json, jn, NULL, 0, 0);
  free(json);
  free(dir);
}

void pion_core_secure_past(int64_t id, const char *key, int64_t key_len) {
  uint64_t gen = 0;
  char *dir = sa_ready_call(&gen, id, "secure.past", key, key_len, 1);
  if (!dir) return;
  cs_answer(gen, id, "{\"sizes\":[]}", NULL, NULL, 0, 1);
  free(dir);
}

void pion_core_secure_ask(int64_t id, const char *reason, int64_t reason_len) {
  uint64_t gen = 0;
  char *dir = sa_ready_call(&gen, id, "secure.ask", NULL, 0, 0);
  if (!dir) return;
  size_t jn = 0;
  char *json = sa_args(NULL, 0, NULL, 0, -1, reason ? reason : "", reason && reason_len > 0 ? (size_t)reason_len : 0, &jn);
  sa_hand(gen, dir, id, "secure.ask", json, jn, NULL, 0, 0);
  free(json);
  free(dir);
}

// What closes with the core: every call on its way forgotten and the CoreHost let go, then core_secure.h's own close
// (the generation moved on: what is queued dropped, later answers too, and no call of the generation before makes a
// CoreHost again), and only then the CoreHost told it closes (it answers nothing after).
void pion_core_secure_close(void) {
  JNIEnv *env = sa_env();
  pthread_mutex_lock(&sa_lock);
  jobject h = sa_detach_host();
  while (sa_calls) {
    sa_call *c = sa_calls;
    sa_calls = c->next;
    free(c);
  }
  // (inside sa_lock, as sa_host_for reads the generation: no call of the generation before can make a CoreHost
  // between letting this one go and the generation moving on)
  cs_close();
  pthread_mutex_unlock(&sa_lock);
  // (with no VM there is no CoreHost either: none was made)
  if (env) sa_close_host(env, h);
}

// ── kept.read, listen.* and picked.* (core_app_calls.h's calls), handed to CoreHost's onApp as android_core.c hands
// them: its Loopback, its saved files' content and its picked files answer them ──

int32_t pion_core_listen_can(void) { return 1; }

// `{` + `head` + the string `s` (`n` bytes, NULL: none) + `tail` + `}`, malloc'd (`len` its length).
static char *sa_obj(const char *head, const char *s, size_t n, const char *tail, size_t *len) {
  size_t at = 0;
  sa_put(NULL, &at, head);
  if (s) sa_quote(NULL, &at, s, n);
  sa_put(NULL, &at, tail);
  char *out = (char *)malloc(at + 1);
  if (!out) abort();
  at = 0;
  sa_put(out, &at, head);
  if (s) sa_quote(out, &at, s, n);
  sa_put(out, &at, tail);
  out[at] = 0;
  *len = at;
  return out;
}

// Call `id` handed over as `op` with `json`, its data directory and generation taken now.
static void sa_app(int64_t id, const char *op, const char *json, size_t jn, const uint8_t *bytes, size_t bn) {
  uint64_t gen = 0;
  char *dir = sa_ready_call(&gen, id, op, NULL, 0, 0);
  if (!dir) return;
  sa_hand(gen, dir, id, op, json, jn, bytes, bn, 0);
  free(dir);
}

void pion_core_kept_stage(int64_t id, const char *json, int64_t json_len, const uint8_t *bytes, int64_t len) {
  if (!json || json_len <= 0 || len < 0 || len > 4LL * 1024 * 1024 || (len > 0 && !bytes)) {
    cs_answer(cs_now_gen(), id, NULL, "invalid stage request", NULL, 0, 0);
    return;
  }
  sa_app(id, "kept.stage", json, (size_t)json_len, bytes, (size_t)len);
}

void pion_core_kept_read(int64_t id, const char *at, int64_t at_len, int64_t start, int64_t end) {
  if (!at || at_len <= 0 || start < 0 || end < start) {
    cs_answer(cs_now_gen(), id, NULL, "kept.read: at, start and end", NULL, 0, 0);
    return;
  }
  char tail[64];
  snprintf(tail, sizeof tail, ",\"start\":%lld,\"end\":%lld}", (long long)start, (long long)end);
  size_t jn = 0;
  char *json = sa_obj("{\"at\":", at, (size_t)at_len, tail, &jn);
  sa_app(id, "kept.read", json, jn, NULL, 0);
  free(json);
}

void pion_core_listen_open(int64_t id, const char *host, int64_t host_len, int32_t port) {
  int loop = host && ((host_len == 9 && memcmp(host, "127.0.0.1", 9) == 0) || (host_len == 3 && memcmp(host, "::1", 3) == 0));
  if (!loop) {
    cs_answer(cs_now_gen(), id, NULL, "not a loopback address", NULL, 0, 0);
    return;
  }
  char tail[32];
  snprintf(tail, sizeof tail, ",\"port\":%d}", (int)port);
  size_t jn = 0;
  char *json = sa_obj("{\"host\":", host, (size_t)host_len, tail, &jn);
  sa_app(id, "listen.open", json, jn, NULL, 0);
  free(json);
}

void pion_core_listen_next(int64_t id, int32_t lid) {
  char json[32];
  int n = snprintf(json, sizeof json, "{\"id\":%d}", (int)lid);
  sa_app(id, "listen.next", json, (size_t)n, NULL, 0);
}

void pion_core_listen_respond(int64_t id, int32_t lid, int64_t request, int32_t status, const char *heads, int64_t heads_len,
                              const uint8_t *body, int64_t body_len) {
  // the names and values, NUL-ended one after another (an odd one out, or one not ended, left out)
  const char *parts[128];
  int n = 0;
  if (heads && heads_len > 0 && heads[heads_len - 1] == 0) {
    int64_t at = 0;
    while (at < heads_len && n < 128) {
      parts[n++] = heads + at;
      at += (int64_t)strlen(heads + at) + 1;
    }
  }
  n -= n % 2;
  char *out = NULL;
  size_t len = 0;
  for (int pass = 0; pass < 2; pass++) {
    size_t at = 0;
    char head[96];
    snprintf(head, sizeof head, "{\"id\":%d,\"request\":%lld,\"status\":%d,\"headers\":[", (int)lid, (long long)request, (int)status);
    sa_put(out, &at, head);
    for (int i = 0; i < n; i += 2) {
      sa_put(out, &at, i ? ",[" : "[");
      sa_quote(out, &at, parts[i], strlen(parts[i]));
      sa_put(out, &at, ",");
      sa_quote(out, &at, parts[i + 1], strlen(parts[i + 1]));
      sa_put(out, &at, "]");
    }
    sa_put(out, &at, "]}");
    if (out) {
      out[at] = 0;
      len = at;
      break;
    }
    out = (char *)malloc(at + 1);
    if (!out) abort();
  }
  static const uint8_t none = 0;
  sa_app(id, "listen.respond", out, len, body ? body : &none, body && body_len > 0 ? (size_t)body_len : 0);
  free(out);
}

void pion_core_listen_close(int64_t id, int32_t lid) {
  char json[32];
  int n = snprintf(json, sizeof json, "{\"id\":%d}", (int)lid);
  sa_app(id, "listen.close", json, (size_t)n, NULL, 0);
}

// Every listener of the CoreHost now closed (`closeListens`: the core lets go of every relay), the CoreHost itself kept;
// told outside sa_lock (its answers hold its monitor and take sa_lock). A listener it opens after is closed by the core
// as it comes (its relay's generation moved on), and every one of them by `closing()` as the core closes.
void pion_core_listen_close_all(void) {
  JNIEnv *env = sa_env();
  if (!env) return;
  pthread_mutex_lock(&sa_lock);
  jobject h = sa_host ? (*env)->NewGlobalRef(env, sa_host) : NULL;
  if (sa_host && !h) sa_cleared(env);
  pthread_mutex_unlock(&sa_lock);
  if (!h) return;
  (*env)->CallVoidMethod(env, h, sa_close_listens);
  sa_cleared(env);
  (*env)->DeleteGlobalRef(env, h);
}

void pion_core_picked_read(int64_t id, int32_t file, int64_t start, int64_t end) {
  char json[96];
  int n = snprintf(json, sizeof json, "{\"file\":%d,\"start\":%lld,\"end\":%lld}", (int)file, (long long)start, (long long)end);
  sa_app(id, "picked.read", json, (size_t)n, NULL, 0);
}

void pion_core_picked_hash(int64_t id, int32_t file) {
  char json[32];
  int n = snprintf(json, sizeof json, "{\"file\":%d}", (int)file);
  sa_app(id, "picked.hash", json, (size_t)n, NULL, 0);
}

void pion_core_picked_release(int64_t id, int32_t file) {
  char json[32];
  int n = snprintf(json, sizeof json, "{\"file\":%d}", (int)file);
  sa_app(id, "picked.release", json, (size_t)n, NULL, 0);
}

void *pion_core_collate_names(const char *ask, int64_t ask_len, int64_t *out_len) {
  *out_len = 0;
  JNIEnv *env = sa_env();
  if (!env || !ask || ask_len <= 0) return NULL;
  pthread_mutex_lock(&sa_lock);
  int ready = sa_ready(env);
  pthread_mutex_unlock(&sa_lock);
  if (!ready) return NULL;

  jmethodID sync = (*env)->GetStaticMethodID(env, sa_class, "sync", "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;");
  if (sa_cleared(env) || !sync) return NULL;
  jstring op = (*env)->NewStringUTF(env, "text.collate");
  if (sa_cleared(env) || !op) return NULL;
  jstring arg = sa_jstring(env, ask, (size_t)ask_len);
  jstring answer = arg ? (jstring)(*env)->CallStaticObjectMethod(env, sa_class, sync, op, arg) : NULL;
  int failed = sa_cleared(env);
  if (arg) (*env)->DeleteLocalRef(env, arg);
  (*env)->DeleteLocalRef(env, op);
  if (failed || !answer) return NULL;
  size_t len;
  char *out = sa_utf8(env, answer, &len);
  (*env)->DeleteLocalRef(env, answer);
  *out_len = (int64_t)len;
  return out;
}
