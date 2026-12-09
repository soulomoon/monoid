#if !defined(_WIN32)
#if defined(__APPLE__) && !defined(_DARWIN_C_SOURCE)
#define _DARWIN_C_SOURCE 1
#elif !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#endif

#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <errno.h>

extern void sth_push_sys(int64_t id, const void *bytes, int64_t length);

#ifndef _WIN32

#include <unistd.h>
#include <fcntl.h>
#include <signal.h>
#include <poll.h>
#include <pthread.h>
#include <termios.h>
#include <dirent.h>
#include <ctype.h>
#include <time.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#ifdef __APPLE__
#include <util.h>
#else
#include <pty.h>
#endif

#define HS_PTY_WBUF_CAP (64 * 1024)
#define HS_PTY_INFLIGHT_CAP (256 * 1024)

static int64_t hs_mono_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

typedef struct {
  int master_fd;
  int wake_r;
  int wake_w;
  pid_t pid;
  int64_t event_id;
  pthread_mutex_t mu;
  int refs;
  int closed;
  int write_failed;
  int cancel_requested;
  int64_t cancel_deadline_ms;
  int sigkill_sent;
  int secret_helper;
  size_t inflight_out;
  uint8_t wbuf[HS_PTY_WBUF_CAP];
  size_t wlen;
} HsLoginPty;

static void hs_pty_release(HsLoginPty *h) {
  int drop = 0;
  pthread_mutex_lock(&h->mu);
  h->refs -= 1;
  if (h->refs <= 0) drop = 1;
  pthread_mutex_unlock(&h->mu);
  if (drop) {
    if (h->master_fd >= 0) close(h->master_fd);
    if (h->wake_r >= 0) close(h->wake_r);
    if (h->wake_w >= 0) close(h->wake_w);
    pthread_mutex_destroy(&h->mu);
    free(h);
  }
}

static void hs_pty_wake_locked(HsLoginPty *h) {
  if (h->wake_w >= 0) {
    uint8_t b = 1;
    ssize_t _ = write(h->wake_w, &b, 1);
    (void)_;
  }
}

static void hs_push_tag1(int64_t event_id, uint8_t tag) {
  sth_push_sys(event_id, &tag, 1);
}

static void hs_push_exit_raw(int64_t event_id, int32_t code, int32_t sig, const char *sname) {
  if (!sname) sname = "";
  size_t slen = strlen(sname);
  uint8_t buf[64];
  size_t total = 9 + slen;
  if (total > sizeof(buf)) total = sizeof(buf);
  buf[0] = 14;
  buf[1] = (uint8_t)(code & 0xFF);
  buf[2] = (uint8_t)((code >> 8) & 0xFF);
  buf[3] = (uint8_t)((code >> 16) & 0xFF);
  buf[4] = (uint8_t)((code >> 24) & 0xFF);
  buf[5] = (uint8_t)(sig & 0xFF);
  buf[6] = (uint8_t)((sig >> 8) & 0xFF);
  buf[7] = (uint8_t)((sig >> 16) & 0xFF);
  buf[8] = (uint8_t)((sig >> 24) & 0xFF);
  if (slen > 0) memcpy(buf + 9, sname, total - 9);
  sth_push_sys(event_id, buf, (int64_t)total);
}

static void hs_push_exit(int64_t event_id, int status) {
  int32_t code = 0;
  int32_t sig = 0;
  const char *sname = "";
  if (WIFEXITED(status)) {
    code = WEXITSTATUS(status);
  } else if (WIFSIGNALED(status)) {
    sig = WTERMSIG(status);
    if (sig == SIGKILL) sname = "SIGKILL";
    else if (sig == SIGTERM) sname = "SIGTERM";
    else if (sig == SIGINT) sname = "SIGINT";
    else sname = "SIGNAL";
  }
  hs_push_exit_raw(event_id, code, sig, sname);
}

static int hs_strcasestr_ascii(const char *hay, const char *needle) {
  if (!hay || !needle || !*needle) return 0;
  size_t nlen = strlen(needle);
  for (const char *p = hay; *p; p++) {
    size_t i = 0;
    while (i < nlen && p[i] && tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])) i++;
    if (i == nlen) return 1;
  }
  return 0;
}

