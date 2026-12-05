// Unit test for `stillfail_reports_android.c` over a made-up JavaVM / JNIEnv (no Java needed): borrowed UTF-8
// `(ptr, len)` slices reach `dev.mbui.Reports.tell` as exactly their bytes (not NUL-terminated, CJK and emoji whole,
// empty and NULL slices as ""), `n` and `m` pass through, its answer comes back, and every failure (no VM, no Reports
// class, a Java exception) answers 0 with the exception cleared and no local reference left. Built and run with any
// C compiler and a JDK's `jni.h`, e.g.
// `cc -Wall -Wextra -Werror -std=c11 -I"$JAVA_HOME/include" -I"$JAVA_HOME/include/<os>"
// pion/app/packages/stillfail_host/native/stillfail_reports_android_test.c -lpthread` (one line)
// (CI: `pion-ui-check`).
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "stillfail_reports_android.c"

typedef struct JNINativeInterface_ fake_env_fns;
typedef struct JNIInvokeInterface_ fake_vm_fns;

static int bad = 0;

static void check(const char *what, int cond) {
  if (!cond) {
    printf("stillfail_reports_android_test: FAIL: %s\n", what);
    bad = 1;
  }
}

// ── the made-up Java ──

enum { K_CLASS = 1, K_BYTES, K_STRING };
typedef struct {
  int kind;
  char *data;  // K_BYTES / K_STRING: the bytes (NUL added for printing), K_CLASS: the name
  size_t len;
} fake_obj;

static struct {
  int have_vm, attached, have_reports, throw_in_tell, pending, described;
  int attaches, finds, live_locals, globals, live_globals;
  int global_fail_at;  // n > 0: the n-th NewGlobalRef from now runs out of memory (NULL and an OutOfMemoryError)
  jint answer;
  char said[3][128];
  size_t said_len[3];
  jint said_n, said_m;
  int tells;
} J;

static fake_obj *fake_new(int kind, const void *p, size_t n) {
  fake_obj *o = (fake_obj *)calloc(1, sizeof *o);
  o->kind = kind;
  o->data = (char *)calloc(1, n + 1);
  if (n) memcpy(o->data, p, n);
  o->len = n;
  J.live_locals++;
  return o;
}

