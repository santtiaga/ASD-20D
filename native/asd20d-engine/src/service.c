/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 *
 * Low-latency native C daemon for BMW G31/G30 LCI 520d (B47D20, HU_MGU ID7).
 *   - Primary output: plug:smartx:Media_Overlay_Converter_Source_CF_24_MONO
 *                     (24 kHz mono S16_LE, 512-frame / 21.3 ms buffer, 5.33 ms step, SCHED_RR)
 *   - Fallback output: /run/mgu-equalizer-dsp/mix.sock (48 kHz stereo S16_LE framed stream)
 *   - Root privileges are used ONLY to bind the Unix socket for group tm_oap_app,
 *     then dropped permanently BEFORE touching ALSA so lock files stay non-root.
 *   - Fatal setup errors enter idle() instead of exiting non-zero (prevents MGU reboot loops).
 */
#define _GNU_SOURCE
#include "asd20d_dsp.h"
#include "carplay_client.h"
#include "protocol.h"
#include "symver.h"

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <poll.h>
#include <pthread.h>
#include <pwd.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define DEFAULT_PCM_NAME "plug:smartx:Media_Overlay_Converter_Source_CF_24_MONO"
#define DEFAULT_PCM_LOCK "/run/smartx/smartx_Media_Overlay_Converter_Source_CF_24_MONO_p.lock"
#define MAX_GAIN_CAP     0.70f
#define BUFFER_US        21333u /* 512 frames @ 24 kHz */

typedef void snd_pcm_t;
typedef struct {
    int (*open)(snd_pcm_t **, const char *, int, int);
    int (*set_params)(snd_pcm_t *, int, int, unsigned, unsigned, int, unsigned);
    long (*writei)(snd_pcm_t *, const void *, unsigned long);
    long (*avail_update)(snd_pcm_t *);
    int (*recover)(snd_pcm_t *, int, int);
    int (*drop)(snd_pcm_t *);
    int (*start)(snd_pcm_t *);
    int (*state)(snd_pcm_t *);
    int (*close)(snd_pcm_t *);
    const char *(*strerror)(int);
} AlsaApi;

static AlsaApi g_alsa;
static const char *g_pcm_name = DEFAULT_PCM_NAME;
static const char *g_pcm_lock = DEFAULT_PCM_LOCK;
static const char *g_carplay_sock = ASD20D_CARPLAY_MIX_SOCK;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_cv = PTHREAD_COND_INITIALIZER;

static AsdAsk   g_ask;
static uint32_t g_ask_flags = 0; /* bit0=params, bit1=fresh telemetry */
static snd_pcm_t *g_active_pcm = NULL;
static snd_pcm_t *g_done_pcm = NULL;
static int      g_done_failed = 0;
static int      g_stop_req = 0;
static uint8_t  g_active_mode = ASD_OUT_SMARTX_OVERLAY;

static struct {
    int        busy;
    snd_pcm_t *got;
    int        err;
    double     next_try_s;
} g_open;

static struct {
    uint8_t  realtime;
    uint8_t  level_pct;
    uint8_t  band1_pct;
    uint8_t  band2_pct;
    uint32_t underruns;
    uint32_t max_block_us;
    uint32_t mixed_blocks;
    uint32_t eff_rpm_bits;
    double   last_moved_s;
    uint8_t  carplay_ready;
} g_stat;

static double now_mono_s(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec * 1e-9;
}

static uint64_t now_mono_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000ull + (uint64_t)(ts.tv_nsec / 1000l);
}

static void sleep_ms(int ms) {
    if (ms <= 0) return;
    struct timespec ts;
    ts.tv_sec = ms / 1000;
    ts.tv_nsec = (long)(ms % 1000) * 1000000l;
    nanosleep(&ts, NULL);
}

static void log_msg(const char *msg, const char *detail) {
    if (detail) fprintf(stderr, "asd20d-engine: %s: %s\n", msg, detail);
    else fprintf(stderr, "asd20d-engine: %s\n", msg);
    fflush(stderr);
}

static int load_alsa(void) {
    void *h = dlopen("libasound.so.2", RTLD_NOW);
    if (!h) {
        log_msg("dlopen libasound.so.2 failed", dlerror());
        return 0;
    }
#define LOAD(field, sym) \
    do { \
        void *fp = dlsym(h, sym); \
        if (!fp) { log_msg("missing ALSA symbol", sym); return 0; } \
        memcpy(&g_alsa.field, &fp, sizeof(fp)); \
    } while (0)
    LOAD(open, "snd_pcm_open");
    LOAD(set_params, "snd_pcm_set_params");
    LOAD(writei, "snd_pcm_writei");
    LOAD(avail_update, "snd_pcm_avail_update");
    LOAD(recover, "snd_pcm_recover");
    LOAD(drop, "snd_pcm_drop");
    LOAD(start, "snd_pcm_start");
    LOAD(state, "snd_pcm_state");
    LOAD(close, "snd_pcm_close");
    LOAD(strerror, "snd_strerror");
#undef LOAD
    return 1;
}

