/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 * Fallback Unix socket streamer compatible with mgu-equalizer-dsp >= 0.4.2
 * mix.sock protocol (JSON handshake + 4-byte LE length-prefixed S16_LE 48k stereo).
 */
#define _GNU_SOURCE
#include "carplay_client.h"
#include "protocol.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

void asd_cp_init(AsdCarplayClient *c, const char *sock_path) {
    memset(c, 0, sizeof(*c));
    c->fd = -1;
    snprintf(c->sock_path, sizeof(c->sock_path), "%s",
             (sock_path && sock_path[0]) ? sock_path : ASD20D_CARPLAY_MIX_SOCK);
}

void asd_cp_close(AsdCarplayClient *c) {
    if (c->fd >= 0) {
        close(c->fd);
        c->fd = -1;
    }
    c->ready = 0;
    c->rxlen = 0;
}

static int send_all_nb(int fd, const uint8_t *buf, uint32_t len) {
    uint32_t sent = 0;
    while (sent < len) {
        ssize_t n = send(fd, buf + sent, len - sent, MSG_NOSIGNAL);
        if (n > 0) {
            sent += (uint32_t)n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        return 0;
    }
    return 1;
}

int asd_cp_ensure(AsdCarplayClient *c, double now_s) {
    if (c->fd < 0) {
        if (now_s < c->next_retry_s) return 0;
        int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
        if (fd < 0) {
            c->next_retry_s = now_s + 1.0;
            return 0;
        }
        struct sockaddr_un addr;
        memset(&addr, 0, sizeof(addr));
        addr.sun_family = AF_UNIX;
        size_t plen = strlen(c->sock_path);
        if (plen == 0 || plen >= sizeof(addr.sun_path)) {
            close(fd);
            c->next_retry_s = now_s + 2.0;
            return 0;
        }
        memcpy(addr.sun_path, c->sock_path, plen + 1);
        if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0 && errno != EINPROGRESS) {
            close(fd);
            c->next_retry_s = now_s + 1.0;
            return 0;
        }
        static const char hello[] =
            "{\"protocol\":1,\"format\":\"s16le\",\"sampleRate\":48000,\"channels\":2,\"source\":\"asd20d\",\"gain\":1}\n";
        if (!send_all_nb(fd, (const uint8_t *)hello, (uint32_t)(sizeof(hello) - 1))) {
            close(fd);
            c->next_retry_s = now_s + 1.0;
            return 0;
        }
        c->fd = fd;
        c->ready = 0;
        c->rxlen = 0;
    }

    if (!c->ready) {
        while (c->rxlen < sizeof(c->rxbuf) - 1) {
            ssize_t n = recv(c->fd, c->rxbuf + c->rxlen, sizeof(c->rxbuf) - 1 - c->rxlen, 0);
            if (n > 0) {
                c->rxlen += (uint32_t)n;
                c->rxbuf[c->rxlen] = '\0';
                char *nl = strchr(c->rxbuf, '\n');
                if (nl) {
                    *nl = '\0';
                    if (strstr(c->rxbuf, "\"ok\":true") || strstr(c->rxbuf, "\"ok\": true")) {
                        c->ready = 1;
                        return 1;
                    }
                    asd_cp_close(c);
                    c->next_retry_s = now_s + 1.5;
                    return 0;
                }
                continue;
            }
            if (n == 0) {
                asd_cp_close(c);
                c->next_retry_s = now_s + 1.0;
                return 0;
            }
            if (errno == EAGAIN || errno == EWOULDBLOCK) return 0;
            if (errno == EINTR) continue;
            asd_cp_close(c);
            c->next_retry_s = now_s + 1.0;
            return 0;
        }
        asd_cp_close(c);
        c->next_retry_s = now_s + 1.0;
        return 0;
    }

    return 1;
}

int asd_cp_send(AsdCarplayClient *c, const int16_t *pcm_stereo, uint32_t frames) {
    if (c->fd < 0 || !c->ready || !pcm_stereo || !frames) return 0;
    uint32_t bytes = frames * 4u;
    uint8_t hdr[4];
    hdr[0] = (uint8_t)(bytes & 0xFFu);
    hdr[1] = (uint8_t)((bytes >> 8) & 0xFFu);
    hdr[2] = (uint8_t)((bytes >> 16) & 0xFFu);
    hdr[3] = (uint8_t)((bytes >> 24) & 0xFFu);

    if (!send_all_nb(c->fd, hdr, 4) || !send_all_nb(c->fd, (const uint8_t *)pcm_stereo, bytes)) {
        c->failed_writes++;
        asd_cp_close(c);
        return 0;
    }
    c->sent_blocks++;
    return 1;
}
