// OS process/socket inspection, 4-tuple loopback lookup, and bounded file I/O for host_devices.
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <iphlpapi.h>
#include <tlhelp32.h>
#include <winternl.h>
#include <bcrypt.h>
#include <fcntl.h>
#include <io.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <wchar.h>

static BOOL CALLBACK hd_init_wsa(PINIT_ONCE once, PVOID arg, PVOID *context) {
  (void)once;
  (void)arg;
  (void)context;
  WSADATA data;
  return WSAStartup(MAKEWORD(2, 2), &data) == 0;
}

static int hd_wsa(void) {
  static INIT_ONCE once = INIT_ONCE_STATIC_INIT;
  return InitOnceExecuteOnce(&once, hd_init_wsa, NULL, NULL) != 0;
}

static SOCKET hd_socket(int fd) { return (SOCKET)(uintptr_t)(uint32_t)fd; }

int hd_self_pid(void) { return (int)GetCurrentProcessId(); }
// Persisted Windows jobs use the runner PID as their group identifier.
int hd_self_pgid(void) { return hd_self_pid(); }

int hd_shutdown_wr(int fd) { return shutdown(hd_socket(fd), SD_SEND); }

int hd_set_sockbuf(int fd, int bytes) {
  SOCKET s = hd_socket(fd);
  int r1 = setsockopt(s, SOL_SOCKET, SO_SNDBUF, (const char *)&bytes, sizeof(bytes));
  int r2 = setsockopt(s, SOL_SOCKET, SO_RCVBUF, (const char *)&bytes, sizeof(bytes));
  return r1 == 0 && r2 == 0 ? 0 : -1;
}

static int hd_port(int fd, int peer) {
  struct sockaddr_storage addr;
  int len = sizeof(addr);
  SOCKET socket = hd_socket(fd);
  int rc = peer ? getpeername(socket, (struct sockaddr *)&addr, &len) :
                  getsockname(socket, (struct sockaddr *)&addr, &len);
  if (rc != 0) return -1;
  if (addr.ss_family == AF_INET) return ntohs(((struct sockaddr_in *)&addr)->sin_port);
  if (addr.ss_family == AF_INET6) return ntohs(((struct sockaddr_in6 *)&addr)->sin6_port);
  return -1;
}

int hd_local_port(int fd) { return hd_port(fd, 0); }
int hd_peer_port(int fd) { return hd_port(fd, 1); }

int hd_tcp_write_nosig(int fd, const void *buf, int len) {
  if (len <= 0) return 0;
  int n = send(hd_socket(fd), buf, len, 0);
  return n >= 0 ? n : WSAGetLastError() == WSAEWOULDBLOCK ? -2 : -1;
}

int hd_tcp_read_nb(int fd, void *buf, int cap) {
  if (cap <= 0) return 0;
  int n = recv(hd_socket(fd), buf, cap, 0);
  return n >= 0 ? n : WSAGetLastError() == WSAEWOULDBLOCK ? -2 : -1;
}

int hd_poll_write_broken(int fd) {
  WSAPOLLFD poll = { .fd = hd_socket(fd), .events = POLLWRNORM };
  return WSAPoll(&poll, 1, 0) < 0 || (poll.revents & (POLLERR | POLLHUP | POLLNVAL)) != 0;
}

int hd_tcp_connect_nb(const char *host, int port) {
  if (!host || port <= 0 || port > 65535 || !hd_wsa()) return -1;
  const char *text = _stricmp(host, "localhost") == 0 ? "127.0.0.1" : host;
  struct sockaddr_in v4 = { .sin_family = AF_INET, .sin_port = htons((uint16_t)port) };
  struct sockaddr_in6 v6 = { .sin6_family = AF_INET6, .sin6_port = htons((uint16_t)port) };
  const struct sockaddr *addr;
  int len;
  if (InetPtonA(AF_INET, text, &v4.sin_addr) == 1) {
    addr = (const struct sockaddr *)&v4;
    len = sizeof(v4);
  } else if (InetPtonA(AF_INET6, text, &v6.sin6_addr) == 1) {
    addr = (const struct sockaddr *)&v6;
    len = sizeof(v6);
  } else return -1;
  SOCKET s = WSASocketW(addr->sa_family, SOCK_STREAM, IPPROTO_TCP, NULL, 0, WSA_FLAG_NO_HANDLE_INHERIT);
  if (s == INVALID_SOCKET) return -1;
  u_long on = 1;
  // Pion's poller exposes a nonnegative Int and recovers the actual Winsock handle.
  if (s <= INT32_MAX && ioctlsocket(s, FIONBIO, &on) == 0 &&
      (connect(s, addr, len) == 0 || WSAGetLastError() == WSAEWOULDBLOCK)) return (int)s;
  closesocket(s);
  return -1;
}

int hd_tcp_connect_finish(int fd) {
  int error = 0, len = sizeof(error);
  if (fd < 0 || getsockopt(hd_socket(fd), SOL_SOCKET, SO_ERROR, (char *)&error, &len) != 0 || error) return -1;
  struct sockaddr_storage peer;
  len = sizeof(peer);
  return getpeername(hd_socket(fd), (struct sockaddr *)&peer, &len) == 0 ? 0 : -1;
}

int hd_free_loopback_port(void) {
  if (!hd_wsa()) return -1;
  SOCKET s = WSASocketW(AF_INET, SOCK_STREAM, IPPROTO_TCP, NULL, 0, WSA_FLAG_NO_HANDLE_INHERIT);
  if (s == INVALID_SOCKET) return -1;
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = 0;
  int port = -1;
  int len = sizeof(addr);
  if (bind(s, (struct sockaddr *)&addr, sizeof(addr)) == 0 &&
      getsockname(s, (struct sockaddr *)&addr, &len) == 0) {
    port = (int)ntohs(addr.sin_port);
  }
  closesocket(s);
  return port;
}

void hd_sleep_ms(int ms) {
  if (ms > 0) Sleep((DWORD)ms);
}

typedef struct {
  int fd;
  volatile LONG stop;
  volatile LONG gone;
  HANDLE thread;
} hd_sock_drain_t;

static DWORD WINAPI hd_sock_drain_win_main(LPVOID arg) {
  hd_sock_drain_t *d = (hd_sock_drain_t *)arg;
  char buf[4096];
  while (InterlockedCompareExchange(&d->stop, 0, 0) == 0) {
    WSAPOLLFD p;
    p.fd = hd_socket(d->fd);
    p.events = POLLRDNORM;
    p.revents = 0;
    int rc = WSAPoll(&p, 1, 50);
    if (rc < 0) break;
    if (rc == 0) continue;
    if ((p.revents & (POLLERR | POLLNVAL)) != 0) break;
    int n = recv(hd_socket(d->fd), buf, (int)sizeof(buf), 0);
    if (n == 0) break;
    if (n < 0) {
      int err = WSAGetLastError();
      if (err == WSAEWOULDBLOCK) continue;
      break;
    }
  }
  InterlockedExchange(&d->gone, 1);
  return 0;
}

int64_t hd_sock_drain_start(int fd) {
  if (fd < 0) return 0;
  hd_sock_drain_t *d = (hd_sock_drain_t *)calloc(1, sizeof(*d));
  if (!d) return 0;
  d->fd = fd;
  d->thread = CreateThread(NULL, 0, hd_sock_drain_win_main, d, 0, NULL);
  if (!d->thread) {
    free(d);
    return 0;
  }
  return (int64_t)(uintptr_t)d;
}

int hd_sock_drain_is_gone(int64_t h) {
  if (h == 0) return 1;
  hd_sock_drain_t *d = (hd_sock_drain_t *)(uintptr_t)h;
  return InterlockedCompareExchange(&d->gone, 0, 0) != 0 ? 1 : 0;
}