static int hs_cmd_is_secret_helper(const char *cmd) {
  if (!cmd || !*cmd) return 0;
  const char *base = strrchr(cmd, '/');
  base = base ? base + 1 : cmd;
  return hs_strcasestr_ascii(base, "credential") ||
         hs_strcasestr_ascii(base, "keychain") ||
         hs_strcasestr_ascii(base, "keyring") ||
         hs_strcasestr_ascii(base, "pinentry") ||
         hs_strcasestr_ascii(base, "askpass") ||
         hs_strcasestr_ascii(base, "secret-tool") ||
         hs_strcasestr_ascii(base, "kwallet");
}

/* Off-actor Linux /proc scan for credential-helper descendants (never runs on sessions actor). */
static int hs_scan_secret_helper(pid_t root_pid) {
#ifdef __linux__
  if (root_pid <= 0) return 0;
  DIR *d = opendir("/proc");
  if (!d) return 0;
  typedef struct { pid_t pid; pid_t ppid; } ProcPair;
  ProcPair *pairs = NULL;
  size_t n = 0, cap = 0;
  struct dirent *ent;
  while ((ent = readdir(d)) != NULL) {
    if (!isdigit((unsigned char)ent->d_name[0])) continue;
    pid_t pid = (pid_t)atoi(ent->d_name);
    if (pid <= 0) continue;
    char spath[64];
    snprintf(spath, sizeof(spath), "/proc/%d/stat", (int)pid);
    FILE *f = fopen(spath, "r");
    if (!f) continue;
    char sbuf[512];
    size_t r = fread(sbuf, 1, sizeof(sbuf) - 1, f);
    fclose(f);
    sbuf[r] = '\0';
    char *rp = strrchr(sbuf, ')');
    if (!rp || rp[1] == '\0' || rp[2] == '\0') continue;
    char st = 0;
    int ppid = 0;
    if (sscanf(rp + 2, "%c %d", &st, &ppid) != 2) continue;
    if (n == cap) {
      size_t ncap = cap == 0 ? 128 : cap * 2;
      ProcPair *np = (ProcPair *)realloc(pairs, ncap * sizeof(ProcPair));
      if (!np) break;
      pairs = np;
      cap = ncap;
    }
    pairs[n].pid = pid;
    pairs[n].ppid = (pid_t)ppid;
    n++;
  }
  closedir(d);

  int found = 0;
  pid_t stack[256];
  size_t sp = 0;
  for (size_t i = 0; i < n && sp < 256; i++) {
    if (pairs[i].ppid == root_pid) stack[sp++] = pairs[i].pid;
  }
  size_t idx = 0;
  while (idx < sp && !found) {
    pid_t cur = stack[idx++];
    char cpath[64];
    snprintf(cpath, sizeof(cpath), "/proc/%d/cmdline", (int)cur);
    FILE *cf = fopen(cpath, "r");
    if (cf) {
      char cbuf[256];
      size_t cr = fread(cbuf, 1, sizeof(cbuf) - 1, cf);
      fclose(cf);
      cbuf[cr] = '\0';
      if (cr > 0 && hs_cmd_is_secret_helper(cbuf)) {
        found = 1;
        break;
      }
      /* Check argv[1] too (e.g. /bin/sh /tmp/fake-credential-helper). */
      if (cr > 0) {
        size_t first_len = strlen(cbuf);
        if (first_len + 1 < cr && hs_cmd_is_secret_helper(cbuf + first_len + 1)) {
          found = 1;
          break;
        }
      }
    }
    for (size_t i = 0; i < n && sp < 256; i++) {
      if (pairs[i].ppid == cur) stack[sp++] = pairs[i].pid;
    }
  }
  free(pairs);
  return found;
#else
  (void)root_pid;
  return 0;
#endif
}

