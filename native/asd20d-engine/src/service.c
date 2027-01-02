/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 *
 * Low-latency native C daemon for BMW G31/G30 LCI 520d (B47D20, HU_MGU ID7).
 *   - Primary output (mode 0): plug:smartx:Media_Overlay_Converter_Source_CF_24_MONO
 *       (24 kHz mono S16_LE, 512-frame / 21.3 ms buffer, 5.33 ms step, pre-matrix mono-safe)
 *   - CarPlay mix fallback (mode 1): /run/mgu-equalizer-dsp/mix.sock
 *       (48 kHz stereo S16_LE framed stream, Logic 7 spatial matrix)
 *   - SmartX stereo output (mode 2): plug:smartx:CarLifeMedia_CF_48_STEREO
 *       (48 kHz stereo S16_LE, 1024-frame / 21.3 ms buffer, 5.33 ms step, Logic 7 spatial matrix)
 *   - Root privileges are used ONLY to bind the Unix socket for group tm_oap_app,
 *     then dropped permanently BEFORE touching ALSA so lock files stay non-root.
 *   - Fatal setup errors enter idle() instead of exiting non-zero (prevents MGU reboot loops).
 */
#define _GNU_SOURCE
#include "asd20d_dsp.h"
#include "carplay_client.h"
#include "protocol.h"
#include "smartx_shm.h"
#include "symver.h"

#include <dirent.h>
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
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define DEFAULT_OVERLAY_PCM   "plug:smartx:Media_Overlay_Converter_Source_CF_24_MONO"
#define DEFAULT_OVERLAY_LOCK  "/run/smartx/smartx_Media_Overlay_Converter_Source_CF_24_MONO_p.lock"
#define DEFAULT_51_PCM        "plug:smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL"
#define DEFAULT_AVB_GW5_PCM   "plug:smartx:MGU_GW_5_SINK_CF_48_MULTICHANNEL"
#define DEFAULT_NAVI_PCM      "plug:smartx:Nuance_Navi_physical_Source_CF_24_MONO"
#define DEFAULT_STEREO_PCM    DEFAULT_51_PCM
#define DEFAULT_STEREO_LOCK   "/run/smartx/smartx_MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_p.lock"
#define MAX_GAIN_CAP          0.70f
#define BUFFER_US             64000u /* 64 ms SmartX ringbuffer matching proven MGU defaults */