void hd_sock_drain_stop(int64_t h) {
  if (h == 0) return;
  hd_sock_drain_t *d = (hd_sock_drain_t *)(uintptr_t)h;
  InterlockedExchange(&d->stop, 1);
  if (d->fd >= 0) shutdown(hd_socket(d->fd), SD_BOTH);
  if (d->thread) {
    WaitForSingleObject(d->thread, INFINITE);
    CloseHandle(d->thread);
  }
  if (d->fd >= 0) {
    closesocket(hd_socket(d->fd));
    d->fd = -1;
  }
  free(d);
}

static wchar_t *hd_path(const char *path) {
  if (!path || !*path) return NULL;
  const DWORD flags = MB_ERR_INVALID_CHARS;
  int n = MultiByteToWideChar(CP_UTF8, flags, path, -1, NULL, 0);
  wchar_t *wide = n ? malloc((size_t)n * sizeof(*wide)) : NULL;
  if (!wide) return NULL;
  if (!MultiByteToWideChar(CP_UTF8, flags, path, -1, wide, n)) { free(wide); return NULL; }
  for (wchar_t *p = wide; *p; ++p) if (*p == L'/') *p = L'\\';
  if (wcsncmp(wide, L"\\\\?\\", 4) == 0 || wcsncmp(wide, L"\\\\.\\", 4) == 0) { free(wide); return NULL; }
  DWORD cap = GetFullPathNameW(wide, 0, NULL, NULL);
  wchar_t *abs = cap && cap <= 32760 ? malloc(((size_t)cap + 8) * sizeof(*abs)) : NULL;
  DWORD used = abs ? GetFullPathNameW(wide, cap, abs + 8, NULL) : 0;
  free(wide);
  if (!used || used >= cap) { free(abs); return NULL; }
  if (abs[8] == L'\\' && abs[9] == L'\\') {
    memmove(abs + 8, abs + 10, (used - 1) * sizeof(*abs));
    memcpy(abs, L"\\\\?\\UNC\\", 8 * sizeof(*abs));
  } else if (used >= 3 && abs[9] == L':' && abs[10] == L'\\') {
    memmove(abs + 4, abs + 8, (used + 1) * sizeof(*abs));
    memcpy(abs, L"\\\\?\\", 4 * sizeof(*abs));
  } else { free(abs); return NULL; }
  return abs;
}

static int hd_is_file(HANDLE h, int reject_reparse) {
  FILE_ATTRIBUTE_TAG_INFO info;
  DWORD forbidden = FILE_ATTRIBUTE_DIRECTORY | (reject_reparse ? FILE_ATTRIBUTE_REPARSE_POINT : 0);
  return GetFileType(h) == FILE_TYPE_DISK &&
      GetFileInformationByHandleEx(h, FileAttributeTagInfo, &info, sizeof(info)) &&
      !(info.FileAttributes & forbidden);
}

#define HD_SHARE (FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
static int hd_open_file(const char *path, DWORD access, DWORD disposition, int writable) {
  wchar_t *wide = hd_path(path);
  if (!wide) return -1;
  HANDLE h = CreateFileW(wide, access, HD_SHARE, NULL, disposition,
                         writable ? FILE_FLAG_OPEN_REPARSE_POINT : FILE_ATTRIBUTE_NORMAL, NULL);
  DWORD error = GetLastError();
  free(wide);
  if (h == INVALID_HANDLE_VALUE)
    return error == ERROR_FILE_NOT_FOUND || error == ERROR_PATH_NOT_FOUND ? -2 : -1;
  if (!hd_is_file(h, writable) || (writable && disposition == OPEN_ALWAYS && !SetEndOfFile(h))) {
    CloseHandle(h);
    return -1;
  }
  int fd = _open_osfhandle((intptr_t)h, (writable ? _O_WRONLY : _O_RDONLY) | _O_BINARY | _O_NOINHERIT);
  if (fd < 0) CloseHandle(h);
  return fd;
}

int hd_open_ro_strict(const char *path) { return hd_open_file(path, GENERIC_READ, OPEN_EXISTING, 0); }
int hd_open_ro(const char *path) {
  int fd = hd_open_ro_strict(path);
  return fd < 0 ? -1 : fd;
}
int hd_open_trunc_wo(const char *path) { return hd_open_file(path, GENERIC_WRITE, OPEN_ALWAYS, 1); }
int hd_close_fd(int fd) { return fd < 0 ? 0 : _close(fd); }
int hd_close_sock(int fd) { return fd < 0 ? 0 : closesocket(hd_socket(fd)); }

int hd_read_fd(int fd, void *buf, int cap) { return cap > 0 ? _read(fd, buf, (unsigned)cap) : 0; }

int hd_pread_fd(int fd, void *buf, int cap, int64_t offset) {
  if (cap <= 0 || offset < 0) return 0;
  HANDLE file = ReOpenFile((HANDLE)_get_osfhandle(fd), GENERIC_READ, HD_SHARE, FILE_FLAG_OVERLAPPED);
  if (file == INVALID_HANDLE_VALUE) return -1;
  OVERLAPPED io = { .Offset = (DWORD)offset, .OffsetHigh = (DWORD)((uint64_t)offset >> 32) };
  DWORD got = 0;
  BOOL ok = ReadFile(file, buf, (DWORD)cap, &got, &io);
  if (!ok && GetLastError() == ERROR_IO_PENDING) ok = GetOverlappedResult(file, &io, &got, TRUE);
  DWORD error = GetLastError();
  CloseHandle(file);
  return ok ? (int)got : error == ERROR_HANDLE_EOF ? 0 : -1;
}

int hd_write_fd(int fd, const void *buf, int len) {
  int done = 0;
  while (done < len) {
    int n = _write(fd, (const char *)buf + done, (unsigned)(len - done));
    if (n <= 0) return -1;
    done += n;
  }
  return done;
}

int hd_mkdir_p(const char *dir) {
  wchar_t *wide = hd_path(dir);
  if (!wide) return -1;
  wchar_t *start = wide + 7;
  if (wcsncmp(wide, L"\\\\?\\UNC\\", 8) == 0) {
    wchar_t *server = wcschr(wide + 8, L'\\');
    start = server ? wcschr(server + 1, L'\\') : NULL;
    if (start) ++start;
  }
  int rc = 0;
  for (wchar_t *p = start; p; ++p) {
    if (*p != L'\\' && *p != 0) continue;
    wchar_t saved = *p;
    *p = 0;
    if (!CreateDirectoryW(wide, NULL)) {
      DWORD attrs = GetFileAttributesW(wide);
      if (attrs == INVALID_FILE_ATTRIBUTES || !(attrs & FILE_ATTRIBUTE_DIRECTORY)) rc = -1;
    }
    *p = saved;
    if (!saved || rc) break;
  }
  if (!start) {
    DWORD attrs = GetFileAttributesW(wide);
    if (attrs == INVALID_FILE_ATTRIBUTES || !(attrs & FILE_ATTRIBUTE_DIRECTORY)) rc = -1;
  }
  free(wide);
  return rc;
}

int hd_rename(const char *src, const char *dst) {
  wchar_t *from = hd_path(src), *to = hd_path(dst);
  int ok = from && to && MoveFileExW(from, to, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH);
  free(from);
  free(to);
  return ok ? 0 : -1;
}

int hd_unlink(const char *path) {
  wchar_t *wide = hd_path(path);
  int ok = wide && DeleteFileW(wide);
  free(wide);
  return ok ? 0 : -1;
}