static void hs_maybe_escalate_cancel(HsLoginPty *h) {
  int do_kill = 0;
  int64_t now = hs_mono_ms();
  pthread_mutex_lock(&h->mu);
  if (h->cancel_requested && !h->sigkill_sent && h->cancel_deadline_ms > 0 && now >= h->cancel_deadline_ms) {
    h->sigkill_sent = 1;
    do_kill = 1;
  }
  pthread_mutex_unlock(&h->mu);
  if (do_kill && h->pid > 0) {
    kill(-h->pid, SIGKILL);
    kill(h->pid, SIGKILL);
  }
}

static void *hs_pty_reader(void *arg) {
  HsLoginPty *h = (HsLoginPty *)arg;
  uint8_t buf[4097];
  int64_t last_out_ms = hs_mono_ms();
  int64_t next_scan_ms = last_out_ms + 250;

  for (;;) {
    int fd = -1;
    int wr_fd = -1;
    int closed = 0;
    size_t pending_w = 0;
    size_t inflight = 0;
    pthread_mutex_lock(&h->mu);
    fd = h->master_fd;
    wr_fd = h->wake_r;
    closed = h->closed;
    pending_w = h->wlen;
    inflight = h->inflight_out;
    pthread_mutex_unlock(&h->mu);

    if (closed || fd < 0) break;
    hs_maybe_escalate_cancel(h);

    /* In-flight backpressure: pause POLLIN while >= 256 KiB is unconsumed, resume as soon as actor acks. */
    short master_ev = 0;
    if (inflight < HS_PTY_INFLIGHT_CAP) master_ev |= POLLIN;
    if (pending_w > 0) master_ev |= POLLOUT;

    struct pollfd pfds[2];
    pfds[0].fd = fd;
    pfds[0].events = master_ev;
    pfds[0].revents = 0;
    pfds[1].fd = wr_fd;
    pfds[1].events = POLLIN;
    pfds[1].revents = 0;
    int nfds = wr_fd >= 0 ? 2 : 1;

    int pr = poll(pfds, (nfds_t)nfds, 100);
    if (pr < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (nfds == 2 && (pfds[1].revents & POLLIN)) {
      uint8_t drain[64];
      while (read(wr_fd, drain, sizeof(drain)) > 0) {}
    }

    /* Async non-blocking drain of queued stdin writes on the worker thread. */
    if (pfds[0].revents & POLLOUT) {
      pthread_mutex_lock(&h->mu);
      if (!h->closed && h->master_fd >= 0 && h->wlen > 0) {
        ssize_t wn = write(h->master_fd, h->wbuf, h->wlen);
        if (wn > 0) {
          size_t uwn = (size_t)wn;
          if (uwn < h->wlen) {
            memmove(h->wbuf, h->wbuf + uwn, h->wlen - uwn);
          }
          h->wlen -= uwn;
        } else if (wn < 0 && errno != EINTR && errno != EAGAIN && errno != EWOULDBLOCK) {
          h->write_failed = 1;
          h->wlen = 0;
        }
      }
      pthread_mutex_unlock(&h->mu);
    }

    if ((master_ev & POLLIN) && (pfds[0].revents & (POLLIN | POLLHUP | POLLERR))) {
      ssize_t n = read(fd, buf + 1, sizeof(buf) - 1);
      if (n > 0) {
        last_out_ms = hs_mono_ms();
        next_scan_ms = last_out_ms + 250;
        buf[0] = 10; /* ProcStdout */
        pthread_mutex_lock(&h->mu);
        h->inflight_out += (size_t)n;
        pthread_mutex_unlock(&h->mu);
        sth_push_sys(h->event_id, buf, (int64_t)(n + 1));
        continue;
      }
      if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) {
        continue;
      }
      break;
    }

    int64_t now_ms = hs_mono_ms();
    if (now_ms >= next_scan_ms && now_ms - last_out_ms >= 250) {
      int sh = hs_scan_secret_helper(h->pid);
      pthread_mutex_lock(&h->mu);
      h->secret_helper = sh;
      pthread_mutex_unlock(&h->mu);
      next_scan_ms = now_ms + 1000;
    }
  }

  /* Non-blocking waitpid loop so cancel SIGKILL escalation still fires even after PTY EOF. */
  int status = 0;
  pid_t wr = 0;
  for (;;) {
    wr = waitpid(h->pid, &status, WNOHANG);
    if (wr > 0) break;
    if (wr < 0) {
      if (errno == EINTR) continue;
      break;
    }
    hs_maybe_escalate_cancel(h);
    struct pollfd wpfd;
    pthread_mutex_lock(&h->mu);
    wpfd.fd = h->wake_r;
    pthread_mutex_unlock(&h->mu);
    if (wpfd.fd >= 0) {
      wpfd.events = POLLIN;
      wpfd.revents = 0;
      if (poll(&wpfd, 1, 50) > 0 && (wpfd.revents & POLLIN)) {
        uint8_t drain[32];
        while (read(wpfd.fd, drain, sizeof(drain)) > 0) {}
      }
    } else {
      struct timespec ts = {0, 50000000L};
      nanosleep(&ts, NULL);
    }
  }

  hs_push_tag1(h->event_id, 12); /* ProcStdoutEof */
  hs_push_tag1(h->event_id, 13); /* ProcStderrEof */
  if (wr < 0) {
    hs_push_exit_raw(h->event_id, -1, 0, "");
  } else {
    hs_push_exit(h->event_id, status);
  }
  hs_pty_release(h);
  return NULL;
}

