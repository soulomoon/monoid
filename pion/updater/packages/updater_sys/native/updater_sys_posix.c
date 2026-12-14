// POSIX (macOS + Linux) OS primitives for `updater_sys`.
// Compiled on macOS and Linux; macOS-specific APFS/Security/NSURLSession functions live in `updater_sys_mac.m`.
#ifndef _WIN32

#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#if defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE
#endif

#include "updater_sys.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static void set_err(char *buf, int64_t cap, const char *msg) {
  if (!buf || cap <= 0) return;
  if (!msg) msg = "";
  snprintf(buf, (size_t)cap, "%s", msg);
}

int64_t up_pid(void) {
  return (int64_t)getpid();
}

int64_t up_ppid(void) {
  return (int64_t)getppid();
}

int64_t up_mono_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

void up_sleep_ms(int64_t ms) {
  if (ms <= 0) return;
  struct timespec req;
  req.tv_sec = (time_t)(ms / 1000LL);
  req.tv_nsec = (long)((ms % 1000LL) * 1000000LL);
  while (nanosleep(&req, &req) == -1 && errno == EINTR) {}
}

char *up_os_name(int64_t *out_len) {
#ifdef __APPLE__
  const char *s = "darwin";
#else
  const char *s = "linux";
#endif
  size_t n = strlen(s);
  char *out = (char *)malloc(n + 1);
  if (!out) {
    if (out_len) *out_len = 0;
    return NULL;
  }
  memcpy(out, s, n + 1);
  if (out_len) *out_len = (int64_t)n;
  return out;
}

#ifndef __APPLE__
char *up_os_version(int64_t *out_len) {
  struct utsname u;
  const char *rel = (uname(&u) == 0) ? u.release : "0.0";
  // Extract leading numeric dotted prefix (e.g. "6.12.118" from "6.12.118+deb13-amd64")
  size_t n = 0;
  while (rel[n] && ((rel[n] >= '0' && rel[n] <= '9') || rel[n] == '.')) n++;
  while (n > 0 && rel[n - 1] == '.') n--;
  if (n == 0) {
    rel = "0.0";
    n = 3;
  }
  char *out = (char *)malloc(n + 1);
  if (!out) {
    if (out_len) *out_len = 0;
    return NULL;
  }
  memcpy(out, rel, n);
  out[n] = '\0';
  if (out_len) *out_len = (int64_t)n;
  return out;
}
#endif

char *up_random_hex(int32_t nbytes, int64_t *out_len) {
  if (out_len) *out_len = 0;
  if (nbytes <= 0 || nbytes > 256) return NULL;
  unsigned char raw[256];
  int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
  if (fd < 0) return NULL;
  size_t got = 0;
  while (got < (size_t)nbytes) {
    ssize_t r = read(fd, raw + got, (size_t)nbytes - got);
    if (r < 0) {
      if (errno == EINTR) continue;
      close(fd);
      return NULL;
    }
    if (r == 0) {
      close(fd);
      return NULL;
    }
    got += (size_t)r;
  }
  close(fd);
  char *hex = (char *)malloc((size_t)nbytes * 2 + 1);
  if (!hex) return NULL;
  static const char HEX[] = "0123456789abcdef";
  for (int32_t i = 0; i < nbytes; i++) {
    hex[2 * i] = HEX[(raw[i] >> 4) & 0xF];
    hex[2 * i + 1] = HEX[raw[i] & 0xF];
  }
  hex[nbytes * 2] = '\0';
  if (out_len) *out_len = (int64_t)nbytes * 2;
  return hex;
}

int64_t up_lock_try(const char *lock_path) {
  if (!lock_path || !*lock_path) return -EINVAL;
  const char *slash = strrchr(lock_path, '/');
  if (slash && slash > lock_path) {
    size_t dn = (size_t)(slash - lock_path);
    char *dir = (char *)malloc(dn + 1);
    if (dir) {
      memcpy(dir, lock_path, dn);
      dir[dn] = '\0';
      (void)up_mkdir_p(dir);
      free(dir);
    }
  }
  int fd = open(lock_path, O_CREAT | O_RDWR | O_CLOEXEC, 0600);
  if (fd < 0) return -errno;
  if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
    int e = errno;
    close(fd);
    if (e == EWOULDBLOCK || e == EAGAIN) return 0;
    return -e;
  }
  // Write current PID for diagnostics only (lock ownership is the kernel flock).
  if (ftruncate(fd, 0) == 0) {
    char pidbuf[32];
    int pn = snprintf(pidbuf, sizeof pidbuf, "%lld\n", (long long)getpid());
    if (pn > 0) {
      ssize_t wr = write(fd, pidbuf, (size_t)pn);
      (void)wr;
    }
  }
  return (int64_t)(fd + 1); // shift by +1 so fd 0 is distinguishable from "busy" (0)
}