static void apply_ask_to_dsp(AsdDsp *dsp, const AsdAsk *a, uint32_t flags) {
    AsdParams p;
    p.preset = (a->preset < ASD_PRESET_COUNT) ? a->preset : 0;
    p.volume = ((float)a->volume / 100.0f) * MAX_GAIN_CAP;
    p.hump_gain = (float)a->hump_pct / 100.0f;
    p.high_gain = (float)a->high_pct / 100.0f;
    p.high_attack_s = (float)a->high_attack_10ms * 0.01f;
    p.high_release_s = (float)a->high_release_10ms * 0.01f;
    p.max_torque_nm = (a->max_torque_nm >= 100.0f) ? a->max_torque_nm : 400.0f;
    p.on = a->on ? 1 : 0;
    asd_dsp_set_params(dsp, &p);

    uint8_t fmask = 0u;
    if (flags & 2u) fmask |= ASD_FRESH_RPM;
    if (flags & 4u) fmask |= ASD_FRESH_TORQUE;
    if (fmask) {
        float dt_rpm = a->dt_s > 0.001f ? a->dt_s : 0.0625f;
        float dt_tq = a->dt_torque_s > 0.001f ? a->dt_torque_s : dt_rpm;
        asd_dsp_feed_ex(dsp, a->rpm, a->torque_nm, a->speed_kmh, dt_rpm, dt_tq, fmask);
    }
}

static void update_meters(const AsdDsp *dsp, uint32_t block_us) {
    uint8_t pk = (uint8_t)asd_clamp(dsp->last_peak * 100.0f, 0.0f, 100.0f);
    uint8_t b1 = (uint8_t)asd_clamp(dsp->last_b1_rms * 140.0f, 0.0f, 100.0f);
    uint8_t b2 = (uint8_t)asd_clamp(dsp->last_b2_rms * 140.0f, 0.0f, 100.0f);
    uint8_t prev = __atomic_load_n(&g_stat.level_pct, __ATOMIC_RELAXED);
    if (pk > prev) __atomic_store_n(&g_stat.level_pct, pk, __ATOMIC_RELAXED);
    __atomic_store_n(&g_stat.band1_pct, b1, __ATOMIC_RELAXED);
    __atomic_store_n(&g_stat.band2_pct, b2, __ATOMIC_RELAXED);
    uint32_t rpm_bits = 0;
    memcpy(&rpm_bits, &dsp->smooth_rpm, sizeof(rpm_bits));
    __atomic_store_n(&g_stat.eff_rpm_bits, rpm_bits, __ATOMIC_RELAXED);
    uint32_t mx = __atomic_load_n(&g_stat.max_block_us, __ATOMIC_RELAXED);
    if (block_us > mx) __atomic_store_n(&g_stat.max_block_us, block_us, __ATOMIC_RELAXED);
}

static void *opener_thread(void *arg) {
    (void)arg;
    snd_pcm_t *pcm = NULL;
    struct stat st_before, st_after;
    int had_lock = (syscall(SYS_stat, g_pcm_lock, &st_before) == 0);
    int err = g_alsa.open(&pcm, g_pcm_name, 0 /* PLAYBACK */, 1 /* NONBLOCK */);
    if (!err && pcm) {
        /* 2 = SND_PCM_FORMAT_S16_LE, 3 = SND_PCM_ACCESS_RW_INTERLEAVED */
        err = g_alsa.set_params(pcm, 2, 3, 1, ASD20D_OVERLAY_RATE, 1, BUFFER_US);
        if (err) {
            err = g_alsa.set_params(pcm, 2, 3, 1, ASD20D_OVERLAY_RATE, 1, BUFFER_US * 2u);
        }
        if (err) {
            g_alsa.close(pcm);
            pcm = NULL;
        }
    } else {
        pcm = NULL;
    }
    if (!had_lock && syscall(SYS_stat, g_pcm_lock, &st_after) == 0 && st_after.st_uid == geteuid() &&
        (st_after.st_mode & 0777) != 0660) {
        if (chmod(g_pcm_lock, 0660) != 0) {
            log_msg("chmod smartx lock", strerror(errno));
        }
    }
    if (err) log_msg("overlay PCM open failed", g_alsa.strerror(err));
    else log_msg("overlay PCM opened", g_pcm_name);

    pthread_mutex_lock(&g_mu);
    g_open.got = pcm;
    g_open.err = err;
    g_open.busy = 0;
    g_open.next_try_s = now_mono_s() + 1.0;
    pthread_mutex_unlock(&g_mu);
    return NULL;
}

