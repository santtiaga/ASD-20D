/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 *
 * Unit tests for clean-room 4-stem G31 SA688 Active Sound DSP v0.2.0:
 *   1. Pure-C math accuracy vs libm
 *   2. Order-harmonic spectrum (1.0x/1.5x/3.0x/4.5x/6.0x, 2.0x suppressed)
 *   3. Band-2 bloom rise (220..420 ms) & sharp ZF 8HP torque-drop cut (<= 75 ms)
 *   4. Independent RPM / torque freshness & dt (no dilution)
 *   5. Predictive pedal lift-off pre-cut + VTG flutter + MHEV MOTOR_AUS gate
 *   6. Spatial stems: right-tweeter turbo (R/L > 3), Logic 7 rear roof (S > M),
 *      in-phase underseat body (M >> S), quieter rear doors, mono safety
 *   7. Discrete 5.1 render channel routing (FL, FR, FC, LFE, RL, RR)
 *   8. MHEV Segeln coast fade, stale watchdog, limiter ceiling, fuzz safety
 *   9. CPU budget (< 300 us/block) for both 24 kHz mono and 48 kHz stereo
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
    double re = 0.0, im = 0.0, wsum = 0.0;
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

static double rms_lin(const float *buf, uint32_t n) {
    double s2 = 0.0;
    for (uint32_t i = 0; i < n; ++i) s2 += (double)buf[i] * (double)buf[i];
    return sqrt(s2 / (double)(n ? n : 1));
}

static double rms_dbfs(const float *buf, uint32_t n) {
    double r = rms_lin(buf, n);
    if (r < 1e-9) return -180.0;
    return 20.0 * log10(r);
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
    p.on = 1u;
    asd_dsp_set_params(&dsp, &p);

    const double f0 = 3000.0 / 60.0;
    float tmp[ASD20D_BLOCK_48K];
    for (int b = 0; b < 300; ++b) {
        asd_dsp_feed(&dsp, 3000.0f, 380.0f, 80.0f, 0.00533f);
        asd_dsp_render_48k(&dsp, tmp, ASD20D_BLOCK_48K);
    }

    const uint32_t cap = 48000u;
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

    CHECK(m15 > 0.05 && m30 > 0.05 && m10 > 0.02,
          "Band 1 orders active (1.0x=%.3f, 1.5x=%.3f, 3.0x=%.3f)", m10, m15, m30);
    CHECK(m45 > 0.01 && m60 > 0.004 && m60 < m45,
          "Band 2 dark orders active (4.5x=%.3f, 6.0x=%.3f < 4.5x)", m45, m60);
    CHECK(m20 < m15 * 0.15,
          "2.0x B47-clashing order suppressed (2.0x/1.5x=%.3f < 0.15)", m20 / (m15 + 1e-9));
    CHECK(m_above < m30 * 0.25,
          "Mono 1800 Hz restrained vs 3.0x (ratio=%.3f)", m_above / (m30 + 1e-9));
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
    p.auto_drive_mode = 0u;
    p.on = 1u;
    asd_dsp_set_params(&dsp, &p);

    float blk[ASD20D_BLOCK_48K];
    const float blk_dt = (float)ASD20D_BLOCK_48K / 48000.0f;

    for (int i = 0; i < 120; ++i) {
        asd_dsp_feed(&dsp, 3200.0f, 80.0f, 90.0f, blk_dt);
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
    }
    float b2_cruise = dsp.env_b2;
    CHECK(b2_cruise < 0.02f, "Band 2 quiet at light cruise (env_b2=%.4f < 0.02)", b2_cruise);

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
        if (env_hist[i] >= target_63) { rise_ms = (float)(i + 1) * blk_dt * 1000.0f; break; }
    }
    CHECK(b2_wot > 0.45f, "Band 2 blooms under WOT (env_b2=%.3f > 0.45)", b2_wot);
    CHECK(rise_ms >= 220.0f && rise_ms <= 420.0f, "Band 2 bloom rise time=%.1f ms (220..420 ms)", rise_ms);

    float cut_ms = -1.0f;
    float cut_target_37 = b2_wot * 0.368f;
    asd_dsp_feed(&dsp, 3200.0f, 15.0f, 96.0f, 0.020f);
    CHECK(dsp.tel.cut_active == 1, "ZF 8HP shift-cut detector triggered");
    for (int i = 0; i < 60; ++i) {
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
        if (cut_ms < 0.0f && dsp.env_b2 <= cut_target_37) cut_ms = (float)(i + 1) * blk_dt * 1000.0f;
        if (i == 3 || i == 7 || i == 11) asd_dsp_feed(&dsp, 3000.0f, 15.0f, 96.0f, 0.020f);
    }
    CHECK(cut_ms > 0.0f && cut_ms <= 75.0f, "Band 2 sharp cut decay time=%.1f ms (<= 75 ms)", cut_ms);
}

