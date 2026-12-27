/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 * Optional fallback client streaming 48 kHz stereo S16_LE PCM to
 * /run/mgu-equalizer-dsp/mix.sock (mgu-equalizer-dsp >= 0.4.2 protocol).
 */
#ifndef ASD20D_CARPLAY_CLIENT_H
#define ASD20D_CARPLAY_CLIENT_H

#include <stdint.h>

typedef struct AsdCarplayClient {
    int      fd;
    int      ready;
    char     rxbuf[256];
    uint32_t rxlen;
    double   next_retry_s;
    uint32_t sent_blocks;
    uint32_t failed_writes;
    char     sock_path[108];
} AsdCarplayClient;

void asd_cp_init(AsdCarplayClient *c, const char *sock_path);
void asd_cp_close(AsdCarplayClient *c);
/* Returns 1 when connected and handshake acknowledged, 0 while waiting/failed. */
int  asd_cp_ensure(AsdCarplayClient *c, double now_s);
/* Send one 48 kHz stereo S16_LE block (frames * 4 bytes). Returns 1 on success. */
int  asd_cp_send(AsdCarplayClient *c, const int16_t *pcm_stereo, uint32_t frames);

#endif /* ASD20D_CARPLAY_CLIENT_H */