static int run_alsa_stream(snd_pcm_t *pcm) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    int16_t out24[ASD20D_BLOCK_24K];
    int failed = 0;
    double fade_out_s = 0.0;

    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = 1;
    uint8_t rt = (pthread_setschedparam(pthread_self(), SCHED_RR, &sp) == 0) ? 1 : 0;
    __atomic_store_n(&g_stat.realtime, rt, __ATOMIC_RELAXED);

    for (;;) {
        AsdAsk a;
        uint32_t fl;
        pthread_mutex_lock(&g_mu);
        a = g_ask;
        fl = g_ask_flags;
        g_ask_flags = 0;
        pthread_mutex_unlock(&g_mu);

        if (__atomic_load_n(&g_stop_req, __ATOMIC_RELAXED)) {
            a.on = 0;
            fade_out_s += (double)ASD20D_BLOCK_24K / (double)ASD20D_OVERLAY_RATE;
            if (fade_out_s >= 0.18 && dsp.env_master < 0.01f) break;
        } else {
            fade_out_s = 0.0;
        }

        apply_ask_to_dsp(&dsp, &a, fl);

        uint64_t t0 = now_mono_us();
        asd_dsp_render_24k_s16(&dsp, out24, ASD20D_BLOCK_24K);
        uint32_t dt_us = (uint32_t)(now_mono_us() - t0);
        update_meters(&dsp, dt_us);

        unsigned long off = 0;
        int retries = 0;
        while (off < ASD20D_BLOCK_24K) {
            long w = g_alsa.writei(pcm, out24 + off, ASD20D_BLOCK_24K - off);
            if (w > 0) {
                off += (unsigned long)w;
                pthread_mutex_lock(&g_mu);
                g_stat.last_moved_s = now_mono_s();
                pthread_mutex_unlock(&g_mu);
                continue;
            }
            if (w == -EAGAIN) {
                sleep_ms(2);
                if (++retries > 100) { failed = 1; break; }
                continue;
            }
            if (w == -EPIPE) {
                __atomic_add_fetch(&g_stat.underruns, 1, __ATOMIC_RELAXED);
            }
            int rec = g_alsa.recover(pcm, (int)w, 1);
            if (rec < 0) {
                log_msg("ALSA write/recover failed", g_alsa.strerror(rec));
                failed = 1;
                break;
            }
            if (++retries > 10) { failed = 1; break; }
        }
        if (failed) break;

        long avail = g_alsa.avail_update(pcm);
        if (avail >= 0 && avail < (long)ASD20D_BLOCK_24K) {
            sleep_ms(2);
        }
    }

    if (rt) {
        memset(&sp, 0, sizeof(sp));
        pthread_setschedparam(pthread_self(), SCHED_OTHER, &sp);
        __atomic_store_n(&g_stat.realtime, 0, __ATOMIC_RELAXED);
    }
    return failed;
}

static void *writer_thread(void *arg) {
    (void)arg;
    for (;;) {
        pthread_mutex_lock(&g_mu);
        while (!g_active_pcm) pthread_cond_wait(&g_cv, &g_mu);
        snd_pcm_t *pcm = g_active_pcm;
        pthread_mutex_unlock(&g_mu);

        int failed = run_alsa_stream(pcm);

        pthread_mutex_lock(&g_mu);
        g_active_pcm = NULL;
        g_done_pcm = pcm;
        g_done_failed = failed;
        __atomic_store_n(&g_stat.level_pct, 0, __ATOMIC_RELAXED);
        __atomic_store_n(&g_stat.band1_pct, 0, __ATOMIC_RELAXED);
        __atomic_store_n(&g_stat.band2_pct, 0, __ATOMIC_RELAXED);
        pthread_mutex_unlock(&g_mu);
    }
    return NULL;
}

