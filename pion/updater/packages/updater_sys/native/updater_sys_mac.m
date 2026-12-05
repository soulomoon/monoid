// macOS-specific OS primitives for `updater_sys`:
// - Single-syscall APFS `renameatx_np(..., RENAME_SWAP)` atomic bundle exchange
// - Same-volume check (`statfs` / `st_dev`)
// - Full `.app` bundle pre-swap verification (`Info.plist`, `CFBundleIdentifier`, `CFBundleVersion`,
//   `LSMinimumSystemVersion`, `CFBundleExecutable` + `X_OK`, `SecStaticCodeCheckValidity` strict/nested/all-arch)
// - Recursive `com.apple.quarantine` xattr cleanup
// - `SecTranslocate` original path resolution
// - Native `NSURLSession` resumable Range HTTPS download
// - `/usr/bin/open` launch (zero shell interpolation)
#ifdef __APPLE__

#import <AppKit/AppKit.h>
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include "updater_sys.h"

#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/param.h>
#include <sys/stat.h>
#include <sys/xattr.h>
#include <unistd.h>

static void mac_set_err(char *buf, int64_t cap, const char *msg) {
  if (!buf || cap <= 0) return;
  snprintf(buf, (size_t)cap, "%s", msg ? msg : "");
}

static void mac_fsync_parent(const char *path) {
  const char *slash = strrchr(path, '/');
  if (!slash) return;
  size_t dn = (slash == path) ? 1 : (size_t)(slash - path);
  char *dir = (char *)malloc(dn + 1);
  if (!dir) return;
  memcpy(dir, path, dn);
  dir[dn] = '\0';
  int dfd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (dfd >= 0) {
    (void)fsync(dfd);
    close(dfd);
  }
  free(dir);
}

char *up_os_version(int64_t *out_len) {
  @autoreleasepool {
    NSOperatingSystemVersion v = NSProcessInfo.processInfo.operatingSystemVersion;
    NSString *s = [NSString stringWithFormat:@"%ld.%ld.%ld",
                   (long)v.majorVersion, (long)v.minorVersion, (long)v.patchVersion];
    const char *u = s.UTF8String;
    size_t n = strlen(u);
    char *out = (char *)malloc(n + 1);
    if (!out) {
      if (out_len) *out_len = 0;
      return NULL;
    }
    memcpy(out, u, n + 1);
    if (out_len) *out_len = (int64_t)n;
    return out;
  }
}

static int mac_statfs_existing(const char *path, struct statfs *out) {
  if (!path || !*path) return -1;
  if (statfs(path, out) == 0) return 0;
  // Walk up to nearest existing parent directory
  size_t len = strlen(path);
  char *cur = (char *)malloc(len + 1);
  if (!cur) return -1;
  memcpy(cur, path, len + 1);
  while (1) {
    char *sl = strrchr(cur, '/');
    if (!sl) break;
    if (sl == cur) {
      cur[1] = '\0';
      int rc = statfs(cur, out);
      free(cur);
      return rc;
    }
    *sl = '\0';
    if (statfs(cur, out) == 0) {
      free(cur);
      return 0;
    }
  }
  free(cur);
  return -1;
}

int32_t up_same_volume(const char *path_a, const char *path_b) {
  struct statfs a, b;
  if (mac_statfs_existing(path_a, &a) != 0 || mac_statfs_existing(path_b, &b) != 0) return 0;
  return (a.f_fsid.val[0] == b.f_fsid.val[0] && a.f_fsid.val[1] == b.f_fsid.val[1]) ? 1 : 0;
}

int32_t up_atomic_swap(const char *path_a, const char *path_b, char *err_buf, int64_t err_cap) {
  if (!path_a || !*path_a || !path_b || !*path_b) {
    mac_set_err(err_buf, err_cap, "empty path for atomic swap");
    return -EINVAL;
  }
  if (renameatx_np(AT_FDCWD, path_a, AT_FDCWD, path_b, RENAME_SWAP) == 0) {
    mac_fsync_parent(path_a);
    mac_fsync_parent(path_b);
    return 0;
  }
  int e = errno;
  mac_set_err(err_buf, err_cap, strerror(e));
  return -e;
}