static void test_independent_rpm_torque_and_predictive(void) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.volume = 0.65f;
    p.on = 1u;
    asd_dsp_set_params(&dsp, &p);

    asd_dsp_feed_ex(&dsp, 3200.0f, 390.0f, 95.0f, 0.050f, 0.050f, ASD_FRESH_BOTH);
    asd_dsp_advance_stale(&dsp, 0.020f);
    asd_dsp_feed_ex(&dsp, 3250.0f, 390.0f, 96.0f, 0.020f, 0.050f, ASD_FRESH_RPM);
    float rpm_rate_before = dsp.tel.rpm_rate;

    asd_dsp_feed_ex(&dsp, 9999.0f, 20.0f, 97.0f, 0.020f, 0.040f, ASD_FRESH_TORQUE);
    float tq_rate_after_drop = dsp.tel.torque_rate;
    CHECK(dsp.tel.cut_active == 1, "torque-only drop triggers cut_active");
    CHECK(dsp.tel.rpm == 3250.0f && fabsf(dsp.tel.rpm_rate - rpm_rate_before) < 1e-3f,
          "torque-only packet leaves rpm=%.1f and rpm_rate=%.1f untouched", dsp.tel.rpm, dsp.tel.rpm_rate);

    asd_dsp_feed_ex(&dsp, 3300.0f, 20.0f, 97.0f, 0.020f, 0.040f, ASD_FRESH_RPM);
    asd_dsp_feed_ex(&dsp, 3350.0f, 20.0f, 97.0f, 0.020f, 0.040f, ASD_FRESH_RPM);
    CHECK(fabsf(dsp.tel.torque_rate - tq_rate_after_drop) < 1e-3f,
          "RPM-only ticks preserve torque_rate=%.1f", dsp.tel.torque_rate);

    /* Predictive pedal lift-off BEFORE torque drops */
    asd_dsp_init(&dsp);
    asd_dsp_set_params(&dsp, &p);
    asd_dsp_feed(&dsp, 3400.0f, 380.0f, 95.0f, 0.050f);
    asd_dsp_feed_predictive(&dsp, 85.0f, 0.050f, 1.6f, 3, ASD_MODE_SPORT, 3u,
                            ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
    asd_dsp_advance_stale(&dsp, 0.030f);
    asd_dsp_feed_predictive(&dsp, 0.0f, 0.030f, 1.5f, 3, ASD_MODE_SPORT, 3u,
                            ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
    CHECK(dsp.tel.cut_active == 1, "predictive pedal lift-off triggers cut_active before torque drops");
    CHECK(dsp.flutter_env > 0.5f, "high-boost pedal lift triggers VTG flutter (env=%.2f)", dsp.flutter_env);

    /* MHEV MOTOR_AUS (engine_run == 1) forces immediate silence even with nonzero RPM */
    float blk[ASD20D_BLOCK_48K];
    asd_dsp_feed_predictive(&dsp, 0.0f, 0.030f, 0.0f, 3, ASD_MODE_COMFORT, 1u, ASD_FLAG2_PEDAL_FRESH);
    for (int i = 0; i < 260; ++i) asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
    CHECK(rms_dbfs(blk, ASD20D_BLOCK_48K) < -60.0,
          "MHEV MOTOR_AUS silences output (%.1f dBFS < -60)", rms_dbfs(blk, ASD20D_BLOCK_48K));
}

static void measure_stem_lr(int stem, double *l_rms, double *r_rms, double *mid_rms, double *side_rms) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.preset = ASD_PRESET_B57_SPORT;
    p.volume = 0.70f;
    p.logic7_matrix = 1u;
    p.auto_drive_mode = 0u;
    p.on = 1u;
    asd_dsp_set_params(&dsp, &p);

    const uint32_t settle = 180u;
    const uint32_t cap = 4800u; /* 100 ms */
    float lr[ASD20D_BLOCK_48K * 2u];
    for (uint32_t i = 0; i < settle; ++i) {
        asd_dsp_feed(&dsp, 3300.0f, 390.0f, 95.0f, 0.00533f);
        asd_dsp_feed_predictive(&dsp, 92.0f, 0.00533f, 1.85f, 3, ASD_MODE_SPORT, 3u,
                                ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
        asd_dsp_render_stem_stereo_f32(&dsp, lr, ASD20D_BLOCK_48K, stem);
    }
    double l2 = 0.0, r2 = 0.0, m2 = 0.0, s2 = 0.0;
    uint32_t done = 0;
    while (done < cap) {
        uint32_t n = (cap - done) > ASD20D_BLOCK_48K ? ASD20D_BLOCK_48K : (cap - done);
        asd_dsp_feed(&dsp, 3300.0f, 390.0f, 95.0f, (float)n / 48000.0f);
        asd_dsp_feed_predictive(&dsp, 92.0f, (float)n / 48000.0f, 1.85f, 3, ASD_MODE_SPORT, 3u,
                                ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
        asd_dsp_render_stem_stereo_f32(&dsp, lr, n, stem);
        for (uint32_t j = 0; j < n; ++j) {
            double l = lr[j * 2u];
            double r = lr[j * 2u + 1u];
            double m = 0.5 * (l + r);
            double s = 0.5 * (l - r);
            l2 += l * l; r2 += r * r; m2 += m * m; s2 += s * s;
        }
        done += n;
    }
    *l_rms = sqrt(l2 / cap);
    *r_rms = sqrt(r2 / cap);
    *mid_rms = sqrt(m2 / cap);
    *side_rms = sqrt(s2 / cap);
}

static void test_spatial_stems_and_51(void) {
    double l, r, m, s;

    /* Stem 1: underseat body strictly in-phase (Mid >> Side) */
    measure_stem_lr(1, &l, &r, &m, &s);
    CHECK(m > 0.05 && s < m * 0.01, "Stem 1 body strictly in-phase (Mid=%.4f Side=%.6f)", m, s);

    /* Stem 2: warm baritone rear doors active and rear-steered */
    double rd_l, rd_r, rd_m, rd_s;
    measure_stem_lr(2, &rd_l, &rd_r, &rd_m, &rd_s);
    double rf_l, rf_r, rf_m, rf_s;
    measure_stem_lr(3, &rf_l, &rf_r, &rf_m, &rf_s);
    CHECK(rd_l > 0.01 && rd_s > 0.005, "Stem 2 warm rear doors active & steered (rd_L=%.4f rd_S=%.4f)", rd_l, rd_s);

    /* Stem 3: Logic 7 rear roof exhaust steering (Side > Mid!) */
    CHECK(rf_s > rf_m * 1.5, "Stem 3 Logic 7 rear steering (Side=%.4f > 1.5 * Mid=%.4f)", rf_s, rf_m);

    /* Stem 4: Quiet right-tweeter turbo/intake (R / L > 3.0 and much quieter than body) */
    double tb_l, tb_r, tb_m, tb_s;
    measure_stem_lr(4, &tb_l, &tb_r, &tb_m, &tb_s);
    CHECK(tb_r > 0.001 && tb_r < m * 0.25 && (tb_r / (tb_l + 1e-9)) > 3.0,
          "Stem 4 quiet right-tweeter turbo (R/L=%.2f > 3.0, R=%.4f < 0.25*body=%.4f, L=%.4f)",
          tb_r / (tb_l + 1e-9), tb_r, m * 0.25, tb_l);

    /* Mono safety: 24 kHz mono render stays loud under WOT (no anti-phase cancellation) */
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.volume = 0.70f; p.on = 1u;
    asd_dsp_set_params(&dsp, &p);
    int16_t mono24[ASD20D_BLOCK_24K];
    for (int i = 0; i < 200; ++i) {
        asd_dsp_feed(&dsp, 3300.0f, 390.0f, 95.0f, 0.00533f);
        asd_dsp_render_24k_s16(&dsp, mono24, ASD20D_BLOCK_24K);
    }
    double ms2 = 0.0;
    for (uint32_t i = 0; i < ASD20D_BLOCK_24K; ++i) {
        double v = mono24[i] / 32768.0; ms2 += v * v;
    }
    double mono_db = 20.0 * log10(sqrt(ms2 / ASD20D_BLOCK_24K) + 1e-9);
    CHECK(mono_db > -25.0, "Mono 24k render has no cancellation (%.1f dBFS > -25)", mono_db);

    /* Discrete 5.1 render verification */
    asd_dsp_init(&dsp);
    p.preset = ASD_PRESET_B57_SPORT; p.hump_gain = 0.0f; p.high_gain = 0.0f; p.rear_door_gain = 0.0f; p.turbo_right_gain = 1.2f;
    asd_dsp_set_params(&dsp, &p);
    int16_t s51[ASD20D_BLOCK_48K * 6u];
    for (int i = 0; i < 160; ++i) {
        asd_dsp_feed(&dsp, 3300.0f, 390.0f, 95.0f, 0.00533f);
        asd_dsp_feed_predictive(&dsp, 92.0f, 0.00533f, 1.9f, 3, ASD_MODE_SPORT, 3u,
                                ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
        asd_dsp_render_48k_51_s16(&dsp, s51, ASD20D_BLOCK_48K);
    }
    double fl2 = 0.0, fr2 = 0.0, fc2 = 0.0;
    for (uint32_t i = 0; i < ASD20D_BLOCK_48K; ++i) {
        double fl = s51[i * 6 + 0] / 32768.0;
        double fr = s51[i * 6 + 1] / 32768.0;
        double fc = s51[i * 6 + 2] / 32768.0;
        fl2 += fl * fl; fr2 += fr * fr; fc2 += fc * fc;
    }
    CHECK(fr2 > fl2 * 10.0 && fr2 > fc2 * 4.0,
          "5.1 turbo routed to FR (FR=%.4f > FL=%.4f, FC=%.4f)", sqrt(fr2 / ASD20D_BLOCK_48K), sqrt(fl2 / ASD20D_BLOCK_48K), sqrt(fc2 / ASD20D_BLOCK_48K));

    /* Check full 4-stem 5.1 low-heavy balance (LFE > FL/FR > FC, RL/RR active) */
    asd_dsp_init(&dsp);
    p.hump_gain = 1.10f; p.high_gain = 0.85f; p.rear_door_gain = 0.75f; p.turbo_right_gain = 0.35f;
    asd_dsp_set_params(&dsp, &p);
    for (int i = 0; i < 180; ++i) {
        asd_dsp_feed(&dsp, 3300.0f, 390.0f, 95.0f, 0.00533f);
        asd_dsp_render_48k_51_s16(&dsp, s51, ASD20D_BLOCK_48K);
    }
    fl2 = 0.0; fr2 = 0.0; fc2 = 0.0;
    double lfe2 = 0.0, rl2 = 0.0, rr2 = 0.0;
    for (uint32_t i = 0; i < ASD20D_BLOCK_48K; ++i) {
        double fl = s51[i * 6 + 0] / 32768.0;
        double fr = s51[i * 6 + 1] / 32768.0;
        double fc = s51[i * 6 + 2] / 32768.0;
        double lfe = s51[i * 6 + 3] / 32768.0;
        double rl = s51[i * 6 + 4] / 32768.0;
        double rr = s51[i * 6 + 5] / 32768.0;
        fl2 += fl * fl; fr2 += fr * fr; fc2 += fc * fc;
        lfe2 += lfe * lfe; rl2 += rl * rl; rr2 += rr * rr;
    }
    double r_fl = sqrt(fl2 / ASD20D_BLOCK_48K);
    double r_fr = sqrt(fr2 / ASD20D_BLOCK_48K);
    double r_fc = sqrt(fc2 / ASD20D_BLOCK_48K);
    double r_lfe = sqrt(lfe2 / ASD20D_BLOCK_48K);
    double r_rl = sqrt(rl2 / ASD20D_BLOCK_48K);
    double r_rr = sqrt(rr2 / ASD20D_BLOCK_48K);
    CHECK(r_lfe > r_fl && r_lfe > r_fr && r_fl > r_fc && r_fr > r_fc && r_rl > 0.02 && r_rr > 0.02,
          "5.1 low-heavy balance (LFE=%.4f > FL=%.4f/FR=%.4f > FC=%.4f, RL=%.4f RR=%.4f)",
          r_lfe, r_fl, r_fr, r_fc, r_rl, r_rr);
}

static void test_mhev_stale_limiter_fuzz(void) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.volume = 0.70f; p.on = 1u;
    asd_dsp_set_params(&dsp, &p);
    float blk[ASD20D_BLOCK_48K];
    const float blk_dt = (float)ASD20D_BLOCK_48K / 48000.0f;

    for (int i = 0; i < 150; ++i) {
        asd_dsp_feed(&dsp, 2400.0f, 250.0f, 90.0f, blk_dt);
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
    }
    asd_dsp_feed(&dsp, 0.0f, 0.0f, 90.0f, 0.020f);
    for (int i = 0; i < 216; ++i) asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
    CHECK(rms_dbfs(blk, ASD20D_BLOCK_48K) < -60.0, "MHEV Segeln coast silent (%.1f dBFS)", rms_dbfs(blk, ASD20D_BLOCK_48K));

    for (int i = 0; i < 150; ++i) {
        asd_dsp_feed(&dsp, 2500.0f, 300.0f, 80.0f, blk_dt);
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
    }
    for (int i = 0; i < 450; ++i) asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
    CHECK(rms_dbfs(blk, ASD20D_BLOCK_48K) < -55.0, "Stale watchdog silences output (%.1f dBFS)", rms_dbfs(blk, ASD20D_BLOCK_48K));

    p.preset = ASD_PRESET_V8_LOW; p.volume = 1.0f; p.hump_gain = 1.5f; p.high_gain = 1.5f; p.turbo_right_gain = 1.5f; p.max_torque_nm = 200.0f;
    asd_dsp_set_params(&dsp, &p);
    float max_abs = 0.0f;
    int bad = 0;
    for (int i = 0; i < 400; ++i) {
        asd_dsp_feed(&dsp, 5000.0f, 900.0f, 200.0f, 0.00533f);
        asd_dsp_render_48k(&dsp, blk, ASD20D_BLOCK_48K);
        for (uint32_t j = 0; j < ASD20D_BLOCK_48K; ++j) {
            if (!isfinite(blk[j])) bad++;
            float a = fabsf(blk[j]); if (a > max_abs) max_abs = a;
        }
    }
    CHECK(max_abs <= 0.945f && bad == 0, "Limiter ceiling peak=%.4f (<= 0.945), bad=%d", max_abs, bad);

    float nan_v = NAN, inf_v = INFINITY;
    asd_dsp_feed(&dsp, nan_v, inf_v, -inf_v, -1.0f);
    asd_dsp_feed_predictive(&dsp, nan_v, -1.0f, inf_v, 99, 99, 99, 0xFF);
    int16_t s16[ASD20D_BLOCK_48K * 2u];
    for (int i = 0; i < 20; ++i) asd_dsp_render_48k_stereo_s16(&dsp, s16, ASD20D_BLOCK_48K);
    CHECK(bad == 0, "NaN/Inf/extreme fuzz safety");
}

static void test_cpu_bench(void) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = dsp.params;
    p.preset = ASD_PRESET_B57_SPORT; p.volume = 0.70f; p.logic7_matrix = 1u; p.on = 1u;
    asd_dsp_set_params(&dsp, &p);

    int16_t buf24[ASD20D_BLOCK_24K];
    int16_t buf48s[ASD20D_BLOCK_48K * 2u];
    const uint32_t blocks = 1000u;

    uint64_t t0 = now_us();
    for (uint32_t i = 0; i < blocks; ++i) {
        if ((i & 3u) == 0u) {
            float rpm, tq, spd, ped, bst; int8_t g;
            asd_demo_step_ex((float)i * 0.005333f, &rpm, &tq, &spd, &ped, &bst, &g);
            asd_dsp_feed(&dsp, rpm, tq, spd, 0.02133f);
            asd_dsp_feed_predictive(&dsp, ped, 0.02133f, bst, g, ASD_MODE_SPORT, rpm > 0 ? 3 : 1, 3);
        }
        asd_dsp_render_24k_s16(&dsp, buf24, ASD20D_BLOCK_24K);
    }
    double avg_m = (double)(now_us() - t0) / (double)blocks;

    uint64_t t1 = now_us();
    for (uint32_t i = 0; i < blocks; ++i) {
        if ((i & 3u) == 0u) {
            float rpm, tq, spd, ped, bst; int8_t g;
            asd_demo_step_ex((float)i * 0.005333f, &rpm, &tq, &spd, &ped, &bst, &g);
            asd_dsp_feed(&dsp, rpm, tq, spd, 0.02133f);
            asd_dsp_feed_predictive(&dsp, ped, 0.02133f, bst, g, ASD_MODE_SPORT, rpm > 0 ? 3 : 1, 3);
        }
        asd_dsp_render_48k_stereo_s16(&dsp, buf48s, ASD20D_BLOCK_48K);
    }
    double avg_s = (double)(now_us() - t1) / (double)blocks;

    CHECK(avg_m < 300.0 && avg_s < 300.0,
          "CPU budget mono=%.1f us/blk, stereo=%.1f us/blk (< 300 us)", avg_m, avg_s);
}

static void test_delta_req_vs_actual(void) {
    AsdDsp dsp;
    AsdParams p;
    /* 1) SPOOL: high pedal request while actual torque/boost still lag behind */
    asd_dsp_init(&dsp);
    p = dsp.params; p.preset = ASD_PRESET_B57_SPORT; p.volume = 0.70f; p.on = 1u;
    asd_dsp_set_params(&dsp, &p);
    asd_dsp_feed(&dsp, 2200.0f, 120.0f, 55.0f, 0.050f);
    asd_dsp_feed_predictive(&dsp, 88.0f, 0.050f, 0.35f, 3, ASD_MODE_SPORT, 3u,
                            ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
    CHECK(dsp.tel.delta_phase == ASD_PHASE_SPOOL && dsp.tel.delta_tq_nm > 100.0f,
          "Delta SPOOL detected (phase=%u dtq=%.1f Nm)", dsp.tel.delta_phase, dsp.tel.delta_tq_nm);

    /* 2) ON-TARGET: actual torque matches pedal request */
    asd_dsp_feed(&dsp, 2600.0f, 355.0f, 70.0f, 0.050f);
    asd_dsp_feed_predictive(&dsp, 88.0f, 0.050f, 1.75f, 3, ASD_MODE_SPORT, 3u,
                            ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
    CHECK(dsp.tel.delta_phase == ASD_PHASE_ON_TARGET,
          "Delta ON_TARGET detected (phase=%u dtq=%.1f Nm)", dsp.tel.delta_phase, dsp.tel.delta_tq_nm);

    /* 3) SHIFT_CUT: foot stays planted (>45%) while ZF 8HP cuts torque -> shift_thump fires */
    asd_dsp_feed(&dsp, 3600.0f, 380.0f, 92.0f, 0.050f);
    asd_dsp_feed_predictive(&dsp, 90.0f, 0.050f, 1.80f, 3, ASD_MODE_SPORT, 3u,
                            ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
    asd_dsp_feed_ex(&dsp, 3600.0f, 20.0f, 93.0f, 0.040f, 0.040f, ASD_FRESH_TORQUE);
    CHECK(dsp.tel.delta_phase == ASD_PHASE_SHIFT_CUT && dsp.shift_thump_env > 0.5f,
          "Delta SHIFT_CUT + shift_thump (phase=%u thump=%.2f)", dsp.tel.delta_phase, dsp.shift_thump_env);

    /* 4) LIFT_OFF: pedal abruptly lifted from high boost -> flutter fires, NO shift_thump */
    asd_dsp_init(&dsp);
    asd_dsp_set_params(&dsp, &p);
    asd_dsp_feed(&dsp, 3400.0f, 370.0f, 95.0f, 0.050f);
    asd_dsp_feed_predictive(&dsp, 85.0f, 0.050f, 1.70f, 3, ASD_MODE_SPORT, 3u,
                            ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
    asd_dsp_advance_stale(&dsp, 0.030f);
    asd_dsp_feed_predictive(&dsp, 0.0f, 0.030f, 1.60f, 3, ASD_MODE_SPORT, 3u,
                            ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
    CHECK(dsp.tel.delta_phase == ASD_PHASE_LIFT_OFF && dsp.flutter_env > 0.4f && dsp.shift_thump_env == 0.0f,
          "Delta LIFT_OFF + flutter without thump (phase=%u flt=%.2f thump=%.2f)",
          dsp.tel.delta_phase, dsp.flutter_env, dsp.shift_thump_env);
}

static void test_straight_pipe_and_clean_decay(void) {
    AsdDsp dsp_st, dsp_sp;
    asd_dsp_init(&dsp_st);
    asd_dsp_init(&dsp_sp);
    AsdParams p = dsp_st.params;
    p.preset = ASD_PRESET_B57_DEEP;
    p.volume = 0.65f;
    p.max_torque_nm = 528.0f;
    p.auto_drive_mode = 0u;
    p.logic7_matrix = 1u;
    p.on = 1u;
    p.straight_pipe = 0u;
    asd_dsp_set_params(&dsp_st, &p);
    p.straight_pipe = 1u;
    asd_dsp_set_params(&dsp_sp, &p);

    int16_t s51_st[ASD20D_BLOCK_48K * 6u];
    int16_t s51_sp[ASD20D_BLOCK_48K * 6u];
    for (int i = 0; i < 200; ++i) {
        asd_dsp_feed(&dsp_st, 2400.0f, 500.0f, 80.0f, 0.00533f);
        asd_dsp_feed_predictive(&dsp_st, 95.0f, 0.00533f, 2.20f, 3, ASD_MODE_SPORT, 3u,
                                ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
        asd_dsp_render_48k_51_s16(&dsp_st, s51_st, ASD20D_BLOCK_48K);

        asd_dsp_feed(&dsp_sp, 2400.0f, 500.0f, 80.0f, 0.00533f);
        asd_dsp_feed_predictive(&dsp_sp, 95.0f, 0.00533f, 2.25f, 3, ASD_MODE_SPORT, 3u,
                                ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
        asd_dsp_render_48k_51_s16(&dsp_sp, s51_sp, ASD20D_BLOCK_48K);
    }

    double rl_st = 0.0, rr_st = 0.0;
    double fl_sp = 0.0, fr_sp = 0.0, fc_sp = 0.0, lfe_sp = 0.0, rl_sp = 0.0, rr_sp = 0.0;
    for (uint32_t i = 0; i < ASD20D_BLOCK_48K; ++i) {
        double v;
        v = s51_st[i * 6 + 4] / 32768.0; rl_st += v * v;
        v = s51_st[i * 6 + 5] / 32768.0; rr_st += v * v;
        v = s51_sp[i * 6 + 0] / 32768.0; fl_sp += v * v;
        v = s51_sp[i * 6 + 1] / 32768.0; fr_sp += v * v;
        v = s51_sp[i * 6 + 2] / 32768.0; fc_sp += v * v;
        v = s51_sp[i * 6 + 3] / 32768.0; lfe_sp += v * v;
        v = s51_sp[i * 6 + 4] / 32768.0; rl_sp += v * v;
        v = s51_sp[i * 6 + 5] / 32768.0; rr_sp += v * v;
    }
    rl_st = sqrt(rl_st / ASD20D_BLOCK_48K);
    rr_st = sqrt(rr_st / ASD20D_BLOCK_48K);
    fl_sp = sqrt(fl_sp / ASD20D_BLOCK_48K);
    fr_sp = sqrt(fr_sp / ASD20D_BLOCK_48K);
    fc_sp = sqrt(fc_sp / ASD20D_BLOCK_48K);
    lfe_sp = sqrt(lfe_sp / ASD20D_BLOCK_48K);
    rl_sp = sqrt(rl_sp / ASD20D_BLOCK_48K);
    rr_sp = sqrt(rr_sp / ASD20D_BLOCK_48K);

    CHECK(rl_sp >= rl_st * 1.15 && rr_sp >= rr_st * 1.15,
          "Straight-pipe rear boost (RL=%.4f vs %.4f, RR=%.4f vs %.4f)", rl_sp, rl_st, rr_sp, rr_st);
    CHECK(lfe_sp > fl_sp && lfe_sp > fr_sp && fl_sp > fc_sp && fr_sp > fc_sp,
          "Straight-pipe 5.1 balance (LFE=%.4f > FL=%.4f/FR=%.4f > FC=%.4f)", lfe_sp, fl_sp, fr_sp, fc_sp);

    /* Measure pre-lift vs post-lift 700..2200 Hz whistle energy (must decay cleanly, zero piuiii spike) */
    const uint32_t win = 2048u;
    float *buf_pre = (float *)malloc(win * sizeof(float));
    float *buf_post = (float *)malloc(win * sizeof(float));
    for (uint32_t off = 0; off < win; off += ASD20D_BLOCK_48K) {
        uint32_t n = (win - off) > ASD20D_BLOCK_48K ? ASD20D_BLOCK_48K : (win - off);
        asd_dsp_feed(&dsp_sp, 2400.0f, 500.0f, 80.0f, (float)n / 48000.0f);
        asd_dsp_feed_predictive(&dsp_sp, 95.0f, (float)n / 48000.0f, 2.25f, 3, ASD_MODE_SPORT, 3u,
                                ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
        asd_dsp_render_48k(&dsp_sp, buf_pre + off, n);
    }
    double f0 = 2400.0 / 60.0;
    double m15 = dft_mag(buf_pre, win, 48000.0, f0 * 1.5);
    double hf_pre = 0.0;
    for (int f = 2600; f <= 5000; f += 200) hf_pre += dft_mag(buf_pre, win, 48000.0, (double)f);
    double pre_whistle = 0.0;
    for (int f = 700; f <= 2200; f += 100) {
        double m = dft_mag(buf_pre, win, 48000.0, (double)f);
        if (m > pre_whistle) pre_whistle = m;
    }

    /* Abrupt throttle lift-off */
    asd_dsp_feed(&dsp_sp, 1200.0f, 0.0f, 75.0f, 0.025f);
    asd_dsp_feed_predictive(&dsp_sp, 0.0f, 0.025f, 0.10f, 3, ASD_MODE_SPORT, 3u,
                            ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
    double max_post_whistle = 0.0;
    for (int seg = 0; seg < 6; ++seg) {
        for (uint32_t off = 0; off < win; off += ASD20D_BLOCK_48K) {
            uint32_t n = (win - off) > ASD20D_BLOCK_48K ? ASD20D_BLOCK_48K : (win - off);
            asd_dsp_render_48k(&dsp_sp, buf_post + off, n);
        }
        for (int f = 700; f <= 2200; f += 100) {
            double m = dft_mag(buf_post, win, 48000.0, (double)f);
            if (m > max_post_whistle) max_post_whistle = m;
        }
    }
    free(buf_pre);
    free(buf_post);

    CHECK(max_post_whistle <= pre_whistle * 1.05,
          "Straight-pipe lift-off clean decay (maxPostW=%.5f <= preW=%.5f)", max_post_whistle, pre_whistle);
    CHECK((hf_pre / (m15 + 1e-9)) < 0.05,
          "Straight-pipe low HF hiss (>2.6 kHz sum / 1.5x = %.4f < 0.05)", hf_pre / (m15 + 1e-9));
}

static void test_b47_warm_preset(void) {
    CHECK(ASD_PRESET_COUNT == 5 && ASD_PRESET_B47_WARM == 4,
          "ASD_PRESET_B47_WARM enum (count=%d id=%d)", ASD_PRESET_COUNT, ASD_PRESET_B47_WARM);

    for (uint8_t sp = 0; sp <= 1; ++sp) {
        AsdDsp dsp;
        asd_dsp_init(&dsp);
        AsdParams p = dsp.params;
        p.preset = ASD_PRESET_B47_WARM;
        p.volume = 0.70f;
        p.hump_gain = 1.10f;
        p.high_gain = 0.85f;
        p.rear_door_gain = 0.75f;
        p.turbo_right_gain = 0.35f;
        p.max_torque_nm = 528.0f;
        p.logic7_matrix = 1u;
        p.auto_drive_mode = 0u;
        p.straight_pipe = sp;
        p.on = 1u;
        asd_dsp_set_params(&dsp, &p);

        int16_t s51[ASD20D_BLOCK_48K * 6u];
        int clipped = 0;
        for (int i = 0; i < 180; ++i) {
            asd_dsp_feed(&dsp, 2600.0f, 510.0f, 85.0f, 0.00533f);
            asd_dsp_feed_predictive(&dsp, 90.0f, 0.00533f, 2.15f, 3, ASD_MODE_SPORT, 3u,
                                    ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
            asd_dsp_render_48k_51_s16(&dsp, s51, ASD20D_BLOCK_48K);
            for (uint32_t j = 0; j < ASD20D_BLOCK_48K * 6u; ++j) {
                if (s51[j] == -32768 || s51[j] == 32767) clipped++;
            }
        }
        double lfe2 = 0.0, fr2 = 0.0, fc2 = 0.0;
        for (uint32_t i = 0; i < ASD20D_BLOCK_48K; ++i) {
            double fr = s51[i * 6 + 1] / 32768.0;
            double fc = s51[i * 6 + 2] / 32768.0;
            double lfe = s51[i * 6 + 3] / 32768.0;
            lfe2 += lfe * lfe; fr2 += fr * fr; fc2 += fc * fc;
        }
        double r_lfe = sqrt(lfe2 / ASD20D_BLOCK_48K);
        double r_fr = sqrt(fr2 / ASD20D_BLOCK_48K);
        double r_fc = sqrt(fc2 / ASD20D_BLOCK_48K);
        CHECK(!clipped && asd_isfinite(dsp.last_peak) && r_lfe > 0.04 && r_lfe > r_fr && r_lfe > r_fc,
              "B47_WARM sp=%u balance (LFE=%.4f FR=%.4f FC=%.4f)", (unsigned)sp, r_lfe, r_fr, r_fc);
        CHECK(dsp.last_turbo_rms < dsp.last_b1_rms * 0.25f,
              "B47_WARM sp=%u quiet turbo (turbo=%.4f < 0.25*body=%.4f)",
              (unsigned)sp, dsp.last_turbo_rms, dsp.last_b1_rms * 0.25f);
    }
}

static void test_anc_b47_antiphase_idle(void) {
    AsdDsp dsp;
    asd_dsp_init(&dsp);
    AsdParams p = {0};
    p.preset = ASD_PRESET_B47_WARM;
    p.volume = 0.70f;
    p.hump_gain = 1.0f;
    p.high_gain = 1.0f;
    p.spatial_rear_gain = 1.0f;
    p.rear_door_gain = 0.75f;
    p.turbo_right_gain = 0.35f;
    p.high_attack_s = 0.30f;
    p.high_release_s = 0.05f;
    p.max_torque_nm = 528.0f;
    p.logic7_matrix = 1u;
    p.auto_drive_mode = 0u;
    p.anc_mode = 1u;
    p.on = 1u;
    asd_dsp_set_params(&dsp, &p);

    const float rpm = 780.0f;
    const float f_crank = rpm / 60.0f; /* 13 Hz */
    const double dph = (double)(rpm * (6.283185307179586f / (60.0f * (float)ASD20D_INTERNAL_RATE)));
    int16_t s51[ASD20D_BLOCK_48K * 6u];
    float mono[ASD20D_BLOCK_48K];

    /* Warm up envelopes & filters at steady 780 RPM idle */
    for (int b = 0; b < 60; ++b) {
        asd_dsp_feed_ex(&dsp, rpm, 25.0f, 0.0f, 0.02f, 0.02f, ASD_FRESH_BOTH);
        asd_dsp_feed_predictive(&dsp, 0.0f, 0.02f, 0.05f, 0, ASD_MODE_COMFORT, 3u,
                                ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
        asd_dsp_render_48k_stereo_s16(&dsp, (int16_t *)s51, ASD20D_BLOCK_48K);
    }

    /* Capture 18000 samples (0.375 s) of 5.1 & mono and check DFT orders + phase */
    double c2 = 0.0, s2 = 0.0, c4 = 0.0, s4 = 0.0, c15 = 0.0, s15 = 0.0;
    double corr4 = 0.0;
    double lfe2 = 0.0, fc2 = 0.0, rl2 = 0.0, rr2 = 0.0;
    double rl_rr_diff = 0.0;
    int total_n = 0;
    for (int b = 0; b < 64; ++b) {
        double ph0 = dsp.crank_phase;
        asd_dsp_feed_ex(&dsp, rpm, 25.0f, 0.0f, 0.02f, 0.02f, ASD_FRESH_BOTH);
        asd_dsp_feed_predictive(&dsp, 0.0f, 0.02f, 0.05f, 0, ASD_MODE_COMFORT, 3u,
                                ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
        asd_dsp_render_48k_51_s16(&dsp, s51, ASD20D_BLOCK_48K);
        for (uint32_t i = 0; i < ASD20D_BLOCK_48K; ++i) {
            double fc = (double)s51[i * 6 + 2] / 32768.0;
            double lfe = (double)s51[i * 6 + 3] / 32768.0;
            double rl = (double)s51[i * 6 + 4] / 32768.0;
            double rr = (double)s51[i * 6 + 5] / 32768.0;
            double ph = ph0 + dph * (double)i;
            double t = (double)total_n / (double)ASD20D_INTERNAL_RATE;
            double a2  = 6.283185307179586 * (2.0 * f_crank) * t;
            double a4  = 6.283185307179586 * (4.0 * f_crank) * t;
            double a15 = 6.283185307179586 * (1.5 * f_crank) * t;
            c2 += lfe * cos(a2);   s2 += lfe * sin(a2);
            c4 += lfe * cos(a4);   s4 += lfe * sin(a4);
            c15 += lfe * cos(a15); s15 += lfe * sin(a15);
            corr4 += lfe * sin(ph * 4.0);
            lfe2 += lfe * lfe; fc2 += fc * fc; rl2 += rl * rl; rr2 += rr * rr;
            rl_rr_diff += fabs(rl - rr);
            total_n++;
        }
    }
    double m2 = sqrt(c2 * c2 + s2 * s2) * 2.0 / total_n;
    double m4 = sqrt(c4 * c4 + s4 * s4) * 2.0 / total_n;
    double m15 = sqrt(c15 * c15 + s15 * s15) * 2.0 / total_n;
    double r_lfe = sqrt(lfe2 / total_n);
    double r_fc = sqrt(fc2 / total_n);
    double r_rl = sqrt(rl2 / total_n);
    double r_rr = sqrt(rr2 / total_n);

    CHECK(m4 > 0.02 && m2 > 0.01 && m4 > 3.0 * m15,
          "ANC B47 firing orders dominate (4x=%.4f 2x=%.4f 1.5x=%.4f)", m4, m2, m15);
    CHECK(corr4 < -0.5,
          "ANC B47 4x phase inverted ~180 deg (corr4=%.3f < -0.5)", corr4);
    CHECK(r_lfe > r_rl && r_fc > 0.01 && fabs(r_rl - r_rr) < 1e-4 && (rl_rr_diff / total_n) < 1e-4,
          "ANC 5.1 front-coherent routing (LFE=%.4f FC=%.4f RL=%.4f RR=%.4f)", r_lfe, r_fc, r_rl, r_rr);

    /* MHEV Segeln off silences ANC cleanly */
    for (int b = 0; b < 180; ++b) {
        asd_dsp_feed_ex(&dsp, 0.0f, 0.0f, 0.0f, 0.02f, 0.02f, ASD_FRESH_BOTH);
        asd_dsp_feed_predictive(&dsp, 0.0f, 0.02f, 0.0f, 0, ASD_MODE_COMFORT, 1u,
                                ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH);
        asd_dsp_render_48k(&dsp, mono, ASD20D_BLOCK_48K);
    }
    double e_off = 0.0;
    for (uint32_t i = 0; i < ASD20D_BLOCK_48K; ++i) e_off += (double)mono[i] * mono[i];
    double db_off = 20.0 * log10(sqrt(e_off / ASD20D_BLOCK_48K) + 1e-9);
    CHECK(db_off < -60.0, "ANC MHEV off silent (%.1f dBFS < -60)", db_off);
}

int main(void) {
    test_math();
    test_harmonics_b57_deep();
    test_band2_bloom_and_shift_cut();
    test_independent_rpm_torque_and_predictive();
    test_delta_req_vs_actual();
    test_spatial_stems_and_51();
    test_straight_pipe_and_clean_decay();
    test_b47_warm_preset();
    test_anc_b47_antiphase_idle();
    test_mhev_stale_limiter_fuzz();
    test_cpu_bench();
    printf("\nSUMMARY: %s (%d failure(s))\n", g_failures ? "FAILED" : "ALL PASSED", g_failures);
    return g_failures ? 1 : 0;
}
