// core_secure_android.c's own test, over a made-up JavaVM / JNIEnv and a made-up dev.mbui.CoreHost (no Java needed):
// the calls reach CoreHost.onApp as android_core.c hands them on (op, the JSON, the bytes), its answers through the
// native `complete` come back as core_secure.h frames (a value, none, getMany's sizes, BiometricPrompt's
// user_cancelled, no_device_lock, an exception's text), one CoreHost a data directory (`closing()` told at close and
// at the next open, never while this file's lock is held), an answer of a CoreHost let go or of a call made before a
// close dropped, and every failure (no VM, no CoreHost class, a Java exception, NewGlobalRef out of memory at each
// place) failing the call closed with its exception cleared, nothing half-kept, and no local or global reference
// left. Built and run with any C compiler and a JDK's `jni.h`, e.g. (one line)
// `cc -std=c11 -Wall -Wextra -Werror -fsanitize=address,undefined -I"$JAVA_HOME/include" -I"$JAVA_HOME/include/<os>"
// pion/client-core/packages/core_runtime/native/core_secure_android_test.c -lpthread`
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "core_secure_android.c"

typedef struct JNINativeInterface_ fake_env_fns;
typedef struct JNIInvokeInterface_ fake_vm_fns;

static int bad = 0;

#define CHECK(c, ...)                                         \
  do {                                                        \
    if (!(c)) {                                               \
      printf("core_secure_android_test: FAIL: " __VA_ARGS__); \
      printf("\n");                                           \
      bad = 1;                                                \
    }                                                         \
  } while (0)

// ── the made-up Java: objects live as long as the test, references to them are counted ──

enum { O_CLASS = 1, O_STRING, O_BYTES, O_HOST };
typedef struct jobj {
  struct jobj *all_next;
  int kind;
  char *data;  // a class's name, a String's UTF-8, a byte[]'s bytes (NUL added for printing)
  size_t len;
  // a CoreHost's
  char dir[256];
  jlong handle;
  int closed;
} jobj;
typedef struct {
  jobj *o;
  int global;
} jref;

static jobj *all_objs;

static struct {
  int have_vm, attached, attaches, pending, described;
  int have_class;                  // dev/mbui/CoreHost found by FindClass
  int fail_class_init;             // CoreHost's static initializer throws (its libraries not there)
  int global_fail_at;              // n > 0: the n-th NewGlobalRef from now runs out of memory
  int throw_in_on_app, throw_in_get_bytes, throw_in_started;
  int live_locals, live_globals, natives_registered;
  int hosts_made, closings, close_listens;
  int answer_inline;  // onApp answers before it returns (CoreHost's thread being quick)
  int closing_answers;  // closing() comes while an answer is being handed over
  int lock_held_in_java;  // this file's lock found held while Java was called (a lock-order fault)
  uint64_t gen_at_closing;  // core_secure.h's generation when closing() was told
  // the last onApp
  int on_apps;
  jlong seq;
  char op[32];
  char json[512];
  size_t json_len;
  uint8_t bytes[128];
  long bytes_len;  // -1: none
  jobj *host;
} J;

static jobj *jnew(int kind, const void *p, size_t n) {
  jobj *o = (jobj *)calloc(1, sizeof *o);
  o->kind = kind;
  o->data = (char *)calloc(1, n + 1);
  if (n) memcpy(o->data, p, n);
  o->len = n;
  o->all_next = all_objs;
  all_objs = o;
  return o;
}
static jobject local_of(jobj *o) {
  jref *r = (jref *)calloc(1, sizeof *r);
  r->o = o;
  J.live_locals++;
  return (jobject)r;
}
static jobj *obj(jobject r) { return r ? ((jref *)r)->o : NULL; }

static void lock_check(void) {
  if (pthread_mutex_trylock(&sa_lock) == 0) pthread_mutex_unlock(&sa_lock);
  else J.lock_held_in_java = 1;
}