static void strip_quarantine_tree(const char *path) {
  (void)removexattr(path, "com.apple.quarantine", XATTR_NOFOLLOW);
  struct stat st;
  if (lstat(path, &st) != 0 || !S_ISDIR(st.st_mode)) return;
  DIR *d = opendir(path);
  if (!d) return;
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    size_t plen = strlen(path), nlen = strlen(ent->d_name);
    char *child = (char *)malloc(plen + nlen + 2);
    if (!child) continue;
    memcpy(child, path, plen);
    child[plen] = '/';
    memcpy(child + plen + 1, ent->d_name, nlen + 1);
    strip_quarantine_tree(child);
    free(child);
  }
  closedir(d);
}

int32_t up_strip_quarantine(const char *path) {
  if (!path || !*path) return -EINVAL;
  strip_quarantine_tree(path);
  return 0;
}

char *up_resolve_translocated(const char *bundle_path, int64_t *out_len) {
  if (out_len) *out_len = 0;
  if (!bundle_path || !*bundle_path) return NULL;
  @autoreleasepool {
    static Boolean (*is_translocated)(CFURLRef, bool *, CFErrorRef *);
    static CFURLRef (*original_of)(CFURLRef, CFErrorRef *);
    static dispatch_once_t once;
    dispatch_once(&once, ^{
      void *sec = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_LAZY);
      if (!sec) return;
      is_translocated = dlsym(sec, "SecTranslocateIsTranslocatedURL");
      original_of = dlsym(sec, "SecTranslocateCreateOriginalPathForURL");
    });
    NSURL *u = [NSURL fileURLWithPath:@(bundle_path)];
    NSURL *resolved = u;
    bool moved = false;
    if (is_translocated && original_of && is_translocated((__bridge CFURLRef)u, &moved, NULL) && moved) {
      CFURLRef orig = original_of((__bridge CFURLRef)u, NULL);
      if (orig) resolved = (NSURL *)CFBridgingRelease(orig);
    }
    NSString *pathStr = resolved.path.stringByResolvingSymlinksInPath.stringByStandardizingPath;
    char canon[PATH_MAX];
    const char *p = (pathStr.length && realpath(pathStr.fileSystemRepresentation, canon)) ? canon : pathStr.UTF8String;
    size_t n = strlen(p);
    while (n > 1 && p[n - 1] == '/') n--;
    char *out = (char *)malloc(n + 1);
    if (!out) return NULL;
    memcpy(out, p, n);
    out[n] = '\0';
    if (out_len) *out_len = (int64_t)n;
    return out;
  }
}

static int parse_ver_tuple(const char *s, long out[4]) {
  out[0] = out[1] = out[2] = out[3] = 0;
  if (!s || !*s) return -1;
  int idx = 0;
  const char *p = s;
  while (*p && idx < 4) {
    if (*p < '0' || *p > '9') return -1;
    long v = 0;
    while (*p >= '0' && *p <= '9') {
      v = v * 10 + (*p - '0');
      if (v > 1000000L) return -1;
      p++;
    }
    out[idx++] = v;
    if (*p == '.') {
      p++;
      if (!*p) return -1;
    } else if (*p != '\0') {
      return -1;
    }
  }
  return idx > 0 ? 0 : -1;
}

