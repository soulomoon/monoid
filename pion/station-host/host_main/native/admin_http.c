// The admin CLI's, enrollment's and the update command's requests through the shell (host_native's hn_http): the
// admin CLI and enrollment never follow a redirect; the update command does where station_cli asks, and no
// Authorization goes to another host.
#ifdef __APPLE__
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE
#endif
#elif !defined(_WIN32) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#include "../../host_native/native/net.h"

#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// One request; `headers` are "name: value" lines; the body taken whole up to `most` bytes, its header lines into
// `*head` (`*head_len`). NULL when it failed (`*code` 0) or `code` is NULL and the status is not 2xx.
static void *request(const char *method, const char *url, const char *headers, const char *body, int64_t body_len,
                     long timeout_ms, int follow, const char *proxy, const char *ca_pem, const char *connect_to,
                     int32_t wake, size_t most, int32_t *len, int32_t *code, char **head, int32_t *head_len) {
  hn_request rq = {
    .method = method, .url = url, .headers = headers, .body = body, .body_len = body_len > 0 ? (size_t)body_len : 0,
    .timeout_ms = timeout_ms, .follow = follow, .proxy = proxy, .ca_pem = ca_pem, .connect_to = connect_to,
    .wake = wake, .most = (int64_t)most,
  };
  hn_response rs;
  int ok = hn_http(&rq, &rs);
  if (code) *code = ok ? (int32_t)rs.status : 0;
  void *out = NULL;
  if (ok && (code || (rs.status >= 200 && rs.status < 300))) {
    out = rs.body;
    rs.body = NULL;
    *len = (int32_t)rs.body_len;
    if (head) { *head = rs.head; *head_len = (int32_t)rs.head_len; rs.head = NULL; }
  }
  hn_response_free(&rs);
  return out;
}

// The admin CLI's and enrollment's requests: JSON, posted where a body is given, 30 s, no redirect, 16 MiB.
void *host_cli_http(const char *url, const char *bearer, const char *body, int32_t *len, int32_t *code) {
  size_t n = strlen(bearer);
  char *headers = malloc(n + sizeof "\nContent-Type: application/json");
  if (!headers) return NULL;
  memcpy(headers, bearer, n);
  strcpy(headers + n, "\nContent-Type: application/json");
  void *p = request(*body ? "POST" : "GET", url, headers, body, (int64_t)strlen(body), 30000L, 0, NULL, NULL, NULL,
                    -1, 16 * 1024 * 1024, len, code, NULL, NULL);
  free(headers);
  return p;
}

void *host_admin_http(const char *url, const char *bearer, const char *body, int32_t *len) {
  return host_cli_http(url, bearer, body, len, NULL);
}

// station_cli's requests (the update command): its method, headers, body, timeout, redirects, proxy and CA as it asks;
// a canonical cloud's through its entry (`connect_to`); a delta's body up to `most` bytes.
void *host_cli_fetch(const char *method, const char *url, const char *headers, const char *body, int64_t body_len,
                     int32_t timeout_ms, int32_t follow, const char *proxy, const char *ca_pem, const char *connect_to,
                     int32_t wake, int64_t most, int32_t *len, int32_t *code, char **head, int32_t *head_len) {
  if (most <= 0 || most > INT32_MAX) return NULL;
  return request(method, url, headers, body, body_len, timeout_ms, follow, proxy, ca_pem, connect_to, wake,
                 (size_t)most, len, code, head, head_len);
}

#ifndef _WIN32
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/sysinfo.h>
#elif defined(__APPLE__)
#include <mach/mach.h>
#include <sys/sysctl.h>
#endif

int32_t host_cpu_count(void) {
  long n = sysconf(_SC_NPROCESSORS_ONLN);
  return (n > 0) ? (int32_t)n : 1;
}

int64_t host_mem_total(void) {
#ifdef __linux__
  struct sysinfo si;
  if (sysinfo(&si) == 0) return (int64_t)si.totalram * (int64_t)(si.mem_unit ? si.mem_unit : 1);
#elif defined(__APPLE__)
  uint64_t total = 0;
  size_t sz = sizeof(total);
  if (sysctlbyname("hw.memsize", &total, &sz, NULL, 0) == 0) return (int64_t)total;
#endif
  return 0;
}

