#include <stddef.h>

#ifdef __APPLE__
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int hc_helper_dial(const char *path) {
    struct sockaddr_un address = {0};
    size_t length = strlen(path);
    if (!length || length >= sizeof(address.sun_path)) return -1;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    int yes = 1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || fcntl(fd, F_SETFL, O_NONBLOCK) < 0 ||
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes)) < 0) {
        close(fd);
        return -1;
    }
    address.sun_len = (unsigned char)(offsetof(struct sockaddr_un, sun_path) + length + 1);
    address.sun_family = AF_UNIX;
    memcpy(address.sun_path, path, length + 1);
    if (connect(fd, (struct sockaddr *)&address, address.sun_len) != 0) {
        close(fd);
        return -1;
    }
    uid_t uid;
    gid_t gid;
    if (getpeereid(fd, &uid, &gid) != 0 || uid != geteuid()) {
        close(fd);
        return -1;
    }
    return fd;
}

static int lan_interface(const char *name) {
    const char *excluded[] = {
        "bridge", "utun", "vmnet", "vboxnet", "docker", "veth", "br-", "llw", "awdl", "anpi", "gif", "stf", "lo",
    };
    for (size_t i = 0; i < sizeof(excluded) / sizeof(*excluded); ++i) {
        if (strncmp(name, excluded[i], strlen(excluded[i])) == 0) return 0;
    }
    return !(name[0] == 'a' && name[1] == 'p' && name[2] >= '0' && name[2] <= '9');
}

/* A successful UDP send means at least one directly connected LAN is allowed. */
int hc_helper_lan(void) {
    struct ifaddrs *first = NULL;
    if (getifaddrs(&first) != 0) return 0;
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) { freeifaddrs(first); return 0; }
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || fcntl(fd, F_SETFL, O_NONBLOCK) < 0) {
        close(fd);
        freeifaddrs(first);
        return 0;
    }
    int seen = 0, denied = 0, allowed = 0;
    for (struct ifaddrs *item = first; item; item = item->ifa_next) {
        if (!item->ifa_addr || !item->ifa_netmask || item->ifa_addr->sa_family != AF_INET ||
            (item->ifa_flags & IFF_LOOPBACK) || !lan_interface(item->ifa_name)) continue;
        uint32_t ip = ntohl(((struct sockaddr_in *)item->ifa_addr)->sin_addr.s_addr);
        if ((ip >> 24) != 10 && (ip >> 20) != 0xac1 && (ip >> 16) != 0xc0a8) continue;
        uint32_t mask = ntohl(((struct sockaddr_in *)item->ifa_netmask)->sin_addr.s_addr);
        uint32_t neighbour = (ip & mask) + 1;
        if (neighbour == ip) ++neighbour;
        struct sockaddr_in destination = {0};
        destination.sin_len = sizeof(destination);
        destination.sin_family = AF_INET;
        destination.sin_port = htons(9);
        destination.sin_addr.s_addr = htonl(neighbour);
        char byte = 0;
        ++seen;
        if (sendto(fd, &byte, 1, 0, (struct sockaddr *)&destination, sizeof(destination)) == 1) {
            allowed = 1;
            break;
        }
        if (errno == EHOSTUNREACH) ++denied;
    }
    close(fd);
    freeifaddrs(first);
    if (allowed) return 1;
    return seen != 0 && seen == denied ? -1 : 0;
}
#else
int hc_helper_dial(const char *path) { (void)path; return -1; }
int hc_helper_lan(void) { return 0; }
#endif
