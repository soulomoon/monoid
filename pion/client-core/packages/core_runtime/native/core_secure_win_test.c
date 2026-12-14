// core_secure_win.c's own test on Windows (MSVC ABI: `clang --target=x86_64-pc-windows-msvc`, run in pion-ui.yml's
// pion-app-host-windows-arm64), the file included whole:
//   1. secure.set → get (the same bytes, DPAPI-sealed in <data>\secure) → getMany ({sizes:[n,-1]}) → delete → get
//      ({none}); no data directory, keys with line breaks, and a call made before a close all refused or dropped;
//   2. still.fail's desktop app's sealed file beside the data directory (Electron's safeStorage on Windows: "SFS1",
//      the `user` byte, then OSCrypt's "v10" AES-256-GCM under the key `Local State` keeps DPAPI-sealed, made here as
//      that app makes them) is taken once and sealed here again; a deleted key is not brought back from it, also after
//      another open; a migration overlapped by a delete keeps nothing;
//   3. a sealed file there that does not open (no sealed file at all, cut short, changed, its outer `user` byte
//      changed, a directory, its key not had from `Local State`) fails the call, never none; one kept with the other
//      `user` is none.
// clang -O2 -Wall -Wextra -Werror -I apps/mbui/src/host -I pion/base/packages/shell/native core_secure_win_test.c
//   -lcrypt32 -lbcrypt -lshell32 -lole32 -loleaut32 -luser32 -lruntimeobject
static void (*before_write_back)(void);
#define CORE_SECURE_BEFORE_WRITE_BACK(sdir, key, user) \
  do {                                                 \
    void (*f)(void) = before_write_back;               \
    before_write_back = NULL;                          \
    if (f) f();                                        \
  } while (0)
#include "core_secure_win.c"

#include <shellapi.h>

static int bad;
static HANDLE woken;  // set by every answer queued, as the core's thread would be woken
void mb_core_wake(void) { SetEvent(woken); }

#define CHECK(c, ...)               \
  do {                              \
    if (!(c)) {                     \
      printf("FAIL: " __VA_ARGS__); \
      printf("\n");                 \
      bad = 1;                      \
    }                               \
  } while (0)

typedef struct {
  int64_t id;
  int kind;
  char text[256];
  uint8_t bytes[256];
  size_t blen;
} taken;

static taken take_next(int64_t want, int last) {
  taken t;
  memset(&t, 0, sizeof t);
  t.kind = -1;
  int64_t n = 0;
  uint8_t *f = (uint8_t *)pion_core_secure_take(&n);
  if (!f) {
    printf("FAIL: no answer for %lld\n", (long long)want);
    bad = 1;
    return t;
  }
  uint64_t id = 0;
  for (int i = 0; i < 8; i++) id |= (uint64_t)f[i] << (8 * i);
  uint32_t tn = 0;
  for (int i = 0; i < 4; i++) tn |= (uint32_t)f[9 + i] << (8 * i);
  t.id = (int64_t)id;
  t.kind = f[8];
  memcpy(t.text, f + 13, tn < 255 ? tn : 255);
  t.blen = (size_t)n - 13 - tn;
  memcpy(t.bytes, f + 13 + tn, t.blen < 256 ? t.blen : 256);
  pion_core_secure_free(f, n);
  CHECK(t.id == want, "answer id %lld, not %lld", (long long)t.id, (long long)want);
  if (last) {
    int64_t more = 0;
    CHECK(pion_core_secure_take(&more) == NULL, "a second answer for %lld", (long long)want);
  }
  return t;
}

static taken take_one(int64_t want) { return take_next(want, 1); }

#define KEY(s) s, (int64_t)strlen(s)

static void put_file(const char *path, const void *bytes, size_t n) {
  FILE *f = fopen(path, "wb");
  CHECK(f != NULL, "not written: %s", path);
  if (!f) return;
  fwrite(bytes, 1, n, f);
  fclose(f);
}

static int file_there(const char *path) { return GetFileAttributesA(path) != INVALID_FILE_ATTRIBUTES; }

static char *b64(const uint8_t *b, size_t n, int url) {
  const char *abc = url ? "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
                        : "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  char *out = (char *)malloc(n * 4 / 3 + 8);
  size_t k = 0;
  for (size_t i = 0; i < n; i += 3) {
    uint32_t v = (uint32_t)b[i] << 16 | (i + 1 < n ? (uint32_t)b[i + 1] << 8 : 0) | (i + 2 < n ? b[i + 2] : 0);
    out[k++] = abc[v >> 18 & 63];
    out[k++] = abc[v >> 12 & 63];
    if (i + 1 < n) out[k++] = abc[v >> 6 & 63];
    else if (!url) out[k++] = '=';
    if (i + 2 < n) out[k++] = abc[v & 63];
    else if (!url) out[k++] = '=';
  }
  out[k] = 0;
  return out;
}