int64_t host_mem_used(void) {
#ifdef __linux__
  struct sysinfo si;
  if (sysinfo(&si) == 0) {
    int64_t u = (int64_t)(si.mem_unit ? si.mem_unit : 1);
    int64_t mt = (int64_t)si.totalram * u;
    int64_t mf = ((int64_t)si.freeram + (int64_t)si.bufferram) * u;
    return (mt > mf) ? (mt - mf) : 0;
  }
#elif defined(__APPLE__)
  vm_statistics64_data_t vm;
  mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
  mach_port_t host = mach_host_self();
  kern_return_t kr = host_statistics64(host, HOST_VM_INFO64, (host_info64_t)&vm, &count);
  mach_port_deallocate(mach_task_self(), host);
  if (kr == KERN_SUCCESS) {
    int64_t used_pages = (int64_t)vm.internal_page_count - (int64_t)vm.purgeable_count
                       + (int64_t)vm.wire_count + (int64_t)vm.compressor_page_count;
    if (used_pages < 0) used_pages = 0;
    return used_pages * (int64_t)vm_page_size;
  }
#endif
  return 0;
}

int64_t host_swap_used(void) {
#ifdef __linux__
  struct sysinfo si;
  if (sysinfo(&si) == 0) {
    int64_t u = (int64_t)(si.mem_unit ? si.mem_unit : 1);
    int64_t st = (int64_t)si.totalswap * u;
    int64_t sf = (int64_t)si.freeswap * u;
    return (st > sf) ? (st - sf) : 0;
  }
#elif defined(__APPLE__)
  struct xsw_usage xsw;
  size_t sz = sizeof(xsw);
  if (sysctlbyname("vm.swapusage", &xsw, &sz, NULL, 0) == 0) return (int64_t)xsw.xsu_used;
#endif
  return 0;
}

int64_t host_uptime_sec(void) {
#ifdef __linux__
  struct sysinfo si;
  if (sysinfo(&si) == 0) return (int64_t)si.uptime;
#elif defined(__APPLE__)
  struct timeval bt;
  size_t sz = sizeof(bt);
  int mib[2] = { CTL_KERN, KERN_BOOTTIME };
  if (sysctl(mib, 2, &bt, &sz, NULL, 0) == 0) {
    time_t now = time(NULL);
    return now > bt.tv_sec ? (int64_t)(now - bt.tv_sec) : 0;
  }
#endif
  return 0;
}

int host_fd_set_nonblocking(int fd) {
  int flags = fcntl(fd, F_GETFL, 0);
  if (flags < 0) return -1;
  return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static int64_t host_mono_ms(void) {
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000);
}

// Non-blocking, cancel-aware loopback TCP connect (127.0.0.1:port).
// Returns >=0 connected non-blocking fd, -2 if cancelled, -1 on failure/timeout.
int host_tcp_connect_cancellable(int port, int cancel_fd, int timeout_ms) {
  if (port <= 0 || port > 65535) return -1;
  if (cancel_fd >= 0) {
    struct pollfd cp = { .fd = cancel_fd, .events = POLLIN, .revents = 0 };
    if (poll(&cp, 1, 0) > 0 && (cp.revents & (POLLIN | POLLHUP | POLLERR))) return -2;
  }
#if defined(SOCK_NONBLOCK) && defined(SOCK_CLOEXEC)
  int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
#else
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) != 0 || host_fd_set_nonblocking(fd) != 0) {
    close(fd);
    return -1;
  }
#ifdef SO_NOSIGPIPE
  int yes = 1;
  (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
#endif
#endif
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons((uint16_t)port);
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
  if (rc == 0) return fd;
  if (errno != EINPROGRESS) {
    close(fd);
    return -1;
  }
  int64_t deadline = host_mono_ms() + (timeout_ms > 0 ? (int64_t)timeout_ms : 0);
  for (;;) {
    int rem = timeout_ms > 0 ? (int)(deadline - host_mono_ms()) : 0;
    if (timeout_ms > 0 && rem <= 0) {
      close(fd);
      return -1;
    }
    struct pollfd pfs[2];
    pfs[0].fd = fd;
    pfs[0].events = POLLOUT;
    pfs[0].revents = 0;
    int nfds = 1;
    if (cancel_fd >= 0) {
      pfs[1].fd = cancel_fd;
      pfs[1].events = POLLIN;
      pfs[1].revents = 0;
      nfds = 2;
    }
    int pr = poll(pfs, (nfds_t)nfds, rem);
    if (pr < 0) {
      if (errno == EINTR) continue;
      close(fd);
      return -1;
    }
    if (pr == 0) {
      close(fd);
      return -1;
    }
    if (nfds == 2 && (pfs[1].revents & (POLLIN | POLLHUP | POLLERR))) {
      close(fd);
      return -2;
    }
    if (pfs[0].revents & (POLLOUT | POLLERR | POLLHUP)) {
      int err = 0;
      socklen_t len = sizeof(err);
      if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) != 0 || err != 0) {
        close(fd);
        return -1;
      }
      return fd;
    }
  }
}

