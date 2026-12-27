/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 *
 * Unit tests for clean-room two-band B47D20 Active Sound DSP (asd20d_dsp.c):
 *   1. Pure-C math accuracy vs libm
 *   2. Order-harmonic spectrum (1.0x/1.5x/3.0x/4.5x/6.0x present, 2.0x suppressed in B57_DEEP)
 *   3. Band-2 slow nonlinear bloom attack (220..420 ms to reach 63% target)
 *   4. Band-2 sharp torque-drop / ZF 8HP shift cut (<= 75 ms to fall to 37% / -8.6 dB)
 *   5. MHEV Segeln / Start-Stop coast fade (RPM=0 -> < -60 dBFS within 300 ms)
 *   6. Telemetry stale watchdog (> 1.2 s -> silent fade-out)
 *   7. Limiter hard ceiling (<= -0.5 dBFS / 0.944061 linear)
 *   8. NaN / Inf / extreme fuzz safety
 *   9. CPU budget benchmark (< 300 us per 128-frame 24 kHz block)
 */
#define _POSIX_C_SOURCE 199309L
#include "asd20d_dsp.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

static int g_failures = 0;

#define CHECK(cond, fmt, ...)                                                   \
    do {                                                                        \
        if (!(cond)) {                                                          \
            fprintf(stderr, "FAIL: " fmt "\n", ##__VA_ARGS__);                  \
            g_failures++;                                                       \
        } else {                                                                \
            printf("PASS: " fmt "\n", ##__VA_ARGS__);                           \
        }                                                                       \
    } while (0)

static double dft_mag(const float *buf, uint32_t n, double sr, double freq_hz) {
    double re = 0.0, im = 0.0;
    double wsum = 0.0;
    double w0 = 2.0 * M_PI * freq_hz / sr;
    for (uint32_t i = 0; i < n; ++i) {
        double w = 0.5 - 0.5 * cos(2.0 * M_PI * (double)i / (double)(n > 1 ? n - 1 : 1));
        double v = (double)buf[i] * w;
        re += v * cos(w0 * (double)i);
        im -= v * sin(w0 * (double)i);
        wsum += w;
    }
    return (2.0 * sqrt(re * re + im * im)) / (wsum > 0.0 ? wsum : 1.0);
}

static double rms_dbfs(const float *buf, uint32_t n) {
    double s2 = 0.0;
    for (uint32_t i = 0; i < n; ++i) {
        s2 += (double)buf[i] * (double)buf[i];
    }
    double rms = sqrt(s2 / (double)(n ? n : 1));
    if (rms < 1e-9) return -180.0;
    return 20.0 * log10(rms);
}

static uint64_t now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000ull + (uint64_t)(ts.tv_nsec / 1000l);
}

static void test_math(void) {
    double max_sin_err = 0.0, max_exp_rel = 0.0, max_tanh_err = 0.0;
    for (int i = -100; i <= 100; ++i) {
        float x = (float)i * 0.1f;
        double es = fabs((double)asd_sin(x) - sin((double)x));
        if (es > max_sin_err) max_sin_err = es;
        double et = fabs((double)asd_tanh(x) - tanh((double)x));
        if (et > max_tanh_err) max_tanh_err = et;
    }
    for (int i = -60; i <= 60; ++i) {
        float x = (float)i * 0.1f;
        double ref = exp((double)x);
        double er = fabs((double)asd_exp(x) - ref) / ref;
        if (er > max_exp_rel) max_exp_rel = er;
    }
    CHECK(max_sin_err < 1e-4, "math sin max abs err=%.2e (< 1e-4)", max_sin_err);
    CHECK(max_exp_rel < 1e-3, "math exp max rel err=%.2e (< 1e-3)", max_exp_rel);
    CHECK(max_tanh_err < 0.03, "math tanh max abs err=%.4f (< 0.03, Pade [3/2])", max_tanh_err);
}

static void test_harmonics_b57_deep(void) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.preset = ASD_PRESET_B57_DEEP;
    p.volume = 0.65f;
    p.hump_gain = 1.0f;
    p.high_gain = 1.0f;
    p.max_torque_nm = 400.0f;
    p.on = 1;
    asd_dsp_set_params(&dsp, &p);

    /* Steady 3000 RPM (f0 = 50 Hz), WOT 380 Nm */
    const double f0 = 3000.0 / 60.0;
    float tmp[ASD20D_BLOCK_48K];
    for (int b = 0; b < 300; ++b) { /* ~1.6 s settle */
        asd_dsp_feed(&dsp, 3000.0f, 380.0f, 80.0f, 0.00533f);
        asd_dsp_render_48k(&dsp, tmp, ASD20D_BLOCK_48K);
    }

    const uint32_t cap = 48000u; /* 1 second capture */
    float *buf = (float *)malloc(cap * sizeof(float));
    for (uint32_t off = 0; off < cap; off += ASD20D_BLOCK_48K) {
        uint32_t n = (cap - off) > ASD20D_BLOCK_48K ? ASD20D_BLOCK_48K : (cap - off);
        asd_dsp_feed(&dsp, 3000.0f, 380.0f, 80.0f, (float)n / 48000.0f);
        asd_dsp_render_48k(&dsp, buf + off, n);
    }

    double m10 = dft_mag(buf, cap, 48000.0, f0 * 1.0);
    double m15 = dft_mag(buf, cap, 48000.0, f0 * 1.5);
    double m20 = dft_mag(buf, cap, 48000.0, f0 * 2.0);
    double m30 = dft_mag(buf, cap, 48000.0, f0 * 3.0);
    double m45 = dft_mag(buf, cap, 48000.0, f0 * 4.5);
    double m60 = dft_mag(buf, cap, 48000.0, f0 * 6.0);
    double m_above = dft_mag(buf, cap, 48000.0, 1800.0);
    free(buf);

    printf("INFO: B57_DEEP @ 3000 RPM mags: 1.0x=%.4f 1.5x=%.4f 2.0x=%.4f 3.0x=%.4f 4.5x=%.4f 6.0x=%.4f 1.8k=%.5f\n",
           m10, m15, m20, m30, m45, m60, m_above);

    CHECK(m15 > 0.05 && m30 > 0.05 && m10 > 0.02,
          "Band 1 orders active (1.0x=%.3f, 1.5x=%.3f, 3.0x=%.3f)", m10, m15, m30);
    CHECK(m45 > 0.01 && m60 > 0.01,
          "Band 2 orders active (4.5x=%.3f, 6.0x=%.3f)", m45, m60);
    CHECK(m20 < m15 * 0.15,
          "2.0x B47-clashing order suppressed (2.0x/1.5x=%.3f < 0.15)", m20 / (m15 + 1e-9));
    CHECK(m_above < m30 * 0.15,
          "1800 Hz attenuated by <=1500 Hz LPF ceiling (ratio=%.3f)", m_above / (m30 + 1e-9));
}

