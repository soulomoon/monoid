// Standalone C11 unit & OS fault-injection test for `updater_sys`.
// Exercises exclusive locks, atomic durable writes, streaming SHA-256, rotating logs,
// process spawn/wait, and (on macOS) APFS RENAME_SWAP + bundle verification + quarantine strip.
#if !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#include "updater_sys.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifndef _WIN32
#include <sys/stat.h>
#include <unistd.h>
#endif

static void check(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "FAIL: %s\n", msg);
    exit(1);
  }
}

#ifdef __APPLE__
static void check_err(int cond, const char *msg, const char *err) {
  if (!cond) {
    fprintf(stderr, "FAIL: %s (err=%s)\n", msg, (err && err[0]) ? err : "<empty>");
    exit(1);
  }
}
#endif

int main(void) {
  char root[512];
  snprintf(root, sizeof root, "/tmp/updater-sys-test-%lld", (long long)up_pid());
  check(up_rm_rf(root) == 0, "clean initial root");
  check(up_mkdir_p(root) == 0, "mkdir_p root");
  check(up_is_dir(root) == 1, "root is dir");

  // 1. Atomic write + read + streaming SHA-256
  char fpath[600];
  snprintf(fpath, sizeof fpath, "%s/sub/state.json", root);
  const char *payload = "{\"build\":12646}";
  check(up_write_file_atomic(fpath, payload, (int64_t)strlen(payload)) == 0, "write_file_atomic");
  int64_t rlen = 0;
  char *got = up_read_file(fpath, &rlen);
  check(got != NULL && rlen == (int64_t)strlen(payload) && strcmp(got, payload) == 0, "read_file matches");
  up_free(got);

  // Known SHA-256 of "abc"
  char abc_path[600];
  snprintf(abc_path, sizeof abc_path, "%s/abc.txt", root);
  check(up_write_file_atomic(abc_path, "abc", 3) == 0, "write abc");
  int64_t hlen = 0;
  char *hex = up_file_sha256(abc_path, &hlen);
  check(hex != NULL && hlen == 64 &&
            strcmp(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") == 0,
        "streaming sha256 matches FIPS 180-4");
  up_free(hex);

  // 2. Cross-process / same-process exclusive lock contention
  char lpath[600];
  snprintf(lpath, sizeof lpath, "%s/updater.lock", root);
  int64_t lk1 = up_lock_try(lpath);
  check(lk1 > 0, "first lock acquired");
  int64_t lk2 = up_lock_try(lpath);
  check(lk2 == 0, "second concurrent lock reports busy");
  check(up_lock_release(lk1) == 0, "first lock released");
  int64_t lk3 = up_lock_try(lpath);
  check(lk3 > 0, "lock re-acquired after release");
  check(up_lock_release(lk3) == 0, "third lock released");

  // 3. Persistent log append
  char logp[600];
  snprintf(logp, sizeof logp, "%s/logs/updater.log", root);
  check(up_log_append(logp, "test line 1", 11) == 0, "log_append 1");
  check(up_log_append(logp, "test line 2", 11) == 0, "log_append 2");
  check(up_file_size(logp) > 20, "log file non-empty");

  // 4. Random hex + OS version
  int64_t rhex_len = 0;
  char *rhex = up_random_hex(16, &rhex_len);
  check(rhex != NULL && rhex_len == 32, "random_hex 16 bytes -> 32 hex chars");
  up_free(rhex);
  int64_t vlen = 0;
  char *osv = up_os_version(&vlen);
  check(osv != NULL && vlen > 0, "os_version non-empty");
  up_free(osv);

  // 5. Spawn + wait + exec-failure reporting + zombie reap + terminate_pid + setenv
  const char av[] = "/bin/sh\0-c\0exit 0\0";
  int32_t ec = -1;
  char err[256] = "";
  check(up_spawn_wait("/bin/sh", av, (int64_t)sizeof(av) - 1, root, 5000, &ec, err, sizeof err) == 0 && ec == 0,
        "spawn_wait exit 0");

  // setenv / getenv round-trip
  check(up_setenv("STILLFAIL_TEST_VAR", "ok-42") == 0, "setenv succeeds");
  int64_t elen = 0;
  char *eval = up_getenv("STILLFAIL_TEST_VAR", &elen);
  check(eval != NULL && elen == 5 && strcmp(eval, "ok-42") == 0, "getenv sees setenv value");
  up_free(eval);

  // Non-existent executable must fail immediately via CLOEXEC exec-error pipe
  const char bad_av[] = "/no/such/updater-bin-xyz\0";
  err[0] = '\0';
  check(up_spawn_detached("/no/such/updater-bin-xyz", bad_av, (int64_t)sizeof(bad_av) - 1, root, err, sizeof err) < 0,
        "spawn_detached reports exec failure immediately");

  // Zombie child must be reaped by up_pid_alive so immediate crash returns dead quickly
  const char fast_av[] = "/bin/sh\0-c\0exit 7\0";
  int64_t fast_pid = up_spawn_detached("/bin/sh", fast_av, (int64_t)sizeof(fast_av) - 1, root, err, sizeof err);
  check(fast_pid > 0, "spawn fast-exiting child");
  int reaped = 0;
  for (int i = 0; i < 40; i++) {
    if (up_pid_alive(fast_pid) == 0) { reaped = 1; break; }
    up_sleep_ms(25);
  }
  check(reaped == 1, "up_pid_alive reaps zombie child and reports dead");

  // Hung child terminated cleanly by up_terminate_pid
  const char hang_av[] = "/bin/sh\0-c\0sleep 30\0";
  int64_t hang_pid = up_spawn_detached("/bin/sh", hang_av, (int64_t)sizeof(hang_av) - 1, root, err, sizeof err);
  check(hang_pid > 0 && up_pid_alive(hang_pid) == 1, "spawn hung child");
  check(up_terminate_pid(hang_pid, 1000) == 1, "up_terminate_pid terminates hung child");
  check(up_pid_alive(hang_pid) == 0, "terminated child is no longer alive");

  // 6. Atomic directory exchange (APFS RENAME_SWAP on macOS; renameat2 RENAME_EXCHANGE on Linux)
  char dirA[600], dirB[600], fileA[650], fileB[650];
  snprintf(dirA, sizeof dirA, "%s/appA", root);
  snprintf(dirB, sizeof dirB, "%s/appB", root);
  snprintf(fileA, sizeof fileA, "%s/marker", dirA);
  snprintf(fileB, sizeof fileB, "%s/marker", dirB);
  check(up_write_file_atomic(fileA, "OLD", 3) == 0, "write OLD marker");
  check(up_write_file_atomic(fileB, "NEW", 3) == 0, "write NEW marker");
  check(up_same_volume(dirA, dirB) == 1, "same_volume true");
  err[0] = '\0';
  int32_t sw = up_atomic_swap(dirA, dirB, err, sizeof err);
  check(sw == 0, "atomic_swap succeeded");
  char *afterA = up_read_file(fileA, &rlen);
  char *afterB = up_read_file(fileB, &rlen);
  check(afterA && strcmp(afterA, "NEW") == 0, "dirA now contains NEW");
  check(afterB && strcmp(afterB, "OLD") == 0, "dirB now contains OLD");
  up_free(afterA);
  up_free(afterB);

#ifdef __APPLE__
  // 7. macOS bundle verification tests (LSMinimumSystemVersion, missing exec, valid unsigned bundle)
  char appOld[600], appNew[600], plistOld[660], plistNew[660], exeOld[660], exeNew[660];
  snprintf(appOld, sizeof appOld, "%s/Old.app", root);
  snprintf(appNew, sizeof appNew, "%s/New.app", root);
  snprintf(plistOld, sizeof plistOld, "%s/Contents/Info.plist", appOld);
  snprintf(plistNew, sizeof plistNew, "%s/Contents/Info.plist", appNew);
  snprintf(exeOld, sizeof exeOld, "%s/Contents/MacOS/stillfail", appOld);
  snprintf(exeNew, sizeof exeNew, "%s/Contents/MacOS/stillfail", appNew);

  const char *p_old =
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
      "<plist version=\"1.0\"><dict>"
      "<key>CFBundleIdentifier</key><string>fail.still.test</string>"
      "<key>CFBundleVersion</key><string>100</string>"
      "<key>CFBundleExecutable</key><string>stillfail</string>"
      "<key>LSMinimumSystemVersion</key><string>13.0</string>"
      "</dict></plist>\n";
  const char *p_bad_os =
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
      "<plist version=\"1.0\"><dict>"
      "<key>CFBundleIdentifier</key><string>fail.still.test</string>"
      "<key>CFBundleVersion</key><string>101</string>"
      "<key>CFBundleExecutable</key><string>stillfail</string>"
      "<key>LSMinimumSystemVersion</key><string>99.0</string>"
      "</dict></plist>\n";
  const char *p_good =
      "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
      "<plist version=\"1.0\"><dict>"
      "<key>CFBundleIdentifier</key><string>fail.still.test</string>"
      "<key>CFBundleVersion</key><string>101</string>"
      "<key>CFBundleExecutable</key><string>stillfail</string>"
      "<key>LSMinimumSystemVersion</key><string>13.0</string>"
      "</dict></plist>\n";

  check(up_write_file_atomic(plistOld, p_old, (int64_t)strlen(p_old)) == 0, "write old plist");
  check(up_write_file_atomic(exeOld, "#!/bin/sh\nexit 0\n", 17) == 0, "write old exe");
  chmod(exeOld, 0755);

  // Reject LSMinimumSystemVersion > current macOS
  check(up_write_file_atomic(plistNew, p_bad_os, (int64_t)strlen(p_bad_os)) == 0, "write bad-os plist");
  check(up_write_file_atomic(exeNew, "#!/bin/sh\nexit 0\n", 17) == 0, "write new exe");
  chmod(exeNew, 0755);
  check(up_mac_verify_bundle(appNew, appOld, 101, 100, 0, err, sizeof err) < 0,
        "LSMinimumSystemVersion 99.0 rejected");

  // Reject missing executable (+x deleted, simulating TemporaryItems partial purge!)
  check(up_write_file_atomic(plistNew, p_good, (int64_t)strlen(p_good)) == 0, "write good plist");
  unlink(exeNew);
  check(up_mac_verify_bundle(appNew, appOld, 101, 100, 0, err, sizeof err) < 0,
        "deleted CFBundleExecutable rejected before swap");

  // Restore +x -> passes unsigned verification and mac_bundle_build reads CFBundleVersion
  check(up_write_file_atomic(exeNew, "#!/bin/sh\nexit 0\n", 17) == 0, "restore new exe");
  chmod(exeNew, 0755);
  check(up_mac_bundle_build(appOld) == 100, "mac_bundle_build reads CFBundleVersion 100");
  check(up_mac_bundle_build(appNew) == 101, "mac_bundle_build reads CFBundleVersion 101");
  err[0] = '\0';
  check(up_mac_verify_bundle(appNew, appOld, 101, 100, 0, err, sizeof err) == 0,
        "valid staged bundle passes verification");
  check(up_strip_quarantine(appNew) == 0, "strip_quarantine succeeds");

  // Real Security.framework codesign tests (require_signed=1) — never silently skipped!
  char sign_cmd[1600];
  snprintf(sign_cmd, sizeof sign_cmd, "codesign --force --deep -s - '%s' >/dev/null 2>&1 && codesign --force --deep -s - '%s' >/dev/null 2>&1", appOld, appNew);
  check(system(sign_cmd) == 0, "codesign ad-hoc test fixtures succeeded");
  // 1. Ad-hoc signed New.app passes strict + nested SecStaticCodeCheckValidity against its own signature
  err[0] = '\0';
  check_err(up_mac_verify_bundle(appNew, NULL, 101, 100, 1, err, sizeof err) == 0,
            "ad-hoc signed bundle passes SecStaticCodeCheckValidity (require_signed=1)", err);
  // 2. Different ad-hoc cdhash between Old.app and New.app MUST be rejected by target Designated Requirement check
  err[0] = '\0';
  check_err(up_mac_verify_bundle(appNew, appOld, 101, 100, 1, err, sizeof err) < 0,
            "mismatched target designated requirement rejects different ad-hoc signer", err);
  // 3. Tamper executable after signing -> Security.framework MUST reject!
  check(up_write_file_atomic(exeNew, "#!/bin/sh\n# tampered\nexit 0\n", 28) == 0, "tamper signed exe");
  chmod(exeNew, 0755);
  err[0] = '\0';
  check_err(up_mac_verify_bundle(appNew, NULL, 101, 100, 1, err, sizeof err) < 0,
            "tampered signed bundle rejected by SecStaticCodeCheckValidity", err);
#endif

  check(up_rm_rf(root) == 0, "cleanup root");
  printf("updater_sys_test: ALL PASS\n");
  return 0;
}