static char **hs_split_nul(const char *data, int32_t len, const char *first_item, int *out_count) {
  int cap = 16;
  int n = 0;
  char **arr = (char **)calloc((size_t)cap, sizeof(char *));
  if (!arr) return NULL;
  if (first_item) {
    arr[n++] = strdup(first_item);
  }
  int32_t i = 0;
  while (data && i < len) {
    int32_t start = i;
    while (i < len && data[i] != '\0') i++;
    if (n + 2 >= cap) {
      cap *= 2;
      char **next = (char **)realloc(arr, (size_t)cap * sizeof(char *));
      if (!next) { free(arr); return NULL; }
      arr = next;
    }
    size_t slen = (size_t)(i - start);
    char *s = (char *)malloc(slen + 1);
    if (!s) { free(arr); return NULL; }
    if (slen > 0) memcpy(s, data + start, slen);
    s[slen] = '\0';
    arr[n++] = s;
    if (i < len && data[i] == '\0') i++;
  }
  arr[n] = NULL;
  if (out_count) *out_count = n;
  return arr;
}

static void hs_free_strv(char **arr) {
  if (!arr) return;
  for (int i = 0; arr[i] != NULL; i++) free(arr[i]);
  free(arr);
}

static int hs_is_exec_file(const char *path) {
  struct stat st;
  if (stat(path, &st) != 0) return 0;
  if (!S_ISREG(st.st_mode)) return 0;
  return access(path, X_OK) == 0;
}

static char *hs_resolve_program(const char *prog, char **envp) {
  if (!prog || prog[0] == '\0') return NULL;
  if (strchr(prog, '/') != NULL) return strdup(prog);
  const char *path_val = NULL;
  if (envp) {
    for (int i = 0; envp[i] != NULL; i++) {
      if (strncmp(envp[i], "PATH=", 5) == 0) {
        path_val = envp[i] + 5;
      }
    }
  }
  if (!path_val) path_val = "/usr/bin:/bin";
  const char *p = path_val;
  while (*p != '\0') {
    const char *colon = strchr(p, ':');
    size_t dlen = colon ? (size_t)(colon - p) : strlen(p);
    size_t plen = strlen(prog);
    char *cand = (char *)malloc(dlen + 1 + plen + 1);
    if (!cand) return NULL;
    if (dlen == 0) {
      memcpy(cand, prog, plen + 1);
    } else {
      memcpy(cand, p, dlen);
      cand[dlen] = '/';
      memcpy(cand + dlen + 1, prog, plen + 1);
    }
    if (hs_is_exec_file(cand)) return cand;
    free(cand);
    if (!colon) break;
    p = colon + 1;
  }
  return NULL;
}