typedef void snd_pcm_t;
typedef struct {
    int (*open)(snd_pcm_t **, const char *, int, int);
    int (*format_value)(const char *);
    int (*set_params)(snd_pcm_t *, int, int, unsigned, unsigned, int, unsigned);
    int (*get_params)(snd_pcm_t *, unsigned long *, unsigned long *);
    int (*delay)(snd_pcm_t *, long *);
    int (*prepare)(snd_pcm_t *);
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
static const char *g_overlay_pcm   = DEFAULT_OVERLAY_PCM;
static const char *g_overlay_lock  = DEFAULT_OVERLAY_LOCK;
static const char *g_stereo_pcm    = DEFAULT_STEREO_PCM;
static const char *g_stereo_lock   = DEFAULT_STEREO_LOCK;
static const char *g_carplay_sock  = ASD20D_CARPLAY_MIX_SOCK;

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_cv = PTHREAD_COND_INITIALIZER;

static AsdAsk   g_ask;
static uint32_t g_ask_flags = 0; /* bit0=params, bit1=RPM, bit2=torque, bit3=pedal, bit4=boost */
static snd_pcm_t *g_active_pcm = NULL;
static uint8_t  g_active_pcm_mode = ASD_OUT_SMARTX_OVERLAY;
static unsigned g_active_pcm_channels = 1u;
static unsigned g_active_pcm_rate = ASD20D_OVERLAY_RATE;
static unsigned long g_active_pcm_buf = 0ul;
static unsigned long g_active_pcm_per = 0ul;
static char     g_active_pcm_dev[128];
static snd_pcm_t *g_done_pcm = NULL;
static int      g_done_failed = 0;
static int      g_stop_req = 0;
static uint8_t  g_active_mode = ASD_OUT_SMARTX_OVERLAY;

typedef struct {
    char     endpoint[128];
    uint32_t rate;
    uint32_t channels;
    char     format[16];
    uint64_t frames_written;
    uint64_t bytes_written;
    uint32_t write_errors;
    uint32_t underruns;
    uint8_t  mode;
    uint8_t  valid;
} PcmMetrics;

static PcmMetrics g_last_pcm_metrics;

static struct {
    int           busy;
    snd_pcm_t    *got;
    uint8_t       mode;
    unsigned      channels;
    unsigned      rate;
    unsigned long buf_frames;
    unsigned long per_frames;
    char          device[128];
    int           err;
    double        next_try_s;
} g_open;

static struct {
    uint8_t  realtime;
    uint8_t  level_pct;
    uint8_t  band1_pct;
    uint8_t  rear_pct;
    uint8_t  band2_pct;
    uint8_t  turbo_pct;
    uint8_t  cut_active;
    uint8_t  delta_phase;
    int8_t   delta_tq_pct;
    uint32_t underruns;
    uint32_t max_block_us;
    uint32_t mixed_blocks;
    uint32_t eff_rpm_bits;
    double   last_moved_s;
    uint8_t  carplay_ready;
} g_stat;

static AsdSmartxShm *g_smartx_shm = NULL;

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

static uint64_t now_mono_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

static void log_msg(const char *msg, const char *detail);

static AsdSmartxShm *setup_smartx_shm(const char *path, const char *drop_user) {
    if (!path || !path[0]) return NULL;
    int fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC, 0664);
    if (fd < 0) {
        log_msg("smartx shm open failed", strerror(errno));
        return NULL;
    }
    if (ftruncate(fd, (off_t)sizeof(AsdSmartxShm)) != 0) {
        log_msg("smartx shm ftruncate failed", strerror(errno));
        close(fd);
        return NULL;
    }
    if (geteuid() == 0) {
        uid_t owner_uid = (uid_t)-1;
        if (drop_user && drop_user[0]) {
            struct passwd *pw = getpwnam(drop_user);
            if (pw) owner_uid = pw->pw_uid;
        }
        gid_t audio_gid = (gid_t)4030; /* ent_audio (AlsaRoutingAdapters) */
        struct group *gr = getgrnam("ent_audio");
        if (gr) audio_gid = gr->gr_gid;
        (void)fchown(fd, owner_uid, audio_gid);
    }
    (void)fchmod(fd, 0664);
    void *p = mmap(NULL, sizeof(AsdSmartxShm), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (p == MAP_FAILED) {
        log_msg("smartx shm mmap failed", strerror(errno));
        return NULL;
    }
    AsdSmartxShm *shm = (AsdSmartxShm *)p;
    if (!asd_shm_is_valid(shm)) {
        asd_shm_init_header(shm);
    }
    log_msg("smartx shm ready", path);
    return shm;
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

static void setup_log_file(const char *path) {
    if (!path || !path[0]) return;
    struct stat st;
    int flags = O_CREAT | O_WRONLY | O_APPEND;
    if (syscall(SYS_stat, path, &st) == 0 && st.st_size > 131072) {
        flags = O_CREAT | O_WRONLY | O_TRUNC;
    }
    int fd = open(path, flags, 0644);
    if (fd >= 0) {
        (void)chmod(path, 0644);
        (void)dup2(fd, STDOUT_FILENO);
        (void)dup2(fd, STDERR_FILENO);
        if (fd > STDERR_FILENO) close(fd);
    } else {
        log_msg("open log failed", strerror(errno));
    }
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
    {
        void *fp = dlsym(h, "snd_pcm_format_value");
        if (fp) memcpy(&g_alsa.format_value, &fp, sizeof(fp));
        else g_alsa.format_value = NULL;
        fp = dlsym(h, "snd_pcm_get_params");
        if (fp) memcpy(&g_alsa.get_params, &fp, sizeof(fp));
        else g_alsa.get_params = NULL;
        fp = dlsym(h, "snd_pcm_delay");
        if (fp) memcpy(&g_alsa.delay, &fp, sizeof(fp));
        else g_alsa.delay = NULL;
        fp = dlsym(h, "snd_pcm_prepare");
        if (fp) memcpy(&g_alsa.prepare, &fp, sizeof(fp));
        else g_alsa.prepare = NULL;
    }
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
    memset(&p, 0, sizeof(p));
    p.preset = (a->preset < ASD_PRESET_COUNT) ? a->preset : 0;
    p.volume = ((float)a->volume / 100.0f) * MAX_GAIN_CAP;
    p.hump_gain = (float)a->hump_pct / 100.0f;
    p.high_gain = (float)a->high_pct / 100.0f;
    p.spatial_rear_gain = (a->spatial_rear_pct <= 150u) ? ((float)a->spatial_rear_pct / 100.0f) : 1.0f;
    p.rear_door_gain = (a->rear_door_pct <= 100u) ? ((float)a->rear_door_pct / 100.0f) : 0.60f;
    p.turbo_right_gain = (a->turbo_right_pct <= 150u) ? ((float)a->turbo_right_pct / 100.0f) : 0.85f;
    p.high_attack_s = (float)a->high_attack_10ms * 0.01f;
    p.high_release_s = (float)a->high_release_10ms * 0.01f;
    p.max_torque_nm = (a->max_torque_nm >= 100.0f) ? a->max_torque_nm : 400.0f;
    p.logic7_matrix = (a->flags2 & ASD_FLAG2_LOGIC7) ? 1u : 0u;
    p.auto_drive_mode = (a->flags2 & ASD_FLAG2_AUTO_MODE) ? 1u : 0u;
    p.straight_pipe = (a->flags2 & ASD_FLAG2_STRAIGHT_PIPE) ? 1u : 0u;
    p.anc_mode = (a->flags2 & ASD_FLAG2_ANC_TEST) ? 1u : 0u;
    p.on = a->on ? 1u : 0u;
    asd_dsp_set_params(dsp, &p);

    uint8_t fmask = 0u;
    if (flags & 2u) fmask |= ASD_FRESH_RPM;
    if (flags & 4u) fmask |= ASD_FRESH_TORQUE;
    if (fmask) {
        float dt_rpm = a->dt_s > 0.001f ? a->dt_s : 0.0625f;
        float dt_tq = a->dt_torque_s > 0.001f ? a->dt_torque_s : dt_rpm;
        asd_dsp_feed_ex(dsp, a->rpm, a->torque_nm, a->speed_kmh, dt_rpm, dt_tq, fmask);
    }

    uint8_t pf2 = 0u;
    if (flags & 8u)  pf2 |= ASD_FLAG2_PEDAL_FRESH;
    if (flags & 16u) pf2 |= ASD_FLAG2_BOOST_FRESH;
    float ped = (a->pedal_pct == ASD_PEDAL_UNAVAIL) ? -1.0f : (float)a->pedal_pct;
    float boost = (a->boost_002bar == ASD_BOOST_UNAVAIL) ? -1.0f : ((float)a->boost_002bar * 0.02f);
    float dt_ped = a->dt_pedal_ms >= 5u ? ((float)a->dt_pedal_ms * 0.001f) : 0.050f;
    asd_dsp_feed_predictive(dsp, ped, dt_ped, boost, a->gear, a->drive_mode, a->engine_run, pf2);
}

static void update_meters(const AsdDsp *dsp, uint32_t block_us) {
    uint8_t pk = (uint8_t)asd_clamp(dsp->last_peak * 100.0f, 0.0f, 100.0f);
    uint8_t b1 = (uint8_t)asd_clamp(dsp->last_b1_rms * 140.0f, 0.0f, 100.0f);
    uint8_t rd = (uint8_t)asd_clamp(dsp->last_rear_rms * 180.0f, 0.0f, 100.0f);
    uint8_t b2 = (uint8_t)asd_clamp(dsp->last_b2_rms * 140.0f, 0.0f, 100.0f);
    uint8_t tb = (uint8_t)asd_clamp(dsp->last_turbo_rms * 200.0f, 0.0f, 100.0f);
    int8_t  dpct = (int8_t)asd_clamp((dsp->tel.delta_tq_nm / (dsp->params.max_torque_nm > 1.0f ? dsp->params.max_torque_nm : 400.0f)) * 100.0f, -100.0f, 100.0f);
    uint8_t prev = __atomic_load_n(&g_stat.level_pct, __ATOMIC_RELAXED);
    if (pk > prev) __atomic_store_n(&g_stat.level_pct, pk, __ATOMIC_RELAXED);
    __atomic_store_n(&g_stat.band1_pct, b1, __ATOMIC_RELAXED);
    __atomic_store_n(&g_stat.rear_pct, rd, __ATOMIC_RELAXED);
    __atomic_store_n(&g_stat.band2_pct, b2, __ATOMIC_RELAXED);
    __atomic_store_n(&g_stat.turbo_pct, tb, __ATOMIC_RELAXED);
    __atomic_store_n(&g_stat.cut_active, dsp->tel.cut_active ? 1u : 0u, __ATOMIC_RELAXED);
    __atomic_store_n(&g_stat.delta_phase, dsp->tel.delta_phase, __ATOMIC_RELAXED);
    __atomic_store_n(&g_stat.delta_tq_pct, dpct, __ATOMIC_RELAXED);
    uint32_t rpm_bits = 0;
    memcpy(&rpm_bits, &dsp->smooth_rpm, sizeof(rpm_bits));
    __atomic_store_n(&g_stat.eff_rpm_bits, rpm_bits, __ATOMIC_RELAXED);
    uint32_t mx = __atomic_load_n(&g_stat.max_block_us, __ATOMIC_RELAXED);
    if (block_us > mx) __atomic_store_n(&g_stat.max_block_us, block_us, __ATOMIC_RELAXED);
}

typedef struct {
    const char *pcm;
    const char *lock;
    unsigned    channels;
    unsigned    rate;
} PcmCandidate;

static void log_pcm_err(const char *stage, const char *dev, unsigned ch, unsigned rate,
                        unsigned buf_us, int soft_res, int err) {
    char buf[320];
    snprintf(buf, sizeof(buf), "%s dev=%s ch=%u rate=%u buf=%u soft=%d err=%d (%s)",
             stage, dev, ch, rate, buf_us, soft_res, err,
             g_alsa.strerror ? g_alsa.strerror(err) : "?");
    log_msg("ALSA", buf);
}

static const char *normalize_endpoint_name(const char *dev) {
    if (!dev || !dev[0]) return "unknown";
    const char *p = dev;
    if (strncmp(p, "plug:", 5) == 0) p += 5;
    if (strncmp(p, "smartx:", 7) == 0) p += 7;
    else if (strncmp(p, "avb:", 4) == 0) p += 4;
    return p[0] ? p : dev;
}

static void log_pcm_metrics_event(const char *event, const PcmMetrics *m, const char *extra) {
    if (!event || !m) return;
    char buf[384];
    int n = snprintf(buf, sizeof(buf),
                     "endpoint=%s rate=%u channels=%u format=%s frames_written=%llu bytes_written=%llu write_errors=%u underruns=%u",
                     m->endpoint[0] ? m->endpoint : "unknown",
                     (unsigned)m->rate,
                     (unsigned)m->channels,
                     m->format[0] ? m->format : "S16_LE",
                     (unsigned long long)m->frames_written,
                     (unsigned long long)m->bytes_written,
                     (unsigned)m->write_errors,
                     (unsigned)m->underruns);
    if (extra && extra[0] && n > 0 && (size_t)n < sizeof(buf) - 2) {
        snprintf(buf + n, sizeof(buf) - (size_t)n, " %s", extra);
    }
    log_msg(event, buf);
}

static uint8_t  g_last_open_fail_mode = 255u;
static uint32_t g_open_fail_streak = 0u;

static void *opener_thread(void *arg) {
    uint8_t target_mode = (uint8_t)(uintptr_t)arg;
    PcmCandidate cands[12];
    int nc = 0;

    if (target_mode == ASD_OUT_SMARTX_51 || target_mode == ASD_OUT_SMARTX_PLUGIN) {
        cands[nc++] = (PcmCandidate){ "smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL", DEFAULT_STEREO_LOCK, 8u, ASD20D_INTERNAL_RATE };
        cands[nc++] = (PcmCandidate){ "smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL", DEFAULT_STEREO_LOCK, 6u, ASD20D_INTERNAL_RATE };
        cands[nc++] = (PcmCandidate){ "smartx:MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL", DEFAULT_STEREO_LOCK, 2u, ASD20D_INTERNAL_RATE };
        cands[nc++] = (PcmCandidate){ DEFAULT_51_PCM, DEFAULT_STEREO_LOCK, 8u, ASD20D_INTERNAL_RATE };
        cands[nc++] = (PcmCandidate){ DEFAULT_51_PCM, DEFAULT_STEREO_LOCK, 6u, ASD20D_INTERNAL_RATE };
        cands[nc++] = (PcmCandidate){ DEFAULT_51_PCM, DEFAULT_STEREO_LOCK, 2u, ASD20D_INTERNAL_RATE };
    } else if (target_mode == ASD_OUT_AVB_GW5_51) {
        const char *lk1 = "/run/smartx/avb_MGU_GW_1_SINK_CF_48_MULTICHANNEL_p.lock";
        const char *lk5 = "/run/smartx/avb_MGU_GW_5_SINK_CF_48_MULTICHANNEL_p.lock";
        const char *lk2 = "/run/smartx/avb_MGU_GW_2_SINK_CF_48_MULTICHANNEL_p.lock";
        const char *lk1s = "/run/smartx/avb_MGU_GW_1_SINK_CF_48_STEREO_p.lock";
        const char *lk5s = "/run/smartx/avb_MGU_GW_5_SINK_CF_48_STEREO_p.lock";
        const char *lk2s = "/run/smartx/avb_MGU_GW_2_SINK_CF_48_STEREO_p.lock";
        cands[nc++] = (PcmCandidate){ "avb:MGU_GW_1_SINK_CF_48_MULTICHANNEL", lk1, 6u, ASD20D_INTERNAL_RATE };
        cands[nc++] = (PcmCandidate){ "avb:MGU_GW_5_SINK_CF_48_MULTICHANNEL", lk5, 6u, ASD20D_INTERNAL_RATE };
        cands[nc++] = (PcmCandidate){ "avb:MGU_GW_2_SINK_CF_48_MULTICHANNEL", lk2, 6u, ASD20D_INTERNAL_RATE };
        cands[nc++] = (PcmCandidate){ "avb:MGU_GW_1_SINK_CF_48_STEREO", lk1s, 2u, ASD20D_INTERNAL_RATE };
        cands[nc++] = (PcmCandidate){ "avb:MGU_GW_5_SINK_CF_48_STEREO", lk5s, 2u, ASD20D_INTERNAL_RATE };
        cands[nc++] = (PcmCandidate){ "avb:MGU_GW_2_SINK_CF_48_STEREO", lk2s, 2u, ASD20D_INTERNAL_RATE };
        cands[nc++] = (PcmCandidate){ "plug:avb:MGU_GW_1_SINK_CF_48_MULTICHANNEL", lk1, 6u, ASD20D_INTERNAL_RATE };
        cands[nc++] = (PcmCandidate){ "plug:avb:MGU_GW_5_SINK_CF_48_MULTICHANNEL", lk5, 6u, ASD20D_INTERNAL_RATE };
    } else if (target_mode == ASD_OUT_SMARTX_NAVI) {
        const char *lk = "/run/smartx/smartx_Nuance_Navi_physical_Source_CF_24_MONO_p.lock";
        cands[nc++] = (PcmCandidate){ "smartx:Nuance_Navi_physical_Source_CF_24_MONO", lk, 1u, ASD20D_OVERLAY_RATE };
        cands[nc++] = (PcmCandidate){ DEFAULT_NAVI_PCM, lk, 1u, ASD20D_OVERLAY_RATE };
    } else {
        cands[nc++] = (PcmCandidate){ "smartx:Media_Overlay_Converter_Source_CF_24_MONO", g_overlay_lock, 1u, ASD20D_OVERLAY_RATE };
        cands[nc++] = (PcmCandidate){ g_overlay_pcm, g_overlay_lock, 1u, ASD20D_OVERLAY_RATE };
    }

    int verbose_log = (target_mode != g_last_open_fail_mode || (g_open_fail_streak % 30u) == 0u);

    int fmt_s16 = 2; /* SND_PCM_FORMAT_S16_LE fallback */
    if (g_alsa.format_value) {
        int f = g_alsa.format_value("S16_LE");
        if (f >= 0) fmt_s16 = f;
    }

    static const unsigned kBuffers[4] = { 64000u, 48000u, 85333u, 100000u };
    snd_pcm_t *pcm = NULL;
    unsigned win_ch = 0u;
    unsigned win_rate = 0u;
    unsigned long win_buf = 0ul;
    unsigned long win_per = 0ul;
    char win_dev[128];
    win_dev[0] = '\0';
    int last_err = -ENODEV;

    for (int ci = 0; ci < nc && !pcm; ++ci) {
        const PcmCandidate *c = &cands[ci];
        struct stat st_before, st_after;
        int had_lock = (c->lock && syscall(SYS_stat, c->lock, &st_before) == 0);
        snd_pcm_t *cand_pcm = NULL;
        int err = g_alsa.open(&cand_pcm, c->pcm, 0 /* PLAYBACK */, 1 /* NONBLOCK */);
        if (err || !cand_pcm) {
            last_err = err ? err : -EIO;
            if (verbose_log) {
                log_pcm_err("open_fail", c->pcm, c->channels, c->rate, 0u, 0, last_err);
            }
            continue;
        }
        {
            char omsg[288];
            snprintf(omsg, sizeof(omsg), "mode=%u endpoint=%s dev=%s",
                     (unsigned)target_mode, normalize_endpoint_name(c->pcm), c->pcm);
            log_msg("PCM_ENDPOINT_OPENED", omsg);
        }
        int ok = 0;
        for (int sr = 0; sr <= 1 && !ok; ++sr) {
            for (int bi = 0; bi < 4 && !ok; ++bi) {
                /* 3 = SND_PCM_ACCESS_RW_INTERLEAVED */
                int pe = g_alsa.set_params(cand_pcm, fmt_s16, 3, c->channels, c->rate, sr, kBuffers[bi]);
                if (pe == 0) {
                    unsigned long bf = 0ul, pf = 0ul;
                    if (g_alsa.get_params) (void)g_alsa.get_params(cand_pcm, &bf, &pf);
                    if (g_alsa.prepare) (void)g_alsa.prepare(cand_pcm);
                    char nmsg[320];
                    snprintf(nmsg, sizeof(nmsg),
                             "mode=%u endpoint=%s rate=%u channels=%u format=S16_LE buf_frames=%lu per_frames=%lu soft=%d",
                             (unsigned)target_mode, normalize_endpoint_name(c->pcm),
                             (unsigned)c->rate, (unsigned)c->channels, bf, pf, sr);
                    log_msg("PCM_FORMAT_NEGOTIATED", nmsg);
                    char okmsg[288];
                    snprintf(okmsg, sizeof(okmsg), "dev=%s ch=%u rate=%u buf_f=%lu per_f=%lu soft=%d",
                             c->pcm, c->channels, c->rate, bf, pf, sr);
                    log_msg("PCM opened", okmsg);
                    pcm = cand_pcm;
                    win_ch = c->channels;
                    win_rate = c->rate;
                    win_buf = bf;
                    win_per = pf;
                    snprintf(win_dev, sizeof(win_dev), "%s", c->pcm);
                    last_err = 0;
                    ok = 1;
                } else {
                    last_err = pe;
                    if (verbose_log) {
                        log_pcm_err("params_fail", c->pcm, c->channels, c->rate, kBuffers[bi], sr, pe);
                    }
                }
            }
        }
        if (!ok) {
            g_alsa.close(cand_pcm);
        } else if (!had_lock && c->lock && syscall(SYS_stat, c->lock, &st_after) == 0 &&
                   st_after.st_uid == geteuid() && (st_after.st_mode & 0777) != 0660) {
            if (chmod(c->lock, 0660) != 0) {
                log_msg("chmod smartx lock", strerror(errno));
            }
        }
    }

    if (pcm) {
        g_last_open_fail_mode = 255u;
        g_open_fail_streak = 0u;
    } else {
        if (target_mode != g_last_open_fail_mode) {
            g_last_open_fail_mode = target_mode;
            g_open_fail_streak = 1u;
        } else {
            g_open_fail_streak++;
        }
        if (!verbose_log && (g_open_fail_streak % 30u) == 0u) {
            char smsg[128];
            snprintf(smsg, sizeof(smsg), "mode=%u tries=%u err=%d (%s)",
                     (unsigned)target_mode, (unsigned)g_open_fail_streak, last_err,
                     g_alsa.strerror ? g_alsa.strerror(last_err) : "?");
            log_msg("ALSA open still failing", smsg);
        }
    }

    pthread_mutex_lock(&g_mu);
    g_open.got = pcm;
    g_open.mode = target_mode;
    g_open.channels = win_ch;
    g_open.rate = win_rate;
    g_open.buf_frames = win_buf;
    g_open.per_frames = win_per;
    snprintf(g_open.device, sizeof(g_open.device), "%s", win_dev);
    g_open.err = last_err;
    g_open.busy = 0;
    g_open.next_try_s = now_mono_s() + (pcm ? 0.5 : 2.0);
    pthread_mutex_unlock(&g_mu);
    return NULL;
}

static int16_t f_to_s16_local(float v) {
    if (v > 0.999f) v = 0.999f;
    if (v < -0.999f) v = -0.999f;
    return (int16_t)(v * 32767.0f);
}

/* Generates isolated 3-pulse dual-harmonic channel-ID signal (85 Hz + 440 Hz)
 * per 3.0 s slot with ZERO mirroring so every physical speaker slot can be
 * identified on BMW G31 SA688 HK. ping_ch: 1..8 (0-based index ping_ch - 1). */
static void render_ping_block(int16_t *out, uint32_t frames, unsigned channels, unsigned rate,
                              uint8_t ping_ch, float vol, double *phase, double *sub_phase,
                              double *clock_s) {
    memset(out, 0, (size_t)frames * (size_t)channels * sizeof(int16_t));
    if (ping_ch < 1u || ping_ch > 8u || channels == 0u || rate == 0u) return;

    const float two_pi = 6.283185307179586f;
    const double dphase = (double)two_pi * 440.0 / (double)rate;
    const double dsub   = (double)two_pi * 85.0  / (double)rate;
    const double dt     = 1.0 / (double)rate;
    const float amp     = asd_clamp(0.40f * vol, 0.08f, 0.50f);
    const unsigned idx  = (unsigned)(ping_ch - 1u);

    for (uint32_t i = 0; i < frames; ++i) {
        double t = *clock_s;
        while (t >= 3.0) t -= 3.0;
        /* 3 distinct pulses within 3.0 s: [0.00..0.45], [0.70..1.15], [1.40..1.85], then silence */
        float env = 0.0f;
        double local = -1.0;
        if (t >= 0.00 && t < 0.45) local = t - 0.00;
        else if (t >= 0.70 && t < 1.15) local = t - 0.70;
        else if (t >= 1.40 && t < 1.85) local = t - 1.40;
        if (local >= 0.0) {
            if (local < 0.010) env = (float)(local / 0.010);
            else if (local > 0.430) env = (float)((0.450 - local) / 0.020);
            else env = 1.0f;
        }

        float s = (0.55f * asd_sin((float)(*phase)) + 0.45f * asd_sin((float)(*sub_phase))) * amp * env;
        float s_sub = asd_sin((float)(*sub_phase)) * amp * env;
        int16_t q = f_to_s16_local(s);
        int16_t qn = f_to_s16_local(-s);
        int16_t q_sub = f_to_s16_local(s_sub);
        int16_t *fr = out + (size_t)i * (size_t)channels;

        if (channels == 8u) {
            /* Strict 1-to-1 raw 8ch slot isolation (zero mirroring!) */
            fr[idx] = q;
        } else if (channels == 6u) {
            if (ping_ch <= 6u) fr[idx] = q;
        } else if (channels == 2u) {
            if (ping_ch == 1u) { fr[0] = q; }
            else if (ping_ch == 2u) { fr[1] = q; }
            else if (ping_ch == 3u) { fr[0] = q; fr[1] = q; }
            else if (ping_ch == 4u) { fr[0] = q_sub; fr[1] = q_sub; }
            else if (ping_ch == 5u) { fr[0] = q; fr[1] = qn; }
            else if (ping_ch == 6u) { fr[0] = qn; fr[1] = q; }
        } else if (channels == 1u) {
            fr[0] = q;
        }

        *phase += dphase;
        if (*phase >= (double)two_pi) *phase -= (double)two_pi;
        *sub_phase += dsub;
        if (*sub_phase >= (double)two_pi) *sub_phase -= (double)two_pi;
        *clock_s += dt;
        if (*clock_s >= 3.0) *clock_s -= 3.0;
    }
}

static int run_alsa_stream(snd_pcm_t *pcm, uint8_t pcm_mode, unsigned channels, unsigned rate,
                           unsigned long buf_frames, unsigned long per_frames, const char *dev) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    int16_t out24[ASD20D_BLOCK_24K];
    int16_t out48s[ASD20D_BLOCK_48K * 2u];
    int16_t out48_51[ASD20D_BLOCK_48K * 6u];
    int16_t out48_8[ASD20D_BLOCK_48K * 8u];
    const unsigned ch = (channels == 8u || channels == 6u || channels == 2u) ? channels : 1u;
    const unsigned long block_frames = (rate >= 48000u || ch >= 2u) ? ASD20D_BLOCK_48K : ASD20D_BLOCK_24K;
    const double block_s = (double)block_frames / (double)(rate ? rate : ASD20D_OVERLAY_RATE);

    unsigned long rate_u = rate ? (unsigned long)rate : (unsigned long)ASD20D_OVERLAY_RATE;
    PcmMetrics met;
    memset(&met, 0, sizeof(met));
    snprintf(met.endpoint, sizeof(met.endpoint), "%s", normalize_endpoint_name(dev));
    met.rate = (uint32_t)rate_u;
    met.channels = (uint32_t)ch;
    snprintf(met.format, sizeof(met.format), "S16_LE");
    met.mode = pcm_mode;
    met.valid = 1u;

    unsigned long target_fill;
    if (per_frames > 0) {
        if (rate_u <= 24000ul) {
            /* Overlay 24 kHz (per=128, buf=512): ~10.7 ms instead of 18.7 ms */
            target_fill = per_frames + block_frames;
        } else if (per_frames <= 256ul) {
            /* Low-latency patched SmartX/AVB 48 kHz (per=128..256): ~8.0..10.7 ms */
            target_fill = per_frames + block_frames;
        } else {
            /* Stock SmartX/AVB 48 kHz (per=1024, buf=3072): ~32.0 ms instead of 48.0 ms */
            target_fill = per_frames + block_frames * 2ul;
        }
    } else {
        target_fill = (rate_u * 24ul) / 1000ul;
    }
    if (target_fill < block_frames * 2ul) target_fill = block_frames * 2ul;
    if (buf_frames > 0) {
        unsigned long cap = (buf_frames > block_frames) ? (buf_frames - block_frames / 2ul) : buf_frames;
        if (target_fill > cap) target_fill = cap;
    }

    double ping_phase = 0.0;
    double ping_sub_phase = 0.0;
    double ping_clock_s = 0.0;
    uint8_t last_ping_ch = 0u;
    int failed = 0;
    double wake_started_s = now_mono_s();
    double fade_out_s = 0.0;
    int started_logged = 0;
    int write_started_logged = 0;
    int start_err_logged = 0;
    double pace_wait_since = 0.0;
    int pace_wait_logged = 0;
    double next_latency_log_s = 0.0;

    __atomic_store_n(&g_stat.max_block_us, 0, __ATOMIC_RELAXED);
    __atomic_store_n(&g_stat.underruns, 0, __ATOMIC_RELAXED);

    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    sp.sched_priority = 1;
    uint8_t rt = (pthread_setschedparam(pthread_self(), SCHED_RR, &sp) == 0) ? 1 : 0;
    __atomic_store_n(&g_stat.realtime, rt, __ATOMIC_RELAXED);

    for (;;) {
        int stopping = __atomic_load_n(&g_stop_req, __ATOMIC_RELAXED);
        int pcm_state = 3; /* assume RUNNING if state() unavailable */
        if (!stopping) {
            pcm_state = g_alsa.state ? g_alsa.state(pcm) : 3;
            if (pcm_state == 4 /* SND_PCM_STATE_XRUN */) {
                __atomic_add_fetch(&g_stat.underruns, 1, __ATOMIC_RELAXED);
                met.underruns++;
                log_pcm_metrics_event("PCM_UNDERRUN", &met, "source=state err=-32");
                int rr = g_alsa.prepare
                    ? g_alsa.prepare(pcm)
                    : g_alsa.recover(pcm, -EPIPE, 1);
                if (rr < 0) {
                    char ex[160];
                    met.write_errors++;
                    snprintf(ex, sizeof(ex), "source=state err=%d reason=%s",
                             rr, g_alsa.strerror ? g_alsa.strerror(rr) : "?");
                    log_pcm_metrics_event("PCM_WRITE_FAILED", &met, ex);
                    log_msg("ALSA state/recover failed", g_alsa.strerror(rr));
                    failed = 1;
                    break;
                }
                log_pcm_metrics_event("PCM_RECOVERED", &met, "source=state");
                pcm_state = 2; /* PREPARED */
            }

            long pending = -1;
            if (g_alsa.delay) {
                long d = 0;
                int dr = g_alsa.delay(pcm, &d);
                if (dr == 0 && d >= 0) {
                    pending = d;
                } else if (dr == -EPIPE || dr == -ESTRPIPE) {
                    char uex[96];
                    __atomic_add_fetch(&g_stat.underruns, 1, __ATOMIC_RELAXED);
                    met.underruns++;
                    snprintf(uex, sizeof(uex), "source=delay err=%d", dr);
                    log_pcm_metrics_event("PCM_UNDERRUN", &met, uex);
                    int rr = (g_alsa.prepare && dr == -EPIPE)
                        ? g_alsa.prepare(pcm)
                        : g_alsa.recover(pcm, dr, 1);
                    if (rr < 0) {
                        char ex[160];
                        met.write_errors++;
                        snprintf(ex, sizeof(ex), "source=delay err=%d reason=%s",
                                 rr, g_alsa.strerror ? g_alsa.strerror(rr) : "?");
                        log_pcm_metrics_event("PCM_WRITE_FAILED", &met, ex);
                        log_msg("ALSA delay/recover failed", g_alsa.strerror(rr));
                        failed = 1;
                        break;
                    }
                    log_pcm_metrics_event("PCM_RECOVERED", &met, "source=delay");
                    pending = 0;
                    pcm_state = 2; /* PREPARED */
                }
            }
            int delay_valid = (pending >= 0);
            if (pending < 0 && buf_frames > 0) {
                long av = g_alsa.avail_update(pcm);
                if (av >= 0) {
                    pending = (buf_frames > (unsigned long)av) ? (long)(buf_frames - (unsigned long)av) : 0;
                    delay_valid = 1;
                }
            }

            /* Periodic ALSA queue telemetry. This is queued PCM time, not
             * end-to-end acoustic latency (SmartX/DSP/amplifier are downstream). */
            double latency_now_s = now_mono_s();
            if (latency_now_s >= next_latency_log_s) {
                unsigned rate_for_log = rate_u ? rate_u : 1u;
                double pending_ms = delay_valid ? ((double)pending * 1000.0 / (double)rate_for_log) : -1.0;
                double target_ms = (double)target_fill * 1000.0 / (double)rate_for_log;
                double buffer_ms = buf_frames ? ((double)buf_frames * 1000.0 / (double)rate_for_log) : -1.0;
                double period_ms = per_frames ? ((double)per_frames * 1000.0 / (double)rate_for_log) : -1.0;
                char lm[320];
                snprintf(lm, sizeof(lm),
                         "mode=%u ch=%u rate=%u state=%d delay_valid=%d queued_frames=%ld queued_ms=%.2f target_frames=%lu target_ms=%.2f buffer_frames=%lu buffer_ms=%.2f period_frames=%lu period_ms=%.2f underruns=%u",
                         (unsigned)pcm_mode, ch, (unsigned)rate_u, pcm_state, delay_valid, pending,
                         pending_ms, target_fill, target_ms, buf_frames, buffer_ms,
                         per_frames, period_ms,
                         __atomic_load_n(&g_stat.underruns, __ATOMIC_RELAXED));
                log_msg("LATENCY_ALSA_QUEUE", lm);
                if (met.frames_written > 0ull) {
                    log_pcm_metrics_event("PCM_WRITE_OK", &met, NULL);
                }
                next_latency_log_s = latency_now_s + 2.0;
            }

            if (pcm_state == 2 /* PREPARED */ && pending > 0) {
                unsigned long start_at = (per_frames > 0 && per_frames < target_fill) ? per_frames : target_fill;
                if ((unsigned long)pending >= start_at && g_alsa.start) {
                    int sr = g_alsa.start(pcm);
                    if (sr == 0) {
                        pcm_state = 3; /* RUNNING */
                        if (!started_logged) {
                            char sm[128];
                            snprintf(sm, sizeof(sm), "mode=%u ch=%u pending=%ld buf=%lu per=%lu",
                                     (unsigned)pcm_mode, ch, pending, buf_frames, per_frames);
                            log_msg("PCM started", sm);
                            started_logged = 1;
                        }
                    } else if (!start_err_logged) {
                        char se[128];
                        snprintf(se, sizeof(se), "err=%d (%s) pending=%ld",
                                 sr, g_alsa.strerror ? g_alsa.strerror(sr) : "?", pending);
                        log_msg("PCM start_err", se);
                        start_err_logged = 1;
                    }
                }
            }

            if (pcm_state == 3 /* RUNNING */ && pending >= 0 && (unsigned long)pending >= target_fill) {
                double now_w = now_mono_s();
                if (pace_wait_since == 0.0) pace_wait_since = now_w;
                if (!pace_wait_logged && (now_w - pace_wait_since) > 1.0) {
                    long av = g_alsa.avail_update ? g_alsa.avail_update(pcm) : -1;
                    char wm[160];
                    snprintf(wm, sizeof(wm), "state=%d pending=%ld avail=%ld target=%lu buf=%lu per=%lu",
                             pcm_state, pending, av, target_fill, buf_frames, per_frames);
                    log_msg("PCM pace wait >1s", wm);
                    pace_wait_logged = 1;
                }
                sleep_ms((unsigned long)pending >= target_fill + block_frames ? 3 : 2);
                continue;
            }
            pace_wait_since = 0.0;
            pace_wait_logged = 0;
        }

        AsdAsk a;
        uint32_t fl;
        pthread_mutex_lock(&g_mu);
        a = g_ask;
        fl = g_ask_flags;
        g_ask_flags = 0;
        pthread_mutex_unlock(&g_mu);

        int wake_silence = 0;
        if (pcm_mode == ASD_OUT_SMARTX_PLUGIN) {
            int plugin_mixing = 0;
            AsdSmartxStat pst;
            if (g_smartx_shm && asd_shm_read_stat(g_smartx_shm, &pst) && pst.plugin_mono_ns > 0ull) {
                uint64_t now_ns = now_mono_ns();
                uint64_t age_ns = (now_ns >= pst.plugin_mono_ns) ? (now_ns - pst.plugin_mono_ns) : 0ull;
                if (age_ns <= 450000000ull &&
                    (pst.diag_flags & (ASD_SHM_DIAG_PROC_CALLED | ASD_SHM_DIAG_MIXED_ANY)) ==
                        (ASD_SHM_DIAG_PROC_CALLED | ASD_SHM_DIAG_MIXED_ANY)) {
                    plugin_mixing = 1;
                }
            }
            if (stopping || plugin_mixing || (now_mono_s() - wake_started_s < 0.25)) {
                wake_silence = 1;
            }
        }

        if (stopping) {
            a.on = 0;
            a.ping_ch = 0;
            fade_out_s += block_s;
            if (wake_silence || (fade_out_s >= 0.18 && dsp.env_master < 0.01f)) break;
        } else {
            fade_out_s = 0.0;
        }

        apply_ask_to_dsp(&dsp, &a, fl);

        uint64_t t0 = now_mono_us();
        int16_t *out_ptr = out24;
        if (wake_silence) {
            if (ch == 8u) out_ptr = out48_8;
            else if (ch == 6u) out_ptr = out48_51;
            else if (ch == 2u) out_ptr = out48s;
            else out_ptr = out24;
            memset(out_ptr, 0, block_frames * (unsigned long)ch * sizeof(int16_t));
            last_ping_ch = 0u;
        } else if (a.on && a.ping_ch >= 1u && a.ping_ch <= 8u) {
            if (a.ping_ch != last_ping_ch) {
                ping_phase = 0.0;
                ping_sub_phase = 0.0;
                ping_clock_s = 0.0;
                char pm[80];
                snprintf(pm, sizeof(pm), "ch=%u pcm_ch=%u rate=%u mode=%u",
                         (unsigned)a.ping_ch, ch, rate, (unsigned)a.output_mode);
                log_msg("ping ch", pm);
                last_ping_ch = a.ping_ch;
            }
            float pvol = ((float)a.volume / 100.0f);
            if (ch == 8u) out_ptr = out48_8;
            else if (ch == 6u) out_ptr = out48_51;
            else if (ch == 2u) out_ptr = out48s;
            else out_ptr = out24;
            render_ping_block(out_ptr, (uint32_t)block_frames, ch,
                              rate ? rate : ASD20D_OVERLAY_RATE,
                              a.ping_ch, pvol, &ping_phase, &ping_sub_phase, &ping_clock_s);
            __atomic_store_n(&g_stat.level_pct, (uint8_t)asd_clamp(pvol * 80.0f, 10.0f, 100.0f), __ATOMIC_RELAXED);
        } else if (ch == 8u) {
            last_ping_ch = 0u;
            asd_dsp_render_48k_combined8_s16(&dsp, out48_8, ASD20D_BLOCK_48K);
            out_ptr = out48_8;
        } else if (ch == 6u) {
            last_ping_ch = 0u;
            asd_dsp_render_48k_51_s16(&dsp, out48_51, ASD20D_BLOCK_48K);
            out_ptr = out48_51;
        } else if (ch == 2u) {
            last_ping_ch = 0u;
            asd_dsp_render_48k_stereo_s16(&dsp, out48s, ASD20D_BLOCK_48K);
            out_ptr = out48s;
        } else {
            last_ping_ch = 0u;
            asd_dsp_render_24k_s16(&dsp, out24, ASD20D_BLOCK_24K);
            out_ptr = out24;
        }
        uint32_t dt_us = (uint32_t)(now_mono_us() - t0);
        if (!wake_silence && !(a.on && a.ping_ch >= 1u && a.ping_ch <= 8u)) {
            update_meters(&dsp, dt_us);
        }

        unsigned long off = 0;
        int retries = 0;
        while (off < block_frames) {
            const void *ptr = (const void *)(out_ptr + off * (unsigned long)ch);
            long w = g_alsa.writei(pcm, ptr, block_frames - off);
            if (w > 0) {
                off += (unsigned long)w;
                met.frames_written += (uint64_t)w;
                met.bytes_written = met.frames_written * (uint64_t)ch * 2ull;
                if (!write_started_logged) {
                    log_pcm_metrics_event("PCM_WRITE_STARTED", &met, NULL);
                    write_started_logged = 1;
                }
                pace_wait_since = 0.0;
                pace_wait_logged = 0;
                pthread_mutex_lock(&g_mu);
                g_stat.last_moved_s = now_mono_s();
                pthread_mutex_unlock(&g_mu);
                continue;
            }
            if (w == -EAGAIN) {
                if (__atomic_load_n(&g_stop_req, __ATOMIC_RELAXED)) break;
                sleep_ms(2);
                if (++retries > 100) {
                    met.write_errors++;
                    log_pcm_metrics_event("PCM_WRITE_FAILED", &met, "source=timeout err=-11 reason=eagain_limit");
                    failed = 1;
                    break;
                }
                continue;
            }
            if (w == -EPIPE) {
                __atomic_add_fetch(&g_stat.underruns, 1, __ATOMIC_RELAXED);
                met.underruns++;
                log_pcm_metrics_event("PCM_UNDERRUN", &met, "source=writei err=-32");
            } else {
                char ex[160];
                met.write_errors++;
                snprintf(ex, sizeof(ex), "source=writei err=%ld reason=%s",
                         w, g_alsa.strerror ? g_alsa.strerror((int)w) : "?");
                log_pcm_metrics_event("PCM_WRITE_FAILED", &met, ex);
            }
            int rec = g_alsa.recover(pcm, (int)w, 1);
            if (rec < 0) {
                char ex[160];
                met.write_errors++;
                snprintf(ex, sizeof(ex), "source=recover err=%d reason=%s",
                         rec, g_alsa.strerror ? g_alsa.strerror(rec) : "?");
                log_pcm_metrics_event("PCM_WRITE_FAILED", &met, ex);
                log_msg("ALSA write/recover failed", g_alsa.strerror(rec));
                failed = 1;
                break;
            }
            log_pcm_metrics_event("PCM_RECOVERED", &met, "source=writei");
            if (++retries > 10) {
                met.write_errors++;
                log_pcm_metrics_event("PCM_WRITE_FAILED", &met, "source=timeout err=-5 reason=recover_limit");
                failed = 1;
                break;
            }
        }
        if (failed) break;
        if (!stopping && pcm_state == 2 && !started_logged && g_alsa.state && g_alsa.state(pcm) == 3) {
            char sm[128];
            snprintf(sm, sizeof(sm), "mode=%u ch=%u buf=%lu per=%lu",
                     (unsigned)pcm_mode, ch, buf_frames, per_frames);
            log_msg("PCM started (auto)", sm);
            started_logged = 1;
        }
    }

    pthread_mutex_lock(&g_mu);
    g_last_pcm_metrics = met;
    pthread_mutex_unlock(&g_mu);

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
        char dev[128];
        pthread_mutex_lock(&g_mu);
        while (!g_active_pcm) pthread_cond_wait(&g_cv, &g_mu);
        snd_pcm_t *pcm = g_active_pcm;
        uint8_t mode = g_active_pcm_mode;
        unsigned ch = g_active_pcm_channels;
        unsigned rate = g_active_pcm_rate;
        unsigned long bf = g_active_pcm_buf;
        unsigned long pf = g_active_pcm_per;
        snprintf(dev, sizeof(dev), "%s", g_active_pcm_dev);
        pthread_mutex_unlock(&g_mu);

        int failed = run_alsa_stream(pcm, mode, ch, rate, bf, pf, dev);

        pthread_mutex_lock(&g_mu);
        g_active_pcm = NULL;
        g_done_pcm = pcm;
        g_done_failed = failed;
        __atomic_store_n(&g_stat.level_pct, 0, __ATOMIC_RELAXED);
        __atomic_store_n(&g_stat.band1_pct, 0, __ATOMIC_RELAXED);
        __atomic_store_n(&g_stat.rear_pct, 0, __ATOMIC_RELAXED);
        __atomic_store_n(&g_stat.band2_pct, 0, __ATOMIC_RELAXED);
        __atomic_store_n(&g_stat.turbo_pct, 0, __ATOMIC_RELAXED);
        __atomic_store_n(&g_stat.cut_active, 0, __ATOMIC_RELAXED);
        __atomic_store_n(&g_stat.delta_phase, 0, __ATOMIC_RELAXED);
        __atomic_store_n(&g_stat.delta_tq_pct, 0, __ATOMIC_RELAXED);
        pthread_mutex_unlock(&g_mu);
    }
    return NULL;
}