int32_t up_lock_release(int64_t handle) {
  if (handle <= 0) return -1;
  int fd = (int)(handle - 1);
  (void)flock(fd, LOCK_UN);
  return close(fd) == 0 ? 0 : -errno;
}

int32_t up_exists(const char *path) {
  if (!path || !*path) return 0;
  struct stat st;
  return lstat(path, &st) == 0 ? 1 : 0;
}

int32_t up_is_dir(const char *path) {
  if (!path || !*path) return 0;
  struct stat st;
  return (stat(path, &st) == 0 && S_ISDIR(st.st_mode)) ? 1 : 0;
}

int32_t up_is_exec(const char *path) {
  if (!path || !*path) return 0;
  struct stat st;
  if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) return 0;
  return access(path, X_OK) == 0 ? 1 : 0;
}

int32_t up_is_writable_dir(const char *dir_path) {
  if (!dir_path || !*dir_path) return 0;
  return (up_is_dir(dir_path) && access(dir_path, W_OK | X_OK) == 0) ? 1 : 0;
}

int64_t up_file_size(const char *path) {
  if (!path || !*path) return -1;
  struct stat st;
  if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) return -1;
  return (int64_t)st.st_size;
}

int32_t up_mkdir_p(const char *path) {
  if (!path || !*path) return -EINVAL;
  size_t len = strlen(path);
  char *buf = (char *)malloc(len + 1);
  if (!buf) return -ENOMEM;
  memcpy(buf, path, len + 1);
  for (size_t i = 1; i <= len; i++) {
    if (buf[i] == '/' || buf[i] == '\0') {
      char saved = buf[i];
      buf[i] = '\0';
      if (buf[0] != '\0' && mkdir(buf, 0755) != 0 && errno != EEXIST) {
        int e = errno;
        free(buf);
        return -e;
      }
      buf[i] = saved;
    }
  }
  free(buf);
  return 0;
}

int32_t up_rm_rf(const char *path) {
  if (!path || !*path) return -EINVAL;
  // Refuse trivial root destruction.
  if (strcmp(path, "/") == 0) return -EPERM;
  struct stat st;
  if (lstat(path, &st) != 0) {
    return errno == ENOENT ? 0 : -errno;
  }
  if (!S_ISDIR(st.st_mode)) {
    return unlink(path) == 0 || errno == ENOENT ? 0 : -errno;
  }
  DIR *d = opendir(path);
  if (!d) return -errno;
  struct dirent *ent;
  int first_err = 0;
  while ((ent = readdir(d)) != NULL) {
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    size_t p_len = strlen(path), n_len = strlen(ent->d_name);
    char *child = (char *)malloc(p_len + n_len + 2);
    if (!child) {
      first_err = -ENOMEM;
      break;
    }
    memcpy(child, path, p_len);
    child[p_len] = '/';
    memcpy(child + p_len + 1, ent->d_name, n_len + 1);
    int r = up_rm_rf(child);
    free(child);
    if (r != 0 && first_err == 0) first_err = r;
  }
  closedir(d);
  if (rmdir(path) != 0 && errno != ENOENT && first_err == 0) first_err = -errno;
  return first_err;
}