int64_t hs_login_pty_spawn(
    int64_t event_id,
    const char *program,
    const char *args_nul,
    int32_t args_len,
    const char *env_nul,
    int32_t env_len,
    const char *cwd,
    int32_t cols,
    int32_t rows,
    char *err_buf,
    int32_t err_cap) {
  int argc = 0, envc = 0;
  char **argv = hs_split_nul(args_nul, args_len, program, &argc);
  char **envp = hs_split_nul(env_nul, env_len, NULL, &envc);
  if (!argv || !envp) {
    hs_free_strv(argv);
    hs_free_strv(envp);
    if (err_buf && err_cap > 0) snprintf(err_buf, (size_t)err_cap, "out of memory");
    return 0;
  }
  char *resolved = hs_resolve_program(program, envp);
  if (!resolved) {
    hs_free_strv(argv);
    hs_free_strv(envp);
    if (err_buf && err_cap > 0) snprintf(err_buf, (size_t)err_cap, "ENOENT: %s not found", program ? program : "");
    return 0;
  }

  struct winsize ws;
  memset(&ws, 0, sizeof(ws));
  ws.ws_col = (unsigned short)(cols > 0 ? cols : 1000);
  ws.ws_row = (unsigned short)(rows > 0 ? rows : 40);

  int master = -1, slave = -1;
  if (openpty(&master, &slave, NULL, NULL, &ws) < 0) {
    int e = errno;
    free(resolved);
    hs_free_strv(argv);
    hs_free_strv(envp);
    if (err_buf && err_cap > 0) snprintf(err_buf, (size_t)err_cap, "openpty: %s", strerror(e));
    return 0;
  }
  fcntl(master, F_SETFD, FD_CLOEXEC);
  int fl = fcntl(master, F_GETFL, 0);
  if (fl >= 0) fcntl(master, F_SETFL, fl | O_NONBLOCK);

  int wake_p[2] = {-1, -1};
  if (pipe(wake_p) < 0) {
    int e = errno;
    close(master);
    close(slave);
    free(resolved);
    hs_free_strv(argv);
    hs_free_strv(envp);
    if (err_buf && err_cap > 0) snprintf(err_buf, (size_t)err_cap, "pipe: %s", strerror(e));
    return 0;
  }
  fcntl(wake_p[0], F_SETFD, FD_CLOEXEC);
  fcntl(wake_p[1], F_SETFD, FD_CLOEXEC);
  fcntl(wake_p[0], F_SETFL, O_NONBLOCK);
  fcntl(wake_p[1], F_SETFL, O_NONBLOCK);

  int err_pipe[2] = {-1, -1};
  if (pipe(err_pipe) < 0) {
    int e = errno;
    close(wake_p[0]);
    close(wake_p[1]);
    close(master);
    close(slave);
    free(resolved);
    hs_free_strv(argv);
    hs_free_strv(envp);
    if (err_buf && err_cap > 0) snprintf(err_buf, (size_t)err_cap, "pipe: %s", strerror(e));
    return 0;
  }
  fcntl(err_pipe[0], F_SETFD, FD_CLOEXEC);
  fcntl(err_pipe[1], F_SETFD, FD_CLOEXEC);

  pid_t pid = fork();
  if (pid < 0) {
    int e = errno;
    close(err_pipe[0]);
    close(err_pipe[1]);
    close(wake_p[0]);
    close(wake_p[1]);
    close(master);
    close(slave);
    free(resolved);
    hs_free_strv(argv);
    hs_free_strv(envp);
    if (err_buf && err_cap > 0) snprintf(err_buf, (size_t)err_cap, "fork: %s", strerror(e));
    return 0;
  }
  if (pid == 0) {
    /* Unblock signals (station masks SIGTERM/SIGINT at startup) and restore default dispositions. */
    sigset_t empty;
    sigemptyset(&empty);
    pthread_sigmask(SIG_SETMASK, &empty, NULL);
    signal(SIGTERM, SIG_DFL);
    signal(SIGINT, SIG_DFL);
    signal(SIGPIPE, SIG_DFL);
    signal(SIGHUP, SIG_DFL);

    close(err_pipe[0]);
    close(wake_p[0]);
    close(wake_p[1]);
    close(master);
    setsid();
    ioctl(slave, TIOCSCTTY, 0);
    dup2(slave, 0);
    dup2(slave, 1);
    dup2(slave, 2);
    if (slave > 2) close(slave);
    if (cwd && cwd[0] != '\0') {
      if (chdir(cwd) != 0) {
        int e = errno;
        ssize_t _ = write(err_pipe[1], &e, sizeof(e));
        (void)_;
        _exit(126);
      }
    }
    execve(resolved, argv, envp);
    int e = errno;
    ssize_t _ = write(err_pipe[1], &e, sizeof(e));
    (void)_;
    _exit(127);
  }

  close(slave);
  close(err_pipe[1]);
  free(resolved);
  hs_free_strv(argv);
  hs_free_strv(envp);

  int exec_err = 0;
  ssize_t er = read(err_pipe[0], &exec_err, sizeof(exec_err));
  close(err_pipe[0]);
  if (er > 0 && exec_err != 0) {
    close(wake_p[0]);
    close(wake_p[1]);
    close(master);
    int st = 0;
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    if (err_buf && err_cap > 0) snprintf(err_buf, (size_t)err_cap, "%s", strerror(exec_err));
    return 0;
  }

  HsLoginPty *h = (HsLoginPty *)calloc(1, sizeof(HsLoginPty));
  if (!h) {
    close(wake_p[0]);
    close(wake_p[1]);
    close(master);
    kill(-pid, SIGKILL);
    int st = 0;
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    if (err_buf && err_cap > 0) snprintf(err_buf, (size_t)err_cap, "out of memory");
    return 0;
  }
  h->master_fd = master;
  h->wake_r = wake_p[0];
  h->wake_w = wake_p[1];
  h->pid = pid;
  h->event_id = event_id;
  pthread_mutex_init(&h->mu, NULL);
  h->refs = 2; /* caller + reader thread */

  pthread_t tid;
  if (pthread_create(&tid, NULL, hs_pty_reader, h) != 0) {
    close(wake_p[0]);
    close(wake_p[1]);
    close(master);
    h->master_fd = -1;
    h->wake_r = -1;
    h->wake_w = -1;
    kill(-pid, SIGKILL);
    int st = 0;
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    h->refs = 1;
    hs_pty_release(h);
    if (err_buf && err_cap > 0) snprintf(err_buf, (size_t)err_cap, "pthread_create failed");
    return 0;
  }
  pthread_detach(tid);
  return (int64_t)(intptr_t)h;
}