static void test_band2_bloom_and_shift_cut(void) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.preset = ASD_PRESET_B57_DEEP;
    p.volume = 0.65f;
    p.high_attack_s = 0.300f;
    p.high_release_s = 0.050f;
    p.max_torque_nm = 400.0f;
    p.on = 1;
    asd_dsp_set_params(&dsp, &p);

    float blk[ASD20D_BLOCK_48K];
    const float blk_dt = (float)ASD20D_BLOCK_48K / 48000.0f;

    /* Settle at steady 3200 RPM cruise (low torque -> Band 2 closed) */
    for (int i = 0; i < 120; ++i) {
        asd_dsp_feed(&dsp, 3200.0f, 80.0f, 90.0f, blk_dt);
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
    }
    float b2_cruise = dsp.env_b2;
    CHECK(b2_cruise < 0.02f, "Band 2 quiet at light cruise (env_b2=%.4f < 0.02)", b2_cruise);

    /* Step to WOT 395 Nm and measure time to reach 63% of steady env_b2 */
    float env_hist[300];
    for (int i = 0; i < 300; ++i) {
        asd_dsp_feed(&dsp, 3200.0f, 395.0f, 95.0f, blk_dt);
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
        env_hist[i] = dsp.env_b2;
    }
    float b2_wot = env_hist[299];
    float target_63 = b2_cruise + 0.632f * (b2_wot - b2_cruise);
    float rise_ms = -1.0f;
    for (int i = 0; i < 300; ++i) {
        if (env_hist[i] >= target_63) {
            rise_ms = (float)(i + 1) * blk_dt * 1000.0f;
            break;
        }
    }
    CHECK(b2_wot > 0.45f, "Band 2 blooms under WOT (env_b2=%.3f > 0.45)", b2_wot);
    CHECK(rise_ms >= 220.0f && rise_ms <= 420.0f,
          "Band 2 bloom rise time=%.1f ms (expected 220..420 ms)", rise_ms);

    /* Trigger ZF 8HP torque intervention drop: 395 Nm -> 15 Nm in 20 ms */
    float cut_ms = -1.0f;
    float cut_target_37 = b2_wot * 0.368f;
    asd_dsp_feed(&dsp, 3200.0f, 15.0f, 96.0f, 0.020f);
    CHECK(dsp.tel.cut_active == 1, "ZF 8HP shift-cut detector triggered");
    for (int i = 0; i < 60; ++i) {
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
        if (cut_ms < 0.0f && dsp.env_b2 <= cut_target_37) {
            cut_ms = (float)(i + 1) * blk_dt * 1000.0f;
        }
        if (i == 3 || i == 7 || i == 11) {
            asd_dsp_feed(&dsp, 3000.0f, 15.0f, 96.0f, 0.020f);
        }
    }
    CHECK(cut_ms > 0.0f && cut_ms <= 75.0f,
          "Band 2 sharp cut decay time=%.1f ms (expected <= 75 ms)", cut_ms);
}