static void add_gid_unique(gid_t *groups, int *ng, int cap, gid_t g) {
    for (int i = 0; i < *ng; ++i) {
        if (groups[i] == g) return;
    }
    if (*ng < cap) groups[(*ng)++] = g;
}

static int drop_root_permanently(const char *user) {
    if (geteuid() != 0) return 1;
    struct passwd *pw = getpwnam(user);
    if (!pw || pw->pw_uid == 0) {
        log_msg("invalid unprivileged user", user);
        return 0;
    }
    gid_t groups[16];
    int ng = 0;
    struct group *g_audio = getgrnam("audio");
    struct group *g_alsa_grp = getgrnam("mgu_alsa");
    struct group *g_oap = getgrnam("tm_oap_app");
    if (g_alsa_grp) add_gid_unique(groups, &ng, 16, g_alsa_grp->gr_gid);
    if (g_audio)    add_gid_unique(groups, &ng, 16, g_audio->gr_gid);
    add_gid_unique(groups, &ng, 16, g_oap ? g_oap->gr_gid : (gid_t)12202);

    /* Dynamically discover real SmartX and AVB /dev/shm group IDs */
    DIR *d = opendir("/dev/shm");
    if (d) {
        struct dirent *ent;
        while ((ent = readdir(d)) != NULL) {
            if (strncmp(ent->d_name, "smartx_", 7) != 0 &&
                strncmp(ent->d_name, "avb_", 4) != 0) {
                continue;
            }
            char full[320];
            int n = snprintf(full, sizeof(full), "/dev/shm/%s", ent->d_name);
            if (n < 0 || n >= (int)sizeof(full)) continue;
            struct stat st;
            if (syscall(SYS_stat, full, &st) == 0 && st.st_gid != 0) {
                add_gid_unique(groups, &ng, 16, st.st_gid);
            }
        }
        closedir(d);
    }
    /* Explicit G31 LCI MGU ID7 SmartX (917) and AVB (916) fallback gids */
    add_gid_unique(groups, &ng, 16, (gid_t)917);
    add_gid_unique(groups, &ng, 16, (gid_t)916);

    if (ng == 0) {
        groups[0] = pw->pw_gid;
        ng = 1;
    }
    gid_t gid = groups[0];

    if (setgroups((size_t)ng, groups) != 0 ||
        setresgid(gid, gid, gid) != 0 ||
        setresuid(pw->pw_uid, pw->pw_uid, pw->pw_uid) != 0 ||
        setuid(0) == 0) {
        log_msg("failed to drop root privileges", strerror(errno));
        return 0;
    }

    char gmsg[256];
    int pos = snprintf(gmsg, sizeof(gmsg), "uid=%lu gid=%lu supp=",
                       (unsigned long)pw->pw_uid, (unsigned long)gid);
    for (int i = 0; i < ng && pos < (int)sizeof(gmsg) - 12; ++i) {
        pos += snprintf(gmsg + pos, sizeof(gmsg) - (size_t)pos, "%s%lu",
                        i ? "," : "", (unsigned long)groups[i]);
    }
    log_msg("dropped root", gmsg);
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
           a->output_mode <= ASD_OUT_SMARTX_PLUGIN &&
           a->volume <= 100u && a->hump_pct <= 150u && a->high_pct <= 150u &&
           a->high_attack_10ms >= 10u && a->high_attack_10ms <= 60u &&
           a->high_release_10ms >= 2u && a->high_release_10ms <= 25u &&
           (a->pedal_pct <= 100u || a->pedal_pct == ASD_PEDAL_UNAVAIL) &&
           (a->boost_002bar <= 250u || a->boost_002bar == ASD_BOOST_UNAVAIL) &&
           ((a->gear >= -1 && a->gear <= 10) || a->gear == ASD_GEAR_UNKNOWN) &&
           a->drive_mode <= ASD_MODE_SPORT_PLUS &&
           a->engine_run <= 3u &&
           a->spatial_rear_pct <= 150u &&
           a->rear_door_pct <= 100u &&
           a->turbo_right_pct <= 150u &&
           a->ping_ch <= 8u;
}