static jclass JNICALL f_find_class(JNIEnv *env, const char *name) {
  (void)env;
  if (!strcmp(name, "dev/mbui/CoreHost") && !J.have_class) {
    J.pending = 1;  // ClassNotFoundException
    return NULL;
  }
  return (jclass)local_of(jnew(O_CLASS, name, strlen(name)));
}
static jmethodID JNICALL f_get_method_id(JNIEnv *env, jclass c, const char *name, const char *sig) {
  (void)env;
  const char *cn = obj(c)->data;
  if (!strcmp(cn, "java/lang/String")) {
    if (!strcmp(name, "<init>") && !strcmp(sig, "([BLjava/lang/String;)V")) return (jmethodID)(uintptr_t)1;
    if (!strcmp(name, "getBytes") && !strcmp(sig, "(Ljava/lang/String;)[B")) return (jmethodID)(uintptr_t)2;
  }
  if (!strcmp(cn, "dev/mbui/CoreHost")) {
    if (J.fail_class_init) {
      J.pending = 1;  // ExceptionInInitializerError (System.loadLibrary)
      return NULL;
    }
    if (!strcmp(name, "<init>") && !strcmp(sig, "(Ljava/lang/String;)V")) return (jmethodID)(uintptr_t)10;
    if (!strcmp(name, "started") && !strcmp(sig, "(J)V")) return (jmethodID)(uintptr_t)11;
    if (!strcmp(name, "closing") && !strcmp(sig, "()V")) return (jmethodID)(uintptr_t)12;
    if (!strcmp(name, "onApp") && !strcmp(sig, "(JLjava/lang/String;[B[B)V")) return (jmethodID)(uintptr_t)13;
    if (!strcmp(name, "closeListens") && !strcmp(sig, "()V")) return (jmethodID)(uintptr_t)14;
  }
  printf("core_secure_android_test: FAIL: no method %s.%s %s\n", cn, name, sig);
  bad = 1;
  J.pending = 1;
  return NULL;
}
static void (*bound_complete)(JNIEnv *, jclass, jlong, jlong, jstring, jstring, jbyteArray);
static jint JNICALL f_register_natives(JNIEnv *env, jclass c, const JNINativeMethod *m, jint n) {
  (void)env;
  CHECK(!strcmp(obj(c)->data, "dev/mbui/CoreHost") && n == 1 && !strcmp(m[0].name, "complete") &&
            !strcmp(m[0].signature, "(JJLjava/lang/String;Ljava/lang/String;[B)V"),
        "complete registered on CoreHost as (JJLString;LString;[B)V");
  bound_complete = (void (*)(JNIEnv *, jclass, jlong, jlong, jstring, jstring, jbyteArray))m[0].fnPtr;
  J.natives_registered++;
  return JNI_OK;
}
static jobject JNICALL f_new_global_ref(JNIEnv *env, jobject o) {
  (void)env;
  if (J.global_fail_at > 0 && --J.global_fail_at == 0) {
    J.pending = 1;  // OutOfMemoryError
    return NULL;
  }
  jref *r = (jref *)calloc(1, sizeof *r);
  r->o = obj(o);
  r->global = 1;
  J.live_globals++;
  return (jobject)r;
}
static jobject JNICALL f_new_local_ref(JNIEnv *env, jobject o) {
  (void)env;
  return local_of(obj(o));
}
static void JNICALL f_delete_global_ref(JNIEnv *env, jobject o) {
  (void)env;
  if (!o) return;
  CHECK(((jref *)o)->global, "DeleteGlobalRef of a local reference");
  free(o);
  J.live_globals--;
}
static void JNICALL f_delete_local_ref(JNIEnv *env, jobject o) {
  (void)env;
  if (!o) return;
  CHECK(!((jref *)o)->global, "DeleteLocalRef of a global reference");
  free(o);
  J.live_locals--;
}
static jboolean JNICALL f_exception_check(JNIEnv *env) {
  (void)env;
  return J.pending ? JNI_TRUE : JNI_FALSE;
}
static void JNICALL f_exception_describe(JNIEnv *env) {
  (void)env;
  J.described++;
}
static void JNICALL f_exception_clear(JNIEnv *env) {
  (void)env;
  J.pending = 0;
}
static jstring JNICALL f_new_string_utf(JNIEnv *env, const char *s) {
  (void)env;
  return (jstring)local_of(jnew(O_STRING, s, strlen(s)));
}
static jbyteArray JNICALL f_new_byte_array(JNIEnv *env, jsize n) {
  (void)env;
  CHECK(n >= 0, "NewByteArray of %d", (int)n);
  jobj *o = jnew(O_BYTES, "", 0);
  free(o->data);
  o->data = (char *)calloc(1, (size_t)n + 1);
  o->len = (size_t)n;
  return (jbyteArray)local_of(o);
}
static jbyteArray jbytes_of(const void *p, size_t n) {
  jobj *o = jnew(O_BYTES, p, n);
  return (jbyteArray)local_of(o);
}
static void JNICALL f_set_byte_array_region(JNIEnv *env, jbyteArray a, jsize start, jsize n, const jbyte *buf) {
  (void)env;
  jobj *o = obj(a);
  CHECK(start == 0 && (size_t)n <= o->len, "SetByteArrayRegion outside the array");
  memcpy(o->data + start, buf, (size_t)n);
}
static void JNICALL f_get_byte_array_region(JNIEnv *env, jbyteArray a, jsize start, jsize n, jbyte *buf) {
  (void)env;
  jobj *o = obj(a);
  CHECK(start == 0 && (size_t)n <= o->len, "GetByteArrayRegion outside the array");
  memcpy(buf, o->data + start, (size_t)n);
}
static jsize JNICALL f_get_array_length(JNIEnv *env, jarray a) {
  (void)env;
  return (jsize)obj(a)->len;
}
static jobject JNICALL f_new_object(JNIEnv *env, jclass c, jmethodID init, ...) {
  (void)env;
  va_list ap;
  va_start(ap, init);
  jobj *r = NULL;
  if (!strcmp(obj(c)->data, "java/lang/String")) {
    CHECK(init == (jmethodID)(uintptr_t)1, "String(byte[], String)");
    jobj *b = obj(va_arg(ap, jobject));
    jobj *cs = obj(va_arg(ap, jobject));
    CHECK(cs && !strcmp(cs->data, "UTF-8"), "a String's charset is UTF-8");
    r = jnew(O_STRING, b->data, b->len);
  } else {
    CHECK(!strcmp(obj(c)->data, "dev/mbui/CoreHost") && init == (jmethodID)(uintptr_t)10, "new CoreHost(String)");
    jobj *d = obj(va_arg(ap, jobject));
    r = jnew(O_HOST, "", 0);
    snprintf(r->dir, sizeof r->dir, "%s", d->data);
    J.hosts_made++;
  }
  va_end(ap);
  return local_of(r);
}
static jobject JNICALL f_call_object(JNIEnv *env, jobject o, jmethodID m, ...) {
  (void)env;
  CHECK(m == (jmethodID)(uintptr_t)2 && obj(o)->kind == O_STRING, "getBytes on a String");
  if (J.throw_in_get_bytes) {
    J.pending = 1;
    return NULL;
  }
  return (jobject)jbytes_of(obj(o)->data, obj(o)->len);
}
static void JNICALL f_call_void(JNIEnv *env, jobject o, jmethodID m, ...);