int32_t up_mac_verify_bundle(
    const char *staged_app,
    const char *target_app,
    int64_t expected_build,
    int64_t prev_build,
    int32_t require_signed,
    char *err_buf,
    int64_t err_cap) {
  if (!staged_app || !*staged_app) {
    mac_set_err(err_buf, err_cap, "staged_app path is empty");
    return -EINVAL;
  }
  @autoreleasepool {
    NSString *stagedPath = @(staged_app);
    NSString *plistPath = [stagedPath stringByAppendingPathComponent:@"Contents/Info.plist"];
    NSDictionary *info = [NSDictionary dictionaryWithContentsOfFile:plistPath];
    if (![info isKindOfClass:NSDictionary.class]) {
      mac_set_err(err_buf, err_cap, "staged bundle missing or unreadable Contents/Info.plist");
      return -ENOENT;
    }

    NSString *bundleId = info[@"CFBundleIdentifier"];
    if (![bundleId isKindOfClass:NSString.class] || bundleId.length == 0) {
      mac_set_err(err_buf, err_cap, "staged bundle missing CFBundleIdentifier");
      return -EINVAL;
    }

    if (target_app && *target_app && up_is_dir(target_app)) {
      NSString *targetPlist = [@(target_app) stringByAppendingPathComponent:@"Contents/Info.plist"];
      NSDictionary *tinfo = [NSDictionary dictionaryWithContentsOfFile:targetPlist];
      NSString *tid = [tinfo isKindOfClass:NSDictionary.class] ? tinfo[@"CFBundleIdentifier"] : nil;
      if ([tid isKindOfClass:NSString.class] && tid.length > 0 && ![tid isEqualToString:bundleId]) {
        snprintf(err_buf, (size_t)err_cap, "bundle id mismatch: staged=%s target=%s",
                 bundleId.UTF8String, tid.UTF8String);
        return -EINVAL;
      }
    }

    NSString *verStr = info[@"CFBundleVersion"];
    if (![verStr isKindOfClass:NSString.class] || verStr.length == 0) {
      mac_set_err(err_buf, err_cap, "staged bundle missing CFBundleVersion");
      return -EINVAL;
    }
    char *endptr = NULL;
    long long verNum = strtoll(verStr.UTF8String, &endptr, 10);
    if (!endptr || *endptr != '\0' || verNum <= 0) {
      snprintf(err_buf, (size_t)err_cap, "invalid CFBundleVersion: %s", verStr.UTF8String);
      return -EINVAL;
    }
    if (expected_build > 0 && (int64_t)verNum != expected_build) {
      snprintf(err_buf, (size_t)err_cap, "CFBundleVersion %lld != expected %lld",
               verNum, (long long)expected_build);
      return -EINVAL;
    }
    if (prev_build > 0 && (int64_t)verNum <= prev_build) {
      snprintf(err_buf, (size_t)err_cap, "CFBundleVersion %lld is not newer than %lld",
               verNum, (long long)prev_build);
      return -EINVAL;
    }

    // Check LSMinimumSystemVersion <= current macOS version
    NSString *minSys = info[@"LSMinimumSystemVersion"];
    if ([minSys isKindOfClass:NSString.class] && minSys.length > 0) {
      long reqV[4], curV[4];
      if (parse_ver_tuple(minSys.UTF8String, reqV) != 0) {
        snprintf(err_buf, (size_t)err_cap, "malformed LSMinimumSystemVersion: %s", minSys.UTF8String);
        return -EINVAL;
      }
      NSOperatingSystemVersion cur = NSProcessInfo.processInfo.operatingSystemVersion;
      curV[0] = (long)cur.majorVersion;
      curV[1] = (long)cur.minorVersion;
      curV[2] = (long)cur.patchVersion;
      curV[3] = 0;
      for (int i = 0; i < 4; i++) {
        if (curV[i] < reqV[i]) {
          snprintf(err_buf, (size_t)err_cap,
                   "macOS %ld.%ld.%ld is older than LSMinimumSystemVersion %s",
                   curV[0], curV[1], curV[2], minSys.UTF8String);
          return -ENOTSUP;
        }
        if (curV[i] > reqV[i]) break;
      }
    }

    // Check CFBundleExecutable exists and is executable (+x)
    NSString *exeName = info[@"CFBundleExecutable"];
    if (![exeName isKindOfClass:NSString.class] || exeName.length == 0 ||
        [exeName containsString:@"/"] || [exeName isEqualToString:@".."]) {
      mac_set_err(err_buf, err_cap, "staged bundle missing or invalid CFBundleExecutable");
      return -EINVAL;
    }
    NSString *exePath = [[stagedPath stringByAppendingPathComponent:@"Contents/MacOS"]
                         stringByAppendingPathComponent:exeName];
    if (!up_is_exec(exePath.UTF8String)) {
      snprintf(err_buf, (size_t)err_cap, "CFBundleExecutable missing or not executable: %s", exePath.UTF8String);
      return -ENOENT;
    }

    // Code signature verification (strict + nested + all architectures, matching target DR if present)
    if (require_signed) {
      NSURL *stagedURL = [NSURL fileURLWithPath:stagedPath];
      SecStaticCodeRef stagedCode = NULL;
      OSStatus st = SecStaticCodeCreateWithPath((__bridge CFURLRef)stagedURL, kSecCSDefaultFlags, &stagedCode);
      if (st != errSecSuccess || !stagedCode) {
        snprintf(err_buf, (size_t)err_cap, "SecStaticCodeCreateWithPath failed (%d)", (int)st);
        return -EACCES;
      }
      SecRequirementRef req = NULL;
      if (target_app && *target_app && up_is_dir(target_app)) {
        NSURL *targetURL = [NSURL fileURLWithPath:@(target_app)];
        SecStaticCodeRef targetCode = NULL;
        OSStatus tst = SecStaticCodeCreateWithPath((__bridge CFURLRef)targetURL, kSecCSDefaultFlags, &targetCode);
        if (tst == errSecSuccess && targetCode) {
          tst = SecCodeCopyDesignatedRequirement(targetCode, kSecCSDefaultFlags, &req);
          CFRelease(targetCode);
        }
        if (tst != errSecSuccess || !req) {
          CFRelease(stagedCode);
          snprintf(err_buf, (size_t)err_cap, "could not read target designated requirement (%d)", (int)tst);
          return -EACCES;
        }
      }
      st = SecStaticCodeCheckValidity(
          stagedCode,
          kSecCSCheckAllArchitectures | kSecCSCheckNestedCode | kSecCSStrictValidate,
          req);
      if (req) CFRelease(req);
      CFRelease(stagedCode);
      if (st != errSecSuccess) {
        snprintf(err_buf, (size_t)err_cap, "SecStaticCodeCheckValidity failed (%d)", (int)st);
        return -EACCES;
      }
    }

    return 0;
  }
}