// Non-blocking, cancel-aware write. Returns 0 on success, -3 if cancelled, -2 on timeout, -1 on error.
int host_fd_write_cancellable(int fd, const void *buf, int len, int cancel_fd, int timeout_ms) {
#if !defined(MSG_NOSIGNAL) && defined(SO_NOSIGPIPE)
  int yes = 1;
  (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
#endif
  const char *p = (const char *)buf;
  int left = len;
  while (left > 0) {
#ifdef MSG_NOSIGNAL
    ssize_t n = send(fd, p, (size_t)left, MSG_NOSIGNAL | MSG_DONTWAIT);
#else
    ssize_t n = send(fd, p, (size_t)left, MSG_DONTWAIT);
#endif
    if (n > 0) {
      p += n;
      left -= (int)n;
      continue;
    }
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      struct pollfd pfs[2];
      pfs[0].fd = fd;
      pfs[0].events = POLLOUT;
      int nfds = 1;
      if (cancel_fd >= 0) {
        pfs[1].fd = cancel_fd;
        pfs[1].events = POLLIN;
        nfds = 2;
      }
      int pr = poll(pfs, (nfds_t)nfds, timeout_ms);
      if (pr < 0) {
        if (errno == EINTR) continue;
        return -1;
      }
      if (pr == 0) return -2;
      if (nfds == 2 && (pfs[1].revents & (POLLIN | POLLHUP | POLLERR))) return -3;
      if (pfs[0].revents & (POLLERR | POLLHUP | POLLNVAL)) return -1;
      continue;
    }
    return -1;
  }
  return 0;
}

// Non-blocking, cancel-aware read. Returns >0 bytes, 0 EOF, -3 cancelled, -2 timeout, -1 error.
int host_fd_read_cancellable(int fd, void *buf, int cap, int cancel_fd, int timeout_ms) {
  for (;;) {
    struct pollfd pfs[2];
    pfs[0].fd = fd;
    pfs[0].events = POLLIN;
    int nfds = 1;
    if (cancel_fd >= 0) {
      pfs[1].fd = cancel_fd;
      pfs[1].events = POLLIN;
      nfds = 2;
    }
    int pr = poll(pfs, (nfds_t)nfds, timeout_ms);
    if (pr < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (pr == 0) return -2;
    if (nfds == 2 && (pfs[1].revents & (POLLIN | POLLHUP | POLLERR))) return -3;
    ssize_t n = recv(fd, buf, (size_t)cap, MSG_DONTWAIT);
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN || errno == EWOULDBLOCK) continue;
      return -1;
    }
    return (int)n;
  }
}