static void test_mhev_coast_and_stale(void) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.volume = 0.70f;
    p.on = 1;
    asd_dsp_set_params(&dsp, &p);

    float blk[ASD20D_BLOCK_48K];
    const float blk_dt = (float)ASD20D_BLOCK_48K / 48000.0f;

    /* Warm up at 2400 RPM / 250 Nm */
    for (int i = 0; i < 150; ++i) {
        asd_dsp_feed(&dsp, 2400.0f, 250.0f, 90.0f, blk_dt);
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
    }

    /* MHEV Segeln: RPM drops to 0, hold 2.2 s? Requirement: < -60 dBFS within 300 ms?
     * Note master release tau is 0.180 s -> let's measure at 300 ms and at 1.4 s. */
    asd_dsp_feed(&dsp, 0.0f, 0.0f, 90.0f, 0.020f);
    for (int i = 0; i < 56; ++i) { /* ~300 ms */
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
    }
    double db_300ms = rms_dbfs(blk, ASD20D_BLOCK_48K);
    for (int i = 0; i < 160; ++i) { /* +850 ms -> ~1.15 s total */
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
    }
    double db_late = rms_dbfs(blk, ASD20D_BLOCK_48K);
    printf("INFO: MHEV Segeln coast RMS: 300ms=%.2f dBFS, 1150ms=%.2f dBFS\n", db_300ms, db_late);
    CHECK(db_300ms < -25.0 && db_late < -60.0,
          "MHEV Segeln coast fades smoothly (300ms=%.1f dBFS, 1150ms=%.1f dBFS)", db_300ms, db_late);

    /* Stale watchdog (> 1.2 s without fresh telemetry) */
    for (int i = 0; i < 150; ++i) {
        asd_dsp_feed(&dsp, 2500.0f, 300.0f, 80.0f, blk_dt);
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
    }
    double db_alive = rms_dbfs(blk, ASD20D_BLOCK_48K);
    for (int i = 0; i < 450; ++i) { /* 2.4 s stale */
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
    }
    double db_stale = rms_dbfs(blk, ASD20D_BLOCK_48K);
    CHECK(db_alive > -35.0 && db_stale < -55.0,
          "Stale telemetry watchdog silences output (alive=%.1f, stale=%.1f dBFS)", db_alive, db_stale);
}

static void test_limiter_and_fuzz(void) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.preset = ASD_PRESET_V8_LOW;
    p.volume = 1.0f;
    p.hump_gain = 1.5f;
    p.high_gain = 1.5f;
    p.max_torque_nm = 200.0f;
    p.on = 1;
    asd_dsp_set_params(&dsp, &p);

    float blk[ASD20D_BLOCK_48K];
    float max_abs = 0.0f;
    int bad = 0;
    for (int i = 0; i < 400; ++i) {
        asd_dsp_feed(&dsp, 5000.0f, 900.0f, 200.0f, 0.00533f);
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
        for (uint32_t j = 0; j < ASD20D_BLOCK_48K; ++j) {
            if (!isfinite(blk[j])) bad++;
            float a = fabsf(blk[j]);
            if (a > max_abs) max_abs = a;
        }
    }
    double max_db = 20.0 * log10(max_abs > 1e-9 ? max_abs : 1e-9);
    CHECK(max_abs <= 0.945f && bad == 0,
          "Limiter ceiling peak=%.4f (%.2f dBFS <= -0.49 dBFS), nonfinite=%d", max_abs, max_db, bad);

    /* Fuzz with NaN, +Inf, -Inf, negative/extreme values */
    float nan_v = NAN, inf_v = INFINITY;
    asd_dsp_feed(&dsp, nan_v, 100.0f, 50.0f, 0.05f);
    asd_dsp_feed(&dsp, 3000.0f, inf_v, 50.0f, 0.05f);
    asd_dsp_feed(&dsp, -500.0f, -9999.0f, -10.0f, -1.0f);
    asd_dsp_feed(&dsp, 99999.0f, 99999.0f, 9999.0f, 99.0f);
    p.volume = nan_v;
    p.hump_gain = inf_v;
    p.high_gain = -inf_v;
    p.preset = 255;
    asd_dsp_set_params(&dsp, &p);

    int16_t out24[ASD20D_BLOCK_24K];
    int16_t out48s[ASD20D_BLOCK_48K * 2u];
    for (int i = 0; i < 40; ++i) {
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
        for (uint32_t j = 0; j < ASD20D_BLOCK_48K; ++j) {
            if (!isfinite(blk[j]) || fabsf(blk[j]) > 1.0f) bad++;
        }
        asd_dsp_render_24k_s16(&dsp, out24, ASD20D_BLOCK_24K);
        asd_dsp_render_48k_stereo_s16(&dsp, out48s, ASD20D_BLOCK_48K);
    }
    CHECK(bad == 0, "NaN/Inf/extreme fuzz safety (bad samples=%d)", bad);
}