static void fsync_parent_dir(const char *path) {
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

int32_t up_rename(const char *src, const char *dst) {
  if (!src || !dst) return -EINVAL;
  if (rename(src, dst) != 0) return -errno;
  fsync_parent_dir(dst);
  return 0;
}

int32_t up_rename_retry(const char *src, const char *dst, int64_t timeout_ms) {
  (void)timeout_ms;
  return up_rename(src, dst);
}

int32_t up_link_or_copy(const char *src, const char *dst) {
  if (!src || !*src || !dst || !*dst) return -EINVAL;
  if (link(src, dst) == 0) return 0;
  int in_fd = open(src, O_RDONLY | O_CLOEXEC);
  if (in_fd < 0) return -errno;
  struct stat st;
  if (fstat(in_fd, &st) != 0 || !S_ISREG(st.st_mode)) {
    int e = errno ? errno : EINVAL;
    close(in_fd);
    return -e;
  }
  mode_t mode = (st.st_mode & 0777) ? (st.st_mode & 0777) : 0644;
  int out_fd = open(dst, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode);
  if (out_fd < 0) {
    int e = errno;
    close(in_fd);
    return -e;
  }
  char buf[65536];
  int rc = 0;
  for (;;) {
    ssize_t r = read(in_fd, buf, sizeof buf);
    if (r < 0) {
      if (errno == EINTR) continue;
      rc = -errno;
      break;
    }
    if (r == 0) break;
    ssize_t off = 0;
    while (off < r) {
      ssize_t w = write(out_fd, buf + off, (size_t)(r - off));
      if (w < 0) {
        if (errno == EINTR) continue;
        rc = -errno;
        break;
      }
      off += w;
    }
    if (rc != 0) break;
  }
  if (rc == 0 && fsync(out_fd) != 0) rc = -errno;
  if (close(out_fd) != 0 && rc == 0) rc = -errno;
  close(in_fd);
  if (rc != 0) {
    unlink(dst);
    return rc;
  }
  if (chmod(dst, mode) != 0) {
    int e = errno;
    unlink(dst);
    return -e;
  }
  return 0;
}

int32_t up_exe_in_use(const char *exe_path) {
  if (!exe_path || !*exe_path) return 0;
  const char *test_busy = getenv("STILLFAIL_UPDATER_TEST_IN_USE_PATH");
  if (test_busy && *test_busy && strcmp(test_busy, exe_path) == 0) {
    return 1;
  }
  int fd = open(exe_path, O_WRONLY | O_CLOEXEC);
  if (fd >= 0) {
    close(fd);
    return 0;
  }
  if (errno == ETXTBSY) return 1;
  if (errno == ENOENT || errno == ENOTDIR) return 0;
  return -1;
}

char *up_read_file(const char *path, int64_t *out_len) {
  if (out_len) *out_len = 0;
  if (!path || !*path) return NULL;
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return NULL;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return NULL;
  }
  size_t sz = (size_t)st.st_size;
  char *buf = (char *)malloc(sz + 1);
  if (!buf) {
    close(fd);
    return NULL;
  }
  size_t got = 0;
  while (got < sz) {
    ssize_t r = read(fd, buf + got, sz - got);
    if (r < 0) {
      if (errno == EINTR) continue;
      free(buf);
      close(fd);
      return NULL;
    }
    if (r == 0) break;
    got += (size_t)r;
  }
  close(fd);
  buf[got] = '\0';
  if (out_len) *out_len = (int64_t)got;
  return buf;
}

int32_t up_write_file_atomic(const char *path, const char *data, int64_t len) {
  if (!path || !*path || len < 0 || (len > 0 && !data)) return -EINVAL;
  const char *slash = strrchr(path, '/');
  if (slash && slash > path) {
    size_t dn = (size_t)(slash - path);
    char *dir = (char *)malloc(dn + 1);
    if (!dir) return -ENOMEM;
    memcpy(dir, path, dn);
    dir[dn] = '\0';
    int mr = up_mkdir_p(dir);
    free(dir);
    if (mr != 0) return mr;
  }
  size_t plen = strlen(path);
  char *tmp = (char *)malloc(plen + 64);
  if (!tmp) return -ENOMEM;
  snprintf(tmp, plen + 64, "%s.tmp.%lld.%lld", path, (long long)getpid(), (long long)up_mono_ms());

  int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0644);
  if (fd < 0) {
    int e = errno;
    free(tmp);
    return -e;
  }
  int64_t put = 0;
  while (put < len) {
    ssize_t w = write(fd, data + put, (size_t)(len - put));
    if (w < 0) {
      if (errno == EINTR) continue;
      int e = errno;
      close(fd);
      unlink(tmp);
      free(tmp);
      return -e;
    }
    put += (int64_t)w;
  }
  int sync_rc = fsync(fd);
  int close_rc = close(fd);
  if (sync_rc != 0 || close_rc != 0) {
    int e = errno;
    unlink(tmp);
    free(tmp);
    return -(e ? e : EIO);
  }
  if (rename(tmp, path) != 0) {
    int e = errno;
    unlink(tmp);
    free(tmp);
    return -e;
  }
  fsync_parent_dir(path);
  free(tmp);
  return 0;
}