int64_t up_mac_open_app(
    const char *app_path,
    const char *nonce,
    int64_t build,
    const char *state_dir,
    int64_t timeout_ms,
    char *err_buf,
    int64_t err_cap) {
  if (!app_path || !*app_path) {
    mac_set_err(err_buf, err_cap, "empty app path");
    return -EINVAL;
  }
  @autoreleasepool {
    NSURL *appURL = [NSURL fileURLWithPath:@(app_path)];
    NSWorkspaceOpenConfiguration *cfg = [NSWorkspaceOpenConfiguration configuration];
    cfg.createsNewApplicationInstance = YES;
    cfg.activates = YES;
    NSMutableDictionary<NSString *, NSString *> *env =
        [NSProcessInfo.processInfo.environment mutableCopy];
    if (!env) env = [NSMutableDictionary dictionary];
    if (nonce && *nonce) {
      env[@"STILLFAIL_UPDATER_NONCE"] = @(nonce);
    } else {
      [env removeObjectForKey:@"STILLFAIL_UPDATER_NONCE"];
    }
    if (build > 0) {
      env[@"STILLFAIL_UPDATER_BUILD"] = [NSString stringWithFormat:@"%lld", (long long)build];
    }
    if (state_dir && *state_dir) {
      env[@"STILLFAIL_UPDATER_STATE_DIR"] = @(state_dir);
    }
    cfg.environment = env;

    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block int64_t launchedPid = -EIO;
    __block NSString *errMsg = nil;
    [NSWorkspace.sharedWorkspace openApplicationAtURL:appURL
                                        configuration:cfg
                                    completionHandler:^(NSRunningApplication *app, NSError *error) {
      if (error || !app || app.processIdentifier <= 0) {
        errMsg = error ? error.localizedDescription : @"NSWorkspace returned no running application PID";
        launchedPid = -EIO;
      } else {
        launchedPid = (int64_t)app.processIdentifier;
      }
      dispatch_semaphore_signal(sem);
    }];
    int64_t wait_ms = timeout_ms > 0 ? timeout_ms : 8000;
    dispatch_time_t timeout = dispatch_time(DISPATCH_TIME_NOW, wait_ms * NSEC_PER_MSEC);
    if (dispatch_semaphore_wait(sem, timeout) != 0) {
      // LaunchServices accepted the launch request, but the app has not checked in yet
      // (e.g. Gatekeeper scan or pre-check-in work). Return 0 (launch pending) so the caller
      // continues waiting for the health receipt by nonce and terminates the bundle if needed.
      return 0;
    }
    if (launchedPid <= 0) {
      mac_set_err(err_buf, err_cap, errMsg ? errMsg.UTF8String : "NSWorkspace launch failed");
      return launchedPid < 0 ? launchedPid : -EIO;
    }
    return launchedPid;
  }
}

