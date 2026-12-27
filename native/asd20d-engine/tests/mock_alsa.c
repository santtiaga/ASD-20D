/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 *
 * Minimal mock libasound.so.2 for offline integration testing of asd20d-engine.
 * Records opened PCM parameters, written frames, and non-zero sample count to
 * the file path specified by ASD20D_MOCK_ALSA_LOG.
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct MockPcm {
    int format;
    int access;
    unsigned channels;
    unsigned rate;
    unsigned latency_us;
    unsigned long frames_written;
    unsigned long nonzero_samples;
    int state;
} MockPcm;

static void write_log(const MockPcm *p, const char *event) {
    const char *path = getenv("ASD20D_MOCK_ALSA_LOG");
    if (!path || !path[0]) return;
    FILE *fp = fopen(path, "w");
    if (!fp) return;
    fprintf(fp, "event=%s format=%d access=%d channels=%u rate=%u latency_us=%u frames=%lu nonzero=%lu\n",
            event, p->format, p->access, p->channels, p->rate, p->latency_us,
            p->frames_written, p->nonzero_samples);
    fclose(fp);
}

int snd_pcm_open(void **pcmp, const char *name, int stream, int mode) {
    (void)name;
    (void)stream;
    (void)mode;
    MockPcm *p = (MockPcm *)calloc(1, sizeof(MockPcm));
    if (!p) return -12;
    p->state = 2;
    *pcmp = p;
    write_log(p, "open");
    return 0;
}

int snd_pcm_set_params(void *pcm, int format, int access, unsigned channels,
                       unsigned rate, int soft_resample, unsigned latency) {
    (void)soft_resample;
    MockPcm *p = (MockPcm *)pcm;
    p->format = format;
    p->access = access;
    p->channels = channels;
    p->rate = rate;
    p->latency_us = latency;
    p->state = 3;
    write_log(p, "set_params");
    return 0;
}

long snd_pcm_writei(void *pcm, const void *buffer, unsigned long size) {
    MockPcm *p = (MockPcm *)pcm;
    const int16_t *s = (const int16_t *)buffer;
    unsigned long total = size * (p->channels ? p->channels : 1u);
    for (unsigned long i = 0; i < total; ++i) {
        if (s[i] != 0) p->nonzero_samples++;
    }
    p->frames_written += size;
    if ((p->frames_written & 1023ul) == 0ul || p->nonzero_samples > 0) {
        write_log(p, "writei");
    }
    return (long)size;
}

long snd_pcm_avail_update(void *pcm) {
    (void)pcm;
    return 0; /* triggers daemon sleep_ms(2) pacing instead of busy-spinning */
}

int snd_pcm_recover(void *pcm, int err, int silent) {
    (void)pcm;
    (void)err;
    (void)silent;
    return 0;
}

int snd_pcm_drop(void *pcm) {
    MockPcm *p = (MockPcm *)pcm;
    write_log(p, "drop");
    return 0;
}

int snd_pcm_start(void *pcm) {
    (void)pcm;
    return 0;
}

int snd_pcm_state(void *pcm) {
    MockPcm *p = (MockPcm *)pcm;
    return p ? p->state : 0;
}

int snd_pcm_close(void *pcm) {
    MockPcm *p = (MockPcm *)pcm;
    if (p) {
        write_log(p, "close");
        free(p);
    }
    return 0;
}

const char *snd_strerror(int errnum) {
    (void)errnum;
    return "mock-alsa-error";
}