char *up_list_dir(const char *dir_path, int64_t *out_len) {
  if (out_len) *out_len = 0;
  if (!dir_path || !*dir_path) return NULL;
  DIR *d = opendir(dir_path);
  if (!d) return NULL;
  size_t cap = 256, used = 0;
  char *buf = (char *)malloc(cap);
  if (!buf) {
    closedir(d);
    return NULL;
  }
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
    size_t n = strlen(ent->d_name) + 1;
    if (used + n > cap) {
      size_t next_cap = cap * 2;
      while (next_cap < used + n) next_cap *= 2;
      char *nb = (char *)realloc(buf, next_cap);
      if (!nb) {
        free(buf);
        closedir(d);
        return NULL;
      }
      buf = nb;
      cap = next_cap;
    }
    memcpy(buf + used, ent->d_name, n);
    used += n;
  }
  closedir(d);
  if (out_len) *out_len = (int64_t)used;
  return buf;
}

int32_t up_pid_alive(int64_t pid) {
  if (pid <= 0) return 0;
  // Reap zombie if this pid happens to be our own direct child so crashed children don't look alive until timeout.
  int st = 0;
  pid_t wp = waitpid((pid_t)pid, &st, WNOHANG);
  if (wp == (pid_t)pid) return 0;
  if (kill((pid_t)pid, 0) == 0) return 1;
  if (errno == EPERM) return 1;
  return 0;
}

int32_t up_wait_pid_gone(int64_t pid, int64_t timeout_ms) {
  if (pid <= 0) return 1;
  int64_t start = up_mono_ms();
  for (;;) {
    if (up_pid_alive(pid) == 0) return 1;
    if (timeout_ms >= 0 && (up_mono_ms() - start) >= timeout_ms) return 0;
    up_sleep_ms(50);
  }
}

int32_t up_terminate_pid(int64_t pid, int64_t grace_ms) {
  if (pid <= 0) return 1;
  if (up_pid_alive(pid) == 0) return 1;
  (void)kill((pid_t)pid, SIGTERM);
  int64_t g = grace_ms > 0 ? grace_ms : 1500;
  if (up_wait_pid_gone(pid, g) == 1) return 1;
  (void)kill((pid_t)pid, SIGKILL);
  return up_wait_pid_gone(pid, 3000);
}

static char **split_nul_argv(const char *program, const char *argv_nul, int64_t argv_len, int *out_argc) {
  int count = 0;
  if (argv_nul && argv_len > 0) {
    for (int64_t i = 0; i < argv_len; i++) {
      if (argv_nul[i] == '\0') count++;
    }
  }
  if (count == 0) {
    char **av = (char **)calloc(2, sizeof(char *));
    if (!av) return NULL;
    av[0] = strdup(program);
    *out_argc = 1;
    return av;
  }
  char **av = (char **)calloc((size_t)count + 1, sizeof(char *));
  if (!av) return NULL;
  int idx = 0;
  int64_t start = 0;
  for (int64_t i = 0; i < argv_len && idx < count; i++) {
    if (argv_nul[i] == '\0') {
      av[idx++] = strdup(argv_nul + start);
      start = i + 1;
    }
  }
  *out_argc = idx;
  return av;
}

static void free_argv(char **av, int argc) {
  if (!av) return;
  for (int i = 0; i < argc; i++) free(av[i]);
  free(av);
}

static char *resolve_spawn_program(const char *program, const char *cwd) {
  // If `program` is a relative path containing `/` and `cwd` will change, resolve it before chdir so execvp finds it.
  if (cwd && *cwd && program[0] != '/' && strchr(program, '/') != NULL) {
    char *abs = realpath(program, NULL);
    if (abs) return abs;
  }
  return strdup(program);
}