// CoreHost's thread answering the last onApp through `complete`.
static void java_answers(jlong handle, jlong seq, const char *json, const char *error, const void *bytes, long blen) {
  JNIEnv *env = sa_env();
  int locals = J.live_locals;
  jstring j = json ? (jstring)local_of(jnew(O_STRING, json, strlen(json))) : NULL;
  jstring e = error ? (jstring)local_of(jnew(O_STRING, error, strlen(error))) : NULL;
  jbyteArray b = blen >= 0 ? jbytes_of(bytes, (size_t)blen) : NULL;
  jclass cls = (jclass)local_of(jnew(O_CLASS, "dev/mbui/CoreHost", 17));
  bound_complete(env, cls, handle, seq, j, e, b);
  f_delete_local_ref(env, cls);
  if (j) f_delete_local_ref(env, j);
  if (e) f_delete_local_ref(env, e);
  if (b) f_delete_local_ref(env, b);
  CHECK(J.live_locals == locals, "complete left %d local references", J.live_locals - locals);
}

static void JNICALL f_call_void(JNIEnv *env, jobject o, jmethodID m, ...) {
  (void)env;
  // (closing() and onApp hold or take CoreHost's monitor, which its answer holds while it waits for this file's lock;
  // started() is called on a CoreHost no other thread has yet)
  if (m != (jmethodID)(uintptr_t)11) lock_check();
  jobj *h = obj(o);
  CHECK(h && h->kind == O_HOST, "a CoreHost's method called on something else");
  va_list ap;
  va_start(ap, m);
  if (m == (jmethodID)(uintptr_t)11) {
    h->handle = va_arg(ap, jlong);
    CHECK(h->handle != 0, "started(0)");
    if (J.throw_in_started) J.pending = 1;
  } else if (m == (jmethodID)(uintptr_t)12) {
    h->closed = 1;
    J.closings++;
    J.gen_at_closing = cs_now_gen();
    // an answer handed over meanwhile (CoreHost.answer holds its monitor while it calls complete): it must find this
    // file's lock free, or the two would wait for each other
    if (J.closing_answers && J.on_apps) java_answers(h->handle, J.seq, "{}", NULL, NULL, -1);
  } else if (m == (jmethodID)(uintptr_t)14) {
    J.close_listens++;
    CHECK(!h->closed, "closeListens on a CoreHost told it closes");
  } else if (m == (jmethodID)(uintptr_t)13) {
    J.on_apps++;
    J.seq = va_arg(ap, jlong);
    jobj *op = obj(va_arg(ap, jobject));
    jobj *json = obj(va_arg(ap, jobject));
    jobject bytes = va_arg(ap, jobject);
    snprintf(J.op, sizeof J.op, "%s", op->data);
    J.json_len = json->len < sizeof J.json - 1 ? json->len : sizeof J.json - 1;
    memcpy(J.json, json->data, J.json_len);
    J.json[J.json_len] = 0;
    J.bytes_len = bytes ? (long)obj(bytes)->len : -1;
    if (bytes) memcpy(J.bytes, obj(bytes)->data, obj(bytes)->len < sizeof J.bytes ? obj(bytes)->len : sizeof J.bytes);
    J.host = h;
    CHECK(!h->closed, "onApp on a CoreHost told it closes");
    if (J.throw_in_on_app) J.pending = 1;
    else if (J.answer_inline) java_answers(h->handle, J.seq, "{\"none\":true}", NULL, NULL, -1);
  } else {
    CHECK(0, "a CoreHost method not known");
  }
  va_end(ap);
}

static fake_env_fns env_fns;
static const fake_env_fns *env_ptr = &env_fns;

static jint JNICALL f_get_env(JavaVM *vm, void **out, jint version) {
  (void)vm;
  CHECK(version == JNI_VERSION_1_6, "JNI 1.6");
  if (!J.attached) {
    *out = NULL;
    return JNI_EDETACHED;
  }
  *out = (void *)&env_ptr;
  return JNI_OK;
}
static jint JNICALL f_attach(JavaVM *vm, void **out, void *args) {
  (void)vm;
  (void)args;
  J.attaches++;
  J.attached = 1;
  *out = (void *)&env_ptr;
  return JNI_OK;
}
static jint JNICALL f_detach(JavaVM *vm) {
  (void)vm;
  J.attached = 0;
  return JNI_OK;
}