// The desktop app's userData `udir` made as Electron makes it: `Local State` with its DPAPI-sealed key, and
// sealed\<key> holding `value` sealed for `user`.
static uint8_t g_key[32];
static void desktop_app(const char *udir) {
  CreateDirectoryA(udir, NULL);
  char p[MAX_PATH];
  for (int i = 0; i < 32; i++) g_key[i] = (uint8_t)(i * 7 + 3);
  DATA_BLOB in = {32, g_key}, out = {0, NULL};
  CHECK(CryptProtectData(&in, NULL, NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &out), "the key not sealed with DPAPI");
  uint8_t *dp = (uint8_t *)malloc(out.cbData + 5);
  memcpy(dp, "DPAPI", 5);
  memcpy(dp + 5, out.pbData, out.cbData);
  char *enc = b64(dp, out.cbData + 5, 0);
  LocalFree(out.pbData);
  free(dp);
  char state[2048];
  snprintf(state, sizeof state, "{\"os_crypt\":{\"encrypted_key\":\"%s\"}}", enc);
  free(enc);
  snprintf(p, sizeof p, "%s\\Local State", udir);
  put_file(p, state, strlen(state));
  snprintf(p, sizeof p, "%s\\sealed", udir);
  CreateDirectoryA(p, NULL);
}

static void seal_file(const char *udir, const char *key, int user, const uint8_t *value, size_t vn) {
  char *v = b64(value, vn, 1);
  char plain[256];
  int pn = snprintf(plain, sizeof plain, "%d:%s", user, v);
  free(v);
  uint8_t nonce[12];
  for (int i = 0; i < 12; i++) nonce[i] = (uint8_t)(0xA0 + i);
  uint8_t text[256], tag[16];
  BCRYPT_ALG_HANDLE alg = NULL;
  BCRYPT_KEY_HANDLE k = NULL;
  ULONG got = 0;
  BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO info;
  BCRYPT_INIT_AUTH_MODE_INFO(info);
  info.pbNonce = nonce;
  info.cbNonce = 12;
  info.pbTag = tag;
  info.cbTag = 16;
  int ok = BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(&alg, BCRYPT_AES_ALGORITHM, NULL, 0)) &&
           BCRYPT_SUCCESS(BCryptSetProperty(alg, BCRYPT_CHAINING_MODE, (PUCHAR)BCRYPT_CHAIN_MODE_GCM, (ULONG)sizeof BCRYPT_CHAIN_MODE_GCM, 0)) &&
           BCRYPT_SUCCESS(BCryptGenerateSymmetricKey(alg, &k, NULL, 0, g_key, 32, 0)) &&
           BCRYPT_SUCCESS(BCryptEncrypt(k, (PUCHAR)plain, (ULONG)pn, &info, NULL, 0, text, sizeof text, &got, 0));
  CHECK(ok, "not sealed as Electron seals");
  if (k) BCryptDestroyKey(k);
  if (alg) BCryptCloseAlgorithmProvider(alg, 0);
  uint8_t blob[512];
  size_t n = 0;
  memcpy(blob, "SFS1", 4), n = 4;
  blob[n++] = (uint8_t)user;
  memcpy(blob + n, "v10", 3), n += 3;
  memcpy(blob + n, nonce, 12), n += 12;
  memcpy(blob + n, text, got), n += got;
  memcpy(blob + n, tag, 16), n += 16;
  WCHAR name[256];
  es_name(key, name, 256);
  char p[MAX_PATH];
  snprintf(p, sizeof p, "%s\\sealed\\%ls", udir, name);
  put_file(p, blob, n);
}

static const char *overlap_key;
static void delete_overlap(void) { pion_core_secure_delete(13, overlap_key, (int64_t)strlen(overlap_key)); }