static int drop_root_permanently(const char *user) {
    if (geteuid() != 0) return 1;
    struct passwd *pw = getpwnam(user);
    if (!pw || pw->pw_uid == 0) {
        log_msg("invalid unprivileged user", user);
        return 0;
    }
    gid_t groups[8];
    int ng = 0;
    struct group *g_audio = getgrnam("audio");
    struct group *g_alsa_grp = getgrnam("mgu_alsa");
    if (g_alsa_grp) groups[ng++] = g_alsa_grp->gr_gid;
    if (g_audio) groups[ng++] = g_audio->gr_gid;
    gid_t gid = (ng > 0) ? groups[0] : pw->pw_gid;

    if (setgroups((size_t)ng, groups) != 0 ||
        setresgid(gid, gid, gid) != 0 ||
        setresuid(pw->pw_uid, pw->pw_uid, pw->pw_uid) != 0 ||
        setuid(0) == 0) {
        log_msg("failed to drop root privileges", strerror(errno));
        return 0;
    }
    return 1;
}

static __attribute__((noreturn)) void enter_idle(int ls, const char *sock, const char *why) {
    log_msg("entering safe idle mode", why);
    if (ls >= 0) close(ls);
    if (sock) unlink(sock);
    for (;;) pause();
}

static int ask_is_sane(const AsdAsk *a) {
    return a->magic == ASD20D_ASK_MAGIC &&
           asd_isfinite(a->rpm) && a->rpm >= 0.0f && a->rpm <= 9000.0f &&
           asd_isfinite(a->torque_nm) && a->torque_nm >= -200.0f && a->torque_nm <= 1200.0f &&
           asd_isfinite(a->max_torque_nm) && a->max_torque_nm >= 50.0f && a->max_torque_nm <= 1500.0f &&
           asd_isfinite(a->speed_kmh) && a->speed_kmh >= 0.0f && a->speed_kmh <= 400.0f &&
           asd_isfinite(a->dt_s) && a->dt_s >= 0.0f && a->dt_s <= 5.0f &&
           asd_isfinite(a->dt_torque_s) && a->dt_torque_s >= 0.0f && a->dt_torque_s <= 5.0f &&
           a->fresh <= ASD_FRESH_BOTH &&
           a->preset < ASD_PRESET_COUNT &&
           a->output_mode <= ASD_OUT_CARPLAY_MIX &&
           a->volume <= 100u && a->hump_pct <= 150u && a->high_pct <= 150u &&
           a->high_attack_10ms >= 10u && a->high_attack_10ms <= 60u &&
           a->high_release_10ms >= 2u && a->high_release_10ms <= 25u;
}

/* ---------------- Offline CLI Modes (--wav, --raw, --bench) ---------------- */

static void write_u16_le(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
}

static void write_u32_le(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu);
    p[3] = (uint8_t)((v >> 24) & 0xFFu);
}

static void write_wav_header(FILE *fp, uint32_t rate, uint16_t ch, uint32_t frames) {
    uint32_t data_bytes = frames * ch * 2u;
    uint8_t hdr[44];
    memcpy(hdr + 0, "RIFF", 4);
    write_u32_le(hdr + 4, 36u + data_bytes);
    memcpy(hdr + 8, "WAVEfmt ", 8);
    write_u32_le(hdr + 16, 16u);
    write_u16_le(hdr + 20, 1u); /* PCM */
    write_u16_le(hdr + 22, ch);
    write_u32_le(hdr + 24, rate);
    write_u32_le(hdr + 28, rate * ch * 2u);
    write_u16_le(hdr + 32, (uint16_t)(ch * 2u));
    write_u16_le(hdr + 34, 16u);
    memcpy(hdr + 36, "data", 4);
    write_u32_le(hdr + 40, data_bytes);
    fwrite(hdr, 1, 44, fp);
}

static int parse_int(const char *s) {
    if (!s) return 0;
    int neg = 0, v = 0;
    while (*s == ' ' || *s == '\t') s++;
    if (*s == '-') { neg = 1; s++; }
    else if (*s == '+') { s++; }
    while (*s >= '0' && *s <= '9') {
        v = v * 10 + (*s - '0');
        s++;
    }
    return neg ? -v : v;
}

static int parse_two_floats(const char *line, float *a, float *b) {
    char *end1 = NULL;
    char *end2 = NULL;
    double v1 = strtod(line, &end1);
    if (end1 == line) return 0;
    double v2 = strtod(end1, &end2);
    if (end2 == end1) return 0;
    *a = (float)v1;
    *b = (float)v2;
    return 1;
}