int hd_random_hex(int nbytes, char *out_buf, int cap) {
  unsigned char raw[64];
  if (nbytes <= 0 || nbytes > (int)sizeof(raw) || !out_buf || cap <= nbytes * 2 ||
      BCryptGenRandom(NULL, raw, (ULONG)nbytes, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return -1;
  const char hex[] = "0123456789abcdef";
  for (int i = 0; i < nbytes; ++i) {
    out_buf[i * 2] = hex[raw[i] >> 4];
    out_buf[i * 2 + 1] = hex[raw[i] & 15];
  }
  out_buf[nbytes * 2] = 0;
  return nbytes * 2;
}

int hd_copy_file_atomic(const char *src_path, const char *dst_path) {
  if (!src_path || !dst_path) return -1;
  char nonce[25];
  if (hd_random_hex(12, nonce, sizeof(nonce)) < 0) return -1;
  size_t n = strlen(dst_path) + sizeof(nonce) + sizeof(".part.");
  char *tmp = malloc(n);
  if (!tmp) return -1;
  snprintf(tmp, n, "%s.part.%s", dst_path, nonce);
  int in = hd_open_ro(src_path);
  int out = in >= 0 ? hd_open_file(tmp, GENERIC_WRITE, CREATE_NEW, 1) : -1;
  int rc = -1;
  if (out >= 0) {
    char buf[16384];
    int got;
    while ((got = hd_read_fd(in, buf, sizeof(buf))) > 0 && hd_write_fd(out, buf, got) == got) {}
    if (got == 0 && _commit(out) == 0) rc = 0;
    if (hd_close_fd(out)) rc = -1;
    if (!rc) rc = hd_rename(tmp, dst_path);
    if (rc) hd_unlink(tmp);
  }
  hd_close_fd(in);
  free(tmp);
  return rc;
}

int hd_count_open_fds(void) {
  DWORD count;
  return GetProcessHandleCount(GetCurrentProcess(), &count) && count <= INT32_MAX ? (int)count : -1;
}

int64_t hd_file_size(const char *path) {
  int fd = hd_open_ro(path);
  if (fd < 0) return -1;
  LARGE_INTEGER size;
  BOOL ok = GetFileSizeEx((HANDLE)_get_osfhandle(fd), &size);
  hd_close_fd(fd);
  return ok ? size.QuadPart : -1;
}

static int hd_final_path(HANDLE h, char *out, int cap) {
  DWORD flags = FILE_NAME_NORMALIZED | VOLUME_NAME_DOS;
  DWORD want = GetFinalPathNameByHandleW(h, NULL, 0, flags);
  wchar_t *full = want && want <= 32768 ? malloc((size_t)want * sizeof(*full)) : NULL;
  if (!full) return -1;
  DWORD n = GetFinalPathNameByHandleW(h, full, want, flags);
  int bytes = 0;
  if (n > 4 && n < want) {
    wchar_t *path = full + 4;
    if (wcsncmp(full, L"\\\\?\\UNC\\", 8) == 0) { path = full + 6; path[0] = L'\\'; }
    for (wchar_t *p = path; *p; ++p) if (*p == L'\\') *p = L'/';
    bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path, -1, out, cap, NULL, NULL);
  }
  free(full);
  return bytes > 0 ? bytes - 1 : -1;
}

int hd_realpath(const char *path, char *out, int cap) {
  if (!out || cap <= 1) return -1;
  wchar_t *wide = hd_path(path);
  if (!wide) return -1;
  HANDLE h = CreateFileW(wide, FILE_READ_ATTRIBUTES, HD_SHARE, NULL, OPEN_EXISTING,
                         FILE_FLAG_BACKUP_SEMANTICS, NULL);
  free(wide);
  if (h == INVALID_HANDLE_VALUE) return -1;
  int n = hd_final_path(h, out, cap);
  CloseHandle(h);
  return n;
}

int hd_cwd_inside(const char *dir, const char *own) {
  wchar_t *a = hd_path(dir), *b = hd_path(own);
  int inside = 0;
  if (a && b) {
    int m = (int)wcslen(a), n = (int)wcslen(b);
    while (m > 0 && a[m - 1] == L'\\') --m;
    while (n > 0 && b[n - 1] == L'\\') --n;
    wchar_t *server = wcsncmp(b, L"\\\\?\\UNC\\", 8) == 0 ? wcschr(b + 8, L'\\') : NULL;
    wchar_t *folder = server ? wcschr(server + 1, L'\\') : NULL;
    // Never use a whole volume or UNC share as proof of a session workspace.
    int root = server ? !folder || folder >= b + n : n <= 6;
    inside = !root && m >= n && CompareStringOrdinal(a, n, b, n, TRUE) == CSTR_EQUAL &&
             (m == n || a[n] == L'\\');
  }
  free(a);
  free(b);
  return inside;
}
#else
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>
#ifdef __APPLE__
#include <libproc.h>
#include <sys/proc_info.h>
#endif

int hd_self_pid(void) { return (int)getpid(); }
int hd_self_pgid(void) { return (int)getpgrp(); }

int hd_shutdown_wr(int fd) { return shutdown(fd, SHUT_WR); }

int hd_set_sockbuf(int fd, int bytes) {
  int r1 = setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &bytes, sizeof(bytes));
  int r2 = setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &bytes, sizeof(bytes));
  return (r1 == 0 && r2 == 0) ? 0 : -1;
}

int hd_local_port(int fd) {
  struct sockaddr_storage ss;
  socklen_t len = sizeof(ss);
  if (getsockname(fd, (struct sockaddr *)&ss, &len) != 0) return -1;
  if (ss.ss_family == AF_INET) {
    struct sockaddr_in *in = (struct sockaddr_in *)&ss;
    return (int)ntohs(in->sin_port);
  }
  if (ss.ss_family == AF_INET6) {
    struct sockaddr_in6 *in6 = (struct sockaddr_in6 *)&ss;
    return (int)ntohs(in6->sin6_port);
  }
  return -1;
}

int hd_peer_port(int fd) {
  struct sockaddr_storage ss;
  socklen_t len = sizeof(ss);
  if (getpeername(fd, (struct sockaddr *)&ss, &len) != 0) return -1;
  if (ss.ss_family == AF_INET) {
    struct sockaddr_in *in = (struct sockaddr_in *)&ss;
    return (int)ntohs(in->sin_port);
  }
  if (ss.ss_family == AF_INET6) {
    struct sockaddr_in6 *in6 = (struct sockaddr_in6 *)&ss;
    return (int)ntohs(in6->sin6_port);
  }
  return -1;
}

int hd_tcp_write_nosig(int fd, const void *buf, int len) {
  if (len <= 0) return 0;
  ssize_t n;
  do {
#ifdef MSG_NOSIGNAL
    n = send(fd, buf, (size_t)len, MSG_NOSIGNAL);
#else
    n = write(fd, buf, (size_t)len);
#endif
  } while (n < 0 && errno == EINTR);
  if (n < 0) {
    if (errno == EAGAIN || errno == EWOULDBLOCK) return -2;
    return -1;
  }
  return (int)n;
}

int hd_tcp_read_nb(int fd, void *buf, int cap) {
  if (cap <= 0) return 0;
  ssize_t n;
  do {
    n = recv(fd, buf, (size_t)cap, MSG_DONTWAIT);
  } while (n < 0 && errno == EINTR);
  if (n < 0) {
    if (errno == EAGAIN || errno == EWOULDBLOCK) return -2;
    return -1;
  }
  return (int)n;
}

// Returns 1 if POLLERR or POLLHUP (full hangup/reset) is asserted, 0 otherwise.
// Note: peer shutdown(SHUT_WR) alone triggers POLLIN/POLLRDHUP, NOT POLLHUP/POLLERR.
int hd_poll_write_broken(int fd) {
  struct pollfd p;
  p.fd = fd;
  p.events = POLLOUT;
  p.revents = 0;
  int rc = poll(&p, 1, 0);
  if (rc < 0) return 1;
  if ((p.revents & (POLLERR | POLLHUP | POLLNVAL)) != 0) return 1;
  return 0;
}