static jclass JNICALL f_find_class(JNIEnv *env, const char *name) {
  (void)env;
  J.finds++;
  if (!strcmp(name, "dev/mbui/Reports") && !J.have_reports) {
    J.pending = 1;  // ClassNotFoundException
    return NULL;
  }
  return (jclass)fake_new(K_CLASS, name, strlen(name));
}
static jmethodID JNICALL f_get_method_id(JNIEnv *env, jclass c, const char *name, const char *sig) {
  (void)env;
  check("String(byte[], String) asked of java/lang/String",
        !strcmp(((fake_obj *)c)->data, "java/lang/String") && !strcmp(name, "<init>") &&
            !strcmp(sig, "([BLjava/lang/String;)V"));
  return (jmethodID)(uintptr_t)1;
}
static jmethodID JNICALL f_get_static_method_id(JNIEnv *env, jclass c, const char *name, const char *sig) {
  (void)env;
  check("Reports.tell(String, String, String, int, int) int",
        !strcmp(((fake_obj *)c)->data, "dev/mbui/Reports") && !strcmp(name, "tell") &&
            !strcmp(sig, "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;II)I"));
  return (jmethodID)(uintptr_t)2;
}
static jobject JNICALL f_new_global_ref(JNIEnv *env, jobject o) {
  (void)env;
  if (J.global_fail_at > 0 && --J.global_fail_at == 0) {
    J.pending = 1;
    return NULL;
  }
  J.globals++;
  J.live_globals++;
  fake_obj *src = (fake_obj *)o;
  fake_obj *g = (fake_obj *)calloc(1, sizeof *g);
  *g = *src;
  g->data = (char *)calloc(1, src->len + 1);
  memcpy(g->data, src->data, src->len);
  return (jobject)g;
}
static void JNICALL f_delete_global_ref(JNIEnv *env, jobject o) {
  (void)env;
  if (!o) return;
  fake_obj *f = (fake_obj *)o;
  free(f->data);
  free(f);
  J.live_globals--;
}
static void JNICALL f_delete_local_ref(JNIEnv *env, jobject o) {
  (void)env;
  if (!o) return;
  fake_obj *f = (fake_obj *)o;
  free(f->data);
  free(f);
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
  return (jstring)fake_new(K_STRING, s, strlen(s));
}
static jbyteArray JNICALL f_new_byte_array(JNIEnv *env, jsize n) {
  (void)env;
  check("NewByteArray length is not negative", n >= 0);
  fake_obj *o = fake_new(K_BYTES, "", 0);
  free(o->data);
  o->data = (char *)calloc(1, (size_t)n + 1);
  o->len = (size_t)n;
  return (jbyteArray)o;
}
static void JNICALL f_set_byte_array_region(JNIEnv *env, jbyteArray a, jsize start, jsize n, const jbyte *buf) {
  (void)env;
  fake_obj *o = (fake_obj *)a;
  check("SetByteArrayRegion stays inside the array", start == 0 && (size_t)n <= o->len);
  memcpy(o->data + start, buf, (size_t)n);
}
static jobject JNICALL f_new_object(JNIEnv *env, jclass c, jmethodID init, ...) {
  (void)env;
  check("new String(...)", c != NULL && !strcmp(((fake_obj *)c)->data, "java/lang/String") && init == (jmethodID)(uintptr_t)1);
  va_list ap;
  va_start(ap, init);
  fake_obj *bytes = (fake_obj *)va_arg(ap, jobject);
  fake_obj *charset = (fake_obj *)va_arg(ap, jobject);
  va_end(ap);
  check("String's charset is UTF-8", charset && !strcmp(charset->data, "UTF-8"));
  return (jobject)fake_new(K_STRING, bytes->data, bytes->len);
}
static jint JNICALL f_call_static_int(JNIEnv *env, jclass c, jmethodID m, ...) {
  (void)env;
  check("tell on Reports", !strcmp(((fake_obj *)c)->data, "dev/mbui/Reports") && m == (jmethodID)(uintptr_t)2);
  va_list ap;
  va_start(ap, m);
  for (int i = 0; i < 3; i++) {
    fake_obj *s = (fake_obj *)va_arg(ap, jobject);
    check("tell takes Strings", s && s->kind == K_STRING && s->len < sizeof J.said[i]);
    memcpy(J.said[i], s->data, s->len);
    J.said[i][s->len] = 0;
    J.said_len[i] = s->len;
  }
  J.said_n = va_arg(ap, jint);
  J.said_m = va_arg(ap, jint);
  va_end(ap);
  J.tells++;
  if (J.throw_in_tell) {
    J.pending = 1;
    return 99;
  }
  return J.answer;
}

static fake_env_fns env_fns;
static const fake_env_fns *env_ptr = &env_fns;