int host_fd_pump(int upstream_fd, int client_fd, int cancel_fd) {
  unsigned char buf[65536];
  for (;;) {
    struct pollfd pfs[3];
    pfs[0].fd = upstream_fd;
    pfs[0].events = POLLIN;
    pfs[1].fd = client_fd;
    pfs[1].events = POLLIN | POLLERR | POLLHUP;
#ifdef POLLRDHUP
    pfs[1].events |= POLLRDHUP;
#endif
    int nfds = 2;
    if (cancel_fd >= 0) {
      pfs[2].fd = cancel_fd;
      pfs[2].events = POLLIN;
      nfds = 3;
    }
    int pr = poll(pfs, (nfds_t)nfds, 1000);
    if (pr < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (nfds == 3 && (pfs[2].revents & (POLLIN | POLLHUP | POLLERR))) return 0;
    if (pfs[1].revents & (POLLERR | POLLHUP
#ifdef POLLRDHUP
      | POLLRDHUP
#endif
    )) return 0;
    if (pfs[1].revents & POLLIN) {
      unsigned char peek;
      ssize_t pn = recv(client_fd, &peek, 1, MSG_PEEK | MSG_DONTWAIT);
      if (pn == 0 || (pn < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) return 0;
    }
    if (pfs[0].revents & (POLLIN | POLLHUP | POLLERR)) {
      ssize_t n = recv(upstream_fd, buf, sizeof(buf), MSG_DONTWAIT);
      if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) continue;
      if (n <= 0) return n == 0 ? 0 : -1;
      if (host_fd_write_cancellable(client_fd, buf, (int)n, cancel_fd, 5000) < 0) return 0;
    }
  }
}

int host_utimes_ms(const char *path, int64_t ms) {
  struct timespec ts[2];
  ts[0].tv_sec = (time_t)(ms / 1000);
  ts[0].tv_nsec = (long)((ms % 1000) * 1000000);
  ts[1] = ts[0];
  if (utimensat(AT_FDCWD, path, ts, 0) != 0) return -errno;
  return 0;
}

int host_fd_shutdown_write(int fd) {
  return shutdown(fd, SHUT_WR) == 0 ? 0 : -errno;
}

int host_unix_connect_err(const char *path) {
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -errno;
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  size_t len = strlen(path);
  if (len >= sizeof(addr.sun_path)) { close(fd); return -EINVAL; }
  memcpy(addr.sun_path, path, len + 1);
  int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
  int err = rc == 0 ? 0 : -errno;
  close(fd);
  return err;
}

// Non-blocking, cancel-aware TCP connect to any host:port.
// Returns >=0 connected non-blocking fd, -2 if cancelled, -1 on failure/timeout.
int host_tcp_connect_host(const char *host, int port, int cancel_fd, int timeout_ms) {
  if (!host || !*host || port <= 0 || port > 65535) return -1;
  struct addrinfo hints, *res = NULL;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  char port_s[16];
  snprintf(port_s, sizeof(port_s), "%d", port);
  if (getaddrinfo(host, port_s, &hints, &res) != 0 || !res) return -1;
  int fd = -1;
  for (struct addrinfo *p = res; p; p = p->ai_next) {
    fd = socket(p->ai_family, p->ai_socktype, p->ai_protocol);
    if (fd < 0) continue;
    fcntl(fd, F_SETFD, FD_CLOEXEC);
    host_fd_set_nonblocking(fd);
    int rc = connect(fd, p->ai_addr, p->ai_addrlen);
    if (rc == 0) { freeaddrinfo(res); return fd; }
    if (errno != EINPROGRESS) { close(fd); fd = -1; continue; }
    int64_t deadline = host_mono_ms() + (timeout_ms > 0 ? (int64_t)timeout_ms : 5000);
    int connected = 0;
    for (;;) {
      int rem = (int)(deadline - host_mono_ms());
      if (rem <= 0) break;
      struct pollfd pfs[2];
      pfs[0].fd = fd; pfs[0].events = POLLOUT; pfs[0].revents = 0;
      int nfds = 1;
      if (cancel_fd >= 0) { pfs[1].fd = cancel_fd; pfs[1].events = POLLIN; pfs[1].revents = 0; nfds = 2; }
      int pr = poll(pfs, (nfds_t)nfds, rem);
      if (pr < 0) { if (errno == EINTR) continue; break; }
      if (pr == 0) break;
      if (nfds == 2 && (pfs[1].revents & (POLLIN | POLLHUP | POLLERR))) {
        close(fd); freeaddrinfo(res); return -2;
      }
      if (pfs[0].revents & (POLLOUT | POLLERR | POLLHUP)) {
        int err = 0; socklen_t len = sizeof(err);
        if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) == 0 && err == 0) connected = 1;
        break;
      }
    }
    if (connected) { freeaddrinfo(res); return fd; }
    close(fd); fd = -1;
  }
  freeaddrinfo(res);
  return -1;
}

int host_kill_pgid(int pgid, int sig) {
  if (pgid <= 1) return -1;
  return kill(-pgid, sig) == 0 ? 0 : -errno;
}
// poll(2) over an array of `struct pollfd` (fd, events, revents; POLLIN 1, POLLOUT 4, POLLERR 8, POLLHUP 16, POLLNVAL
// 32 as Linux and macOS number them), for Pion code that lays one out itself (devices_connects.pion).
int host_poll(void *fds, int64_t nfds, int timeout_ms) {
  return poll((struct pollfd *)fds, (nfds_t)nfds, timeout_ms);
}

#else
// Windows: the machine's figures from the system (GetActiveProcessorCount, GlobalMemoryStatusEx, GetTickCount64), and
// the sockets here Winsock's (pion_rt.c's descriptors are SOCKETs), waited on with select: Winsock reports a connect
// that failed in its exception set, which WSAPoll before Windows 10 2004 never says.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <afunix.h>
#include <windows.h>
#include <errno.h>
#include <tlhelp32.h>

static SOCKET admin_sock(int fd) { return (SOCKET)(uintptr_t)(unsigned)fd; }