int32_t up_mac_terminate_bundle(const char *app_path, int64_t grace_ms) {
  if (!app_path || !*app_path) return 0;
  @autoreleasepool {
    int32_t killed = 0;
    int32_t failed = 0;
    pid_t self_pid = getpid();
    char resolved[PATH_MAX];
    const char *base = realpath(app_path, resolved) ? resolved : app_path;
    size_t blen = strlen(base);
    while (blen > 1 && base[blen - 1] == '/') blen--;

    // 1. Terminate any process (including pre-check-in / non-AppKit processes) whose executable
    // resides inside `<app_path>/`. Note: proc_listallpids(NULL, 0) returns PID count (not bytes).
    int npids = proc_listallpids(NULL, 0);
    if (npids <= 0) {
      failed = 1;
    } else {
      int cap = npids + 128;
      pid_t *pids = NULL;
      int count = -1;
      int complete = 0;
      for (int attempt = 0; attempt < 4; attempt++) {
        pid_t *next = (pid_t *)realloc(pids, (size_t)cap * sizeof(pid_t));
        if (!next) { free(pids); pids = NULL; count = -1; break; }
        pids = next;
        count = proc_listallpids(pids, cap * (int)sizeof(pid_t));
        if (count <= 0) break;
        if (count < cap) { complete = 1; break; }
        cap *= 2;
      }
      if (!pids || count <= 0 || !complete) {
        failed = 1;
      } else {
        for (int i = 0; i < count; i++) {
          pid_t p = pids[i];
          if (p <= 1 || p == self_pid) continue;
          char pbuf[PROC_PIDPATHINFO_MAXSIZE];
          int rlen = proc_pidpath(p, pbuf, sizeof pbuf);
          if (rlen > (int)blen && strncmp(pbuf, base, blen) == 0 && pbuf[blen] == '/') {
            if (up_terminate_pid((int64_t)p, grace_ms) == 1) killed++;
            else failed = 1;
          }
        }
      }
      free(pids);
    }

    // 2. Also terminate any checked-in NSRunningApplication matching this bundle's CFBundleIdentifier & bundleURL.
    NSString *plistPath = [@(base) stringByAppendingPathComponent:@"Contents/Info.plist"];
    NSDictionary *info = [NSDictionary dictionaryWithContentsOfFile:plistPath];
    NSString *bid = [info isKindOfClass:NSDictionary.class] ? info[@"CFBundleIdentifier"] : nil;
    if ([bid isKindOfClass:NSString.class] && bid.length > 0) {
      NSString *targetStd = [@(base) stringByStandardizingPath];
      for (NSRunningApplication *app in [NSRunningApplication runningApplicationsWithBundleIdentifier:bid]) {
        pid_t p = app.processIdentifier;
        if (p <= 1 || p == self_pid) continue;
        NSString *bpath = app.bundleURL.path.stringByStandardizingPath;
        if (!bpath || [bpath isEqualToString:targetStd]) {
          if (up_terminate_pid((int64_t)p, grace_ms) == 1) killed++;
          else failed = 1;
        }
      }
    }
    return failed ? -1 : killed;
  }
}

int32_t up_mac_pid_in_bundle(int64_t pid, const char *app_path) {
  if (pid <= 1 || !app_path || !*app_path) return 0;
  if (!up_pid_alive(pid)) return 0;
  @autoreleasepool {
    char resolved[PATH_MAX];
    const char *base = realpath(app_path, resolved) ? resolved : app_path;
    size_t blen = strlen(base);
    while (blen > 1 && base[blen - 1] == '/') blen--;
    char pbuf[PROC_PIDPATHINFO_MAXSIZE];
    int rlen = proc_pidpath((pid_t)pid, pbuf, sizeof pbuf);
    if (rlen > (int)blen && strncmp(pbuf, base, blen) == 0 && pbuf[blen] == '/') {
      return 1;
    }
    NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)pid];
    if (app && app.bundleURL.path.length > 0) {
      NSString *targetStd = [@(base) stringByStandardizingPath];
      NSString *bpath = app.bundleURL.path.stringByStandardizingPath;
      if ([bpath isEqualToString:targetStd]) return 1;
    }
    return 0;
  }
}