static int mode_raw(int argc, char **argv) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.preset = (argc > 2) ? (uint8_t)parse_int(argv[2]) : ASD_PRESET_B57_DEEP;
    p.volume = ((argc > 3) ? (float)strtod(argv[3], NULL) : 65.0f) * 0.01f * MAX_GAIN_CAP;
    p.on = 1;
    asd_dsp_set_params(&dsp, &p);

    int16_t out24[ASD20D_BLOCK_24K];
    char line[128];
    float rpm, tq;
    while (fgets(line, (int)sizeof(line), stdin) != NULL) {
        if (!parse_two_floats(line, &rpm, &tq)) continue;
        asd_dsp_feed(&dsp, rpm, tq, 0.0f, 0.0625f);
        /* 62.5 ms @ 24 kHz = 1500 frames -> ~12 blocks of 128 frames (1536) */
        for (int b = 0; b < 12; ++b) {
            asd_dsp_render_24k_s16(&dsp, out24, ASD20D_BLOCK_24K);
            if (fwrite(out24, 2, ASD20D_BLOCK_24K, stdout) != ASD20D_BLOCK_24K) return 1;
        }
    }
    return 0;
}

static int mode_wav(int argc, char **argv) {
    if (argc < 3) {
        fprintf(stderr, "Usage: asd20d-engine --wav <out.wav> [preset] [volume_0_100] [--stdin]\n");
        return 2;
    }
    const char *path = argv[2];
    uint8_t preset = (argc > 3) ? (uint8_t)parse_int(argv[3]) : ASD_PRESET_B57_DEEP;
    float vol = ((argc > 4) ? (float)strtod(argv[4], NULL) : 75.0f) * 0.01f * MAX_GAIN_CAP;
    int use_stdin = (argc > 5 && strcmp(argv[5], "--stdin") == 0);

    FILE *fp = fopen(path, "wb");
    if (!fp) { perror("fopen"); return 1; }
    write_wav_header(fp, ASD20D_INTERNAL_RATE, 2, 0);

    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.preset = preset;
    p.volume = vol;
    p.on = 1;
    asd_dsp_set_params(&dsp, &p);

    int16_t stereo[ASD20D_BLOCK_48K * 2u];
    uint32_t total_frames = 0;

    if (use_stdin) {
        char line[128];
        float rpm, tq;
        while (fgets(line, (int)sizeof(line), stdin) != NULL) {
            if (!parse_two_floats(line, &rpm, &tq)) continue;
            asd_dsp_feed(&dsp, rpm, tq, 0.0f, 0.050f);
            /* 50 ms = 2400 frames = 9*256 + 96 */
            for (int b = 0; b < 9; ++b) {
                asd_dsp_render_48k_stereo_s16(&dsp, stereo, ASD20D_BLOCK_48K);
                fwrite(stereo, 4, ASD20D_BLOCK_48K, fp);
                total_frames += ASD20D_BLOCK_48K;
            }
            asd_dsp_render_48k_stereo_s16(&dsp, stereo, 96);
            fwrite(stereo, 4, 96, fp);
            total_frames += 96;
        }
    } else {
        /* 12-second built-in B47D20 + ZF 8HP demo cycle at 20 ms telemetry ticks */
        for (uint32_t step = 0; step < 600; ++step) {
            float t = (float)step * 0.020f;
            float rpm, tq, spd;
            asd_demo_step(t, &rpm, &tq, &spd);
            asd_dsp_feed(&dsp, rpm, tq, spd, 0.020f);
            for (uint32_t rem = 960; rem > 0;) {
                uint32_t n = rem > ASD20D_BLOCK_48K ? ASD20D_BLOCK_48K : rem;
                asd_dsp_render_48k_stereo_s16(&dsp, stereo, n);
                fwrite(stereo, 4, n, fp);
                total_frames += n;
                rem -= n;
            }
        }
    }

    fseek(fp, 0, SEEK_SET);
    write_wav_header(fp, ASD20D_INTERNAL_RATE, 2, total_frames);
    fclose(fp);
    printf("wrote %s (%u frames @ 48 kHz stereo, preset=%s)\n",
           path, total_frames, asd_preset_get(preset)->name);
    return 0;
}

static int mode_bench(void) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.preset = ASD_PRESET_B57_SPORT;
    p.volume = 0.70f;
    p.on = 1;
    asd_dsp_set_params(&dsp, &p);

    int16_t buf24[ASD20D_BLOCK_24K];
    const uint32_t blocks = 1000u; /* 5.33 s of audio */
    uint64_t t0 = now_mono_us();
    uint64_t max_us = 0;
    for (uint32_t i = 0; i < blocks; ++i) {
        if ((i & 3u) == 0u) {
            float rpm, tq, spd;
            asd_demo_step((float)i * 0.005333f, &rpm, &tq, &spd);
            asd_dsp_feed(&dsp, rpm, tq, spd, 0.02133f);
        }
        uint64_t b0 = now_mono_us();
        asd_dsp_render_24k_s16(&dsp, buf24, ASD20D_BLOCK_24K);
        uint64_t bu = now_mono_us() - b0;
        if (bu > max_us) max_us = bu;
    }
    uint64_t total_us = now_mono_us() - t0;
    printf("bench: %u blocks (5.33 ms each), avg=%.1f us/block, max=%llu us, cpu=%.2f%% of 1 core\n",
           blocks, (double)total_us / (double)blocks,
           (unsigned long long)max_us,
           ((double)total_us / (double)(blocks * 5333.33)) * 100.0);
    return 0;
}