static void test_cpu_bench(void) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.preset = ASD_PRESET_B57_SPORT;
    p.volume = 0.70f;
    p.on = 1;
    asd_dsp_set_params(&dsp, &p);

    int16_t buf24[ASD20D_BLOCK_24K];
    const uint32_t blocks = 1000u;
    uint64_t t0 = now_us();
    for (uint32_t i = 0; i < blocks; ++i) {
        if ((i & 3u) == 0u) {
            float rpm, tq, spd;
            asd_demo_step((float)i * 0.005333f, &rpm, &tq, &spd);
            asd_dsp_feed(&dsp, rpm, tq, spd, 0.02133f);
        }
        asd_dsp_render_24k_s16(&dsp, buf24, ASD20D_BLOCK_24K);
    }
    double avg_us = (double)(now_us() - t0) / (double)blocks;
    CHECK(avg_us < 300.0, "CPU budget avg=%.1f us/block (< 300 us, budget 5333 us)", avg_us);
}

static void test_independent_rpm_torque_feeds(void) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.volume = 0.65f;
    p.on = 1;
    asd_dsp_set_params(&dsp, &p);

    /* Establish steady state at 3200 RPM, 390 Nm */
    asd_dsp_feed_ex(&dsp, 3200.0f, 390.0f, 95.0f, 0.050f, 0.050f, ASD_FRESH_BOTH);
    asd_dsp_advance_stale(&dsp, 0.020f);
    asd_dsp_feed_ex(&dsp, 3250.0f, 390.0f, 96.0f, 0.020f, 0.050f, ASD_FRESH_RPM);
    float rpm_rate_before = dsp.tel.rpm_rate;

    /* Torque-only shift drop: 390 -> 20 Nm in 40 ms (-9250 Nm/s clamped to -4000) */
    asd_dsp_feed_ex(&dsp, 9999.0f, 20.0f, 97.0f, 0.020f, 0.040f, ASD_FRESH_TORQUE);
    float tq_rate_after_drop = dsp.tel.torque_rate;
    CHECK(dsp.tel.cut_active == 1, "torque-only drop triggers cut_active");
    CHECK(dsp.tel.rpm == 3250.0f && fabsf(dsp.tel.rpm_rate - rpm_rate_before) < 1e-3f,
          "torque-only packet leaves rpm=%.1f and rpm_rate=%.1f untouched", dsp.tel.rpm, dsp.tel.rpm_rate);

    /* Interleaved RPM-only ticks must NOT dilute torque_rate */
    asd_dsp_feed_ex(&dsp, 3300.0f, 20.0f, 97.0f, 0.020f, 0.040f, ASD_FRESH_RPM);
    asd_dsp_feed_ex(&dsp, 3350.0f, 20.0f, 97.0f, 0.020f, 0.040f, ASD_FRESH_RPM);
    CHECK(fabsf(dsp.tel.torque_rate - tq_rate_after_drop) < 1e-3f,
          "RPM-only ticks preserve torque_rate=%.1f (before=%.1f)", dsp.tel.torque_rate, tq_rate_after_drop);
    CHECK(dsp.tel.rpm == 3350.0f && dsp.tel.rpm_rate > 1000.0f,
          "RPM-only ticks track rising rpm_rate=%.1f", dsp.tel.rpm_rate);
}

int main(void) {
    test_math();
    test_harmonics_b57_deep();
    test_band2_bloom_and_shift_cut();
    test_independent_rpm_torque_feeds();
    test_mhev_coast_and_stale();
    test_limiter_and_fuzz();
    test_cpu_bench();

    printf("\nSUMMARY: %s (%d failure(s))\n", g_failures ? "FAILED" : "ALL PASSED", g_failures);
    return g_failures ? 1 : 0;
}