int64_t up_spawn_detached(
    const char *program,
    const char *argv_nul,
    int64_t argv_len,
    const char *cwd,
    char *err_buf,
    int64_t err_cap) {
  if (!program || !*program) {
    set_err(err_buf, err_cap, "empty program path");
    return -EINVAL;
  }
  char *resolved_prog = resolve_spawn_program(program, cwd);
  if (!resolved_prog) {
    set_err(err_buf, err_cap, "out of memory");
    return -ENOMEM;
  }
  int argc = 0;
  char **av = split_nul_argv(resolved_prog, argv_nul, argv_len, &argc);
  if (!av) {
    free(resolved_prog);
    set_err(err_buf, err_cap, "out of memory");
    return -ENOMEM;
  }
  // CLOEXEC error pipe: child writes errno if chdir/execvp fails; EOF means execvp succeeded.
  int errpipe[2] = {-1, -1};
  if (pipe(errpipe) != 0) {
    int e = errno;
    free(resolved_prog);
    free_argv(av, argc);
    set_err(err_buf, err_cap, strerror(e));
    return -e;
  }
  (void)fcntl(errpipe[0], F_SETFD, FD_CLOEXEC);
  (void)fcntl(errpipe[1], F_SETFD, FD_CLOEXEC);

  pid_t pid = fork();
  if (pid < 0) {
    int e = errno;
    close(errpipe[0]);
    close(errpipe[1]);
    free(resolved_prog);
    free_argv(av, argc);
    set_err(err_buf, err_cap, strerror(e));
    return -e;
  }
  if (pid == 0) {
    close(errpipe[0]);
    // Detach into its own session so parent termination / logout doesn't SIGHUP us.
    (void)setsid();
    if (cwd && *cwd && chdir(cwd) != 0) {
      int ce = errno ? errno : EIO;
      ssize_t wr = write(errpipe[1], &ce, sizeof ce);
      (void)wr;
      _exit(126);
    }
    execvp(resolved_prog, av);
    int ee = errno ? errno : ENOENT;
    ssize_t wr = write(errpipe[1], &ee, sizeof ee);
    (void)wr;
    _exit(127);
  }
  close(errpipe[1]);
  free(resolved_prog);
  free_argv(av, argc);

  int child_err = 0;
  ssize_t nr = 0;
  do {
    nr = read(errpipe[0], &child_err, sizeof child_err);
  } while (nr < 0 && errno == EINTR);
  close(errpipe[0]);
  if (nr == (ssize_t)sizeof child_err) {
    int st = 0;
    (void)waitpid(pid, &st, 0);
    set_err(err_buf, err_cap, strerror(child_err));
    return -(child_err > 0 ? child_err : EIO);
  }
  return (int64_t)pid;
}