/* ---------------- Read-only AVB deep diagnostics (/run/asd20d-avb-diag.txt) ---------------- */

static char to_lower_ascii(char c) {
    return (c >= 'A' && c <= 'Z') ? (char)(c + ('a' - 'A')) : c;
}

static int str_contains_ci(const char *hay, const char *needle) {
    if (!hay || !needle || !needle[0]) return 0;
    for (const char *h = hay; *h; ++h) {
        const char *p = h;
        const char *q = needle;
        while (*p && *q && to_lower_ascii(*p) == to_lower_ascii(*q)) {
            ++p;
            ++q;
        }
        if (!*q) return 1;
    }
    return 0;
}

static int avb_string_interesting(const char *s) {
    static const char *const kWords[] = {
        "avb", "smartx", "/dev/shm", "/run/", "prefix", "domain", "gw_",
        "sink", "source", "multichannel", "combined", "channel", "rate",
        "format", "period", "buffer", "lock", "shm", "ring", "conn", "name", "type"
    };
    for (size_t i = 0; i < sizeof(kWords) / sizeof(kWords[0]); ++i) {
        if (str_contains_ci(s, kWords[i])) return 1;
    }
    return 0;
}

static void dump_conf_dir(FILE *fp, const char *dir_path) {
    DIR *d = opendir(dir_path);
    if (!d) {
        fprintf(fp, "%s: (unavailable: %s)\n", dir_path, strerror(errno));
        return;
    }
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        size_t nl = strlen(ent->d_name);
        if (nl < 6 || strcmp(ent->d_name + nl - 5, ".conf") != 0) continue;
        char full[512];
        int n = snprintf(full, sizeof(full), "%s/%s", dir_path, ent->d_name);
        if (n < 0 || n >= (int)sizeof(full)) continue;
        fprintf(fp, "--- %s ---\n", full);
        int fd = open(full, O_RDONLY);
        if (fd < 0) {
            fprintf(fp, "(open err: %s)\n", strerror(errno));
            continue;
        }
        char buf[4096];
        ssize_t r = read(fd, buf, sizeof(buf) - 1);
        close(fd);
        if (r > 0) {
            buf[r] = '\0';
            fputs(buf, fp);
            if (buf[r - 1] != '\n') fputc('\n', fp);
        } else {
            fprintf(fp, "(empty)\n");
        }
    }
    closedir(d);
}

static void dump_so_strings(FILE *fp, const char *so_path) {
    int fd = open(so_path, O_RDONLY);
    if (fd < 0) {
        fprintf(fp, "%s: (open err: %s)\n", so_path, strerror(errno));
        return;
    }
    fprintf(fp, "--- %s ---\n", so_path);
    static char seen[160][128];
    int nseen = 0;
    unsigned char chunk[4096];
    char cur[128];
    size_t clen = 0;
    size_t total_read = 0;
    const size_t max_file = 524288u;

    while (total_read < max_file && nseen < 160) {
        ssize_t r = read(fd, chunk, sizeof(chunk));
        if (r <= 0) break;
        total_read += (size_t)r;
        for (ssize_t i = 0; i < r && nseen < 160; ++i) {
            unsigned char b = chunk[i];
            if (b >= 32u && b <= 126u) {
                if (clen < 120u) cur[clen++] = (char)b;
            } else {
                if (clen >= 4u && clen <= 120u) {
                    cur[clen] = '\0';
                    if (avb_string_interesting(cur)) {
                        int dup = 0;
                        for (int j = 0; j < nseen; ++j) {
                            if (strcmp(seen[j], cur) == 0) { dup = 1; break; }
                        }
                        if (!dup) {
                            snprintf(seen[nseen], sizeof(seen[nseen]), "%s", cur);
                            fprintf(fp, "%s\n", seen[nseen]);
                            nseen++;
                        }
                    }
                }
                clen = 0;
            }
        }
    }
    close(fd);
    fprintf(fp, "(%d unique matching strings, scanned %lu bytes)\n",
            nseen, (unsigned long)total_read);
}