static fake_vm_fns vm_fns;
static const fake_vm_fns *vm_ptr = &vm_fns;

JavaVM *mb_android_vm(void) { return J.have_vm ? (JavaVM *)&vm_ptr : NULL; }

static int wakes;
void mb_core_wake(void) { wakes++; }

// ── the core's side: answers as pion_core_secure_take hands them ──

typedef struct {
  int64_t id;
  int kind;  // 0 JSON, 1 JSON and bytes, 2 an error, -1 none taken
  char text[256];
  uint8_t bytes[128];
  size_t blen;
} taken;

static taken take(void) {
  taken t;
  memset(&t, 0, sizeof t);
  t.kind = -1;
  int64_t n = 0;
  uint8_t *f = (uint8_t *)pion_core_secure_take(&n);
  if (!f) return t;
  uint64_t id = 0;
  for (int i = 0; i < 8; i++) id |= (uint64_t)f[i] << (8 * i);
  uint32_t tn = 0;
  for (int i = 0; i < 4; i++) tn |= (uint32_t)f[9 + i] << (8 * i);
  t.id = (int64_t)id;
  t.kind = f[8];
  memcpy(t.text, f + 13, tn < 255 ? tn : 255);
  t.blen = (size_t)n - 13 - tn;
  memcpy(t.bytes, f + 13 + tn, t.blen < sizeof t.bytes ? t.blen : sizeof t.bytes);
  pion_core_secure_free(f, n);
  return t;
}

static taken take_one(int64_t want) {
  taken t = take();
  CHECK(t.kind >= 0, "no answer for %lld", (long long)want);
  CHECK(t.id == want, "answer of %lld, not %lld", (long long)t.id, (long long)want);
  taken more = take();
  CHECK(more.kind < 0, "a second answer (%lld) after %lld", (long long)more.id, (long long)want);
  return t;
}

static void nothing_taken(const char *what) {
  taken t = take();
  CHECK(t.kind < 0, "%s: answered (%lld %s)", what, (long long)t.id, t.text);
}

#define KEY(s) s, (int64_t)strlen(s)