// Initiates a non-blocking TCP connect to an IPv4/IPv6 literal (or "localhost").
// Returns socket fd (>= 0) on immediate connect or EINPROGRESS, or -1 on error.
int hd_tcp_connect_nb(const char *host, int port) {
  if (!host || port <= 0 || port > 65535) return -1;
  const char *addr_str = (strcmp(host, "localhost") == 0) ? "127.0.0.1" : host;
  struct sockaddr_storage ss;
  socklen_t slen = 0;
  int family = -1;
  memset(&ss, 0, sizeof(ss));
  struct in_addr v4;
  struct in6_addr v6;
  if (inet_pton(AF_INET, addr_str, &v4) == 1) {
    struct sockaddr_in *in = (struct sockaddr_in *)&ss;
    in->sin_family = AF_INET;
    in->sin_port = htons((uint16_t)port);
    in->sin_addr = v4;
    family = AF_INET;
    slen = sizeof(struct sockaddr_in);
  } else if (inet_pton(AF_INET6, addr_str, &v6) == 1) {
    struct sockaddr_in6 *in6 = (struct sockaddr_in6 *)&ss;
    in6->sin6_family = AF_INET6;
    in6->sin6_port = htons((uint16_t)port);
    in6->sin6_addr = v6;
    family = AF_INET6;
    slen = sizeof(struct sockaddr_in6);
  } else {
    return -1;
  }
#ifdef __APPLE__
  int fd = socket(family, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  int fl = fcntl(fd, F_GETFL, 0);
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) {
    close(fd);
    return -1;
  }
  int yes = 1;
  (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
#else
  int fd = socket(family, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
#endif
  int rc = connect(fd, (struct sockaddr *)&ss, slen);
  if (rc == 0 || (rc < 0 && errno == EINPROGRESS)) return fd;
  close(fd);
  return -1;
}

// Completes a non-blocking connect once writable by checking SO_ERROR.
// Returns 0 on success, -1 on connect failure.
int hd_tcp_connect_finish(int fd) {
  if (fd < 0) return -1;
  int err = 0;
  socklen_t len = sizeof(err);
  if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) != 0 || err != 0) return -1;
  return 0;
}

int hd_open_ro(const char *path) {
  if (!path) return -1;
  int fd;
  do {
    fd = open(path, O_RDONLY | O_CLOEXEC);
  } while (fd < 0 && errno == EINTR);
  return fd;
}

// Opens a regular file read-only, distinguishing ENOENT (-2) from all other errors (-1)
// and rejecting non-regular files such as directories.
int hd_open_ro_strict(const char *path) {
  if (!path) return -1;
  int fd;
  do {
    fd = open(path, O_RDONLY | O_CLOEXEC);
  } while (fd < 0 && errno == EINTR);
  if (fd < 0) return (errno == ENOENT) ? -2 : -1;
  struct stat st;
  if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode)) {
    close(fd);
    return -1;
  }
  return fd;
}

int hd_read_fd(int fd, void *buf, int cap) {
  if (cap <= 0) return 0;
  ssize_t n;
  do {
    n = read(fd, buf, (size_t)cap);
  } while (n < 0 && errno == EINTR);
  if (n < 0) return -1;
  return (int)n;
}

int hd_pread_fd(int fd, void *buf, int cap, int64_t offset) {
  if (cap <= 0 || offset < 0) return 0;
  ssize_t n;
  do {
    n = pread(fd, buf, (size_t)cap, (off_t)offset);
  } while (n < 0 && errno == EINTR);
  if (n < 0) return -1;
  return (int)n;
}

int hd_mkdir_p(const char *dir) {
  if (!dir || dir[0] == '\0') return -1;
  char tmp[PATH_MAX];
  size_t len = strlen(dir);
  if (len >= sizeof(tmp)) return -1;
  memcpy(tmp, dir, len + 1);
  for (size_t i = 1; i < len; i++) {
    if (tmp[i] == '/') {
      tmp[i] = '\0';
      if (mkdir(tmp, 0755) != 0 && errno != EEXIST) return -1;
      tmp[i] = '/';
    }
  }
  if (mkdir(tmp, 0755) != 0 && errno != EEXIST) return -1;
  return 0;
}

int hd_copy_file_atomic(const char *src_path, const char *dst_path) {
  if (!src_path || !dst_path) return -1;
  char part_path[PATH_MAX];
  if (snprintf(part_path, sizeof(part_path), "%s.part", dst_path) >= (int)sizeof(part_path)) return -1;
  int in_fd = open(src_path, O_RDONLY | O_CLOEXEC);
  if (in_fd < 0) return -1;
  int out_fd = open(part_path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  if (out_fd < 0) {
    close(in_fd);
    return -1;
  }
  unsigned char buf[16384];
  int ok = 1;
  for (;;) {
    ssize_t n = read(in_fd, buf, sizeof(buf));
    if (n < 0) {
      if (errno == EINTR) continue;
      ok = 0;
      break;
    }
    if (n == 0) break;
    ssize_t off = 0;
    while (off < n) {
      ssize_t w = write(out_fd, buf + off, (size_t)(n - off));
      if (w < 0) {
        if (errno == EINTR) continue;
        ok = 0;
        break;
      }
      off += w;
    }
    if (!ok) break;
  }
  close(in_fd);
  if (close(out_fd) != 0) ok = 0;
  if (!ok) {
    unlink(part_path);
    return -1;
  }
  if (rename(part_path, dst_path) != 0) {
    unlink(part_path);
    return -1;
  }
  return 0;
}

int hd_close_fd(int fd) {
  if (fd < 0) return 0;
  return close(fd);
}

int hd_open_trunc_wo(const char *path) {
  if (!path) return -1;
  int fd;
  do {
    fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
  } while (fd < 0 && errno == EINTR);
  return fd;
}

int hd_write_fd(int fd, const void *buf, int len) {
  if (len <= 0) return 0;
  const unsigned char *p = (const unsigned char *)buf;
  int off = 0;
  while (off < len) {
    ssize_t w = write(fd, p + off, (size_t)(len - off));
    if (w < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    off += (int)w;
  }
  return off;
}

int hd_rename(const char *src, const char *dst) {
  if (!src || !dst) return -1;
  return rename(src, dst);
}

int hd_unlink(const char *path) {
  if (!path) return -1;
  return unlink(path);
}

int hd_close_sock(int fd) {
  return fd < 0 ? 0 : close(fd);
}

int hd_free_loopback_port(void) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  addr.sin_port = 0;
  int port = -1;
  socklen_t len = sizeof(addr);
  if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0 &&
      getsockname(fd, (struct sockaddr *)&addr, &len) == 0) {
    port = (int)ntohs(addr.sin_port);
  }
  close(fd);
  return port;
}

void hd_sleep_ms(int ms) {
  if (ms <= 0) return;
  poll(NULL, 0, ms);
}

typedef struct {
  int fd;
  int stop;
  int gone;
  pthread_t thread;
} hd_sock_drain_t;