static void dump_shm_header(FILE *fp, const char *path, size_t max_bytes) {
    struct stat st;
    if (syscall(SYS_stat, path, &st) != 0) {
        fprintf(fp, "  %s: absent (%s)\n", path, strerror(errno));
        return;
    }
    fprintf(fp, "  %s: uid=%lu gid=%lu mode=0%o size=%lu\n",
            path, (unsigned long)st.st_uid, (unsigned long)st.st_gid,
            (unsigned)(st.st_mode & 0777u), (unsigned long)st.st_size);
    int fd = open(path, O_RDONLY);
    if (fd < 0) {
        fprintf(fp, "    (open err: %s)\n", strerror(errno));
        return;
    }
    unsigned char buf[128];
    if (max_bytes > sizeof(buf)) max_bytes = sizeof(buf);
    ssize_t r = read(fd, buf, max_bytes);
    close(fd);
    if (r <= 0) {
        fprintf(fp, "    (read err/empty: %s)\n", r < 0 ? strerror(errno) : "0 bytes");
        return;
    }
    for (ssize_t off = 0; off < r; off += 16) {
        fprintf(fp, "    %04x: ", (unsigned)off);
        for (ssize_t j = 0; j < 16; ++j) {
            if (off + j < r) fprintf(fp, "%02x ", (unsigned)buf[off + j]);
            else fputs("   ", fp);
        }
        fputc(' ', fp);
        for (ssize_t j = 0; j < 16 && off + j < r; ++j) {
            unsigned char b = buf[off + j];
            fputc((b >= 32u && b <= 126u) ? (int)b : '.', fp);
        }
        fputc('\n', fp);
    }
}

static void dump_daemon_cmdlines(FILE *fp) {
    static const char *const kDaemons[] = {
        "avb_streamhandl", "AudioManager", "AlsaRoutingAdap",
        "AVBSourceSinkC", "mediaddpserver", "mediaengine", "asd20d-engine"
    };
    DIR *d = opendir("/proc");
    if (!d) {
        fprintf(fp, "(/proc unavailable: %s)\n", strerror(errno));
        return;
    }
    struct dirent *ent;
    int scanned = 0;
    while ((ent = readdir(d)) != NULL && scanned < 2000) {
        if (ent->d_name[0] < '0' || ent->d_name[0] > '9') continue;
        scanned++;
        char cpath[300];
        snprintf(cpath, sizeof(cpath), "/proc/%s/comm", ent->d_name);
        int cfd = open(cpath, O_RDONLY);
        if (cfd < 0) continue;
        char comm[64];
        ssize_t cr = read(cfd, comm, sizeof(comm) - 1);
        close(cfd);
        if (cr <= 0) continue;
        comm[cr] = '\0';
        while (cr > 0 && (comm[cr - 1] == '\n' || comm[cr - 1] == '\r')) comm[--cr] = '\0';
        int match = 0;
        for (size_t i = 0; i < sizeof(kDaemons) / sizeof(kDaemons[0]); ++i) {
            if (str_contains_ci(comm, kDaemons[i])) { match = 1; break; }
        }
        if (!match) continue;
        char lpath[300];
        snprintf(lpath, sizeof(lpath), "/proc/%s/cmdline", ent->d_name);
        int lfd = open(lpath, O_RDONLY);
        char cmdline[512];
        ssize_t lr = 0;
        if (lfd >= 0) {
            lr = read(lfd, cmdline, sizeof(cmdline) - 1);
            close(lfd);
        }
        if (lr > 0) {
            for (ssize_t k = 0; k < lr - 1; ++k) {
                if (cmdline[k] == '\0') cmdline[k] = ' ';
            }
            cmdline[lr] = '\0';
        } else {
            snprintf(cmdline, sizeof(cmdline), "%s", comm);
        }
        fprintf(fp, "pid=%s comm=%s cmd=%s\n", ent->d_name, comm, cmdline);
    }
    closedir(d);
}

static void dump_smartx_locks(FILE *fp) {
    DIR *d = opendir("/run/smartx");
    if (!d) {
        fprintf(fp, "(/run/smartx unavailable: %s)\n", strerror(errno));
        return;
    }
    struct dirent *ent;
    int count = 0;
    while ((ent = readdir(d)) != NULL && count < 128) {
        if (ent->d_name[0] == '.') continue;
        count++;
        char full[512];
        int n = snprintf(full, sizeof(full), "/run/smartx/%s", ent->d_name);
        if (n < 0 || n >= (int)sizeof(full)) continue;
        struct stat st;
        if (syscall(SYS_stat, full, &st) != 0) {
            fprintf(fp, "%s stat_err=%s\n", ent->d_name, strerror(errno));
            continue;
        }
        fprintf(fp, "%s uid=%lu gid=%lu mode=0%o ino=%lu size=%lu",
                ent->d_name,
                (unsigned long)st.st_uid,
                (unsigned long)st.st_gid,
                (unsigned)(st.st_mode & 0777u),
                (unsigned long)st.st_ino,
                (unsigned long)st.st_size);
        if (st.st_size > 0 && st.st_size <= 64) {
            int fd = open(full, O_RDONLY);
            if (fd >= 0) {
                unsigned char cbuf[32];
                ssize_t r = read(fd, cbuf, sizeof(cbuf));
                close(fd);
                if (r > 0) {
                    fputs(" content=\"", fp);
                    for (ssize_t i = 0; i < r; ++i) {
                        unsigned char b = cbuf[i];
                        fputc((b >= 32u && b <= 126u && b != '"') ? (int)b : '.', fp);
                    }
                    fputc('"', fp);
                }
            }
        }
        fputc('\n', fp);
    }
    if (count == 0) fprintf(fp, "(empty)\n");
    closedir(d);
}

static void read_proc_comm(const char *pid_str, char *out, size_t out_sz) {
    if (!out || out_sz == 0) return;
    out[0] = '\0';
    if (!pid_str || pid_str[0] < '0' || pid_str[0] > '9') return;
    char cpath[320];
    int n = snprintf(cpath, sizeof(cpath), "/proc/%s/comm", pid_str);
    if (n < 0 || n >= (int)sizeof(cpath)) return;
    int fd = open(cpath, O_RDONLY);
    if (fd < 0) return;
    ssize_t r = read(fd, out, out_sz - 1);
    close(fd);
    if (r <= 0) { out[0] = '\0'; return; }
    out[r] = '\0';
    while (r > 0 && (out[r - 1] == '\n' || out[r - 1] == '\r')) out[--r] = '\0';
}

static void dump_proc_locks(FILE *fp) {
    fprintf(fp, "--- /proc/locks ---\n");
    int fd = open("/proc/locks", O_RDONLY);
    if (fd < 0) {
        fprintf(fp, "(/proc/locks unavailable: %s)\n", strerror(errno));
        return;
    }
    static char lbuf[16385];
    size_t tot = 0;
    while (tot < 16384u) {
        ssize_t r = read(fd, lbuf + tot, 16384u - tot);
        if (r <= 0) break;
        tot += (size_t)r;
    }
    close(fd);
    lbuf[tot] = '\0';
    if (tot == 0) {
        fprintf(fp, "(empty)\n");
        return;
    }

    int total_lines = 0;
    for (size_t i = 0; i < tot; ++i) {
        if (lbuf[i] == '\n') total_lines++;
    }
    int filter_types = (total_lines > 80);

    int printed = 0;
    char *p = lbuf;
    while (*p && printed < 80) {
        char *nl = strchr(p, '\n');
        if (nl) *nl = '\0';
        if (p[0] != '\0') {
            int keep = !filter_types ||
                       strstr(p, "POSIX") != NULL ||
                       strstr(p, "FLOCK") != NULL ||
                       strstr(p, "OFDLCK") != NULL;
            if (keep) {
                /* 5th whitespace-separated token in /proc/locks is PID */
                char pid_tok[32];
                pid_tok[0] = '\0';
                const char *s = p;
                for (int tok = 1; tok <= 5 && *s; ++tok) {
                    while (*s == ' ' || *s == '\t') s++;
                    const char *start = s;
                    while (*s && *s != ' ' && *s != '\t') s++;
                    if (tok == 5) {
                        size_t len = (size_t)(s - start);
                        if (len >= sizeof(pid_tok)) len = sizeof(pid_tok) - 1;
                        memcpy(pid_tok, start, len);
                        pid_tok[len] = '\0';
                    }
                }
                char comm[64];
                read_proc_comm(pid_tok, comm, sizeof(comm));
                if (comm[0]) fprintf(fp, "%s comm=%s\n", p, comm);
                else fprintf(fp, "%s\n", p);
                printed++;
            }
        }
        if (!nl) break;
        p = nl + 1;
    }
    if (printed == 0) fprintf(fp, "(no matching locks)\n");
}

static void scan_avb_config_dir(FILE *fp, const char *dir_path, int *found, int max_found) {
    if (*found >= max_found) return;
    DIR *d = opendir(dir_path);
    if (!d) {
        fprintf(fp, "%s: (unavailable: %s)\n", dir_path, strerror(errno));
        return;
    }
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL && *found < max_found) {
        if (ent->d_name[0] == '.') continue;
        if (!str_contains_ci(ent->d_name, ".so")) continue;
        if (!str_contains_ci(ent->d_name, "avb_configuration") &&
            !str_contains_ci(ent->d_name, "avb_bmw")) {
            continue;
        }
        char full[512];
        int n = snprintf(full, sizeof(full), "%s/%s", dir_path, ent->d_name);
        if (n < 0 || n >= (int)sizeof(full)) continue;
        dump_so_strings(fp, full);
        (*found)++;
    }
    closedir(d);
}

static void dump_avb_config_plugins(FILE *fp) {
    int found = 0;
    scan_avb_config_dir(fp, "/usr/lib", &found, 2);
    scan_avb_config_dir(fp, "/usr/lib/ias", &found, 2);
    if (found == 0) fprintf(fp, "(none found)\n");
}

static void dump_avb_diagnostics(int fd) {
    if (fd < 0) return;
    FILE *fp = fdopen(fd, "w");
    if (!fp) { close(fd); return; }

    fprintf(fp, "ASD-20D v%s AVB DEEP DIAGNOSTICS (READ-ONLY)\n", ASD20D_VERSION);
    fprintf(fp, "uid=%lu gid=%lu\n\n", (unsigned long)geteuid(), (unsigned long)getegid());

    fprintf(fp, "=== ALSA PLUGINS (/usr/lib/alsa-lib) ===\n");
    DIR *pd = opendir("/usr/lib/alsa-lib");
    char avb_sos[8][300];
    int navb_sos = 0;
    if (!pd) {
        fprintf(fp, "(/usr/lib/alsa-lib unavailable: %s)\n", strerror(errno));
    } else {
        struct dirent *ent;
        while ((ent = readdir(pd)) != NULL) {
            if (ent->d_name[0] == '.') continue;
            fprintf(fp, "%s\n", ent->d_name);
            if (navb_sos < 8 && str_contains_ci(ent->d_name, "avb") && str_contains_ci(ent->d_name, ".so")) {
                snprintf(avb_sos[navb_sos++], sizeof(avb_sos[0]), "/usr/lib/alsa-lib/%s", ent->d_name);
            }
        }
        closedir(pd);
    }

    fprintf(fp, "\n=== ALSA CONF FILES ===\n");
    dump_conf_dir(fp, "/usr/share/alsa/alsa.conf.d");
    dump_conf_dir(fp, "/etc/alsa/conf.d");

    fprintf(fp, "\n=== SMARTX / AVB PLUGIN STRINGS ===\n");
    dump_so_strings(fp, "/usr/lib/alsa-lib/libasound_module_pcm_smartx.so");
    for (int i = 0; i < navb_sos; ++i) {
        dump_so_strings(fp, avb_sos[i]);
    }

    fprintf(fp, "\n=== /run/smartx LOCKS & /proc/locks ===\n");
    dump_smartx_locks(fp);
    dump_proc_locks(fp);

    fprintf(fp, "\n=== AVB CONFIG PLUGINS ===\n");
    dump_avb_config_plugins(fp);

    fprintf(fp, "\n=== SHM CONNECTION & RINGBUFFER HEADERS (READ-ONLY) ===\n");
    static const char *const kEps[] = {
        "avb_MGU_GW_1_SINK_CF_48_MULTICHANNEL_p",
        "avb_MGU_GW_2_SINK_CF_48_MULTICHANNEL_p",
        "avb_MGU_GW_5_SINK_CF_48_MULTICHANNEL_p",
        "avb_MGU_GW_1_SINK_CF_48_STEREO_p",
        "avb_MGU_GW_2_SINK_CF_48_STEREO_p",
        "avb_MGU_GW_5_SINK_CF_48_STEREO_p",
        "smartx_MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_p",
        "smartx_Media_Overlay_Converter_Source_CF_24_MONO_p"
    };
    for (size_t i = 0; i < sizeof(kEps) / sizeof(kEps[0]); ++i) {
        char pconn[256];
        char pring[256];
        fprintf(fp, "[%s]\n", kEps[i]);
        snprintf(pconn, sizeof(pconn), "/dev/shm/%s_connection", kEps[i]);
        snprintf(pring, sizeof(pring), "/dev/shm/%s_ringbuffer", kEps[i]);
        dump_shm_header(fp, pconn, 96u);
        dump_shm_header(fp, pring, 64u);
    }

    fprintf(fp, "\n=== AUDIO DAEMON CMDLINES ===\n");
    dump_daemon_cmdlines(fp);
    fflush(fp);
    fclose(fp);
}