int main(void) {
  woken = CreateEventA(NULL, FALSE, FALSE, NULL);
  char root[MAX_PATH], udir[MAX_PATH], data[MAX_PATH], p[MAX_PATH];
  GetTempPathA(MAX_PATH, root);
  snprintf(udir, sizeof udir, "%score-secure-win-%lu", root, (unsigned long)GetCurrentProcessId());
  snprintf(data, sizeof data, "%s\\core", udir);
  CreateDirectoryA(udir, NULL);
  CreateDirectoryA(data, NULL);

  pion_core_secure_get(100, KEY("k"), 0, KEY(""));
  taken t = take_one(100);
  CHECK(t.kind == 2 && !strcmp(t.text, CS_NO_DIR), "get before open: %s", t.text);
  CHECK(pion_core_secure_open(KEY(data)) == 1, "open");

  const uint8_t value[] = {1, 2, 3, 250, 0, 7};
  pion_core_secure_set(1, KEY("secure-test"), 0, value, sizeof value);
  t = take_one(1);
  CHECK(t.kind == 0, "set: %s", t.text);
  snprintf(p, sizeof p, "%s\\secure\\7365637572652d74657374", data);
  CHECK(file_there(p), "not kept as a file named by its hex");
  pion_core_secure_get(2, KEY("secure-test"), 0, KEY(""));
  t = take_one(2);
  CHECK(t.kind == 1 && t.blen == sizeof value && !memcmp(t.bytes, value, sizeof value), "get: %d %s", t.kind, t.text);
  const char keys[] = "secure-test\0secure-test-missing\0";
  pion_core_secure_get_many(3, keys, sizeof keys - 1, 0, KEY(""));
  t = take_one(3);
  CHECK(t.kind == 1 && !strcmp(t.text, "{\"sizes\":[6,-1]}"), "getMany: %s", t.text);
  pion_core_secure_set(4, KEY("k\nuser"), 0, value, sizeof value);
  t = take_one(4);
  CHECK(t.kind == 2 && !strcmp(t.text, "secure.set: bad key"), "set of a key with \\n: %s", t.text);
  pion_core_secure_delete(5, KEY("secure-test"));
  t = take_one(5);
  CHECK(t.kind == 0, "delete: %s", t.text);
  pion_core_secure_get(6, KEY("secure-test"), 0, KEY(""));
  t = take_one(6);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "get after delete: %s", t.text);

  // the desktop app's: taken once and kept here again
  const uint8_t seed[] = {42, 43, 44, 45};
  desktop_app(udir);
  seal_file(udir, "lock-seed", 0, seed, sizeof seed);
  pion_core_secure_get(7, KEY("lock-seed"), 0, KEY(""));
  t = take_one(7);
  CHECK(t.kind == 1 && t.blen == sizeof seed && !memcmp(t.bytes, seed, sizeof seed), "the desktop app's key not taken: %d %s", t.kind, t.text);
  snprintf(p, sizeof p, "%s\\secure\\6c6f636b2d73656564", data);
  CHECK(file_there(p), "the desktop app's key not kept here again");
  // sealed for the other `user`: not taken as the person's
  ResetEvent(woken);
  pion_core_secure_get_many(8, "lock-seed\0", 10, 1, KEY("test"));
  // (answered on the person's thread: taken once it woke the core)
  WaitForSingleObject(woken, INFINITE);
  t = take_one(8);
  CHECK(t.kind == 1 && !strcmp(t.text, "{\"sizes\":[-1]}"), "a `false` key taken as the person's: %s", t.text);
  // deleted: never brought back from the desktop app's file, left as it is, also after another open
  pion_core_secure_delete(9, KEY("lock-seed"));
  t = take_one(9);
  CHECK(t.kind == 0, "delete: %s", t.text);
  pion_core_secure_get(10, KEY("lock-seed"), 0, KEY(""));
  t = take_one(10);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "deleted, brought back: %s", t.text);
  CHECK(pion_core_secure_open(KEY(data)) == 1, "open again");
  pion_core_secure_get(11, KEY("lock-seed"), 0, KEY(""));
  t = take_one(11);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "deleted, brought back after another open: %s", t.text);
  // a migration overlapped by a delete keeps nothing
  seal_file(udir, "lock-overlap", 0, seed, sizeof seed);
  overlap_key = "lock-overlap";
  before_write_back = delete_overlap;
  pion_core_secure_get(12, KEY("lock-overlap"), 0, KEY(""));
  t = take_next(13, 0);
  CHECK(t.kind == 0, "the overlapping delete: %s", t.text);
  t = take_one(12);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "a migration overlapped by a delete took the key: %d %s", t.kind, t.text);
  snprintf(p, sizeof p, "%s\\secure\\6c6f636b2d6f7665726c6170", data);
  CHECK(!file_there(p), "a migration overlapped by a delete kept the key");
  CHECK(pion_core_secure_open(KEY(data)) == 1, "open again");
  pion_core_secure_get(14, KEY("lock-overlap"), 0, KEY(""));
  t = take_one(14);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "the overlapped key came back after another open: %s", t.text);

  // the desktop app's file there that does not open is an error, never none (taken as none, a caller would make a key
  // anew in place of the person's); only no file, or one kept with the other `user`, is none
  seal_file(udir, "lock-other", 1, seed, sizeof seed);
  pion_core_secure_get(20, KEY("lock-other"), 0, KEY(""));
  t = take_one(20);
  CHECK(t.kind == 0 && !strcmp(t.text, "{\"none\":true}"), "a file kept as the person's not none for the other: %d %s", t.kind, t.text);
  WCHAR wname[256];
  char sealed_path[MAX_PATH];
  es_name("lock-broken", wname, 256);
  snprintf(sealed_path, sizeof sealed_path, "%s\\sealed\\%ls", udir, wname);
  const char *broken[] = {"SFS1", "SFS1\0v10 not sealed at all, just words", "not a sealed file", "SFS1\x07v10"};
  const size_t broken_n[] = {4, 38, 17, 8};
  for (int i = 0; i < 4; i++) {
    put_file(sealed_path, broken[i], broken_n[i]);
    pion_core_secure_get(21 + i, KEY("lock-broken"), 0, KEY(""));
    t = take_one(21 + i);
    CHECK(t.kind == 2, "broken sealed file %d taken as %s", i, t.text);
  }
  // cut short, and changed: its GCM tag does not hold
  seal_file(udir, "lock-broken", 0, seed, sizeof seed);
  {
    FILE *f = fopen(sealed_path, "rb");
    uint8_t blob[512];
    size_t n = f ? fread(blob, 1, sizeof blob, f) : 0;
    if (f) fclose(f);
    put_file(sealed_path, blob, n - 1);
    pion_core_secure_get(25, KEY("lock-broken"), 0, KEY(""));
    t = take_one(25);
    CHECK(t.kind == 2, "a sealed file cut short taken as %s", t.text);
    blob[n - 20] ^= 0x5a;
    put_file(sealed_path, blob, n);
    pion_core_secure_get(26, KEY("lock-broken"), 0, KEY(""));
    t = take_one(26);
    CHECK(t.kind == 2, "a changed sealed file taken as %s", t.text);
    // its outer `user` byte changed to the one asked for: the inner one says otherwise
    blob[n - 20] ^= 0x5a;
    blob[4] = 1;
    put_file(sealed_path, blob, n);
    ResetEvent(woken);
    pion_core_secure_get_many(27, "lock-broken\0", 12, 1, KEY("test"));
    WaitForSingleObject(woken, INFINITE);
    t = take_one(27);
    CHECK(t.kind == 2, "a sealed file whose outer user byte was changed taken as %s", t.text);
    // the same flip (0 → 1) asked as it was kept (`false`): the key is there, never none
    pion_core_secure_get(30, KEY("lock-broken"), 0, KEY(""));
    t = take_one(30);
    CHECK(t.kind == 2, "outer user byte 0 → 1 taken as %s for `false`", t.text);
  }
  // an empty value kept ("0:"): read as empty, not as a file that does not open
  seal_file(udir, "lock-empty", 0, seed, 0);
  pion_core_secure_get(31, KEY("lock-empty"), 0, KEY(""));
  t = take_one(31);
  CHECK(t.kind == 1 && t.blen == 0, "an empty value kept: %d %s", t.kind, t.text);
  // a directory in the sealed file's place
  DeleteFileA(sealed_path);
  CreateDirectoryA(sealed_path, NULL);
  pion_core_secure_get(28, KEY("lock-broken"), 0, KEY(""));
  t = take_one(28);
  CHECK(t.kind == 2, "a directory in the sealed file's place taken as %s", t.text);
  RemoveDirectoryA(sealed_path);
  // a whole sealed file, its key not had (`Local State` gone)
  seal_file(udir, "lock-broken", 0, seed, sizeof seed);
  snprintf(p, sizeof p, "%s\\Local State", udir);
  DeleteFileA(p);
  pion_core_secure_get(29, KEY("lock-broken"), 0, KEY(""));
  t = take_one(29);
  CHECK(t.kind == 2, "a sealed file whose key is not had taken as %s", t.text);
  snprintf(p, sizeof p, "%s\\secure\\6c6f636b2d62726f6b656e", data);
  CHECK(!file_there(p), "a sealed file that does not open was kept here");

  // a call made before a close is dropped
  uint64_t old = cs_now_gen();
  pion_core_secure_close();
  cs_answer(old, 15, "{}", NULL, NULL, 0, 0);
  int64_t left = 0;
  CHECK(pion_core_secure_take(&left) == NULL, "an answer from before close");

  SHFILEOPSTRUCTA op;
  memset(&op, 0, sizeof op);
  char from[MAX_PATH + 2];
  memset(from, 0, sizeof from);
  snprintf(from, MAX_PATH, "%s", udir);
  op.wFunc = FO_DELETE;
  op.pFrom = from;
  op.fFlags = FOF_NO_UI;
  SHFileOperationA(&op);
  printf("core_secure_win_test: %s\n", bad ? "FAILED" : "ok");
  return bad;
}