int32_t hs_login_pty_pid(int64_t handle) {
  if (handle == 0) return 0;
  HsLoginPty *h = (HsLoginPty *)(intptr_t)handle;
  return (int32_t)h->pid;
}

/* Non-blocking enqueue to worker thread write queue (never polls on sessions actor). */
int32_t hs_login_pty_write(int64_t handle, const uint8_t *data, int32_t len) {
  if (handle == 0 || !data || len <= 0) return 0;
  HsLoginPty *h = (HsLoginPty *)(intptr_t)handle;
  pthread_mutex_lock(&h->mu);
  int ok = 0;
  if (!h->closed && !h->write_failed && h->master_fd >= 0 && h->wlen + (size_t)len <= HS_PTY_WBUF_CAP) {
    memcpy(h->wbuf + h->wlen, data, (size_t)len);
    h->wlen += (size_t)len;
    hs_pty_wake_locked(h);
    ok = 1;
  }
  pthread_mutex_unlock(&h->mu);
  return ok;
}

/* Consumer acknowledges delivered output bytes, returning in-flight credit and resuming reads. */
void hs_login_pty_ack_output(int64_t handle, int32_t n) {
  if (handle == 0 || n <= 0) return;
  HsLoginPty *h = (HsLoginPty *)(intptr_t)handle;
  pthread_mutex_lock(&h->mu);
  size_t un = (size_t)n;
  int was_paused = h->inflight_out >= HS_PTY_INFLIGHT_CAP;
  if (un >= h->inflight_out) h->inflight_out = 0;
  else h->inflight_out -= un;
  if (was_paused && h->inflight_out < HS_PTY_INFLIGHT_CAP) {
    hs_pty_wake_locked(h);
  }
  pthread_mutex_unlock(&h->mu);
}

