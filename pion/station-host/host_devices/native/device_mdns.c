#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <limits.h>
#else
#define _POSIX_C_SOURCE 200809L
#include <arpa/inet.h>
#include <fcntl.h>
#include <sys/socket.h>
#include <unistd.h>
#endif
#include <stdint.h>
#include <string.h>

int hd_device_mdns_open(const uint8_t *query, int length) {
    if (length <= 0 || length > 512) return -1;
    struct sockaddr_in local = {0};
    local.sin_family = AF_INET;
    struct sockaddr_in multicast = {0};
    multicast.sin_family = AF_INET;
    multicast.sin_port = htons(5353);
    multicast.sin_addr.s_addr = htonl(0xe00000fb); /* 224.0.0.251 */

#ifdef _WIN32
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return -1;
    SOCKET fd = WSASocketW(AF_INET, SOCK_DGRAM, IPPROTO_UDP, NULL, 0, WSA_FLAG_NO_HANDLE_INHERIT);
    if (fd == INVALID_SOCKET) {
        WSACleanup();
        return -1;
    }
    u_long nonblock = 1;
    if (fd > INT_MAX || ioctlsocket(fd, FIONBIO, &nonblock) != 0) goto failed;
#else
    int fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || fcntl(fd, F_SETFL, O_NONBLOCK) < 0) goto failed;
#endif

    if (bind(fd, (struct sockaddr *)&local, sizeof(local)) != 0) goto failed;
    if (sendto(fd, (const char *)query, length, 0, (struct sockaddr *)&multicast, sizeof(multicast)) != length) goto failed;
    return (int)fd;

failed:
#ifdef _WIN32
    closesocket(fd);
    WSACleanup();
#else
    close(fd);
#endif
    return -1;
}

void hd_device_mdns_close(int fd) {
#ifdef _WIN32
    closesocket((SOCKET)(unsigned int)fd);
    WSACleanup();
#else
    close(fd);
#endif
}

int hd_device_mdns_read(int fd, uint8_t *packet, int capacity) {
#ifdef _WIN32
    return recv((SOCKET)(unsigned int)fd, (char *)packet, capacity, 0);
#else
    return (int)recv(fd, packet, (size_t)capacity, 0);
#endif
}