/* ---------------- Offline CLI Modes (--wav, --wav51, --raw, --bench, --probe-smartx) ---------------- */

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

static int parse_line_floats(const char *line, float *vals, int max_vals) {
    const char *p = line;
    int count = 0;
    while (count < max_vals) {
        char *end = NULL;
        double v = strtod(p, &end);
        if (end == p) break;
        vals[count++] = (float)v;
        p = end;
    }
    return count;
}

static int mode_probe_smartx(void) {
    const char *dir_path = "/dev/shm";
    DIR *d = opendir(dir_path);
    if (!d) {
        printf("probe-smartx: cannot open %s (%s)\n", dir_path, strerror(errno));
        return 0;
    }
    int found = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        const char *tag = NULL;
        if (strncmp(ent->d_name, "smartx_", 7) == 0) tag = "smartx";
        else if (strncmp(ent->d_name, "avb_", 4) == 0) tag = "avb";
        else continue;
        if (!strstr(ent->d_name, "_connection") && !strstr(ent->d_name, "_ringbuffer")) continue;
        char full[512];
        int n = snprintf(full, sizeof(full), "%s/%s", dir_path, ent->d_name);
        if (n < 0 || n >= (int)sizeof(full)) continue;
        struct stat st;
        if (syscall(SYS_stat, full, &st) == 0) {
            printf("%s=%s uid=%lu gid=%lu mode=0%o size=%lu\n",
                   tag,
                   ent->d_name,
                   (unsigned long)st.st_uid,
                   (unsigned long)st.st_gid,
                   (unsigned)(st.st_mode & 0777u),
                   (unsigned long)st.st_size);
        } else {
            printf("%s=%s stat_err=%s\n", tag, ent->d_name, strerror(errno));
        }
        found++;
    }
    closedir(d);
    printf("probe-smartx: found %d SmartX/AVB endpoint(s)\n", found);
    return 0;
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
    char line[160];
    float vals[4];
    while (fgets(line, (int)sizeof(line), stdin) != NULL) {
        int nf = parse_line_floats(line, vals, 4);
        if (nf < 2) continue;
        asd_dsp_feed(&dsp, vals[0], vals[1], 0.0f, 0.0625f);
        if (nf >= 3) {
            float boost = (nf >= 4) ? vals[3] : -1.0f;
            uint8_t pf = (nf >= 4) ? (ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH) : ASD_FLAG2_PEDAL_FRESH;
            asd_dsp_feed_predictive(&dsp, vals[2], 0.0625f, boost, ASD_GEAR_UNKNOWN, ASD_MODE_COMFORT, 0, pf);
        }
        for (int b = 0; b < 12; ++b) {
            asd_dsp_render_24k_s16(&dsp, out24, ASD20D_BLOCK_24K);
            if (fwrite(out24, 2, ASD20D_BLOCK_24K, stdout) != ASD20D_BLOCK_24K) return 1;
        }
    }
    return 0;
}