static void *hd_sock_drain_posix_main(void *arg) {
  hd_sock_drain_t *d = (hd_sock_drain_t *)arg;
  char buf[4096];
  while (__atomic_load_n(&d->stop, __ATOMIC_ACQUIRE) == 0) {
    struct pollfd p;
    p.fd = d->fd;
    p.events = POLLIN;
    p.revents = 0;
    int rc = poll(&p, 1, 50);
    if (rc < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (rc == 0) continue;
    if ((p.revents & (POLLERR | POLLNVAL)) != 0) break;
    ssize_t n;
    do {
      n = recv(d->fd, buf, sizeof(buf), MSG_DONTWAIT);
    } while (n < 0 && errno == EINTR);
    if (n == 0) break;
    if (n < 0) {
      if (errno == EAGAIN || errno == EWOULDBLOCK) continue;
      break;
    }
  }
  __atomic_store_n(&d->gone, 1, __ATOMIC_RELEASE);
  return NULL;
}

int64_t hd_sock_drain_start(int fd) {
  if (fd < 0) return 0;
  hd_sock_drain_t *d = (hd_sock_drain_t *)calloc(1, sizeof(*d));
  if (!d) return 0;
  d->fd = fd;
  if (pthread_create(&d->thread, NULL, hd_sock_drain_posix_main, d) != 0) {
    free(d);
    return 0;
  }
  return (int64_t)(uintptr_t)d;
}

int hd_sock_drain_is_gone(int64_t h) {
  if (h == 0) return 1;
  hd_sock_drain_t *d = (hd_sock_drain_t *)(uintptr_t)h;
  return __atomic_load_n(&d->gone, __ATOMIC_ACQUIRE) != 0 ? 1 : 0;
}

void hd_sock_drain_stop(int64_t h) {
  if (h == 0) return;
  hd_sock_drain_t *d = (hd_sock_drain_t *)(uintptr_t)h;
  __atomic_store_n(&d->stop, 1, __ATOMIC_RELEASE);
  if (d->fd >= 0) shutdown(d->fd, SHUT_RDWR);
  pthread_join(d->thread, NULL);
  if (d->fd >= 0) {
    close(d->fd);
    d->fd = -1;
  }
  free(d);
}

int hd_cwd_inside(const char *dir, const char *own) {
  if (strcmp(dir, own) == 0) return 1;
  size_t n = strlen(own);
  return strncmp(dir, own, n) == 0 && ((n && own[n - 1] == '/') || dir[n] == '/');
}
#endif

// Streaming FIPS 180-4 SHA-256 for bounded chunked file staging without loading whole files into RAM.
typedef struct {
  uint32_t state[8];
  uint64_t bitlen;
  uint8_t data[64];
  uint32_t datalen;
} hd_sha256_ctx;

static const uint32_t hd_sha256_k[64] = {
  0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
  0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
  0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
  0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
  0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
  0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
  0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
  0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffaU, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
};

static inline uint32_t hd_rotr32(uint32_t x, uint32_t n) { return (x >> n) | (x << (32u - n)); }

static void hd_sha256_transform(hd_sha256_ctx *ctx, const uint8_t data[64]) {
  uint32_t m[64];
  for (int i = 0; i < 16; i++) {
    m[i] = ((uint32_t)data[i * 4] << 24) | ((uint32_t)data[i * 4 + 1] << 16) |
           ((uint32_t)data[i * 4 + 2] << 8) | (uint32_t)data[i * 4 + 3];
  }
  for (int i = 16; i < 64; i++) {
    uint32_t s0 = hd_rotr32(m[i - 15], 7) ^ hd_rotr32(m[i - 15], 18) ^ (m[i - 15] >> 3);
    uint32_t s1 = hd_rotr32(m[i - 2], 17) ^ hd_rotr32(m[i - 2], 19) ^ (m[i - 2] >> 10);
    m[i] = m[i - 16] + s0 + m[i - 7] + s1;
  }
  uint32_t a = ctx->state[0], b = ctx->state[1], c = ctx->state[2], d = ctx->state[3];
  uint32_t e = ctx->state[4], f = ctx->state[5], g = ctx->state[6], h = ctx->state[7];
  for (int i = 0; i < 64; i++) {
    uint32_t t1 = h + (hd_rotr32(e, 6) ^ hd_rotr32(e, 11) ^ hd_rotr32(e, 25)) + ((e & f) ^ (~e & g)) + hd_sha256_k[i] + m[i];
    uint32_t t2 = (hd_rotr32(a, 2) ^ hd_rotr32(a, 13) ^ hd_rotr32(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
    h = g; g = f; f = e; e = d + t1;
    d = c; c = b; b = a; a = t1 + t2;
  }
  ctx->state[0] += a; ctx->state[1] += b; ctx->state[2] += c; ctx->state[3] += d;
  ctx->state[4] += e; ctx->state[5] += f; ctx->state[6] += g; ctx->state[7] += h;
}

void *hd_sha256_new(void) {
  hd_sha256_ctx *ctx = (hd_sha256_ctx *)malloc(sizeof(hd_sha256_ctx));
  if (!ctx) return NULL;
  ctx->datalen = 0;
  ctx->bitlen = 0;
  ctx->state[0] = 0x6a09e667u; ctx->state[1] = 0xbb67ae85u; ctx->state[2] = 0x3c6ef372u; ctx->state[3] = 0xa54ff53au;
  ctx->state[4] = 0x510e527fu; ctx->state[5] = 0x9b05688cu; ctx->state[6] = 0x1f83d9abu; ctx->state[7] = 0x5be0cd19u;
  return ctx;
}

void hd_sha256_update(void *p, const void *data, int len) {
  if (!p || !data || len <= 0) return;
  hd_sha256_ctx *ctx = (hd_sha256_ctx *)p;
  const uint8_t *bytes = (const uint8_t *)data;
  for (int i = 0; i < len; i++) {
    ctx->data[ctx->datalen++] = bytes[i];
    if (ctx->datalen == 64) {
      hd_sha256_transform(ctx, ctx->data);
      ctx->bitlen += 512;
      ctx->datalen = 0;
    }
  }
}

int hd_sha256_finish_hex(void *p, char *out_hex, int cap) {
  if (!p || !out_hex || cap < 65) return -1;
  hd_sha256_ctx *ctx = (hd_sha256_ctx *)p;
  uint32_t i = ctx->datalen;
  ctx->data[i++] = 0x80;
  if (i > 56) {
    while (i < 64) ctx->data[i++] = 0;
    hd_sha256_transform(ctx, ctx->data);
    i = 0;
  }
  while (i < 56) ctx->data[i++] = 0;
  ctx->bitlen += (uint64_t)ctx->datalen * 8u;
  for (int j = 0; j < 8; j++) {
    ctx->data[63 - j] = (uint8_t)((ctx->bitlen >> (j * 8)) & 0xffu);
  }
  hd_sha256_transform(ctx, ctx->data);
  static const char hex[] = "0123456789abcdef";
  for (int k = 0; k < 8; k++) {
    for (int b = 0; b < 4; b++) {
      uint8_t v = (uint8_t)((ctx->state[k] >> (24 - b * 8)) & 0xffu);
      int pos = (k * 4 + b) * 2;
      out_hex[pos] = hex[(v >> 4) & 0xf];
      out_hex[pos + 1] = hex[v & 0xf];
    }
  }
  out_hex[64] = '\0';
  return 64;
}

void hd_sha256_free(void *p) {
  if (p) free(p);
}

#ifndef _WIN32
int hd_count_open_fds(void) {
#if defined(__linux__)
  DIR *d = opendir("/proc/self/fd");
  if (!d) return -1;
  int n = 0;
  struct dirent *e;
  while ((e = readdir(d)) != NULL) {
    if (e->d_name[0] != '.') n++;
  }
  closedir(d);
  return n;
#elif defined(__APPLE__)
  int cap = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, NULL, 0);
  if (cap <= 0) return -1;
  for (int attempt = 0; attempt < 4; ++attempt) {
    if (cap > 64 * 1024 * 1024) return -1;
    int alloc = cap + 16 * (int)sizeof(struct proc_fdinfo);
    void *buf = malloc((size_t)alloc);
    if (!buf) return -1;
    int got = proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, buf, alloc);
    free(buf);
    if (got <= 0) return -1;
    if (got < alloc) return got / (int)sizeof(struct proc_fdinfo);
    cap = alloc * 2;
  }
  return -1;
#else
  return -1;
#endif
}

int64_t hd_file_size(const char *path) {
  if (!path) return -1;
  struct stat st;
  if (stat(path, &st) != 0) return -1;
  if (!S_ISREG(st.st_mode)) return -1;
  return (int64_t)st.st_size;
}

int hd_realpath(const char *path, char *out_buf, int cap) {
  if (!path || !out_buf || cap <= 1) return -1;
  char resolved[PATH_MAX];
  if (!realpath(path, resolved)) return -1;
  size_t n = strlen(resolved);
  if ((int)n >= cap) return -1;
  memcpy(out_buf, resolved, n + 1);
  return (int)n;
}

// Fills `out_buf` with `nbytes * 2` lowercase hex characters from `/dev/urandom`.
// Returns hex length on success, -1 on error.
int hd_random_hex(int nbytes, char *out_buf, int cap) {
  if (nbytes <= 0 || !out_buf || cap < nbytes * 2 + 1) return -1;
  int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  unsigned char raw[64];
  if (nbytes > (int)sizeof(raw)) nbytes = (int)sizeof(raw);
  int got = 0;
  while (got < nbytes) {
    ssize_t n = read(fd, raw + got, (size_t)(nbytes - got));
    if (n <= 0) {
      if (n < 0 && errno == EINTR) continue;
      close(fd);
      return -1;
    }
    got += (int)n;
  }
  close(fd);
  static const char hex[] = "0123456789abcdef";
  for (int i = 0; i < nbytes; i++) {
    out_buf[i * 2] = hex[(raw[i] >> 4) & 0xf];
    out_buf[i * 2 + 1] = hex[raw[i] & 0xf];
  }
  out_buf[nbytes * 2] = '\0';
  return nbytes * 2;
}

#endif

#ifdef __linux__

static int parse_proc_stat(int pid, int *out_ppid, int *out_pgid) {
  char path[64];
  snprintf(path, sizeof(path), "/proc/%d/stat", pid);
  FILE *f = fopen(path, "r");
  if (!f) return -1;
  char buf[1024];
  size_t n = fread(buf, 1, sizeof(buf) - 1, f);
  fclose(f);
  if (n == 0) return -1;
  buf[n] = '\0';
  char *rparen = strrchr(buf, ')');
  if (!rparen) return -1;
  char state = 0;
  int ppid = -1;
  int pgid = -1;
  if (sscanf(rparen + 2, "%c %d %d", &state, &ppid, &pgid) != 3) return -1;
  if (out_ppid) *out_ppid = ppid;
  if (out_pgid) *out_pgid = pgid;
  return 0;
}

int hd_proc_ppid(int pid) {
  int ppid = -1;
  if (parse_proc_stat(pid, &ppid, NULL) != 0) return -1;
  return ppid;
}

int hd_proc_pgid(int pid) {
  int pgid = -1;
  if (parse_proc_stat(pid, NULL, &pgid) != 0) return -1;
  return pgid;
}

int hd_proc_cwd(int pid, char *out_buf, int cap) {
  if (!out_buf || cap <= 1) return -1;
  char path[64];
  snprintf(path, sizeof(path), "/proc/%d/cwd", pid);
  char linkbuf[PATH_MAX];
  ssize_t n = readlink(path, linkbuf, sizeof(linkbuf) - 1);
  if (n <= 0) return -1;
  linkbuf[n] = '\0';
  return hd_realpath(linkbuf, out_buf, cap);
}

// Matches exact 4-tuple for the client end of an accepted connection in /proc/net/tcp or /proc/net/tcp6:
// client_local == want_client_local AND client_remote == want_client_rem.
static int collect_inodes_exact(
    const char *proc_net_path,
    const char *want_client_local,
    const char *want_client_rem,
    uint64_t *inodes,
    int count,
    int cap) {
  FILE *f = fopen(proc_net_path, "r");
  if (!f) return -1;
  char line[512];
  if (!fgets(line, sizeof(line), f)) {
    fclose(f);
    return count;
  }
  while (fgets(line, sizeof(line), f) && count < cap) {
    unsigned int slot = 0;
    char local_addr[128];
    char rem_addr[128];
    unsigned int st = 0;
    unsigned long long inode = 0;
    int matched = sscanf(line, " %u: %127s %127s %x %*s %*s %*s %*u %*u %llu", &slot, local_addr, rem_addr, &st, &inode);
    if (matched < 5 || inode == 0) continue;
    if (strcasecmp(local_addr, want_client_local) != 0) continue;
    if (strcasecmp(rem_addr, want_client_rem) != 0) continue;
    int dup = 0;
    for (int i = 0; i < count; i++) {
      if (inodes[i] == (uint64_t)inode) {
        dup = 1;
        break;
      }
    }
    if (!dup) inodes[count++] = (uint64_t)inode;
  }
  fclose(f);
  return count;
}

static int has_inode(const uint64_t *inodes, int n, uint64_t target) {
  for (int i = 0; i < n; i++) {
    if (inodes[i] == target) return 1;
  }
  return 0;
}

static int pids_for_inodes(const uint64_t *inodes, int ninodes, int *out_pids, int cap) {
  if (ninodes <= 0) return 0;
  DIR *proc = opendir("/proc");
  if (!proc) return -1;
  int found = 0;
  struct dirent *ent;
  while ((ent = readdir(proc)) != NULL && found < cap) {
    if (!isdigit((unsigned char)ent->d_name[0])) continue;
    int pid = atoi(ent->d_name);
    if (pid <= 0) continue;
    char fd_dir_path[96];
    snprintf(fd_dir_path, sizeof(fd_dir_path), "/proc/%d/fd", pid);
    DIR *fddir = opendir(fd_dir_path);
    if (!fddir) continue;
    int matched = 0;
    struct dirent *fdent;
    while ((fdent = readdir(fddir)) != NULL) {
      if (fdent->d_name[0] == '.') continue;
      char target[128];
      ssize_t n = readlinkat(dirfd(fddir), fdent->d_name, target, sizeof(target) - 1);
      if (n <= 8) continue;
      target[n] = '\0';
      if (strncmp(target, "socket:[", 8) == 0) {
        unsigned long long ino = strtoull(target + 8, NULL, 10);
        if (has_inode(inodes, ninodes, (uint64_t)ino)) {
          matched = 1;
          break;
        }
      }
    }
    closedir(fddir);
    if (matched) out_pids[found++] = pid;
  }
  closedir(proc);
  return found;
}

// Inspects the accepted socket's exact address family and full local/peer addresses via
// getsockname/getpeername, scans ONLY the matching /proc/net/tcp or /proc/net/tcp6 table,
// and returns PIDs holding the peer socket inode, or -1 on OS probe failure.
int hd_tcp_fd_pids(int accepted_fd, int *out_pids, int cap) {
  if (accepted_fd < 0 || !out_pids || cap <= 0) return -1;
  struct sockaddr_storage local_sa;
  struct sockaddr_storage peer_sa;
  socklen_t local_len = sizeof(local_sa);
  socklen_t peer_len = sizeof(peer_sa);
  if (getsockname(accepted_fd, (struct sockaddr *)&local_sa, &local_len) != 0) return -1;
  if (getpeername(accepted_fd, (struct sockaddr *)&peer_sa, &peer_len) != 0) return -1;
  if (local_sa.ss_family != peer_sa.ss_family) return -1;

  char want_client_local[64];
  char want_client_rem[64];
  const char *table_path = NULL;

  if (local_sa.ss_family == AF_INET) {
    const struct sockaddr_in *l4 = (const struct sockaddr_in *)&local_sa;
    const struct sockaddr_in *p4 = (const struct sockaddr_in *)&peer_sa;
    uint32_t laddr = l4->sin_addr.s_addr;
    uint32_t paddr = p4->sin_addr.s_addr;
    snprintf(want_client_local, sizeof(want_client_local), "%08X:%04X", paddr, (unsigned int)ntohs(p4->sin_port));
    snprintf(want_client_rem, sizeof(want_client_rem), "%08X:%04X", laddr, (unsigned int)ntohs(l4->sin_port));
    table_path = "/proc/net/tcp";
  } else if (local_sa.ss_family == AF_INET6) {
    const struct sockaddr_in6 *l6 = (const struct sockaddr_in6 *)&local_sa;
    const struct sockaddr_in6 *p6 = (const struct sockaddr_in6 *)&peer_sa;
    uint32_t lw[4];
    uint32_t pw[4];
    memcpy(lw, l6->sin6_addr.s6_addr, 16);
    memcpy(pw, p6->sin6_addr.s6_addr, 16);
    snprintf(
        want_client_local,
        sizeof(want_client_local),
        "%08X%08X%08X%08X:%04X",
        pw[0], pw[1], pw[2], pw[3],
        (unsigned int)ntohs(p6->sin6_port));
    snprintf(
        want_client_rem,
        sizeof(want_client_rem),
        "%08X%08X%08X%08X:%04X",
        lw[0], lw[1], lw[2], lw[3],
        (unsigned int)ntohs(l6->sin6_port));
    table_path = "/proc/net/tcp6";
  } else {
    return -1;
  }

  uint64_t inodes[32];
  int ninodes = collect_inodes_exact(table_path, want_client_local, want_client_rem, inodes, 0, 32);
  if (ninodes < 0) return -1;
  return pids_for_inodes(inodes, ninodes, out_pids, cap);
}

#elif defined(__APPLE__)

int hd_proc_ppid(int pid) {
  struct proc_bsdinfo info;
  if (pid <= 0 || proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, (int)sizeof(info)) != (int)sizeof(info)) return -1;
  return (int)info.pbi_ppid;
}