int main(void) {
  env_fns.FindClass = f_find_class;
  env_fns.GetMethodID = f_get_method_id;
  env_fns.RegisterNatives = f_register_natives;
  env_fns.NewGlobalRef = f_new_global_ref;
  env_fns.NewLocalRef = f_new_local_ref;
  env_fns.DeleteLocalRef = f_delete_local_ref;
  env_fns.DeleteGlobalRef = f_delete_global_ref;
  env_fns.ExceptionCheck = f_exception_check;
  env_fns.ExceptionDescribe = f_exception_describe;
  env_fns.ExceptionClear = f_exception_clear;
  env_fns.NewStringUTF = f_new_string_utf;
  env_fns.NewByteArray = f_new_byte_array;
  env_fns.SetByteArrayRegion = f_set_byte_array_region;
  env_fns.GetByteArrayRegion = f_get_byte_array_region;
  env_fns.GetArrayLength = f_get_array_length;
  env_fns.NewObject = f_new_object;
  env_fns.CallObjectMethod = f_call_object;
  env_fns.CallVoidMethod = f_call_void;
  vm_fns.GetEnv = f_get_env;
  vm_fns.AttachCurrentThread = f_attach;
  vm_fns.DetachCurrentThread = f_detach;

  const uint8_t value[] = {1, 2, 3, 250, 0, 7};

  // no data directory, a bad key: refused before Java is asked
  pion_core_secure_get(1, KEY("k"), 0, KEY(""));
  taken t = take_one(1);
  CHECK(t.kind == 2 && !strcmp(t.text, CS_NO_DIR), "get before open: %s", t.text);
  CHECK(pion_core_secure_open(KEY("/data/user/0/fail.still/files/core")) == 1, "open");
  pion_core_secure_set(2, KEY("k\nuser"), 0, value, sizeof value);
  t = take_one(2);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.set: bad key"), "a key with \\n: %s", t.text);
  pion_core_secure_get_many(3, "a\0\0", 3, 0, KEY(""));
  t = take_one(3);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.getMany: bad key"), "getMany of an empty key: %s", t.text);

  // no VM: failed closed
  pion_core_secure_get(4, KEY("lock-signer"), 0, KEY(""));
  t = take_one(4);
  CHECK(t.kind == 2 && strstr(t.text, "no Java VM"), "no VM: %s", t.text);

  // NewGlobalRef out of memory for String's class, then "UTF-8": failed closed, nothing half-kept, the error cleared
  J.have_vm = 1;
  J.have_class = 1;
  for (int at = 1; at <= 2; at++) {
    J.global_fail_at = at;
    pion_core_secure_get(7 + at, KEY("lock-signer"), 0, KEY(""));
    t = take_one(7 + at);
    CHECK(t.kind == 2 && strstr(t.text, "no dev.mbui.CoreHost"), "OOM at String's global %d: %s", at, t.text);
    CHECK(!J.pending && !sa_string && !sa_utf8_name && J.live_globals == 0 && J.live_locals == 0, "String half kept after OOM %d", at);
  }
  J.global_fail_at = 0;
  J.described = 0;

  // no CoreHost class with this thread's loader, or one whose initializer throws: failed closed, nothing kept
  J.have_class = 0;
  pion_core_secure_get(5, KEY("lock-signer"), 0, KEY(""));
  t = take_one(5);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.get: secure: no dev.mbui.CoreHost"), "no class: %s", t.text);
  CHECK(J.attaches == 1 && !J.pending && J.described == 1, "attached once, ClassNotFound cleared");
  J.have_class = 1;
  J.fail_class_init = 1;
  pion_core_secure_get(6, KEY("lock-signer"), 0, KEY(""));
  t = take_one(6);
  CHECK(t.kind == 2 && strstr(t.text, "no dev.mbui.CoreHost"), "class not initialized: %s", t.text);
  CHECK(!sa_class && !J.pending && J.live_locals == 0, "nothing kept of a class not initialized");
  J.fail_class_init = 0;

  // NewGlobalRef out of memory for CoreHost's class, then for the CoreHost: failed closed, nothing half-kept, found
  // again on the next call
  for (int at = 1; at <= 2; at++) {
    J.global_fail_at = at;
    int described = J.described;
    pion_core_secure_get(10 + at, KEY("lock-signer"), 0, KEY(""));
    t = take_one(10 + at);
    CHECK(t.kind == 2, "OOM at global %d answered: %d %s", at, t.kind, t.text);
    CHECK(!J.pending && J.described == described + 1, "OOM at global %d cleared", at);
    CHECK(J.live_locals == 0, "OOM at global %d left %d locals", at, J.live_locals);
    if (at == 1) CHECK(!sa_class && J.live_globals == 2 && J.natives_registered == 0, "CoreHost's class kept after its OOM");
    if (at == 2) CHECK(sa_class && !sa_host && J.live_globals == 3 && J.hosts_made == 1, "a CoreHost kept after its OOM");
    CHECK(J.on_apps == 0, "onApp after an OOM");
  }
  J.global_fail_at = 0;
  // started() throwing: no CoreHost kept
  J.throw_in_started = 1;
  pion_core_secure_get(15, KEY("lock-signer"), 0, KEY(""));
  t = take_one(15);
  CHECK(t.kind == 2 && strstr(t.text, "not started") && !sa_host && J.live_globals == 3, "started() threw: %s", t.text);
  J.throw_in_started = 0;

  // get: handed over as android_core.c hands it, answered later on CoreHost's thread
  int hosts = J.hosts_made;
  pion_core_secure_get(20, KEY("lock-signer"), 0, KEY("看 \"这个\"\n"));
  nothing_taken("get before CoreHost answers");
  CHECK(J.hosts_made == hosts + 1 && !strcmp(J.host->dir, "/data/user/0/fail.still/files/core"), "CoreHost(<dir>): %s", J.host ? J.host->dir : "");
  CHECK(!strcmp(J.op, "secure.get") && J.bytes_len == -1, "get handed as secure.get without bytes: %s", J.op);
  CHECK(!strcmp(J.json, "{\"key\":\"lock-signer\",\"user\":false,\"reason\":\"看 \\\"这个\\\"\\u000a\"}"), "get's JSON: %s", J.json);
  CHECK(J.live_locals == 0 && J.live_globals == 4, "after onApp: %d locals, %d globals", J.live_locals, J.live_globals);
  int w = wakes;
  java_answers(J.host->handle, J.seq, "{}", NULL, value, sizeof value);
  t = take_one(20);
  CHECK(t.kind == 1 && t.blen == sizeof value && !memcmp(t.bytes, value, sizeof value) && wakes == w + 1, "get: %d %s", t.kind, t.text);
  // an answer to it again (or to a call never made) is dropped
  java_answers(J.host->handle, J.seq, "{}", NULL, value, sizeof value);
  java_answers(J.host->handle, 999, "{}", NULL, NULL, -1);
  nothing_taken("an answer to no call");

  // the person's value: BiometricPrompt said no, or no screen lock: the code is the error
  pion_core_secure_get(21, KEY("box"), 1, KEY("解锁保险箱"));
  CHECK(!strcmp(J.json, "{\"key\":\"box\",\"user\":true,\"reason\":\"解锁保险箱\"}"), "user get's JSON: %s", J.json);
  java_answers(J.host->handle, J.seq, NULL, "user_cancelled", NULL, -1);
  t = take_one(21);
  CHECK(t.kind == 2 && !strcmp(t.text, "user_cancelled"), "BiometricPrompt cancelled: %d %s", t.kind, t.text);
  pion_core_secure_ask(22, KEY("关闭安全模式"));
  CHECK(!strcmp(J.op, "secure.ask") && !strcmp(J.json, "{\"reason\":\"关闭安全模式\"}"), "ask: %s %s", J.op, J.json);
  java_answers(J.host->handle, J.seq, NULL, "no_device_lock", NULL, -1);
  t = take_one(22);
  CHECK(t.kind == 2 && !strcmp(t.text, "no_device_lock"), "ask without a screen lock: %s", t.text);
  pion_core_secure_ask(23, KEY(""));
  java_answers(J.host->handle, J.seq, "{}", NULL, NULL, -1);
  t = take_one(23);
  CHECK(t.kind == 0 && !strcmp(t.text, "{}"), "ask: %s", t.text);
  // none: {none}, without bytes
  pion_core_secure_get(24, KEY("missing"), 0, KEY(""));
  java_answers(J.host->handle, J.seq, "{\"none\":true}", NULL, NULL, -1);
  t = take_one(24);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "none: %s", t.text);

  // set: the bytes handed over; delete
  pion_core_secure_set(25, KEY("lock-signer"), 0, value, sizeof value);
  CHECK(!strcmp(J.op, "secure.set") && !strcmp(J.json, "{\"key\":\"lock-signer\",\"user\":false}"), "set: %s", J.json);
  CHECK(J.bytes_len == (long)sizeof value && !memcmp(J.bytes, value, sizeof value), "set's bytes handed over");
  java_answers(J.host->handle, J.seq, "{}", NULL, NULL, -1);
  t = take_one(25);
  CHECK(t.kind == 0 && !strcmp(t.text, "{}"), "set: %s", t.text);
  pion_core_secure_set(26, KEY("empty"), 1, NULL, 0);
  CHECK(J.bytes_len == 0, "an empty set hands over empty bytes, not none");
  java_answers(J.host->handle, J.seq, "{}", NULL, NULL, -1);
  take_one(26);
  pion_core_secure_delete(27, KEY("lock-signer"));
  CHECK(!strcmp(J.op, "secure.delete") && !strcmp(J.json, "{\"key\":\"lock-signer\"}"), "delete: %s", J.json);
  java_answers(J.host->handle, J.seq, NULL, "IllegalStateException: secure.delete failed: 6c6f", NULL, -1);
  t = take_one(27);
  CHECK(t.kind == 2 && strstr(t.text, "secure.delete failed"), "a delete that failed: %s", t.text);

  // getMany: the keys as a JSON array (an emoji whole); answered with its bytes even when there are none
  pion_core_secure_get_many(28, "box\0k🚀\0", 10, 1, KEY("r"));
  CHECK(!strcmp(J.op, "secure.getMany") && !strcmp(J.json, "{\"keys\":[\"box\",\"k🚀\"],\"user\":true,\"reason\":\"r\"}"), "getMany: %s", J.json);
  java_answers(J.host->handle, J.seq, "{\"sizes\":[-1,-1]}", NULL, NULL, -1);
  t = take_one(28);
  CHECK(t.kind == 1 && t.blen == 0 && !strcmp(t.text, "{\"sizes\":[-1,-1]}"), "getMany of none: %d %s", t.kind, t.text);
  pion_core_secure_get_many(29, "box\0", 4, 1, KEY("r"));
  java_answers(J.host->handle, J.seq, "{\"sizes\":[6]}", NULL, value, sizeof value);
  t = take_one(29);
  CHECK(t.kind == 1 && t.blen == 6 && !memcmp(t.bytes, value, 6), "getMany: %s", t.text);
  // past: nothing kept before here, answered without Java
  int apps = J.on_apps;
  pion_core_secure_past(30, KEY("lock-signer"));
  t = take_one(30);
  CHECK(t.kind == 1 && !strcmp(t.text, "{\"sizes\":[]}") && t.blen == 0 && J.on_apps == apps, "past: %s", t.text);

  // an answer before onApp returns (CoreHost's thread quick): taken, this file's lock free while Java runs
  J.answer_inline = 1;
  pion_core_secure_get(31, KEY("quick"), 0, KEY(""));
  t = take_one(31);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "answered inline: %s", t.text);
  J.answer_inline = 0;

  // Java throwing in onApp: failed, cleared, no call left waiting
  J.throw_in_on_app = 1;
  pion_core_secure_get(32, KEY("x"), 0, KEY(""));
  t = take_one(32);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.get: secure: the app did not take it") && !J.pending && !sa_calls, "onApp threw: %s", t.text);
  J.throw_in_on_app = 0;
  // an answer whose text cannot be read: failed, never a value
  pion_core_secure_get(33, KEY("x"), 0, KEY(""));
  J.throw_in_get_bytes = 1;
  java_answers(J.host->handle, J.seq, "{}", NULL, value, sizeof value);
  J.throw_in_get_bytes = 0;
  t = take_one(33);
  CHECK(t.kind == 2 && strstr(t.text, "not read") && !J.pending, "an answer not read: %d %s", t.kind, t.text);

  // a new open: the CoreHost before told it closes, its answers dropped; the next call makes one for the new directory
  pion_core_secure_get(34, KEY("before"), 0, KEY(""));
  jobj *before = J.host;
  jlong before_seq = J.seq;
  CHECK(pion_core_secure_open(KEY("/data/other")) == 1, "open again");
  nothing_taken("open drops what was queued");
  pion_core_secure_get(35, KEY("after"), 0, KEY(""));
  CHECK(!sa_calls || sa_calls->gen == cs_now_gen(), "a call of the CoreHost let go still waited for");
  CHECK(before->closed && J.host != before && !strcmp(J.host->dir, "/data/other") && J.host->handle != before->handle,
        "the CoreHost of an earlier open closed, another made");
  java_answers(before->handle, before_seq, "{}", NULL, value, sizeof value);
  nothing_taken("an answer of a CoreHost let go");
  java_answers(J.host->handle, J.seq, "{\"none\":true}", NULL, NULL, -1);
  take_one(35);
  CHECK(J.live_globals == 4 && J.live_locals == 0, "after a new open: %d globals, %d locals", J.live_globals, J.live_locals);

  // a call of a generation no longer current (its snapshot taken before an open another thread made) never takes
  // down the CoreHost of the generation now, nor its call on its way: it is dropped
  {
    uint64_t stale = cs_now_gen();
    CHECK(pion_core_secure_open(KEY("/data/newer")) == 1, "open again");
    pion_core_secure_get(37, KEY("current"), 0, KEY(""));
    jobj *current = J.host;
    jlong current_seq = J.seq;
    int made = J.hosts_made, apps_before = J.on_apps;
    static const char json[] = "{\"key\":\"stale\"}";
    sa_hand(stale, "/data/other", 38, "secure.get", json, sizeof json - 1, NULL, 0, 0);
    CHECK(!current->closed && J.hosts_made == made && J.on_apps == apps_before && sa_host && obj(sa_host) == current,
          "a stale call took down the CoreHost of now");
    nothing_taken("a stale call's answer");
    java_answers(current->handle, current_seq, "{}", NULL, value, sizeof value);
    t = take_one(37);
    CHECK(t.kind == 1 && t.blen == sizeof value, "the call of now still answered: %d %s", t.kind, t.text);
    CHECK(J.live_locals == 0, "a stale call left %d locals", J.live_locals);
  }

  // kept.read, listen.* and picked.*: each handed to onApp as android_core.c hands it (its op, its JSON, its bytes),
  // its answer taken through complete as any other
  {
    int apps = J.on_apps;
    static const char at[] = "/sdcard/Download/a \"b\".bin";
    pion_core_kept_read(40, at, (int64_t)sizeof at - 1, 5, 9);
    CHECK(!strcmp(J.op, "kept.read") && !strcmp(J.json, "{\"at\":\"/sdcard/Download/a \\\"b\\\".bin\",\"start\":5,\"end\":9}") && J.bytes_len == -1,
          "kept.read: %s %s", J.op, J.json);
    static const uint8_t four[] = {1, 2, 3, 4};
    java_answers(J.host->handle, J.seq, "{}", NULL, four, sizeof four);
    t = take_one(40);
    CHECK(t.kind == 1 && t.blen == 4 && t.bytes[3] == 4, "kept.read answered with its bytes");
    pion_core_kept_read(41, at, (int64_t)sizeof at - 1, 9, 5);
    t = take_one(41);
    CHECK(t.kind == 2 && J.on_apps == apps + 1, "kept.read out of order refused here: %s", t.text);
    static const char stage[] = "{\"name\":\"example.txt\",\"offset\":2}";
    pion_core_kept_stage(56, stage, sizeof stage - 1, four, sizeof four);
    CHECK(!strcmp(J.op, "kept.stage") && !strcmp(J.json, stage) && J.bytes_len == (jsize)sizeof four,
          "kept.stage forwards its JSON and bytes: %s %s", J.op, J.json);
    java_answers(J.host->handle, J.seq, "{\"path\":\"/stage/example.txt\",\"size\":6}", NULL, NULL, -1);
    t = take_one(56);
    CHECK(t.kind == 0 && strstr(t.text, "\"size\":6"), "kept.stage returns the app's file and size");
    pion_core_listen_open(42, KEY("127.0.0.1"), 8085);
    CHECK(!strcmp(J.op, "listen.open") && !strcmp(J.json, "{\"host\":\"127.0.0.1\",\"port\":8085}"), "listen.open: %s", J.json);
    java_answers(J.host->handle, J.seq, "{\"id\":3,\"port\":8085}", NULL, NULL, -1);
    t = take_one(42);
    CHECK(t.kind == 0 && strstr(t.text, "\"id\":3"), "listen.open answered: %s", t.text);
    apps = J.on_apps;
    pion_core_listen_open(43, KEY("0.0.0.0"), 8085);
    t = take_one(43);
    CHECK(t.kind == 2 && J.on_apps == apps, "0.0.0.0 refused before Java: %s", t.text);
    pion_core_listen_open(44, KEY("127.0.0.10"), 8085);
    t = take_one(44);
    CHECK(t.kind == 2 && J.on_apps == apps, "a name like it refused: %s", t.text);
    pion_core_listen_next(45, 3);
    CHECK(!strcmp(J.op, "listen.next") && !strcmp(J.json, "{\"id\":3}"), "listen.next: %s", J.json);
    java_answers(J.host->handle, J.seq, "{\"request\":1,\"method\":\"GET\",\"path\":\"/cb\",\"headers\":[]}", NULL, four, 0);
    t = take_one(45);
    CHECK(t.kind == 1 && strstr(t.text, "\"path\":\"/cb\""), "listen.next answered: %s", t.text);
    static const char heads[] = "Content-Type\0text/html\0X-\"q\"\0v\0odd\0";
    static const uint8_t page[] = "<p>ok</p>";
    pion_core_listen_respond(46, 3, 7, 200, heads, (int64_t)sizeof heads - 1, page, (int64_t)sizeof page - 1);
    CHECK(!strcmp(J.op, "listen.respond") &&
              !strcmp(J.json, "{\"id\":3,\"request\":7,\"status\":200,\"headers\":[[\"Content-Type\",\"text/html\"],[\"X-\\\"q\\\"\",\"v\"]]}") &&
              J.bytes_len == (long)sizeof page - 1 && !memcmp(J.bytes, page, sizeof page - 1),
          "listen.respond: %s (%ld)", J.json, J.bytes_len);
    java_answers(J.host->handle, J.seq, "{}", NULL, NULL, -1);
    t = take_one(46);
    pion_core_listen_respond(47, 3, 8, 404, NULL, 0, NULL, 0);
    CHECK(!strcmp(J.json, "{\"id\":3,\"request\":8,\"status\":404,\"headers\":[]}") && J.bytes_len == 0, "no headers, no body: %s", J.json);
    java_answers(J.host->handle, J.seq, "{}", NULL, NULL, -1);
    t = take_one(47);
    pion_core_listen_close(48, 3);
    CHECK(!strcmp(J.op, "listen.close") && !strcmp(J.json, "{\"id\":3}"), "listen.close: %s", J.json);
    java_answers(J.host->handle, J.seq, "{}", NULL, NULL, -1);
    t = take_one(48);
    pion_core_picked_read(49, 5, 0, 4194304);
    CHECK(!strcmp(J.op, "picked.read") && !strcmp(J.json, "{\"file\":5,\"start\":0,\"end\":4194304}"), "picked.read: %s", J.json);
    java_answers(J.host->handle, J.seq, "{}", NULL, four, sizeof four);
    t = take_one(49);
    CHECK(t.kind == 1 && t.blen == 4, "picked.read's bytes");
    pion_core_picked_hash(50, 5);
    CHECK(!strcmp(J.op, "picked.hash") && !strcmp(J.json, "{\"file\":5}"), "picked.hash: %s", J.json);
    java_answers(J.host->handle, J.seq, "{\"sha256\":\"ab\"}", NULL, NULL, -1);
    t = take_one(50);
    CHECK(t.kind == 0 && strstr(t.text, "ab"), "picked.hash answered: %s", t.text);
    pion_core_picked_release(51, 5);
    CHECK(!strcmp(J.op, "picked.release") && !strcmp(J.json, "{\"file\":5}"), "picked.release: %s", J.json);
    java_answers(J.host->handle, J.seq, NULL, "gone", NULL, -1);
    t = take_one(51);
    CHECK(t.kind == 2 && !strcmp(t.text, "gone"), "an error handed back: %s", t.text);
    // every listener closed, the CoreHost kept (told outside this file's lock)
    int closings = J.closings;
    pion_core_listen_close_all();
    CHECK(J.close_listens == 1 && J.closings == closings && !J.host->closed && sa_host, "close_all: closeListens told, the host kept");
    CHECK(!J.lock_held_in_java && J.live_locals == 0, "close_all: no lock held, no reference left (%d)", J.live_locals);
  }

  // close: closing() told outside this file's lock (an answer handed over meanwhile takes it), every call forgotten,
  // later answers dropped
  pion_core_secure_get(36, KEY("on its way"), 0, KEY(""));
  jobj *last = J.host;
  jlong last_seq = J.seq;
  J.closing_answers = 1;
  pion_core_secure_close();
  J.closing_answers = 0;
  CHECK(last->closed && !sa_host && !sa_calls, "close: the CoreHost closed, nothing waiting");
  CHECK(J.gen_at_closing == cs_now_gen() && J.gen_at_closing != 0, "closing() told only once the generation moved on");
  java_answers(last->handle, last_seq, "{}", NULL, value, sizeof value);
  nothing_taken("an answer after close");
  CHECK(!J.lock_held_in_java, "Java called while this file's lock was held");
  CHECK(J.live_locals == 0 && J.live_globals == 3, "after close: %d locals, %d globals (String, UTF-8, CoreHost)", J.live_locals,
        J.live_globals);
  // a class handed over from another thread is taken (bound already: kept as it is)
  {
    jclass c = (jclass)local_of(jnew(O_CLASS, "dev/mbui/CoreHost", 17));
    CHECK(pion_core_secure_android_use(sa_env(), c) == 1 && J.live_globals == 3 && J.natives_registered == 1, "use() of a bound class");
    f_delete_local_ref(sa_env(), c);
  }
  CHECK(J.attaches == 1, "attached once (%d)", J.attaches);

  // the references this file keeps let go, the made-up Java freed (for the leak checker)
  JNIEnv *env = sa_env();
  (*env)->DeleteGlobalRef(env, sa_class);
  (*env)->DeleteGlobalRef(env, sa_string);
  (*env)->DeleteGlobalRef(env, sa_utf8_name);
  CHECK(J.live_globals == 0 && J.live_locals == 0, "references left: %d globals, %d locals", J.live_globals, J.live_locals);
  while (all_objs) {
    jobj *o = all_objs;
    all_objs = o->all_next;
    free(o->data);
    free(o);
  }
  pthread_mutex_lock(&cs_lock);
  free(cs_dir);
  cs_dir = NULL;
  pthread_mutex_unlock(&cs_lock);
  printf("core_secure_android_test: %s\n", bad ? "FAILED" : "ok");
  return bad;
}