static INIT_ONCE admin_wsa_once = INIT_ONCE_STATIC_INIT;
static BOOL CALLBACK admin_wsa_start(PINIT_ONCE once, PVOID param, PVOID *ctx) {
  (void)once; (void)param; (void)ctx;
  WSADATA wsa;
  return WSAStartup(MAKEWORD(2, 2), &wsa) == 0;
}
static int admin_wsa(void) { return InitOnceExecuteOnce(&admin_wsa_once, admin_wsa_start, NULL, NULL) != 0; }

int32_t host_cpu_count(void) {
  DWORD n = GetActiveProcessorCount(ALL_PROCESSOR_GROUPS);
  return n > 0 ? (int32_t)n : 1;
}

static int admin_memory(MEMORYSTATUSEX *m) {
  memset(m, 0, sizeof *m);
  m->dwLength = sizeof *m;
  return GlobalMemoryStatusEx(m) != 0;
}

int64_t host_mem_total(void) {
  MEMORYSTATUSEX m;
  return admin_memory(&m) ? (int64_t)m.ullTotalPhys : 0;
}

int64_t host_mem_used(void) {
  MEMORYSTATUSEX m;
  if (!admin_memory(&m)) return 0;
  return m.ullTotalPhys > m.ullAvailPhys ? (int64_t)(m.ullTotalPhys - m.ullAvailPhys) : 0;
}

// The page file in use: the commit charge beyond what physical memory holds.
int64_t host_swap_used(void) {
  MEMORYSTATUSEX m;
  if (!admin_memory(&m)) return 0;
  uint64_t committed = m.ullTotalPageFile > m.ullAvailPageFile ? m.ullTotalPageFile - m.ullAvailPageFile : 0;
  uint64_t phys = m.ullTotalPhys > m.ullAvailPhys ? m.ullTotalPhys - m.ullAvailPhys : 0;
  return committed > phys ? (int64_t)(committed - phys) : 0;
}

int64_t host_uptime_sec(void) { return (int64_t)(GetTickCount64() / 1000ULL); }

int host_fd_set_nonblocking(int fd) {
  u_long on = 1;
  return fd >= 0 && ioctlsocket(admin_sock(fd), FIONBIO, &on) == 0 ? 0 : -1;
}

static int64_t host_mono_ms(void) { return (int64_t)GetTickCount64(); }

enum { WAIT_READ = 1, WAIT_WRITE = 2 };

// Waits for `fd` to be ready (`how`) or `cancel_fd` readable, `ms` at most (< 0: no bound). 1 ready, 2 cancelled, 0
// timed out, -1 failed (a connect that failed is ready: SO_ERROR says how it went).
static int admin_wait(int fd, int how, int cancel_fd, int ms) {
  fd_set rd, wr, ex;
  FD_ZERO(&rd);
  FD_ZERO(&wr);
  FD_ZERO(&ex);
  if (how & WAIT_READ) FD_SET(admin_sock(fd), &rd);
  if (how & WAIT_WRITE) { FD_SET(admin_sock(fd), &wr); FD_SET(admin_sock(fd), &ex); }
  if (cancel_fd >= 0) FD_SET(admin_sock(cancel_fd), &rd);
  struct timeval tv = { .tv_sec = ms / 1000, .tv_usec = (ms % 1000) * 1000 };
  int n = select(0, &rd, &wr, &ex, ms < 0 ? NULL : &tv);
  if (n == SOCKET_ERROR) return -1;
  if (n == 0) return 0;
  if (cancel_fd >= 0 && FD_ISSET(admin_sock(cancel_fd), &rd)) return 2;
  return 1;
}

static int admin_connected(SOCKET s) {
  int err = 0, len = (int)sizeof err;
  return getsockopt(s, SOL_SOCKET, SO_ERROR, (char *)&err, &len) == 0 && err == 0;
}

// Dials `to` from a new non-blocking socket kept from child processes: the socket, -2 cancelled, -1 failed or timed out.
static int admin_dial(const struct sockaddr *to, int to_len, int family, int cancel_fd, int64_t deadline) {
  SOCKET s = WSASocketW(family, SOCK_STREAM, IPPROTO_TCP, NULL, 0, WSA_FLAG_NO_HANDLE_INHERIT);
  if (s == INVALID_SOCKET) return -1;
  if ((uint64_t)s > 0x7FFFFFFFULL || host_fd_set_nonblocking((int)s) != 0) { closesocket(s); return -1; }
  if (connect(s, to, to_len) == 0) return (int)s;
  if (WSAGetLastError() != WSAEWOULDBLOCK) { closesocket(s); return -1; }
  // (one look at least, as poll with what is left of the deadline, nothing left being 0)
  int64_t left = deadline - host_mono_ms();
  int r = admin_wait((int)s, WAIT_WRITE, cancel_fd, left > 0 ? (left > INT32_MAX ? INT32_MAX : (int)left) : 0);
  if (r == 2) { closesocket(s); return -2; }
  if (r == 1 && admin_connected(s)) return (int)s;
  closesocket(s);
  return -1;
}