int hd_proc_pgid(int pid) {
  struct proc_bsdinfo info;
  if (pid <= 0 || proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, (int)sizeof(info)) != (int)sizeof(info)) return -1;
  return (int)info.pbi_pgid;
}

int hd_proc_cwd(int pid, char *out_buf, int cap) {
  if (pid <= 0 || !out_buf || cap <= 1) return -1;
  struct proc_vnodepathinfo vpi;
  if (proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &vpi, (int)sizeof(vpi)) != (int)sizeof(vpi)) return -1;
  if (vpi.pvi_cdir.vip_path[0] == '\0') return -1;
  return hd_realpath(vpi.pvi_cdir.vip_path, out_buf, cap);
}

int hd_tcp_fd_pids(int accepted_fd, int *out_pids, int cap) {
  if (accepted_fd < 0 || !out_pids || cap <= 0) return -1;
  struct sockaddr_storage local_sa, peer_sa;
  socklen_t local_len = sizeof(local_sa), peer_len = sizeof(peer_sa);
  if (getsockname(accepted_fd, (struct sockaddr *)&local_sa, &local_len) != 0) return -1;
  if (getpeername(accepted_fd, (struct sockaddr *)&peer_sa, &peer_len) != 0) return -1;
  if (local_sa.ss_family != peer_sa.ss_family) return -1;
  if (local_sa.ss_family != AF_INET && local_sa.ss_family != AF_INET6) return -1;

  int est = proc_listallpids(NULL, 0);
  if (est <= 0) return -1;
  int pid_cap = est * 2 + 256;
  pid_t *pids = (pid_t *)malloc((size_t)pid_cap * sizeof(pid_t));
  if (!pids) return -1;
  int npids = proc_listallpids(pids, pid_cap * (int)sizeof(pid_t));
  if (npids <= 0) { free(pids); return -1; }

  struct proc_fdinfo *fds = NULL;
  int fds_cap = 0;
  int found = 0;
  for (int i = 0; i < npids && found < cap; ++i) {
    int pid = (int)pids[i];
    if (pid <= 0) continue;
    int need = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, NULL, 0);
    if (need <= 0) continue;
    int want = need + 32 * (int)sizeof(struct proc_fdinfo);
    if (want > fds_cap) {
      struct proc_fdinfo *nf = (struct proc_fdinfo *)realloc(fds, (size_t)want);
      if (!nf) { free(fds); free(pids); return -1; }
      fds = nf;
      fds_cap = want;
    }
    int got = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, fds, fds_cap);
    if (got <= 0) continue;
    int nfds = got / (int)sizeof(struct proc_fdinfo);
    for (int j = 0; j < nfds; ++j) {
      if (fds[j].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
      struct socket_fdinfo si;
      if (proc_pidfdinfo(pid, fds[j].proc_fd, PROC_PIDFDSOCKETINFO, &si, (int)sizeof(si)) != (int)sizeof(si)) continue;
      if (si.psi.soi_kind != SOCKINFO_TCP) continue;
      const struct in_sockinfo *ini = &si.psi.soi_proto.pri_tcp.tcpsi_ini;
      int match = 0;
      if (local_sa.ss_family == AF_INET) {
        const struct sockaddr_in *l4 = (const struct sockaddr_in *)&local_sa;
        const struct sockaddr_in *p4 = (const struct sockaddr_in *)&peer_sa;
        match = (ini->insi_vflag & INI_IPV4) != 0 &&
                (uint16_t)ini->insi_lport == p4->sin_port &&
                (uint16_t)ini->insi_fport == l4->sin_port &&
                ini->insi_laddr.ina_46.i46a_addr4.s_addr == p4->sin_addr.s_addr &&
                ini->insi_faddr.ina_46.i46a_addr4.s_addr == l4->sin_addr.s_addr;
      } else {
        const struct sockaddr_in6 *l6 = (const struct sockaddr_in6 *)&local_sa;
        const struct sockaddr_in6 *p6 = (const struct sockaddr_in6 *)&peer_sa;
        match = (ini->insi_vflag & INI_IPV6) != 0 &&
                (uint16_t)ini->insi_lport == p6->sin6_port &&
                (uint16_t)ini->insi_fport == l6->sin6_port &&
                memcmp(ini->insi_laddr.ina_6.s6_addr, p6->sin6_addr.s6_addr, 16) == 0 &&
                memcmp(ini->insi_faddr.ina_6.s6_addr, l6->sin6_addr.s6_addr, 16) == 0;
      }
      if (match) {
        out_pids[found++] = pid;
        break;
      }
    }
  }
  free(fds);
  free(pids);
  return found;
}