int32_t up_spawn_wait(
    const char *program,
    const char *argv_nul,
    int64_t argv_len,
    const char *cwd,
    int64_t timeout_ms,
    int32_t *out_exit_code,
    char *err_buf,
    int64_t err_cap) {
  if (out_exit_code) *out_exit_code = -1;
  if (!program || !*program) {
    set_err(err_buf, err_cap, "empty program path");
    return -EINVAL;
  }
  char *resolved_prog = resolve_spawn_program(program, cwd);
  if (!resolved_prog) {
    set_err(err_buf, err_cap, "out of memory");
    return -ENOMEM;
  }
  int argc = 0;
  char **av = split_nul_argv(resolved_prog, argv_nul, argv_len, &argc);
  if (!av) {
    free(resolved_prog);
    set_err(err_buf, err_cap, "out of memory");
    return -ENOMEM;
  }
  int errpipe[2] = {-1, -1};
  if (pipe(errpipe) != 0) {
    int e = errno;
    free(resolved_prog);
    free_argv(av, argc);
    set_err(err_buf, err_cap, strerror(e));
    return -e;
  }
  (void)fcntl(errpipe[0], F_SETFD, FD_CLOEXEC);
  (void)fcntl(errpipe[1], F_SETFD, FD_CLOEXEC);

  pid_t pid = fork();
  if (pid < 0) {
    int e = errno;
    close(errpipe[0]);
    close(errpipe[1]);
    free(resolved_prog);
    free_argv(av, argc);
    set_err(err_buf, err_cap, strerror(e));
    return -e;
  }
  if (pid == 0) {
    close(errpipe[0]);
    if (cwd && *cwd && chdir(cwd) != 0) {
      int ce = errno ? errno : EIO;
      ssize_t wr = write(errpipe[1], &ce, sizeof ce);
      (void)wr;
      _exit(126);
    }
    execvp(resolved_prog, av);
    int ee = errno ? errno : ENOENT;
    ssize_t wr = write(errpipe[1], &ee, sizeof ee);
    (void)wr;
    _exit(127);
  }
  close(errpipe[1]);
  free(resolved_prog);
  free_argv(av, argc);

  int child_err = 0;
  ssize_t nr = 0;
  do {
    nr = read(errpipe[0], &child_err, sizeof child_err);
  } while (nr < 0 && errno == EINTR);
  close(errpipe[0]);
  if (nr == (ssize_t)sizeof child_err) {
    int st = 0;
    (void)waitpid(pid, &st, 0);
    set_err(err_buf, err_cap, strerror(child_err));
    return -(child_err > 0 ? child_err : EIO);
  }

  int64_t start = up_mono_ms();
  int status = 0;
  for (;;) {
    pid_t r = waitpid(pid, &status, timeout_ms < 0 ? 0 : WNOHANG);
    if (r == pid) {
      if (out_exit_code) {
        if (WIFEXITED(status)) *out_exit_code = WEXITSTATUS(status);
        else if (WIFSIGNALED(status)) *out_exit_code = 128 + WTERMSIG(status);
        else *out_exit_code = -1;
      }
      return 0;
    }
    if (r < 0) {
      if (errno == EINTR) continue;
      set_err(err_buf, err_cap, strerror(errno));
      return -errno;
    }
    if (timeout_ms >= 0 && (up_mono_ms() - start) >= timeout_ms) {
      (void)kill(pid, SIGTERM);
      up_sleep_ms(200);
      if (waitpid(pid, &status, WNOHANG) == 0) {
        (void)kill(pid, SIGKILL);
        (void)waitpid(pid, &status, 0);
      }
      set_err(err_buf, err_cap, "child timed out");
      return 1;
    }
    up_sleep_ms(25);
  }
}

// ---- Non-macOS POSIX implementations (Linux) ----
#ifndef __APPLE__

#include <sys/statvfs.h>

int32_t up_same_volume(const char *path_a, const char *path_b) {
  struct stat sa, sb;
  if (!path_a || !path_b) return 0;
  if (stat(path_a, &sa) != 0) {
    const char *sl = strrchr(path_a, '/');
    if (!sl) return 0;
    size_t dn = (sl == path_a) ? 1 : (size_t)(sl - path_a);
    char *dir = (char *)malloc(dn + 1);
    if (!dir) return 0;
    memcpy(dir, path_a, dn);
    dir[dn] = '\0';
    int ok = stat(dir, &sa) == 0;
    free(dir);
    if (!ok) return 0;
  }
  if (stat(path_b, &sb) != 0) {
    const char *sl = strrchr(path_b, '/');
    if (!sl) return 0;
    size_t dn = (sl == path_b) ? 1 : (size_t)(sl - path_b);
    char *dir = (char *)malloc(dn + 1);
    if (!dir) return 0;
    memcpy(dir, path_b, dn);
    dir[dn] = '\0';
    int ok = stat(dir, &sb) == 0;
    free(dir);
    if (!ok) return 0;
  }
  return sa.st_dev == sb.st_dev ? 1 : 0;
}

int32_t up_atomic_swap(const char *path_a, const char *path_b, char *err_buf, int64_t err_cap) {
#if defined(__linux__) && defined(RENAME_EXCHANGE)
  if (renameat2(AT_FDCWD, path_a, AT_FDCWD, path_b, RENAME_EXCHANGE) == 0) {
    fsync_parent_dir(path_a);
    fsync_parent_dir(path_b);
    return 0;
  }
  int e = errno;
  set_err(err_buf, err_cap, strerror(e));
  return -e;
#else
  (void)path_a; (void)path_b;
  set_err(err_buf, err_cap, "atomic swap unsupported on this POSIX platform");
  return -ENOTSUP;
#endif
}

int32_t up_strip_quarantine(const char *path) {
  (void)path;
  return 0;
}