static int admin_cancelled(int cancel_fd) { return cancel_fd >= 0 && admin_wait(-1, 0, cancel_fd, 0) == 2; }

// Non-blocking, cancel-aware loopback TCP connect (127.0.0.1:port).
// Returns >=0 connected non-blocking fd, -2 if cancelled, -1 on failure/timeout.
int host_tcp_connect_cancellable(int port, int cancel_fd, int timeout_ms) {
  if (port <= 0 || port > 65535 || !admin_wsa()) return -1;
  if (admin_cancelled(cancel_fd)) return -2;
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons((uint16_t)port);
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  int64_t deadline = host_mono_ms() + (timeout_ms > 0 ? (int64_t)timeout_ms : 0);
  return admin_dial((struct sockaddr *)&addr, (int)sizeof addr, AF_INET, cancel_fd, deadline);
}

// Non-blocking, cancel-aware write. Returns 0 on success, -3 if cancelled, -2 on timeout, -1 on error.
int host_fd_write_cancellable(int fd, const void *buf, int len, int cancel_fd, int timeout_ms) {
  const char *p = (const char *)buf;
  int left = len;
  while (left > 0) {
    int r = admin_wait(fd, WAIT_WRITE, cancel_fd, timeout_ms);
    if (r == 0) return -2;
    if (r == 2) return -3;
    if (r < 0) return -1;
    int n = send(admin_sock(fd), p, left, 0);
    if (n > 0) {
      p += n;
      left -= n;
      continue;
    }
    if (n == SOCKET_ERROR && WSAGetLastError() == WSAEWOULDBLOCK) continue;
    return -1;
  }
  return 0;
}

// Non-blocking, cancel-aware read. Returns >0 bytes, 0 EOF, -3 cancelled, -2 timeout, -1 error.
int host_fd_read_cancellable(int fd, void *buf, int cap, int cancel_fd, int timeout_ms) {
  for (;;) {
    int r = admin_wait(fd, WAIT_READ, cancel_fd, timeout_ms);
    if (r == 0) return -2;
    if (r == 2) return -3;
    if (r < 0) return -1;
    int n = recv(admin_sock(fd), (char *)buf, cap, 0);
    if (n == SOCKET_ERROR) {
      if (WSAGetLastError() == WSAEWOULDBLOCK) continue;
      return -1;
    }
    return n;
  }
}

int host_fd_pump(int upstream_fd, int client_fd, int cancel_fd) {
  char *chunk = malloc(65536);
  if (!chunk) return -1;
  int rc = 0;
  for (;;) {
    fd_set rd, ex;
    FD_ZERO(&rd);
    FD_ZERO(&ex);
    FD_SET(admin_sock(upstream_fd), &rd);
    FD_SET(admin_sock(client_fd), &rd);
    FD_SET(admin_sock(client_fd), &ex);
    if (cancel_fd >= 0) FD_SET(admin_sock(cancel_fd), &rd);
    struct timeval tv = { .tv_sec = 1, .tv_usec = 0 };
    int n = select(0, &rd, NULL, &ex, &tv);
    if (n == SOCKET_ERROR) { rc = -1; break; }
    if (cancel_fd >= 0 && FD_ISSET(admin_sock(cancel_fd), &rd)) break;
    if (FD_ISSET(admin_sock(client_fd), &ex)) break;
    if (FD_ISSET(admin_sock(client_fd), &rd)) {
      // (the client said nothing the pump reads: readable is its going away)
      char peek;
      int pn = recv(admin_sock(client_fd), &peek, 1, MSG_PEEK);
      if (pn == 0 || (pn == SOCKET_ERROR && WSAGetLastError() != WSAEWOULDBLOCK)) break;
    }
    if (FD_ISSET(admin_sock(upstream_fd), &rd)) {
      int got = recv(admin_sock(upstream_fd), chunk, 65536, 0);
      if (got == SOCKET_ERROR && WSAGetLastError() == WSAEWOULDBLOCK) continue;
      if (got <= 0) { rc = got == 0 ? 0 : -1; break; }
      if (host_fd_write_cancellable(client_fd, chunk, got, cancel_fd, 5000) < 0) break;
    }
  }
  free(chunk);
  return rc;
}