#elif defined(_WIN32)

static HANDLE hd_open_process(int pid, DWORD rights) {
  if (pid <= 0) return NULL;
  HANDLE p = OpenProcess(rights | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, (DWORD)pid);
  if (!p) return NULL;
  if (WaitForSingleObject(p, 0) == WAIT_TIMEOUT) return p;
  CloseHandle(p);
  return NULL;
}

static int hd_process_older(HANDLE parent, HANDLE child) {
  FILETIME a, b, unused[3];
  return GetProcessTimes(parent, &a, &unused[0], &unused[1], &unused[2]) &&
         GetProcessTimes(child, &b, &unused[0], &unused[1], &unused[2]) && CompareFileTime(&a, &b) <= 0;
}

int hd_proc_ppid(int pid) {
  HANDLE child = hd_open_process(pid, 0);
  if (!child) return -1;
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  PROCESSENTRY32W entry = { .dwSize = sizeof(entry) };
  int result = -1;
  if (snapshot != INVALID_HANDLE_VALUE) {
    for (BOOL ok = Process32FirstW(snapshot, &entry); ok; ok = Process32NextW(snapshot, &entry)) {
      if (entry.th32ProcessID != (DWORD)pid) continue;
      int ppid = (int)entry.th32ParentProcessID;
      HANDLE parent = hd_open_process(ppid, 0);
      if (parent) {
        if (hd_process_older(parent, child)) result = ppid;
        CloseHandle(parent);
      }
      // The creator may have exited. A replacement process with that PID cannot
      // be treated as the parent of an older child.
      if (result < 0) result = 0;
      break;
    }
    CloseHandle(snapshot);
  }
  if (WaitForSingleObject(child, 0) != WAIT_TIMEOUT) result = -1;
  CloseHandle(child);
  return result;
}

int hd_proc_pgid(int pid) {
  // A Windows job has no queryable group ID. The gate walks verified ancestors
  // and compares each process PID with the persisted Windows job leader PID.
  HANDLE process = hd_open_process(pid, 0);
  if (!process) return -1;
  CloseHandle(process);
  return pid;
}

static int hd_read_process(HANDLE p, uintptr_t address, void *out, SIZE_T size) {
  SIZE_T got = 0;
  return address && ReadProcessMemory(p, (const void *)address, out, size, &got) && got == size;
}