int main(int argc, char **argv) {
    const char *sock_path = ASD20D_SOCKET_PATH;
    const char *user = "nobody";
    const char *group = "tm_oap_app";
    int no_drop_root = 0;

    if (argc > 1 && strcmp(argv[1], "--version") == 0) {
        puts("asd20d-engine " ASD20D_VERSION);
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "--bench") == 0) return mode_bench();
    if (argc > 1 && strcmp(argv[1], "--raw") == 0) return mode_raw(argc, argv);
    if (argc > 1 && strcmp(argv[1], "--wav") == 0) return mode_wav(argc, argv);

    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "--no-drop-root") == 0) {
            no_drop_root = 1;
        } else if (i + 1 < argc) {
            if (strcmp(argv[i], "--socket") == 0) sock_path = argv[++i];
            else if (strcmp(argv[i], "--pcm") == 0) g_pcm_name = argv[++i];
            else if (strcmp(argv[i], "--lock") == 0) g_pcm_lock = argv[++i];
            else if (strcmp(argv[i], "--group") == 0) group = argv[++i];
            else if (strcmp(argv[i], "--user") == 0) user = argv[++i];
            else if (strcmp(argv[i], "--carplay-sock") == 0) g_carplay_sock = argv[++i];
        }
    }

    signal(SIGPIPE, SIG_IGN);

    int ls = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (ls < 0) enter_idle(-1, NULL, strerror(errno));
    unlink(sock_path);

    struct sockaddr_un sa;
    memset(&sa, 0, sizeof(sa));
    sa.sun_family = AF_UNIX;
    snprintf(sa.sun_path, sizeof(sa.sun_path), "%s", sock_path);

    umask(0177);
    if (bind(ls, (struct sockaddr *)&sa, sizeof(sa)) != 0 || listen(ls, 4) != 0) {
        enter_idle(ls, sock_path, strerror(errno));
    }
    struct group *gr = getgrnam(group);
    if (gr && geteuid() == 0) {
        if (chown(sock_path, (uid_t)-1, gr->gr_gid) != 0) {
            log_msg("chown socket", strerror(errno));
        }
    }
    if (chmod(sock_path, 0660) != 0) {
        log_msg("chmod socket", strerror(errno));
    }

    if (!no_drop_root && !drop_root_permanently(user)) {
        enter_idle(ls, sock_path, "privilege drop failed");
    }
    umask(0007);

    int have_alsa = load_alsa();
    if (!have_alsa) log_msg("ALSA unavailable", "only carplay_mix fallback will work");

    pthread_t wt;
    if (have_alsa) {
        if (pthread_create(&wt, NULL, writer_thread, NULL) != 0) {
            enter_idle(ls, sock_path, "pthread_create writer failed");
        }
        pthread_detach(wt);
    }

    AsdDsp cp_dsp;
    asd_dsp_init(&cp_dsp);
    AsdCarplayClient cp_client;
    asd_cp_init(&cp_client, g_carplay_sock);
    double next_cp_block_s = 0.0;
    int16_t cp_stereo[ASD20D_BLOCK_48K * 2u];

    log_msg("ready", ASD20D_VERSION);

    int client = -1;
    AsdAsk rx;
    uint32_t rx_got = 0;
    double last_say_s = 0.0;
    uint32_t cp_flags_pending = 0;
    AsdAsk cp_ask_shadow;
    memset(&cp_ask_shadow, 0, sizeof(cp_ask_shadow));

    for (;;) {
        struct pollfd pf[2];
        pf[0].fd = ls; pf[0].events = POLLIN; pf[0].revents = 0;
        pf[1].fd = client; pf[1].events = POLLIN; pf[1].revents = 0;

        pthread_mutex_lock(&g_mu);
        int idle_loop = (client < 0 && !g_active_pcm && !g_done_pcm && !g_open.busy && !g_open.got && cp_client.fd < 0);
        pthread_mutex_unlock(&g_mu);

        int timeout_ms = idle_loop ? -1 : (cp_client.ready ? 4 : 20);
        poll(pf, client >= 0 ? 2 : 1, timeout_ms);

        if (pf[0].revents & POLLIN) {
            int nfd = accept4(ls, NULL, NULL, SOCK_CLOEXEC | SOCK_NONBLOCK);
            if (nfd >= 0) {
                if (client >= 0) close(client);
                client = nfd;
                rx_got = 0;
                last_say_s = 0.0;
                pthread_mutex_lock(&g_mu);
                g_ask.on = 0;
                pthread_mutex_unlock(&g_mu);
                cp_ask_shadow.on = 0;
            }
        }

        while (client >= 0) {
            ssize_t r = recv(client, (uint8_t *)&rx + rx_got, sizeof(rx) - rx_got, 0);
            if (r < 0 && (errno == EAGAIN || errno == EINTR)) break;
            if (r > 0) {
                rx_got += (uint32_t)r;
                if (rx_got < sizeof(rx)) continue;
            }
            rx_got = 0;
            if (r <= 0 || !ask_is_sane(&rx)) {
                if (r > 0) log_msg("invalid ASD1 frame", "closing client");
                close(client);
                client = -1;
                pthread_mutex_lock(&g_mu);
                g_ask.on = 0;
                pthread_mutex_unlock(&g_mu);
                cp_ask_shadow.on = 0;
                break;
            }
            uint32_t new_flags = 1u;
            if (rx.fresh & ASD_FRESH_RPM) new_flags |= 2u;
            if (rx.fresh & ASD_FRESH_TORQUE) new_flags |= 4u;

            pthread_mutex_lock(&g_mu);
            if (!(rx.fresh & ASD_FRESH_RPM)) {
                rx.rpm = g_ask.rpm;
                rx.dt_s = g_ask.dt_s;
            }
            if (!(rx.fresh & ASD_FRESH_TORQUE)) {
                rx.torque_nm = g_ask.torque_nm;
                rx.dt_torque_s = g_ask.dt_torque_s;
            }
            if (!rx.fresh) {
                rx.speed_kmh = g_ask.speed_kmh;
            }
            g_ask = rx;
            g_ask_flags |= new_flags;
            g_active_mode = rx.output_mode;
            pthread_mutex_unlock(&g_mu);

            if (!(rx.fresh & ASD_FRESH_RPM)) {
                rx.rpm = cp_ask_shadow.rpm;
                rx.dt_s = cp_ask_shadow.dt_s;
            }
            if (!(rx.fresh & ASD_FRESH_TORQUE)) {
                rx.torque_nm = cp_ask_shadow.torque_nm;
                rx.dt_torque_s = cp_ask_shadow.dt_torque_s;
            }
            cp_ask_shadow = rx;
            cp_flags_pending |= new_flags;
        }

        double now = now_mono_s();
        uint8_t mode;
        int want_on;
        pthread_mutex_lock(&g_mu);
        mode = g_active_mode;
        want_on = g_ask.on ? 1 : 0;
        pthread_mutex_unlock(&g_mu);

        /* ---- Primary backend: SmartX ALSA overlay ---- */
        int want_alsa = have_alsa && want_on && (mode == ASD_OUT_SMARTX_OVERLAY);
        snd_pcm_t *to_close = NULL;
        int spawn_open = 0;

        pthread_mutex_lock(&g_mu);
        if (g_done_pcm) {
            to_close = g_done_pcm;
            g_done_pcm = NULL;
            if (g_done_failed) g_open.next_try_s = now + 1.0;
        }
        if (g_open.got && !g_active_pcm && !g_done_pcm) {
            if (want_alsa) {
                g_active_pcm = g_open.got;
                g_open.got = NULL;
                __atomic_store_n(&g_stop_req, 0, __ATOMIC_RELAXED);
                pthread_cond_signal(&g_cv);
            } else if (!to_close) {
                to_close = g_open.got;
                g_open.got = NULL;
            }
        }
        if (g_active_pcm) {
            __atomic_store_n(&g_stop_req, !want_alsa, __ATOMIC_RELAXED);
        } else if (want_alsa && !g_open.busy && !g_open.got && !to_close && now >= g_open.next_try_s) {
            g_open.busy = 1;
            spawn_open = 1;
        }
        int alsa_running = (g_active_pcm != NULL);
        int open_err = g_open.err;
        double last_moved = g_stat.last_moved_s;
        pthread_mutex_unlock(&g_mu);

        if (to_close) {
            g_alsa.drop(to_close);
            g_alsa.close(to_close);
            log_msg("overlay PCM closed", NULL);
        }
        if (spawn_open) {
            pthread_t ot;
            if (pthread_create(&ot, NULL, opener_thread, NULL) == 0) {
                pthread_detach(ot);
            } else {
                pthread_mutex_lock(&g_mu);
                g_open.busy = 0;
                g_open.next_try_s = now + 1.0;
                pthread_mutex_unlock(&g_mu);
            }
        }

        /* ---- Fallback backend: CarPlay mix.sock (48 kHz stereo) ---- */
        int want_cp = want_on && (mode == ASD_OUT_CARPLAY_MIX);
        if (want_cp) {
            if (asd_cp_ensure(&cp_client, now)) {
                g_stat.carplay_ready = 1;
                if (next_cp_block_s == 0.0 || now - next_cp_block_s > 0.2) {
                    next_cp_block_s = now;
                }
                while (now >= next_cp_block_s) {
                    apply_ask_to_dsp(&cp_dsp, &cp_ask_shadow, cp_flags_pending);
                    cp_flags_pending = 0;
                    uint64_t t0 = now_mono_us();
                    asd_dsp_render_48k_stereo_s16(&cp_dsp, cp_stereo, ASD20D_BLOCK_48K);
                    uint32_t dt_us = (uint32_t)(now_mono_us() - t0);
                    if (!asd_cp_send(&cp_client, cp_stereo, ASD20D_BLOCK_48K)) {
                        g_stat.carplay_ready = 0;
                        break;
                    }
                    g_stat.mixed_blocks = cp_client.sent_blocks;
                    update_meters(&cp_dsp, dt_us);
                    next_cp_block_s += (double)ASD20D_BLOCK_48K / (double)ASD20D_INTERNAL_RATE;
                }
            } else {
                g_stat.carplay_ready = 0;
                next_cp_block_s = 0.0;
            }
        } else if (cp_client.fd >= 0) {
            asd_cp_close(&cp_client);
            g_stat.carplay_ready = 0;
            next_cp_block_s = 0.0;
            if (!alsa_running) {
                __atomic_store_n(&g_stat.level_pct, 0, __ATOMIC_RELAXED);
                __atomic_store_n(&g_stat.band1_pct, 0, __ATOMIC_RELAXED);
                __atomic_store_n(&g_stat.band2_pct, 0, __ATOMIC_RELAXED);
            }
        }

        /* ---- Periodic ASD2 status reply (10 Hz) ---- */
        if (client >= 0 && now - last_say_s >= 0.1) {
            AsdSay say;
            memset(&say, 0, sizeof(say));
            say.magic = ASD20D_SAY_MAGIC;
            say.active_mode = mode;
            say.realtime = __atomic_load_n(&g_stat.realtime, __ATOMIC_RELAXED);
            say.level_pct = __atomic_exchange_n(&g_stat.level_pct, 0, __ATOMIC_RELAXED);
            say.band1_pct = __atomic_load_n(&g_stat.band1_pct, __ATOMIC_RELAXED);
            say.band2_pct = __atomic_load_n(&g_stat.band2_pct, __ATOMIC_RELAXED);
            say.preset_count = ASD_PRESET_COUNT;
            say.underruns = __atomic_load_n(&g_stat.underruns, __ATOMIC_RELAXED);
            uint32_t rpm_bits = __atomic_load_n(&g_stat.eff_rpm_bits, __ATOMIC_RELAXED);
            memcpy(&say.eff_rpm, &rpm_bits, sizeof(say.eff_rpm));
            say.max_block_us = __atomic_load_n(&g_stat.max_block_us, __ATOMIC_RELAXED);
            say.mixed_blocks = g_stat.mixed_blocks;

            if (mode == ASD_OUT_CARPLAY_MIX) {
                say.state = !want_on ? ASD_ST_CLOSED : (g_stat.carplay_ready ? ASD_ST_RUNNING : ASD_ST_CARPLAY_WAIT);
            } else {
                say.state = alsa_running
                    ? ((last_moved > 0.0 && now - last_moved > 0.5) ? ASD_ST_STALLED : ASD_ST_RUNNING)
                    : !want_on ? ASD_ST_CLOSED
                    : (!have_alsa || open_err) ? ASD_ST_NO_INPUT
                    : ASD_ST_OPENING;
            }
            last_say_s = now;
            if (send(client, &say, sizeof(say), MSG_NOSIGNAL) < 0 && errno != EAGAIN) {
                close(client);
                client = -1;
                pthread_mutex_lock(&g_mu);
                g_ask.on = 0;
                pthread_mutex_unlock(&g_mu);
                cp_ask_shadow.on = 0;
            }
        }
    }
}