int32_t up_mac_bundle_running_count(const char *app_path) {
  if (!app_path || !*app_path) return 0;
  char resolved[PATH_MAX];
  const char *base = realpath(app_path, resolved) ? resolved : app_path;
  size_t blen = strlen(base);
  while (blen > 1 && base[blen - 1] == '/') blen--;
  pid_t self_pid = getpid();

  int npids = proc_listallpids(NULL, 0);
  if (npids <= 0) return -1;
  int cap = npids + 128;
  pid_t *pids = NULL;
  int count = -1;
  int complete = 0;
  for (int attempt = 0; attempt < 4; attempt++) {
    pid_t *next = (pid_t *)realloc(pids, (size_t)cap * sizeof(pid_t));
    if (!next) {
      free(pids);
      return -1;
    }
    pids = next;
    count = proc_listallpids(pids, (int)((size_t)cap * sizeof(pid_t)));
    if (count <= 0) break;
    if (count < cap) {
      complete = 1;
      break;
    }
    cap = count + 256;
  }
  if (!complete || count <= 0) {
    free(pids);
    return -1;
  }
  int32_t running = 0;
  for (int i = 0; i < count; i++) {
    pid_t p = pids[i];
    if (p <= 0 || p == self_pid) continue;
    char pbuf[PROC_PIDPATHINFO_MAXSIZE];
    int rlen = proc_pidpath(p, pbuf, sizeof pbuf);
    if (rlen > (int)blen && strncmp(pbuf, base, blen) == 0 && pbuf[blen] == '/') {
      if (up_pid_alive((int64_t)p)) running++;
    }
  }
  free(pids);
  return running;
}

// ---- Native NSURLSession resumable Range download ----

@interface UPFetchDelegate : NSObject <NSURLSessionDataDelegate>
@property(nonatomic, strong) NSFileHandle *outHandle;
@property(nonatomic) int64_t doneBytes;
@property(nonatomic) NSInteger statusCode;
@property(nonatomic, strong) NSError *netError;
@property(nonatomic, strong) dispatch_semaphore_t doneSem;
@end

@implementation UPFetchDelegate
- (void)URLSession:(NSURLSession *)session
          dataTask:(NSURLSessionDataTask *)task
didReceiveResponse:(NSURLResponse *)response
 completionHandler:(void (^)(NSURLSessionResponseDisposition))completionHandler {
  (void)session;
  (void)task;
  self.statusCode = [(NSHTTPURLResponse *)response statusCode];
  if (self.statusCode == 200) {
    [self.outHandle truncateFileAtOffset:0];
    self.doneBytes = 0;
  }
  completionHandler((self.statusCode == 200 || self.statusCode == 206)
                        ? NSURLSessionResponseAllow
                        : NSURLSessionResponseCancel);
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)task didReceiveData:(NSData *)data {
  (void)session;
  (void)task;
  [self.outHandle writeData:data];
  self.doneBytes += (int64_t)data.length;
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
  (void)session;
  (void)task;
  self.netError = error;
  dispatch_semaphore_signal(self.doneSem);
}
@end

