// The narrow watches of the agents' home's directories the memory follows (memory_watch.pion, share/memory.ts
// `memoryFollowed`): a descriptor readable once a name in the directory is made, removed, renamed or written.
#if defined(__linux__)
#include <sys/inotify.h>
#include <unistd.h>

int hu_memory_watch(const char *path) {
  int fd = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
  if (fd < 0) return -1;
  if (inotify_add_watch(fd, path, IN_CREATE | IN_DELETE | IN_MOVED_TO | IN_MOVED_FROM | IN_CLOSE_WRITE | IN_ATTRIB | IN_DELETE_SELF | IN_MOVE_SELF) < 0) {
    close(fd);
    return -1;
  }
  return fd;
}

int hu_memory_clear(int fd) {
  char events[4096];
  int total = 0;
  ssize_t n;
  while ((n = read(fd, events, sizeof events)) > 0) { total += (int)n; }
  return total;
}

void hu_memory_unwatch(int fd) { close(fd); }
#elif defined(__APPLE__)
#include <fcntl.h>
#include <pthread.h>
#include <sys/event.h>
#include <unistd.h>

// A kqueue of its own watching the directory: the kqueue's descriptor is readable while an event waits in it. The
// directory's descriptor is kept by the kqueue's, to be closed with it.
#define HU_WATCH_MOST 4096
static int hu_dir_of[HU_WATCH_MOST];
static pthread_mutex_t hu_lock = PTHREAD_MUTEX_INITIALIZER;

int hu_memory_watch(const char *path) {
  int dfd = open(path, O_EVTONLY | O_CLOEXEC);
  if (dfd < 0) return -1;
  int kq = kqueue();
  if (kq < 0 || kq >= HU_WATCH_MOST) { if (kq >= 0) close(kq); close(dfd); return -1; }
  fcntl(kq, F_SETFD, FD_CLOEXEC);
  struct kevent ev;
  EV_SET(&ev, (uintptr_t)dfd, EVFILT_VNODE, EV_ADD | EV_CLEAR, NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_LINK | NOTE_RENAME | NOTE_DELETE | NOTE_REVOKE, 0, NULL);
  if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) { close(dfd); close(kq); return -1; }
  pthread_mutex_lock(&hu_lock);
  hu_dir_of[kq] = dfd + 1;
  pthread_mutex_unlock(&hu_lock);
  return kq;
}

int hu_memory_clear(int fd) {
  struct kevent out[16];
  struct timespec zero = {0, 0};
  int total = 0;
  int n;
  while ((n = kevent(fd, NULL, 0, out, 16, &zero)) > 0) { total += n; }
  return total;
}

void hu_memory_unwatch(int fd) {
  if (fd < 0 || fd >= HU_WATCH_MOST) return;
  pthread_mutex_lock(&hu_lock);
  int dfd = hu_dir_of[fd] - 1;
  hu_dir_of[fd] = 0;
  pthread_mutex_unlock(&hu_lock);
  if (dfd >= 0) close(dfd);
  close(fd);
}
#else
// Windows: no watch made here (a change of the memory is looked at as a station asks and as the rosters change).
int hu_memory_watch(const char *path) { (void)path; return -1; }
int hu_memory_clear(int fd) { (void)fd; return 0; }
void hu_memory_unwatch(int fd) { (void)fd; }
#endif