int hd_proc_cwd(int pid, char *out, int cap) {
  if (!out || cap <= 1) return -1;
  HANDLE process = hd_open_process(pid, PROCESS_VM_READ);
  if (!process) return -1;
  HANDLE dir = INVALID_HANDLE_VALUE;
  wchar_t *image = malloc(32768 * sizeof(*image));
  DWORD image_len = 32768;
  if (!image || !QueryFullProcessImageNameW(process, 0, image, &image_len)) goto done;

  // The Windows SDK exposes the PEB's ProcessParameters pointer but reserves
  // CurrentDirectory. Read just its DOS path and recheck its descriptor so a
  // SetCurrentDirectory call racing this read cannot yield a partial path.
  struct { USHORT len, max; ULONG padding; uint64_t address; } cwd64, verify64;
  struct { USHORT len, max; uint32_t address; } cwd32, verify32;
  ULONG_PTR wow64 = 0;
  uintptr_t address = 0, params = 0, slot;
  USHORT bytes = 0;
  if (NtQueryInformationProcess(process, ProcessWow64Information, &wow64, sizeof(wow64), NULL) < 0) goto done;
  if (wow64) {
    uint32_t params32;
    if (!hd_read_process(process, wow64 + 0x10, &params32, sizeof(params32)) || !params32) goto done;
    slot = (uintptr_t)params32 + 0x24;
    if (!hd_read_process(process, slot, &cwd32, sizeof(cwd32)) || cwd32.len > cwd32.max) goto done;
    address = cwd32.address;
    bytes = cwd32.len;
  } else {
    PROCESS_BASIC_INFORMATION info;
    if (NtQueryInformationProcess(process, ProcessBasicInformation, &info, sizeof(info), NULL) < 0 ||
        !hd_read_process(process, (uintptr_t)info.PebBaseAddress + offsetof(PEB, ProcessParameters),
                         &params, sizeof(params)) || !params) goto done;
    slot = params + 0x38;
    if (!hd_read_process(process, slot, &cwd64, sizeof(cwd64)) || cwd64.len > cwd64.max) goto done;
    address = (uintptr_t)cwd64.address;
    bytes = cwd64.len;
  }
  if (!bytes || bytes % sizeof(wchar_t)) goto done;
  if (!hd_read_process(process, address, image, bytes)) goto done;
  if (wow64) {
    if (!hd_read_process(process, slot, &verify32, sizeof(verify32)) ||
        cwd32.len != verify32.len || cwd32.address != verify32.address) goto done;
  } else if (!hd_read_process(process, slot, &verify64, sizeof(verify64)) ||
             cwd64.len != verify64.len || cwd64.address != verify64.address) goto done;
  image[bytes / sizeof(wchar_t)] = 0;
  if (wcslen(image) != bytes / sizeof(wchar_t)) goto done;
  dir = CreateFileW(image, FILE_READ_ATTRIBUTES, HD_SHARE, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);

done:
  free(image);
  FILE_ATTRIBUTE_TAG_INFO tag;
  int n = dir != INVALID_HANDLE_VALUE && WaitForSingleObject(process, 0) == WAIT_TIMEOUT &&
          GetFileInformationByHandleEx(dir, FileAttributeTagInfo, &tag, sizeof(tag)) &&
          (tag.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) ? hd_final_path(dir, out, cap) : -1;
  if (dir != INVALID_HANDLE_VALUE) CloseHandle(dir);
  CloseHandle(process);
  return n;
}

static int hd_table_pid(const struct sockaddr_storage *local, const struct sockaddr_storage *peer) {
  ULONG family = local->ss_family;
  DWORD bytes = 0;
  void *table = NULL;
  int pid = -1;
  if (GetExtendedTcpTable(NULL, &bytes, FALSE, family, TCP_TABLE_OWNER_PID_CONNECTIONS, 0) != ERROR_INSUFFICIENT_BUFFER)
    return -1;
  for (int attempt = 0; attempt < 4 && bytes && bytes <= 64 * 1024 * 1024; ++attempt) {
    void *next = realloc(table, bytes);
    if (!next) break;
    table = next;
    DWORD error = GetExtendedTcpTable(table, &bytes, FALSE, family, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
    if (error == ERROR_INSUFFICIENT_BUFFER) continue;
    if (error != NO_ERROR) break;
    if (family == AF_INET) {
      const struct sockaddr_in *a = (const struct sockaddr_in *)local, *b = (const struct sockaddr_in *)peer;
      const MIB_TCPTABLE_OWNER_PID *tcp = table;
      for (DWORD i = 0; i < tcp->dwNumEntries; ++i) {
        const MIB_TCPROW_OWNER_PID *r = &tcp->table[i];
        if (r->dwLocalAddr == b->sin_addr.s_addr && r->dwRemoteAddr == a->sin_addr.s_addr &&
            (uint16_t)r->dwLocalPort == b->sin_port && (uint16_t)r->dwRemotePort == a->sin_port &&
            r->dwOwningPid > 0 && r->dwOwningPid <= INT32_MAX &&
            (r->dwState == MIB_TCP_STATE_ESTAB || r->dwState == MIB_TCP_STATE_FIN_WAIT1 ||
             r->dwState == MIB_TCP_STATE_FIN_WAIT2 || r->dwState == MIB_TCP_STATE_CLOSE_WAIT)) {
          pid = (int)r->dwOwningPid;
          break;
        }
      }
    } else {
      const struct sockaddr_in6 *a = (const struct sockaddr_in6 *)local, *b = (const struct sockaddr_in6 *)peer;
      const MIB_TCP6TABLE_OWNER_PID *tcp = table;
      for (DWORD i = 0; i < tcp->dwNumEntries; ++i) {
        const MIB_TCP6ROW_OWNER_PID *r = &tcp->table[i];
        if (!memcmp(r->ucLocalAddr, &b->sin6_addr, 16) && !memcmp(r->ucRemoteAddr, &a->sin6_addr, 16) &&
            r->dwLocalScopeId == b->sin6_scope_id && r->dwRemoteScopeId == a->sin6_scope_id &&
            (uint16_t)r->dwLocalPort == b->sin6_port && (uint16_t)r->dwRemotePort == a->sin6_port &&
            r->dwOwningPid > 0 && r->dwOwningPid <= INT32_MAX &&
            (r->dwState == MIB_TCP_STATE_ESTAB || r->dwState == MIB_TCP_STATE_FIN_WAIT1 ||
             r->dwState == MIB_TCP_STATE_FIN_WAIT2 || r->dwState == MIB_TCP_STATE_CLOSE_WAIT)) {
          pid = (int)r->dwOwningPid;
          break;
        }
      }
    }
    if (pid < 0) pid = 0;
    break;
  }
  free(table);
  return pid;
}

int hd_tcp_fd_pids(int accepted_fd, int *out_pids, int cap) {
  if (accepted_fd < 0 || !out_pids || cap <= 0) return -1;
  struct sockaddr_storage local, peer;
  int local_len = sizeof(local), peer_len = sizeof(peer);
  SOCKET s = hd_socket(accepted_fd);
  if (getsockname(s, (struct sockaddr *)&local, &local_len) ||
      getpeername(s, (struct sockaddr *)&peer, &peer_len) || local.ss_family != peer.ss_family ||
      (local.ss_family != AF_INET && local.ss_family != AF_INET6)) return -1;
  int pid = hd_table_pid(&local, &peer);
  if (pid <= 0) return pid;
  out_pids[0] = pid;
  return 1;
}
#else

int hd_proc_ppid(int pid) { (void)pid; return -1; }
int hd_proc_pgid(int pid) { (void)pid; return -1; }
int hd_proc_cwd(int pid, char *out_buf, int cap) { (void)pid; (void)out_buf; (void)cap; return -1; }
int hd_tcp_fd_pids(int accepted_fd, int *out_pids, int cap) {
  (void)accepted_fd;
  (void)out_pids;
  (void)cap;
  return -1;
}

#endif