static int mode_wav(int argc, char **argv, int is_51) {
    if (argc < 3) {
        fprintf(stderr, "Usage: asd20d-engine %s <out.wav> [preset] [volume_0_100] [--stdin]\n",
                is_51 ? "--wav51" : "--wav");
        return 2;
    }
    const char *path = argv[2];
    uint8_t preset = (argc > 3) ? (uint8_t)parse_int(argv[3]) : ASD_PRESET_B57_DEEP;
    float vol = ((argc > 4) ? (float)strtod(argv[4], NULL) : 75.0f) * 0.01f * MAX_GAIN_CAP;
    int use_stdin = (argc > 5 && strcmp(argv[5], "--stdin") == 0);
    uint16_t ch = is_51 ? 6u : 2u;

    FILE *fp = fopen(path, "wb");
    if (!fp) { perror("fopen"); return 1; }
    write_wav_header(fp, ASD20D_INTERNAL_RATE, ch, 0);

    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.preset = preset;
    p.volume = vol;
    p.logic7_matrix = 1u;
    p.on = 1u;
    asd_dsp_set_params(&dsp, &p);

    int16_t stereo[ASD20D_BLOCK_48K * 2u];
    int16_t pcm51[ASD20D_BLOCK_48K * 6u];
    uint32_t total_frames = 0;

    if (use_stdin) {
        char line[160];
        float vals[4];
        while (fgets(line, (int)sizeof(line), stdin) != NULL) {
            int nf = parse_line_floats(line, vals, 4);
            if (nf < 2) continue;
            asd_dsp_feed(&dsp, vals[0], vals[1], 0.0f, 0.050f);
            if (nf >= 3) {
                float boost = (nf >= 4) ? vals[3] : -1.0f;
                uint8_t pf = (nf >= 4) ? (ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH) : ASD_FLAG2_PEDAL_FRESH;
                asd_dsp_feed_predictive(&dsp, vals[2], 0.050f, boost, ASD_GEAR_UNKNOWN, ASD_MODE_COMFORT, 0, pf);
            }
            /* 50 ms = 2400 frames = 9*256 + 96 */
            for (uint32_t rem = 2400u; rem > 0;) {
                uint32_t n = rem > ASD20D_BLOCK_48K ? ASD20D_BLOCK_48K : rem;
                if (is_51) {
                    asd_dsp_render_48k_51_s16(&dsp, pcm51, n);
                    fwrite(pcm51, 12, n, fp);
                } else {
                    asd_dsp_render_48k_stereo_s16(&dsp, stereo, n);
                    fwrite(stereo, 4, n, fp);
                }
                total_frames += n;
                rem -= n;
            }
        }
    } else {
        /* 12-second built-in B47D20 + ZF 8HP demo cycle at 20 ms telemetry ticks */
        for (uint32_t step = 0; step < 600u; ++step) {
            float t = (float)step * 0.020f;
            float rpm, tq, spd, ped, boost;
            int8_t gear;
            asd_demo_step_ex(t, &rpm, &tq, &spd, &ped, &boost, &gear);
            asd_dsp_feed(&dsp, rpm, tq, spd, 0.020f);
            asd_dsp_feed_predictive(&dsp, ped, 0.020f, boost, gear, ASD_MODE_SPORT,
                                    (rpm > 0.0f ? 3u : 1u),
                                    ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
            for (uint32_t rem = 960u; rem > 0;) {
                uint32_t n = rem > ASD20D_BLOCK_48K ? ASD20D_BLOCK_48K : rem;
                if (is_51) {
                    asd_dsp_render_48k_51_s16(&dsp, pcm51, n);
                    fwrite(pcm51, 12, n, fp);
                } else {
                    asd_dsp_render_48k_stereo_s16(&dsp, stereo, n);
                    fwrite(stereo, 4, n, fp);
                }
                total_frames += n;
                rem -= n;
            }
        }
    }

    fseek(fp, 0, SEEK_SET);
    write_wav_header(fp, ASD20D_INTERNAL_RATE, ch, total_frames);
    fclose(fp);
    printf("wrote %s (%u frames @ 48 kHz %uch, preset=%s)\n",
           path, total_frames, (unsigned)ch, asd_preset_get(preset)->name);
    return 0;
}

static int mode_bench(void) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.preset = ASD_PRESET_B57_SPORT;
    p.volume = 0.70f;
    p.logic7_matrix = 1u;
    p.on = 1u;
    asd_dsp_set_params(&dsp, &p);

    int16_t buf24[ASD20D_BLOCK_24K];
    int16_t buf48s[ASD20D_BLOCK_48K * 2u];
    const uint32_t blocks = 1000u;

    uint64_t t0 = now_mono_us();
    uint64_t max_mono = 0;
    for (uint32_t i = 0; i < blocks; ++i) {
        if ((i & 3u) == 0u) {
            float rpm, tq, spd, ped, boost;
            int8_t gear;
            asd_demo_step_ex((float)i * 0.005333f, &rpm, &tq, &spd, &ped, &boost, &gear);
            asd_dsp_feed(&dsp, rpm, tq, spd, 0.02133f);
            asd_dsp_feed_predictive(&dsp, ped, 0.02133f, boost, gear, ASD_MODE_SPORT,
                                    (rpm > 0.0f ? 3u : 1u),
                                    ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
        }
        uint64_t b0 = now_mono_us();
        asd_dsp_render_24k_s16(&dsp, buf24, ASD20D_BLOCK_24K);
        uint64_t bu = now_mono_us() - b0;
        if (bu > max_mono) max_mono = bu;
    }
    uint64_t tot_mono = now_mono_us() - t0;

    asd_dsp_init(&dsp);
    asd_dsp_set_params(&dsp, &p);
    uint64_t t1 = now_mono_us();
    uint64_t max_st = 0;
    for (uint32_t i = 0; i < blocks; ++i) {
        if ((i & 3u) == 0u) {
            float rpm, tq, spd, ped, boost;
            int8_t gear;
            asd_demo_step_ex((float)i * 0.005333f, &rpm, &tq, &spd, &ped, &boost, &gear);
            asd_dsp_feed(&dsp, rpm, tq, spd, 0.02133f);
            asd_dsp_feed_predictive(&dsp, ped, 0.02133f, boost, gear, ASD_MODE_SPORT,
                                    (rpm > 0.0f ? 3u : 1u),
                                    ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
        }
        uint64_t b0 = now_mono_us();
        asd_dsp_render_48k_stereo_s16(&dsp, buf48s, ASD20D_BLOCK_48K);
        uint64_t bu = now_mono_us() - b0;
        if (bu > max_st) max_st = bu;
    }
    uint64_t tot_st = now_mono_us() - t1;

    asd_dsp_init(&dsp);
    asd_dsp_set_params(&dsp, &p);
    int16_t buf48_8[ASD20D_BLOCK_48K * 8u];
    uint64_t t2 = now_mono_us();
    uint64_t max_c8 = 0;
    int max_jump = 0;
    int prev_last[8] = {0};
    int have_prev = 0;
    for (uint32_t i = 0; i < blocks; ++i) {
        if ((i & 3u) == 0u) {
            float rpm, tq, spd, ped, boost;
            int8_t gear;
            asd_demo_step_ex((float)i * 0.005333f, &rpm, &tq, &spd, &ped, &boost, &gear);
            asd_dsp_feed(&dsp, rpm, tq, spd, 0.02133f);
            asd_dsp_feed_predictive(&dsp, ped, 0.02133f, boost, gear, ASD_MODE_SPORT,
                                    (rpm > 0.0f ? 3u : 1u),
                                    ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
        }
        uint64_t b0 = now_mono_us();
        asd_dsp_render_48k_combined8_s16(&dsp, buf48_8, ASD20D_BLOCK_48K);
        uint64_t bu = now_mono_us() - b0;
        if (bu > max_c8) max_c8 = bu;
        if (have_prev) {
            for (int c = 0; c < 8; ++c) {
                int diff = (int)buf48_8[c] - prev_last[c];
                if (diff < 0) diff = -diff;
                if (diff > max_jump) max_jump = diff;
            }
        }
        for (int c = 0; c < 8; ++c) prev_last[c] = (int)buf48_8[(ASD20D_BLOCK_48K - 1u) * 8u + (uint32_t)c];
        have_prev = 1;
    }
    uint64_t tot_c8 = now_mono_us() - t2;

    printf("bench mono24k: %u blocks, avg=%.1f us/block, max=%llu us, cpu=%.2f%% of 1 core\n",
           blocks, (double)tot_mono / (double)blocks,
           (unsigned long long)max_mono,
           ((double)tot_mono / (double)(blocks * 5333.33)) * 100.0);
    printf("bench stereo48k: %u blocks, avg=%.1f us/block, max=%llu us, cpu=%.2f%% of 1 core\n",
           blocks, (double)tot_st / (double)blocks,
           (unsigned long long)max_st,
           ((double)tot_st / (double)(blocks * 5333.33)) * 100.0);
    printf("bench combined8: %u blocks, avg=%.1f us/block, max=%llu us, cpu=%.2f%% of 1 core, max_jump=%.4f\n",
           blocks, (double)tot_c8 / (double)blocks,
           (unsigned long long)max_c8,
           ((double)tot_c8 / (double)(blocks * 5333.33)) * 100.0,
           (double)max_jump / 32767.0);
    if ((double)max_jump / 32767.0 >= 0.25) {
        fprintf(stderr, "bench ERROR: combined8 discontinuity %.4f >= 0.25\n", (double)max_jump / 32767.0);
        return 1;
    }
    return 0;
}

int main(int argc, char **argv) {
    const char *sock_path = ASD20D_SOCKET_PATH;
    const char *log_path = NULL;
    const char *avb_diag_path = NULL;
    const char *user = "nobody";
    const char *group = "tm_oap_app";
    int no_drop_root = 0;

    if (argc > 1 && strcmp(argv[1], "--version") == 0) {
        puts("asd20d-engine " ASD20D_VERSION);
        return 0;
    }
    if (argc > 1 && strcmp(argv[1], "--bench") == 0) return mode_bench();
    if (argc > 1 && strcmp(argv[1], "--raw") == 0) return mode_raw(argc, argv);
    if (argc > 1 && strcmp(argv[1], "--wav") == 0) return mode_wav(argc, argv, 0);
    if (argc > 1 && strcmp(argv[1], "--wav51") == 0) return mode_wav(argc, argv, 1);
    if (argc > 1 && strcmp(argv[1], "--probe-smartx") == 0) return mode_probe_smartx();

    for (int i = 1; i < argc; ++i) {
        if (strcmp(argv[i], "--no-drop-root") == 0) {
            no_drop_root = 1;
        } else if (i + 1 < argc) {
            if (strcmp(argv[i], "--socket") == 0) sock_path = argv[++i];
            else if (strcmp(argv[i], "--log") == 0) log_path = argv[++i];
            else if (strcmp(argv[i], "--avb-diag") == 0) avb_diag_path = argv[++i];
            else if (strcmp(argv[i], "--pcm") == 0) g_overlay_pcm = argv[++i];
            else if (strcmp(argv[i], "--lock") == 0) g_overlay_lock = argv[++i];
            else if (strcmp(argv[i], "--stereo-pcm") == 0) g_stereo_pcm = argv[++i];
            else if (strcmp(argv[i], "--stereo-lock") == 0) g_stereo_lock = argv[++i];
            else if (strcmp(argv[i], "--group") == 0) group = argv[++i];
            else if (strcmp(argv[i], "--user") == 0) user = argv[++i];
            else if (strcmp(argv[i], "--carplay-sock") == 0) g_carplay_sock = argv[++i];
        }
    }

    signal(SIGPIPE, SIG_IGN);
    if (log_path) setup_log_file(log_path);
    if (!avb_diag_path && log_path) avb_diag_path = "/run/asd20d-avb-diag.txt";

    int ls = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (ls < 0) enter_idle(-1, NULL, strerror(errno));
    {
        const char *slash = strrchr(sock_path, '/');
        if (slash && slash > sock_path) {
            char dir[sizeof(((struct sockaddr_un *)0)->sun_path)];
            size_t len = (size_t)(slash - sock_path);
            if (len < sizeof(dir)) {
                memcpy(dir, sock_path, len);
                dir[len] = '\0';
                (void)mkdir(dir, 0755);
            }
        }
    }
    unlink(sock_path);

    struct sockaddr_un sa;
    memset(&sa, 0, sizeof(sa));
    sa.sun_family = AF_UNIX;
    snprintf(sa.sun_path, sizeof(sa.sun_path), "%s", sock_path);

    umask(0177);
    if (bind(ls, (struct sockaddr *)&sa, sizeof(sa)) != 0 || listen(ls, 4) != 0) {
        enter_idle(ls, sock_path, strerror(errno));
    }
    gid_t sock_gid = (gid_t)12202;
    if (geteuid() == 0) {
        struct group *gr = getgrnam(group);
        if (gr) sock_gid = gr->gr_gid;
        if (chown(sock_path, (uid_t)-1, sock_gid) != 0) {
            log_msg("chown socket", strerror(errno));
        }
    }
    if (chmod(sock_path, 0660) != 0) {
        log_msg("chmod socket", strerror(errno));
    }

    (void)mkdir(ASD20D_CTRL_DIR, 0770);
    if (geteuid() == 0) {
        uid_t ctrl_uid = (uid_t)-1;
        struct passwd *pw = getpwnam(user);
        if (pw) ctrl_uid = pw->pw_uid;
        (void)chown(ASD20D_CTRL_DIR, ctrl_uid, sock_gid);
    }
    (void)chmod(ASD20D_CTRL_DIR, 0770);

    int avb_fd = -1;
    if (avb_diag_path && avb_diag_path[0]) {
        avb_fd = open(avb_diag_path, O_CREAT | O_WRONLY | O_TRUNC | O_CLOEXEC, 0644);
        if (avb_fd >= 0) (void)chmod(avb_diag_path, 0644);
        else log_msg("open avb diag failed", strerror(errno));
    }

    int skip_shm_after_restore = 0;
    {
        int sfd = open("/run/asd20d-smartx/status.json", O_RDONLY | O_CLOEXEC);
        if (sfd >= 0) {
            char sbuf[513];
            ssize_t sr = read(sfd, sbuf, 512);
            close(sfd);
            if (sr > 0) {
                sbuf[sr] = '\0';
                if (strstr(sbuf, "user_system_restore") != NULL) {
                    skip_shm_after_restore = 1;
                }
            }
        }
    }
    if (skip_shm_after_restore) {
        log_msg("smartx shm skipped", "user_system_restore active");
        g_smartx_shm = NULL;
    } else {
        g_smartx_shm = setup_smartx_shm(ASD20D_SMARTX_SHM_PATH, user);
    }

    if (geteuid() == 0) {
        (void)setpriority(PRIO_PROCESS, 0, -10);
    }
    if (!no_drop_root && !drop_root_permanently(user)) {
        if (avb_fd >= 0) close(avb_fd);
        enter_idle(ls, sock_path, "privilege drop failed");
    }
    umask(0007);

    if (avb_fd >= 0) {
        dump_avb_diagnostics(avb_fd);
        avb_fd = -1;
        log_msg("avb diag written", avb_diag_path);
    }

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
    double cp_ping_phase = 0.0;
    double cp_ping_sub_phase = 0.0;
    double cp_ping_clock_s = 0.0;
    uint8_t cp_last_ping_ch = 0u;
    int16_t cp_stereo[ASD20D_BLOCK_48K * 2u];

    log_msg("ready", ASD20D_VERSION);

    int client = -1;
    AsdAsk rx;
    uint32_t rx_got = 0;
    double last_say_s = 0.0;
    int last_logged_on = -1;
    int last_logged_mode = -1;
    int last_logged_ping = -1;
    int last_logged_anc = -1;
    uint32_t cp_flags_pending = 0;
    AsdAsk cp_ask_shadow;
    memset(&cp_ask_shadow, 0, sizeof(cp_ask_shadow));
    cp_ask_shadow.pedal_pct = ASD_PEDAL_UNAVAIL;
    cp_ask_shadow.boost_002bar = ASD_BOOST_UNAVAIL;
    cp_ask_shadow.gear = ASD_GEAR_UNKNOWN;

    pthread_mutex_lock(&g_mu);
    g_ask.pedal_pct = ASD_PEDAL_UNAVAIL;
    g_ask.boost_002bar = ASD_BOOST_UNAVAIL;
    g_ask.gear = ASD_GEAR_UNKNOWN;
    pthread_mutex_unlock(&g_mu);
    double last_shm_hb_s = 0.0;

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
                last_logged_on = -1;
                last_logged_mode = -1;
                last_logged_ping = -1;
                last_logged_anc = -1;
                log_msg("client connected", NULL);
                pthread_mutex_lock(&g_mu);
                g_ask.on = 0;
                AsdAsk off_ask = g_ask;
                pthread_mutex_unlock(&g_mu);
                if (g_smartx_shm) asd_shm_write_ask(g_smartx_shm, &off_ask, 1u, now_mono_ns());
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
                AsdAsk off_ask = g_ask;
                pthread_mutex_unlock(&g_mu);
                if (g_smartx_shm) asd_shm_write_ask(g_smartx_shm, &off_ask, 1u, now_mono_ns());
                cp_ask_shadow.on = 0;
                break;
            }
            if (rx.flags2 & ASD_FLAG2_RESTORE_SYS) {
                pthread_mutex_lock(&g_mu);
                g_ask.on = 0;
                g_ask.ping_ch = 0;
                AsdAsk off_ask = g_ask;
                __atomic_store_n(&g_stop_req, 1, __ATOMIC_RELAXED);
                pthread_mutex_unlock(&g_mu);
                if (g_smartx_shm) asd_shm_write_ask(g_smartx_shm, &off_ask, 1u, now_mono_ns());
                if (cp_client.fd >= 0) asd_cp_close(&cp_client);
                int rfd = open(ASD20D_RESTORE_REQ_PATH, O_CREAT | O_WRONLY | O_TRUNC | O_CLOEXEC, 0640);
                if (rfd >= 0) {
                    (void)write(rfd, "restore\n", 8);
                    close(rfd);
                } else {
                    log_msg("restore request write failed", strerror(errno));
                }
                log_msg("system restore requested by UI", ASD20D_RESTORE_REQ_PATH);
                close(client);
                if (ls >= 0) close(ls);
                unlink(sock_path);
                _exit(75);
            }
            uint32_t new_flags = 1u;
            if (rx.fresh & ASD_FRESH_RPM)         new_flags |= 2u;
            if (rx.fresh & ASD_FRESH_TORQUE)      new_flags |= 4u;
            if (rx.flags2 & ASD_FLAG2_PEDAL_FRESH) new_flags |= 8u;
            if (rx.flags2 & ASD_FLAG2_BOOST_FRESH) new_flags |= 16u;

            pthread_mutex_lock(&g_mu);
            AsdAsk merged = rx;
            if (!(rx.fresh & ASD_FRESH_RPM)) {
                merged.rpm = g_ask.rpm;
                merged.dt_s = g_ask.dt_s;
            }
            if (!(rx.fresh & ASD_FRESH_TORQUE)) {
                merged.torque_nm = g_ask.torque_nm;
                merged.dt_torque_s = g_ask.dt_torque_s;
            }
            if (!rx.fresh) {
                merged.speed_kmh = g_ask.speed_kmh;
            }
            if (!(rx.flags2 & ASD_FLAG2_PEDAL_FRESH)) {
                merged.pedal_pct = g_ask.pedal_pct;
                merged.dt_pedal_ms = g_ask.dt_pedal_ms;
            }
            if (!(rx.flags2 & ASD_FLAG2_BOOST_FRESH)) {
                merged.boost_002bar = g_ask.boost_002bar;
            }
            g_ask = merged;
            g_ask_flags |= new_flags;
            g_active_mode = rx.output_mode;
            pthread_mutex_unlock(&g_mu);
            if (g_smartx_shm) {
                asd_shm_write_ask(g_smartx_shm, &merged, new_flags, now_mono_ns());
                last_shm_hb_s = now_mono_s();
            }

            int ping_val = (int)rx.ping_ch;
            int anc_val = (rx.flags2 & ASD_FLAG2_ANC_TEST) ? 1 : 0;
            if ((int)rx.on != last_logged_on ||
                (int)rx.output_mode != last_logged_mode ||
                ping_val != last_logged_ping ||
                anc_val != last_logged_anc) {
                last_logged_on = (int)rx.on;
                last_logged_mode = (int)rx.output_mode;
                last_logged_ping = ping_val;
                last_logged_anc = anc_val;
                char smsg[96];
                snprintf(smsg, sizeof(smsg), "on=%u mode=%u ping=%u anc=%u vol=%u",
                         (unsigned)rx.on, (unsigned)rx.output_mode,
                         (unsigned)rx.ping_ch, (unsigned)anc_val, (unsigned)rx.volume);
                log_msg("ask", smsg);
            }

            AsdAsk cp_m = rx;
            if (!(rx.fresh & ASD_FRESH_RPM)) {
                cp_m.rpm = cp_ask_shadow.rpm;
                cp_m.dt_s = cp_ask_shadow.dt_s;
            }
            if (!(rx.fresh & ASD_FRESH_TORQUE)) {
                cp_m.torque_nm = cp_ask_shadow.torque_nm;
                cp_m.dt_torque_s = cp_ask_shadow.dt_torque_s;
            }
            if (!(rx.flags2 & ASD_FLAG2_PEDAL_FRESH)) {
                cp_m.pedal_pct = cp_ask_shadow.pedal_pct;
                cp_m.dt_pedal_ms = cp_ask_shadow.dt_pedal_ms;
            }
            if (!(rx.flags2 & ASD_FLAG2_BOOST_FRESH)) {
                cp_m.boost_002bar = cp_ask_shadow.boost_002bar;
            }
            cp_ask_shadow = cp_m;
            cp_flags_pending |= new_flags;
        }

        double now = now_mono_s();
        uint8_t mode;
        int want_on;
        int wake_ok;
        AsdAsk hb_ask;
        pthread_mutex_lock(&g_mu);
        mode = g_active_mode;
        want_on = g_ask.on ? 1 : 0;
        wake_ok = (g_ask.flags2 & ASD_FLAG2_WAKE_OK) ? 1 : 0;
        hb_ask = g_ask;
        pthread_mutex_unlock(&g_mu);

        /* Native 100 ms SHM keep-alive while client is connected and audio is on
         * (flags=0 refreshes ask_mono_ns without faking fresh RPM/torque). */
        if (client >= 0 && g_smartx_shm && want_on && (now - last_shm_hb_s) >= 0.10) {
            asd_shm_write_ask(g_smartx_shm, &hb_ask, 0u, now_mono_ns());
            last_shm_hb_s = now;
        }

        static double mode5_want_since = 0.0;
        static int mode5_sess_active = 0;
        static int mode5_write_started = 0;
        static int mode5_err_prev = 0;
        static uint32_t mode5_start_blocks = 0u;
        static uint32_t mode5_last_blocks = 0u;
        static double mode5_last_log_s = 0.0;
        static PcmMetrics mode5_metrics;
        if (mode == ASD_OUT_SMARTX_PLUGIN && want_on) {
            if (mode5_want_since == 0.0) mode5_want_since = now;
        } else {
            mode5_want_since = 0.0;
        }

        int plugin_live = 0;
        AsdSmartxStat pst_chk;
        memset(&pst_chk, 0, sizeof(pst_chk));
        if (mode == ASD_OUT_SMARTX_PLUGIN && g_smartx_shm) {
            if (asd_shm_read_stat(g_smartx_shm, &pst_chk) && pst_chk.plugin_mono_ns > 0ull) {
                uint64_t now_ns = now_mono_ns();
                uint64_t age_ns = (now_ns >= pst_chk.plugin_mono_ns) ? (now_ns - pst_chk.plugin_mono_ns) : 0ull;
                if (age_ns <= 1200000000ull && (pst_chk.diag_flags & ASD_SHM_DIAG_PROC_CALLED)) {
                    plugin_live = 1;
                }
            }
        }

        if (mode == ASD_OUT_SMARTX_PLUGIN && want_on && plugin_live) {
            if (!mode5_sess_active) {
                memset(&mode5_metrics, 0, sizeof(mode5_metrics));
                snprintf(mode5_metrics.endpoint, sizeof(mode5_metrics.endpoint),
                         "SMARTX_PLUGIN:%s",
                         pst_chk.instance_name[0] ? pst_chk.instance_name : "BRZ_2");
                mode5_metrics.rate = pst_chk.sample_rate;
                mode5_metrics.channels = pst_chk.channels;
                snprintf(mode5_metrics.format, sizeof(mode5_metrics.format), "F32_PLANAR");
                mode5_metrics.mode = ASD_OUT_SMARTX_PLUGIN;
                mode5_metrics.valid = 1u;
                mode5_start_blocks = pst_chk.mixed_blocks;
                mode5_last_blocks = 0u;
                mode5_last_log_s = now;
                mode5_write_started = 0;
                mode5_err_prev = 0;
                mode5_sess_active = 1;
                {
                    char cmsg[256];
                    snprintf(cmsg, sizeof(cmsg), "mode=5 endpoint=%s", mode5_metrics.endpoint);
                    log_msg("PCM_SOURCE_CREATED", cmsg);
                    log_msg("PCM_ENDPOINT_OPENED", cmsg);
                    snprintf(cmsg, sizeof(cmsg),
                             "mode=5 endpoint=%s rate=%u channels=%u format=F32_PLANAR buf_frames=%u per_frames=%u soft=0",
                             mode5_metrics.endpoint,
                             (unsigned)pst_chk.sample_rate,
                             (unsigned)pst_chk.channels,
                             (unsigned)pst_chk.frame_length,
                             (unsigned)pst_chk.frame_length);
                    log_msg("PCM_FORMAT_NEGOTIATED", cmsg);
                }
            }
            if (pst_chk.instance_name[0]) {
                snprintf(mode5_metrics.endpoint, sizeof(mode5_metrics.endpoint),
                         "SMARTX_PLUGIN:%s", pst_chk.instance_name);
            }
            if (pst_chk.sample_rate > 0u) mode5_metrics.rate = pst_chk.sample_rate;
            if (pst_chk.channels > 0u) mode5_metrics.channels = pst_chk.channels;
            uint32_t delta = (pst_chk.mixed_blocks >= mode5_start_blocks)
                ? (pst_chk.mixed_blocks - mode5_start_blocks)
                : 0u;
            mode5_metrics.frames_written = (uint64_t)delta * (uint64_t)pst_chk.frame_length;
            mode5_metrics.bytes_written = mode5_metrics.frames_written * (uint64_t)mode5_metrics.channels * 4ull;
            int err_now = (pst_chk.diag_flags & (ASD_SHM_DIAG_ORIG_ERR | ASD_SHM_DIAG_NO_STREAMS)) ? 1 : 0;
            if (err_now && !mode5_err_prev) {
                char ex[96];
                mode5_metrics.write_errors++;
                snprintf(ex, sizeof(ex), "source=plugin_shm diag=0x%x rc=%u",
                         (unsigned)pst_chk.diag_flags, (unsigned)pst_chk.last_orig_rc);
                log_pcm_metrics_event("PCM_WRITE_FAILED", &mode5_metrics, ex);
            }
            mode5_err_prev = err_now;
            if (delta > 0u && !mode5_write_started) {
                mode5_write_started = 1;
                log_pcm_metrics_event("PCM_WRITE_STARTED", &mode5_metrics, NULL);
            }
            if ((now - mode5_last_log_s) >= 2.0 && delta > mode5_last_blocks) {
                mode5_last_blocks = delta;
                mode5_last_log_s = now;
                log_pcm_metrics_event("PCM_WRITE_OK", &mode5_metrics, NULL);
            }
        } else if (mode5_sess_active) {
            log_pcm_metrics_event("PCM_CLOSED", &mode5_metrics, "failed=0");
            mode5_sess_active = 0;
            mode5_write_started = 0;
            mode5_err_prev = 0;
        }

        /* ---- ALSA backends: mode 0 (24k overlay), 2 (SmartX 5.1/8ch), 3 (AVB GW5 5.1), 4 (Navi 24k) ---- */
        int mode_is_alsa = (mode == ASD_OUT_SMARTX_OVERLAY ||
                            mode == ASD_OUT_SMARTX_51 ||
                            mode == ASD_OUT_AVB_GW5_51 ||
                            mode == ASD_OUT_SMARTX_NAVI);
        int want_mode5_wake = 0;
        pthread_mutex_lock(&g_mu);
        if (g_active_pcm != NULL && g_active_pcm_mode == ASD_OUT_SMARTX_PLUGIN) {
            want_mode5_wake = (have_alsa && want_on && mode == ASD_OUT_SMARTX_PLUGIN && wake_ok && !plugin_live);
        } else {
            want_mode5_wake = (have_alsa && want_on && mode == ASD_OUT_SMARTX_PLUGIN && wake_ok &&
                               !plugin_live && mode5_want_since > 0.0 && (now - mode5_want_since) >= 0.25);
        }
        pthread_mutex_unlock(&g_mu);
        int want_alsa = (have_alsa && want_on && mode_is_alsa) || want_mode5_wake;
        snd_pcm_t *to_close = NULL;
        PcmMetrics close_metrics;
        memset(&close_metrics, 0, sizeof(close_metrics));
        int close_failed = 0;
        int spawn_open = 0;
        uint8_t spawn_mode = mode;

        pthread_mutex_lock(&g_mu);
        if (g_done_pcm) {
            to_close = g_done_pcm;
            g_done_pcm = NULL;
            close_failed = g_done_failed;
            if (g_last_pcm_metrics.valid) {
                close_metrics = g_last_pcm_metrics;
                g_last_pcm_metrics.valid = 0u;
            }
            if (g_done_failed) g_open.next_try_s = now + 1.0;
        }
        if (g_open.got && !g_active_pcm && !g_done_pcm) {
            if (want_alsa && g_open.mode == mode) {
                g_active_pcm = g_open.got;
                g_active_pcm_mode = g_open.mode;
                g_active_pcm_channels = g_open.channels;
                g_active_pcm_rate = g_open.rate;
                g_active_pcm_buf = g_open.buf_frames;
                g_active_pcm_per = g_open.per_frames;
                snprintf(g_active_pcm_dev, sizeof(g_active_pcm_dev), "%s", g_open.device);
                g_open.got = NULL;
                __atomic_store_n(&g_stop_req, 0, __ATOMIC_RELAXED);
                pthread_cond_signal(&g_cv);
            } else if (!to_close) {
                to_close = g_open.got;
                snprintf(close_metrics.endpoint, sizeof(close_metrics.endpoint), "%s",
                         normalize_endpoint_name(g_open.device));
                close_metrics.rate = (uint32_t)g_open.rate;
                close_metrics.channels = (uint32_t)g_open.channels;
                snprintf(close_metrics.format, sizeof(close_metrics.format), "S16_LE");
                close_metrics.mode = g_open.mode;
                close_metrics.valid = 1u;
                g_open.got = NULL;
            }
        }
        if (g_active_pcm) {
            /* Stop active PCM if turned off, switched to CarPlay, or switched mode */
            int mismatch = (!want_alsa || g_active_pcm_mode != mode);
            __atomic_store_n(&g_stop_req, mismatch, __ATOMIC_RELAXED);
        } else if (want_alsa && !g_open.busy && !g_open.got && !to_close && now >= g_open.next_try_s) {
            g_open.busy = 1;
            spawn_open = 1;
            spawn_mode = mode;
        }
        int alsa_running = (g_active_pcm != NULL && g_active_pcm_mode == mode);
        int open_err = g_open.err;
        double last_moved = g_stat.last_moved_s;
        pthread_mutex_unlock(&g_mu);

        if (to_close) {
            char cex[32];
            g_alsa.drop(to_close);
            g_alsa.close(to_close);
            snprintf(cex, sizeof(cex), "failed=%d", close_failed);
            log_pcm_metrics_event("PCM_CLOSED", &close_metrics, cex);
            log_msg("SmartX PCM closed", NULL);
        }
        if (spawn_open) {
            char smsg[48];
            pthread_t ot;
            snprintf(smsg, sizeof(smsg), "mode=%u", (unsigned)spawn_mode);
            log_msg("PCM_SOURCE_CREATED", smsg);
            if (pthread_create(&ot, NULL, opener_thread, (void *)(uintptr_t)spawn_mode) == 0) {
                pthread_detach(ot);
            } else {
                pthread_mutex_lock(&g_mu);
                g_open.busy = 0;
                g_open.next_try_s = now + 1.0;
                pthread_mutex_unlock(&g_mu);
            }
        }

        /* ---- Fallback backend: CarPlay mix.sock (48 kHz stereo Logic 7) ---- */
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
                    if (cp_ask_shadow.on && cp_ask_shadow.ping_ch >= 1u && cp_ask_shadow.ping_ch <= 8u) {
                        if (cp_ask_shadow.ping_ch != cp_last_ping_ch) {
                            cp_ping_phase = 0.0;
                            cp_ping_sub_phase = 0.0;
                            cp_ping_clock_s = 0.0;
                            cp_last_ping_ch = cp_ask_shadow.ping_ch;
                        }
                        float pvol = (float)cp_ask_shadow.volume / 100.0f;
                        render_ping_block(cp_stereo, ASD20D_BLOCK_48K, 2u, ASD20D_INTERNAL_RATE,
                                          cp_ask_shadow.ping_ch, pvol, &cp_ping_phase,
                                          &cp_ping_sub_phase, &cp_ping_clock_s);
                    } else {
                        cp_last_ping_ch = 0u;
                        asd_dsp_render_48k_stereo_s16(&cp_dsp, cp_stereo, ASD20D_BLOCK_48K);
                    }
                    uint32_t dt_us = (uint32_t)(now_mono_us() - t0);
                    if (!asd_cp_send(&cp_client, cp_stereo, ASD20D_BLOCK_48K)) {
                        g_stat.carplay_ready = 0;
                        break;
                    }
                    g_stat.mixed_blocks = cp_client.sent_blocks;
                    if (!(cp_ask_shadow.on && cp_ask_shadow.ping_ch >= 1u && cp_ask_shadow.ping_ch <= 8u)) {
                        update_meters(&cp_dsp, dt_us);
                    }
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
                __atomic_store_n(&g_stat.rear_pct, 0, __ATOMIC_RELAXED);
                __atomic_store_n(&g_stat.band2_pct, 0, __ATOMIC_RELAXED);
                __atomic_store_n(&g_stat.turbo_pct, 0, __ATOMIC_RELAXED);
                __atomic_store_n(&g_stat.cut_active, 0, __ATOMIC_RELAXED);
                __atomic_store_n(&g_stat.delta_phase, 0, __ATOMIC_RELAXED);
                __atomic_store_n(&g_stat.delta_tq_pct, 0, __ATOMIC_RELAXED);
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
            say.turbo_pct = __atomic_load_n(&g_stat.turbo_pct, __ATOMIC_RELAXED);
            say.rear_pct  = __atomic_load_n(&g_stat.rear_pct, __ATOMIC_RELAXED);
            say.cut_active = __atomic_load_n(&g_stat.cut_active, __ATOMIC_RELAXED);
            say.delta_phase = __atomic_load_n(&g_stat.delta_phase, __ATOMIC_RELAXED);
            say.delta_tq_pct = __atomic_load_n(&g_stat.delta_tq_pct, __ATOMIC_RELAXED);
            say.preset_count = ASD_PRESET_COUNT;
            say.underruns = __atomic_load_n(&g_stat.underruns, __ATOMIC_RELAXED);
            uint32_t rpm_bits = __atomic_load_n(&g_stat.eff_rpm_bits, __ATOMIC_RELAXED);
            memcpy(&say.eff_rpm, &rpm_bits, sizeof(say.eff_rpm));
            say.max_block_us = __atomic_load_n(&g_stat.max_block_us, __ATOMIC_RELAXED);
            say.mixed_blocks = g_stat.mixed_blocks;

            if (mode == ASD_OUT_CARPLAY_MIX) {
                say.state = !want_on ? ASD_ST_CLOSED : (g_stat.carplay_ready ? ASD_ST_RUNNING : ASD_ST_CARPLAY_WAIT);
            } else if (mode == ASD_OUT_SMARTX_PLUGIN) {
                AsdSmartxStat pst;
                if (!want_on) {
                    say.state = ASD_ST_CLOSED;
                } else {
                    int have_pst = (g_smartx_shm && asd_shm_read_stat(g_smartx_shm, &pst) && pst.plugin_mono_ns > 0ull);
                    uint64_t age_ns = 0ull;
                    if (have_pst) {
                        uint64_t now_ns = now_mono_ns();
                        age_ns = (now_ns >= pst.plugin_mono_ns) ? (now_ns - pst.plugin_mono_ns) : 0ull;
                    }
                    if (have_pst && age_ns <= 1000000000ull && (pst.diag_flags & ASD_SHM_DIAG_PROC_CALLED)) {
                        say.realtime = 1u;
                        say.level_pct = pst.level_pct;
                        say.band1_pct = pst.band1_pct;
                        say.band2_pct = pst.band2_pct;
                        say.rear_pct = pst.rear_pct;
                        say.turbo_pct = pst.turbo_pct;
                        say.cut_active = pst.cut_active;
                        say.delta_phase = pst.delta_phase;
                        say.delta_tq_pct = pst.delta_tq_pct;
                        say.eff_rpm = pst.eff_rpm;
                        say.max_block_us = pst.max_block_us;
                        say.mixed_blocks = pst.mixed_blocks;
                        say.state = ASD_ST_RUNNING;
                    } else if (alsa_running) {
                        say.state = (last_moved > 0.0 && now - last_moved > 0.5) ? ASD_ST_STALLED : ASD_ST_RUNNING;
                    } else {
                        if (have_pst) say.realtime = 1u;
                        say.state = ASD_ST_NO_INPUT;
                    }
                }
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
                AsdAsk off_ask = g_ask;
                pthread_mutex_unlock(&g_mu);
                if (g_smartx_shm) asd_shm_write_ask(g_smartx_shm, &off_ask, 1u, now_mono_ns());
                cp_ask_shadow.on = 0;
            }
        }
    }
}