static jint JNICALL f_get_env(JavaVM *vm, void **out, jint version) {
  (void)vm;
  check("JNI 1.6", version == JNI_VERSION_1_6);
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

static int64_t tell(const char *what, int64_t wl, const char *a, int64_t al, const char *b, int64_t bl, int64_t n,
                    int64_t m) {
  return pion_sf_android_tell(what, wl, a, al, b, bl, n, m);
}

int main(void) {
  env_fns.FindClass = f_find_class;
  env_fns.GetMethodID = f_get_method_id;
  env_fns.GetStaticMethodID = f_get_static_method_id;
  env_fns.NewGlobalRef = f_new_global_ref;
  env_fns.DeleteLocalRef = f_delete_local_ref;
  env_fns.DeleteGlobalRef = f_delete_global_ref;
  env_fns.ExceptionCheck = f_exception_check;
  env_fns.ExceptionDescribe = f_exception_describe;
  env_fns.ExceptionClear = f_exception_clear;
  env_fns.NewStringUTF = f_new_string_utf;
  env_fns.NewByteArray = f_new_byte_array;
  env_fns.SetByteArrayRegion = f_set_byte_array_region;
  env_fns.NewObject = f_new_object;
  env_fns.CallStaticIntMethod = f_call_static_int;
  vm_fns.GetEnv = f_get_env;
  vm_fns.AttachCurrentThread = f_attach;
  vm_fns.DetachCurrentThread = f_detach;

  // no VM: nothing to tell
  check("no VM answers 0", tell("hello", 5, "", 0, "", 0, 0, 0) == 0);
  check("no VM asks nothing of Java", J.finds == 0);

  // out of memory making String's global references (its class, then "UTF-8"): 0, the exception cleared, the one
  // made let go, nothing kept (nothing called through a NULL reference), looked for again on the next call
  J.have_vm = 1;
  for (int at = 1; at <= 2; at++) {
    J.global_fail_at = at;
    int described = J.described;
    check("String's global reference OOM answers 0", tell("hello", 5, "", 0, "", 0, 0, 0) == 0);
    check("String's global reference OOM described and cleared", !J.pending && J.described == described + 1);
    check("no global kept after String's OOM", J.live_globals == 0 && !string_class && !utf8_name && !string_init);
    check("no local reference left (String's OOM)", J.live_locals == 0);
  }
  check("Reports not asked for without String", J.tells == 0);
  J.globals = 0;
  J.described = 0;

  check("no Reports class answers 0", tell("hello", 5, "", 0, "", 0, 0, 0) == 0);
  check("thread attached once", J.attaches == 1 && J.attached);
  check("ClassNotFound described and cleared", J.described == 1 && !J.pending);
  check("no local reference left (no Reports)", J.live_locals == 0);
  J.have_reports = 1;
  // out of memory making Reports' global reference: 0, cleared, nothing kept, String's kept
  J.global_fail_at = 1;
  check("Reports' global reference OOM answers 0", tell("hello", 5, "", 0, "", 0, 0, 0) == 0);
  check("Reports' OOM cleared", !J.pending && J.described == 2);
  check("Reports not kept after its OOM", !reports_class && !reports_tell && J.live_globals == 2 && string_init);
  check("no local reference left (Reports' OOM)", J.live_locals == 0);
  J.answer = 1;
  check("Reports found on a later call", tell("hello", 5, "", 0, "", 0, 0, 0) == 1);
  check("attached only once", J.attaches == 1);

  // borrowed slices of bigger buffers: exactly `len` bytes each, CJK and emoji whole, NULL as ""
  const char what_buf[] = "signed_inXYZ";
  const char acct_buf[] = "林@example.com 🚀<not this>";
  int64_t acct_len = (int64_t)strlen("林@example.com 🚀");
  J.answer = 42;
  int64_t r = tell(what_buf, 9, acct_buf, acct_len, NULL, 5, 7, -3);
  check("answer passed back", r == 42);
  check("what is its 9 bytes", J.said_len[0] == 9 && !strcmp(J.said[0], "signed_in"));
  check("a is its bytes whole (CJK + 4-byte emoji)", J.said_len[1] == (size_t)acct_len &&
                                                         !memcmp(J.said[1], "林@example.com 🚀", (size_t)acct_len));
  check("NULL b is \"\"", J.said_len[2] == 0);
  check("n and m passed through", J.said_n == 7 && J.said_m == -3);
  check("no local reference left (tell)", J.live_locals == 0);

  // edges: zero and negative lengths are "", a slice ending at a NUL inside is cut by its length, not the NUL
  const char nul_buf[] = {'a', '\0', 'b'};
  tell("hang", 4, nul_buf, 3, "x", -1, 0, 0);
  check("bytes past a NUL are kept (the length decides)", J.said_len[1] == 3 && J.said[1][2] == 'b');
  check("negative length is \"\"", J.said_len[2] == 0);
  tell("hang", 0, "ignored", 0, "", 0, 0, 0);
  check("zero length is \"\"", J.said_len[0] == 0 && J.said_len[1] == 0);

  // a Java exception in tell: 0, cleared
  J.throw_in_tell = 1;
  int described = J.described;
  check("exception in tell answers 0", tell("bar_switch", 10, "{}", 2, "", 0, 0, 0) == 0);
  check("exception in tell cleared", !J.pending && J.described == described + 1);
  check("no local reference left (exception)", J.live_locals == 0);
  J.throw_in_tell = 0;

  check("globals: String, \"UTF-8\", Reports", J.globals == 3 && J.live_globals == 3);
  if (!bad) printf("stillfail_reports_android_test: ok (%d tells)\n", J.tells);
  return bad;
}