char *up_resolve_translocated(const char *bundle_path, int64_t *out_len) {
  if (out_len) *out_len = 0;
  if (!bundle_path) return NULL;
  size_t n = strlen(bundle_path);
  char *out = (char *)malloc(n + 1);
  if (!out) return NULL;
  memcpy(out, bundle_path, n + 1);
  if (out_len) *out_len = (int64_t)n;
  return out;
}

int32_t up_mac_verify_bundle(
    const char *staged_app,
    const char *target_app,
    int64_t expected_build,
    int64_t prev_build,
    int32_t require_signed,
    char *err_buf,
    int64_t err_cap) {
  (void)staged_app; (void)target_app; (void)expected_build; (void)prev_build; (void)require_signed;
  set_err(err_buf, err_cap, "mac bundle verification is only available on macOS");
  return -ENOTSUP;
}

int64_t up_mac_open_app(
    const char *app_path,
    const char *nonce,
    int64_t build,
    const char *state_dir,
    int64_t timeout_ms,
    char *err_buf,
    int64_t err_cap) {
  (void)app_path; (void)nonce; (void)build; (void)state_dir; (void)timeout_ms;
  set_err(err_buf, err_cap, "mac open is only available on macOS");
  return -ENOTSUP;
}

int32_t up_mac_terminate_bundle(const char *app_path, int64_t grace_ms) {
  (void)app_path; (void)grace_ms;
  return 0;
}

int32_t up_mac_pid_in_bundle(int64_t pid, const char *app_path) {
  (void)app_path;
  return up_pid_alive(pid);
}

// Resumable HTTPS download on Linux via system `curl` (zero bundled TLS/CA bloat, inherits OS trust store & proxy).
int32_t up_http_download(
    const char *url,
    const char *dest_path,
    int64_t expected_size,
    char *err_buf,
    int64_t err_cap) {
  if (!url || !*url || !dest_path || !*dest_path) {
    set_err(err_buf, err_cap, "invalid url or dest_path");
    return -EINVAL;
  }
  size_t dlen = strlen(dest_path);
  char *part = (char *)malloc(dlen + 6);
  if (!part) {
    set_err(err_buf, err_cap, "out of memory");
    return -ENOMEM;
  }
  snprintf(part, dlen + 6, "%s.part", dest_path);
  if (expected_size > 0 && up_file_size(part) > expected_size) {
    unlink(part);
  }
  // Pass strictly via argv array (zero shell interpolation).
  const char *args[] = {
      "curl", "-fsSL", "--retry", "5", "--retry-delay", "1",
      "--connect-timeout", "30", "-C", "-", "-H", "Cache-Control: no-cache",
      "-o", part, "--", url};
  size_t total = 0;
  for (size_t i = 0; i < sizeof(args) / sizeof(args[0]); i++) total += strlen(args[i]) + 1;
  char *nul = (char *)malloc(total);
  if (!nul) {
    free(part);
    set_err(err_buf, err_cap, "out of memory");
    return -ENOMEM;
  }
  size_t pos = 0;
  for (size_t i = 0; i < sizeof(args) / sizeof(args[0]); i++) {
    size_t n = strlen(args[i]) + 1;
    memcpy(nul + pos, args[i], n);
    pos += n;
  }
  int32_t exit_code = -1;
  int32_t rc = up_spawn_wait("curl", nul, (int64_t)total, NULL, 600000, &exit_code, err_buf, err_cap);
  free(nul);
  if (rc != 0 || exit_code != 0) {
    if (err_buf && !err_buf[0]) snprintf(err_buf, (size_t)err_cap, "curl failed with exit %d", exit_code);
    free(part);
    return -EIO;
  }
  if (expected_size > 0) {
    int64_t got = up_file_size(part);
    if (got != expected_size) {
      unlink(part);
      snprintf(err_buf, (size_t)err_cap, "downloaded size %lld != expected %lld", (long long)got, (long long)expected_size);
      free(part);
      return -EIO;
    }
  }
  int32_t rr = up_rename(part, dest_path);
  free(part);
  if (rr != 0) {
    set_err(err_buf, err_cap, "failed to move downloaded file into place");
    return rr;
  }
  return 0;
}

int64_t up_mac_bundle_build(const char *app_path) {
  (void)app_path;
  return -1;
}

int32_t up_mac_bundle_running_count(const char *app_path) {
  (void)app_path;
  return 0;
}

#endif // !__APPLE__
#endif // !_WIN32
