// Android reporting for pure-Pion `stillfail_host` (`packages/stillfail`'s `host_tell`, set by
// `pion_stillfail_set_tell_fn`). A 1:1 port of `apps/mbui/src/host/android_reports.c`: what the app tells handed to
// `dev.mbui.Reports.tell(what, a, b, n, m)` (`apps/mbui/android/app/src/main/java/dev/mbui/Reports.java`, still.fail's
// own Java in its own package beside invar's host classes, which it reaches through their public `dev.invar.*` API, as
// `apps/mbui/scripts/android.sh` builds it for `STILLFAIL_UI=pion`), on the UI's (GL) thread it is called from, whose
// class loader finds the app's classes (`invar/packages/host`'s `Java_dev_invar_Native_start` runs the app there). Its
// entry, `pion_sf_android_tell`, takes the Pion strings as
// borrowed UTF-8 `(ptr, len)` (not NUL-terminated) straight into `java.lang.String(byte[], "UTF-8")` instead of
// round-tripping them through UTF-16 (`NewStringUTF` takes modified UTF-8, which an emoji is not, and a NUL-terminated
// string). An app package without `dev.mbui.Reports` answers 0 to everything, as upstream's. Change both together
// until `apps/mbui` is deleted.
//
// Its JNI is reached through `invar/packages/host`'s `mb_android_vm` (`native/android_host.c`), as upstream's
// `android_core.c` `core_env` does; `stillfail_reports_android_test.c` runs it over a made-up JNIEnv on any OS.
#include <jni.h>
#include <pthread.h>
#include <stdint.h>

/* `invar/packages/host` (`native/android_host.c`): the process's VM. */
JavaVM *mb_android_vm(void);

static jclass reports_class;
static jmethodID reports_tell;
static jclass string_class;
static jmethodID string_init;
static jstring utf8_name;

static pthread_key_t reports_attached;
static pthread_once_t reports_attached_once = PTHREAD_ONCE_INIT;

static void reports_detach(void *unused) {
  (void)unused;
  JavaVM *vm = mb_android_vm();
  if (vm) (*vm)->DetachCurrentThread(vm);
}

static void reports_attached_key(void) { (void)pthread_key_create(&reports_attached, reports_detach); }

// This thread's JNIEnv (attached for the rest of its life when it was not: `android_core.c`'s `core_env`); NULL with
// no VM.
static JNIEnv *reports_env(void) {
  JavaVM *vm = mb_android_vm();
  if (!vm) return NULL;
  JNIEnv *env = NULL;
  if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) != JNI_OK) {
    // (`(void *)`: the NDK's jni.h takes `JNIEnv **` here, a JDK's `void **`)
    if ((*vm)->AttachCurrentThread(vm, (void *)&env, NULL) != JNI_OK) return NULL;
    pthread_once(&reports_attached_once, reports_attached_key);
    pthread_setspecific(reports_attached, (void *)1);
  }
  return env;
}

// Whether a Java exception was pending (described, then cleared): `android_core.c`'s `cleared`.
static int reports_cleared(JNIEnv *env) {
  if (!(*env)->ExceptionCheck(env)) return 0;
  (*env)->ExceptionDescribe(env);
  (*env)->ExceptionClear(env);
  return 1;
}

// `new String(byte[], "UTF-8")` of the `len` bytes at `p` (not NUL-terminated; what is not UTF-8 becomes U+FFFD);
// NULL when Java could not make it (its exception cleared).
static jstring reports_string(JNIEnv *env, const void *p, int64_t len) {
  if (len > INT32_MAX) return NULL;
  jsize n = (p && len > 0) ? (jsize)len : 0;
  jbyteArray b = (*env)->NewByteArray(env, n);
  if (reports_cleared(env) || !b) return NULL;
  if (n) (*env)->SetByteArrayRegion(env, b, 0, n, (const jbyte *)p);
  jstring s = reports_cleared(env) ? NULL : (jstring)(*env)->NewObject(env, string_class, string_init, b, utf8_name);
  if (reports_cleared(env)) s = NULL;
  (*env)->DeleteLocalRef(env, b);
  return s;
}

// `dev.mbui.Reports.tell` and `String(byte[], String)`, found once: 1, else 0 (looked for again next time).
static int reports_ready(JNIEnv *env) {
  if (reports_tell) return 1;
  if (!string_init) {
    jclass sc = (*env)->FindClass(env, "java/lang/String");
    if (reports_cleared(env) || !sc) return 0;
    jmethodID init = (*env)->GetMethodID(env, sc, "<init>", "([BLjava/lang/String;)V");
    jstring name = init && !reports_cleared(env) ? (*env)->NewStringUTF(env, "UTF-8") : NULL;
    if (reports_cleared(env) || !init || !name) {
      (*env)->DeleteLocalRef(env, sc);
      return 0;
    }
    // (a global reference Java could not make, out of memory, is NULL: nothing is kept then, the one that was made
    // let go and its exception cleared, so the next call looks again rather than calling through NULL)
    jclass gsc = (jclass)(*env)->NewGlobalRef(env, sc);
    jstring gname = gsc ? (jstring)(*env)->NewGlobalRef(env, name) : NULL;
    (*env)->DeleteLocalRef(env, sc);
    (*env)->DeleteLocalRef(env, name);
    if (!gsc || !gname) {
      if (gsc) (*env)->DeleteGlobalRef(env, gsc);
      (void)reports_cleared(env);
      return 0;
    }
    string_class = gsc;
    utf8_name = gname;
    string_init = init;
  }
  jclass c = (*env)->FindClass(env, "dev/mbui/Reports");
  if (reports_cleared(env) || !c) return 0;
  jmethodID tell = (*env)->GetStaticMethodID(env, c, "tell", "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;II)I");
  if (reports_cleared(env) || !tell) {
    (*env)->DeleteLocalRef(env, c);
    return 0;
  }
  jclass gc = (jclass)(*env)->NewGlobalRef(env, c);
  (*env)->DeleteLocalRef(env, c);
  if (!gc) {
    (void)reports_cleared(env);
    return 0;
  }
  reports_class = gc;
  reports_tell = tell;
  return 1;
}

/// Reports.tell(what, a, b, n, m): what it answers (0 when there is no Reports to tell).
int64_t pion_sf_android_tell(
    const void *what_ptr,
    int64_t what_len,
    const void *a_ptr,
    int64_t a_len,
    const void *b_ptr,
    int64_t b_len,
    int64_t n,
    int64_t m) {
  JNIEnv *env = reports_env();
  if (!env || !reports_ready(env)) return 0;
  jstring jw = reports_string(env, what_ptr, what_len);
  jstring ja = reports_string(env, a_ptr, a_len);
  jstring jb = reports_string(env, b_ptr, b_len);
  jint r = 0;
  if (jw && ja && jb) {
    r = (*env)->CallStaticIntMethod(env, reports_class, reports_tell, jw, ja, jb, (jint)n, (jint)m);
    if (reports_cleared(env)) r = 0;
  }
  if (jw) (*env)->DeleteLocalRef(env, jw);
  if (ja) (*env)->DeleteLocalRef(env, ja);
  if (jb) (*env)->DeleteLocalRef(env, jb);
  return (int64_t)r;
}