static int mac_download_once(NSURL *url, NSString *partPath, int64_t expectedSize, BOOL *canRetry, char *err_buf, int64_t err_cap) {
  *canRetry = NO;
  NSFileManager *fm = NSFileManager.defaultManager;
  if (![fm fileExistsAtPath:partPath]) {
    [fm createFileAtPath:partPath contents:nil attributes:nil];
  }
  NSFileHandle *fh = [NSFileHandle fileHandleForWritingAtPath:partPath];
  if (!fh) {
    mac_set_err(err_buf, err_cap, "cannot open .part file for writing");
    return -EIO;
  }
  UPFetchDelegate *del = [UPFetchDelegate new];
  del.outHandle = fh;
  del.doneBytes = (int64_t)[fh seekToEndOfFile];
  del.doneSem = dispatch_semaphore_create(0);

  NSURLSessionConfiguration *cfg = NSURLSessionConfiguration.ephemeralSessionConfiguration;
  cfg.timeoutIntervalForRequest = 30;
  cfg.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
  NSURLSession *session = [NSURLSession sessionWithConfiguration:cfg delegate:del delegateQueue:nil];
  NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url];
  if (del.doneBytes > 0) {
    [req setValue:[NSString stringWithFormat:@"bytes=%lld-", (long long)del.doneBytes]
        forHTTPHeaderField:@"Range"];
  }
  [[session dataTaskWithRequest:req] resume];
  dispatch_semaphore_wait(del.doneSem, DISPATCH_TIME_FOREVER);
  [session finishTasksAndInvalidate];
  [fh synchronizeFile];
  [fh closeFile];

  if (del.statusCode == 416) {
    if (expectedSize > 0 && del.doneBytes == expectedSize) return 0;
    unlink(partPath.UTF8String);
    *canRetry = YES;
    snprintf(err_buf, (size_t)err_cap, "HTTP 416 with size %lld != expected %lld",
             (long long)del.doneBytes, (long long)expectedSize);
    return -EIO;
  }
  if (del.statusCode != 200 && del.statusCode != 206) {
    *canRetry = (del.statusCode == 0 || del.statusCode >= 500 || del.statusCode == 429);
    if (del.statusCode != 0) {
      snprintf(err_buf, (size_t)err_cap, "HTTP %ld", (long)del.statusCode);
    } else {
      mac_set_err(err_buf, err_cap, del.netError ? del.netError.localizedDescription.UTF8String : "network error");
    }
    return -EIO;
  }
  if (del.netError) {
    *canRetry = YES;
    mac_set_err(err_buf, err_cap, del.netError.localizedDescription.UTF8String);
    return -EIO;
  }
  if (expectedSize > 0 && del.doneBytes != expectedSize) {
    *canRetry = (del.doneBytes < expectedSize);
    snprintf(err_buf, (size_t)err_cap, "downloaded %lld of %lld bytes",
             (long long)del.doneBytes, (long long)expectedSize);
    return -EIO;
  }
  return 0;
}

int32_t up_http_download(
    const char *url_s,
    const char *dest_path,
    int64_t expected_size,
    char *err_buf,
    int64_t err_cap) {
  if (!url_s || !*url_s || !dest_path || !*dest_path) {
    mac_set_err(err_buf, err_cap, "invalid url or dest_path");
    return -EINVAL;
  }
  @autoreleasepool {
    NSURL *url = [NSURL URLWithString:@(url_s)];
    if (!url) {
      mac_set_err(err_buf, err_cap, "malformed URL");
      return -EINVAL;
    }
    NSString *dest = @(dest_path);
    NSString *part = [dest stringByAppendingString:@".part"];
    NSFileManager *fm = NSFileManager.defaultManager;
    [fm createDirectoryAtPath:dest.stringByDeletingLastPathComponent
        withIntermediateDirectories:YES attributes:nil error:NULL];
    int64_t have = up_file_size(part.UTF8String);
    if (expected_size > 0 && have > expected_size) {
      unlink(part.UTF8String);
    }
    int failures = 0;
    for (;;) {
      int64_t before = up_file_size(part.UTF8String);
      BOOL retry = NO;
      int rc = mac_download_once(url, part, expected_size, &retry, err_buf, err_cap);
      if (rc == 0) break;
      if (!retry) return rc;
      int64_t after = up_file_size(part.UTF8String);
      if (after > before) failures = 0;
      if (++failures >= 6) return rc;
      up_sleep_ms((int64_t)(1000 << (failures - 1)));
    }
    if (expected_size > 0 && up_file_size(part.UTF8String) != expected_size) {
      unlink(part.UTF8String);
      mac_set_err(err_buf, err_cap, "downloaded file size mismatch");
      return -EIO;
    }
    int32_t rr = up_rename(part.UTF8String, dest_path);
    if (rr != 0) {
      mac_set_err(err_buf, err_cap, "failed to move downloaded file into place");
      return rr;
    }
    return 0;
  }
}

int64_t up_mac_bundle_build(const char *app_path) {
  if (!app_path || !*app_path) return -1;
  @autoreleasepool {
    NSString *plistPath = [@(app_path) stringByAppendingPathComponent:@"Contents/Info.plist"];
    NSDictionary *info = [NSDictionary dictionaryWithContentsOfFile:plistPath];
    if (![info isKindOfClass:NSDictionary.class]) return -1;
    NSString *verStr = info[@"CFBundleVersion"];
    if (![verStr isKindOfClass:NSString.class] || verStr.length == 0) return -1;
    char *endptr = NULL;
    long long v = strtoll(verStr.UTF8String, &endptr, 10);
    if (!endptr || *endptr != '\0' || v <= 0) return -1;
    return (int64_t)v;
  }
}

#endif // __APPLE__