static int admin_errno(DWORD e) {
  switch (e) {
    case ERROR_FILE_NOT_FOUND: case ERROR_PATH_NOT_FOUND: return ENOENT;
    case ERROR_ACCESS_DENIED: case ERROR_SHARING_VIOLATION: return EACCES;
    case ERROR_INVALID_NAME: case ERROR_INVALID_PARAMETER: return EINVAL;
    default: return EIO;
  }
}

static wchar_t *admin_wide(const char *utf8) {
  int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, NULL, 0);
  if (n <= 0) return NULL;
  wchar_t *w = malloc((size_t)n * sizeof(wchar_t));
  if (w && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, w, n) != n) { free(w); w = NULL; }
  return w;
}

// Sets a file's or directory's access and modification times (utimensat's, followed as it follows links).
int host_utimes_ms(const char *path, int64_t ms) {
  wchar_t *w = admin_wide(path);
  if (!w) return -EINVAL;
  HANDLE h = CreateFileW(w, FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
                         OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
  DWORD opened = GetLastError();
  free(w);
  if (h == INVALID_HANDLE_VALUE) return -admin_errno(opened);
  if (ms <= -11644473600000LL) { CloseHandle(h); return -EINVAL; }
  // (100 ns ticks since 1601: the Unix epoch is 11644473600 s after it)
  unsigned long long ticks = (unsigned long long)(ms + 11644473600000LL) * 10000ULL;
  FILETIME t = { .dwLowDateTime = (DWORD)ticks, .dwHighDateTime = (DWORD)(ticks >> 32) };
  int rc = SetFileTime(h, NULL, &t, &t) ? 0 : -admin_errno(GetLastError());
  CloseHandle(h);
  return rc;
}

int host_fd_shutdown_write(int fd) {
  if (shutdown(admin_sock(fd), SD_SEND) == 0) return 0;
  return WSAGetLastError() == WSAENOTCONN ? -ENOTCONN : -EIO;
}

static int admin_wsa_errno(int e) {
  switch (e) {
    case WSAECONNREFUSED: return ECONNREFUSED;
    case WSAEACCES: return EACCES;
    case WSAEINVAL: case WSAEFAULT: return EINVAL;
    case WSAETIMEDOUT: return ETIMEDOUT;
    case WSAEADDRNOTAVAIL: case WSAENETUNREACH: case WSAEHOSTUNREACH: return ENOENT;
    default: return EIO;
  }
}

int host_unix_connect_err(const char *path) {
  if (!admin_wsa()) return -EIO;
  SOCKET s = WSASocketW(AF_UNIX, SOCK_STREAM, 0, NULL, 0, WSA_FLAG_NO_HANDLE_INHERIT);
  if (s == INVALID_SOCKET) return -admin_wsa_errno(WSAGetLastError());
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  size_t len = strlen(path);
  if (len >= sizeof(addr.sun_path)) { closesocket(s); return -EINVAL; }
  memcpy(addr.sun_path, path, len + 1);
  int err = connect(s, (struct sockaddr *)&addr, (int)sizeof(addr)) == 0 ? 0 : -admin_wsa_errno(WSAGetLastError());
  closesocket(s);
  return err;
}

// Non-blocking, cancel-aware TCP connect to any host:port.
// Returns >=0 connected non-blocking fd, -2 if cancelled, -1 on failure/timeout.
int host_tcp_connect_host(const char *host, int port, int cancel_fd, int timeout_ms) {
  if (!host || !*host || port <= 0 || port > 65535 || !admin_wsa()) return -1;
  struct addrinfo hints, *res = NULL;
  memset(&hints, 0, sizeof(hints));
  hints.ai_family = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;
  char port_s[16];
  snprintf(port_s, sizeof(port_s), "%d", port);
  if (getaddrinfo(host, port_s, &hints, &res) != 0 || !res) return -1;
  for (struct addrinfo *p = res; p; p = p->ai_next) {
    int64_t deadline = host_mono_ms() + (timeout_ms > 0 ? (int64_t)timeout_ms : 5000);
    int fd = admin_dial(p->ai_addr, (int)p->ai_addrlen, p->ai_family, cancel_fd, deadline);
    if (fd >= 0 || fd == -2) { freeaddrinfo(res); return fd; }
  }
  freeaddrinfo(res);
  return -1;
}

// poll(2)'s array as Linux and macOS lay it out (int fd, short events, short revents; POLLIN 1, POLLOUT 4, POLLERR 8,
// POLLHUP 16, POLLNVAL 32), its sockets waited on with WSAPoll; a negative fd is passed over as poll passes it over.
int host_poll(void *fds, int64_t nfds, int timeout_ms) {
  typedef struct { int32_t fd; int16_t events, revents; } unix_pollfd;
  unix_pollfd *u = fds;
  if (nfds < 0 || nfds > 1024) return -1;
  WSAPOLLFD *w = calloc(nfds ? (size_t)nfds : 1, sizeof *w);
  int *at = calloc(nfds ? (size_t)nfds : 1, sizeof *at);
  if (!w || !at) { free(w); free(at); return -1; }
  ULONG k = 0;
  for (int64_t i = 0; i < nfds; ++i) {
    u[i].revents = 0;
    if (u[i].fd < 0) continue;
    w[k].fd = admin_sock(u[i].fd);
    w[k].events = (SHORT)(((u[i].events & 1) ? POLLRDNORM : 0) | ((u[i].events & 4) ? POLLWRNORM : 0));
    at[k++] = (int)i;
  }
  int n = 0;
  if (k == 0) {
    if (timeout_ms > 0) Sleep((DWORD)timeout_ms);
  } else {
    n = WSAPoll(w, k, timeout_ms < 0 ? -1 : timeout_ms);
    for (ULONG j = 0; n > 0 && j < k; ++j) {
      SHORT r = w[j].revents;
      u[at[j]].revents = (int16_t)(((r & (POLLRDNORM | POLLRDBAND)) ? 1 : 0) | ((r & POLLWRNORM) ? 4 : 0) |
                                   ((r & POLLERR) ? 8 : 0) | ((r & POLLHUP) ? 16 : 0) | ((r & POLLNVAL) ? 32 : 0));
    }
  }
  free(w);
  free(at);
  return n == SOCKET_ERROR ? -1 : n;
}

// A process group as Windows has one: `pgid` (its leader, as station_sys starts each tool's tree) and every process
// descended from it, its leader gone or not. Signal 0 asks whether any is running (-ESRCH when none); any other ends
// them all (TerminateProcess: Windows has no signals to send), the youngest first.
int host_kill_pgid(int pgid, int sig) {
  if (pgid <= 1) return -1;
  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap == INVALID_HANDLE_VALUE) return -EIO;
  size_t cap = 256, n = 0;
  PROCESSENTRY32W *all = malloc(cap * sizeof *all);
  PROCESSENTRY32W e;
  e.dwSize = sizeof e;
  for (BOOL more = all && Process32FirstW(snap, &e); more; more = Process32NextW(snap, &e)) {
    if (n == cap) {
      PROCESSENTRY32W *grown = realloc(all, cap * 2 * sizeof *all);
      if (!grown) break;
      all = grown;
      cap *= 2;
    }
    all[n++] = e;
  }
  CloseHandle(snap);
  if (!all) return -ENOMEM;
  // The tree's pids in the order they were found (parents before children); `in` marks entries taken.
  DWORD *tree = malloc((n + 1) * sizeof *tree);
  char *in = calloc(n ? n : 1, 1);
  if (!tree || !in) { free(all); free(tree); free(in); return -ENOMEM; }
  size_t k = 0;
  tree[k++] = (DWORD)pgid;
  for (size_t at = 0; at < k; ++at) {
    for (size_t i = 0; i < n; ++i) {
      if (!in[i] && all[i].th32ParentProcessID == tree[at] && all[i].th32ProcessID != tree[at] &&
          all[i].th32ProcessID != (DWORD)pgid) {
        in[i] = 1;
        tree[k++] = all[i].th32ProcessID;
      }
    }
  }
  int leader_running = 0;
  for (size_t i = 0; i < n; ++i) if (all[i].th32ProcessID == (DWORD)pgid) leader_running = 1;
  free(all);
  free(in);
  int found = 0, failed = 0;
  for (size_t j = k; j-- > 0;) {
    if (j == 0 && !leader_running) break;
    HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, FALSE, tree[j]);
    if (!p) continue;
    DWORD code = 0;
    if (GetExitCodeProcess(p, &code) && code == STILL_ACTIVE) {
      found = 1;
      if (sig != 0 && !TerminateProcess(p, 128u + (unsigned)sig)) failed = 1;
    }
    CloseHandle(p);
  }
  free(tree);
  if (!found) return -ESRCH;
  return failed ? -EPERM : 0;
}
#endif