int32_t hs_login_pty_echo(int64_t handle) {
  if (handle == 0) return -1;
  HsLoginPty *h = (HsLoginPty *)(intptr_t)handle;
  pthread_mutex_lock(&h->mu);
  int fd = h->closed ? -1 : h->master_fd;
  pthread_mutex_unlock(&h->mu);
  if (fd < 0) return -1;
  struct termios tios;
  if (tcgetattr(fd, &tios) != 0) return -1;
  // Canonical mode with ECHO clear (e.g. `stty -echo`, getpass) is always a secret prompt (0).
  // ECHO set is definitely echoing (1).
  // Raw mode (-icanon -echo) is used by both interactive menus and raw-mode password prompts:
  // return -1 (None) so `LoginRun::on_settled` defers to `!secret_asked(line)`.
  if ((tios.c_lflag & ECHO) != 0) return 1;
  if ((tios.c_lflag & ICANON) != 0) return 0;
  return -1;
}

int32_t hs_login_pty_secret_helper(int64_t handle) {
  if (handle == 0) return 0;
  HsLoginPty *h = (HsLoginPty *)(intptr_t)handle;
  pthread_mutex_lock(&h->mu);
  int v = h->secret_helper;
  pthread_mutex_unlock(&h->mu);
  return v;
}

int32_t hs_login_pty_kill(int64_t handle, int32_t sig) {
  if (handle == 0) return -1;
  HsLoginPty *h = (HsLoginPty *)(intptr_t)handle;
  if (h->pid <= 0) return -1;
  pthread_mutex_lock(&h->mu);
  if (!h->cancel_requested) {
    h->cancel_requested = 1;
    h->cancel_deadline_ms = hs_mono_ms() + 500;
  }
  if (sig == SIGKILL) h->sigkill_sent = 1;
  hs_pty_wake_locked(h);
  pthread_mutex_unlock(&h->mu);
  int r1 = kill(-h->pid, sig);
  int r2 = kill(h->pid, sig);
  return (r1 == 0 || r2 == 0) ? 0 : -1;
}

void hs_login_pty_close(int64_t handle) {
  if (handle == 0) return;
  HsLoginPty *h = (HsLoginPty *)(intptr_t)handle;
  pthread_mutex_lock(&h->mu);
  h->closed = 1;
  int fd = h->master_fd;
  h->master_fd = -1;
  hs_pty_wake_locked(h);
  pthread_mutex_unlock(&h->mu);
  if (fd >= 0) close(fd);
  hs_pty_release(h);
}

#else

int64_t hs_login_pty_spawn(
    int64_t event_id, const char *program, const char *args_nul, int32_t args_len,
    const char *env_nul, int32_t env_len, const char *cwd, int32_t cols, int32_t rows,
    char *err_buf, int32_t err_cap) {
  (void)event_id; (void)program; (void)args_nul; (void)args_len;
  (void)env_nul; (void)env_len; (void)cwd; (void)cols; (void)rows;
  if (err_buf && err_cap > 0) snprintf(err_buf, (size_t)err_cap, "pty unsupported on windows");
  return 0;
}
int32_t hs_login_pty_pid(int64_t handle) { (void)handle; return 0; }
int32_t hs_login_pty_write(int64_t handle, const uint8_t *data, int32_t len) { (void)handle; (void)data; (void)len; return 0; }
void hs_login_pty_ack_output(int64_t handle, int32_t n) { (void)handle; (void)n; }
int32_t hs_login_pty_echo(int64_t handle) { (void)handle; return -1; }
int32_t hs_login_pty_secret_helper(int64_t handle) { (void)handle; return 0; }
int32_t hs_login_pty_kill(int64_t handle, int32_t sig) { (void)handle; (void)sig; return -1; }
void hs_login_pty_close(int64_t handle) { (void)handle; }

#endif
