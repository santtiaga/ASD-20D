/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 * Pure-C two-band engine-order + dynamic-filter synthesizer for BMW B47D20.
 * Zero libm dependency, zero heap allocation, real-time safe.
 */
#ifndef ASD20D_DSP_H
#define ASD20D_DSP_H

#include "protocol.h"
#include <stdint.h>

#define ASD_ORDER_COUNT 8
#define ASD_DECIM_TAPS  47
#define ASD_DECIM_HIST  64 /* power of two ring */

typedef struct AsdBiquad {
    float b0, b1, b2, a1, a2;
    float z1, z2;
} AsdBiquad;

typedef struct AsdPresetSpec {
    const char *name;
    /* Orders: 0.5x, 1.0x, 1.5x, 2.0x, 2.5x, 3.0x, 4.5x, 6.0x */
    float b1_orders[ASD_ORDER_COUNT];
    float b2_orders[ASD_ORDER_COUNT];
    float b1_lpf_idle_hz;
    float b1_lpf_load_hz;
    float b2_lpf_idle_hz;
    float b2_lpf_load_hz;
    float b2_lpf_ceil_hz;
    float b2_load_thresh;
    float b2_rpm_thresh;
    float b2_drive;
    float b2_air_gain;
    float air_bp_hz;
    float air_bp_q;
    float b1_gain;
    float b2_gain;
    float master_trim;
    float b1_attack_s;
    float b1_release_s;
    float b2_attack_s;
    float b2_release_s;
} AsdPresetSpec;

typedef struct AsdParams {
    uint8_t preset;
    float   volume;         /* 0.0 .. 1.0 (daemon hard-caps at 0.70) */
    float   hump_gain;      /* 0.0 .. 1.5 */
    float   high_gain;      /* 0.0 .. 1.5 */
    float   high_attack_s;  /* 0.10 .. 0.60 */
    float   high_release_s; /* 0.02 .. 0.25 */
    float   max_torque_nm;  /* 100 .. 1200 */
    uint8_t on;
} AsdParams;

typedef struct AsdTelemetry {
    float rpm;
    float rpm_rate;         /* rpm / s */
    float torque_nm;
    float torque_rate;      /* Nm / s */
    float speed_kmh;
    float load;             /* 0..1 */
    float stale_s;
    float stale_rpm_s;
    float stale_torque_s;
    float extrap_s;
    int   cut_active;
} AsdTelemetry;

typedef struct AsdDsp {
    AsdParams    params;
    AsdTelemetry tel;
    double       crank_phase;   /* 0 .. 4*pi (720 deg 4-stroke cycle) */
    float        env_master;
    float        env_b1;
    float        env_b2;
    float        cut_hold_s;
    float        smooth_rpm;
    float        smooth_load;
    float        b1_lpf_fc;
    float        b2_lpf_fc;
    AsdBiquad    b1_hpf;
    AsdBiquad    b1_lpf1;
    AsdBiquad    b1_lpf2;
    AsdBiquad    b2_hpf;
    AsdBiquad    b2_lpf1;
    AsdBiquad    b2_lpf2;
    AsdBiquad    air_bp;
    uint32_t     rng;
    uint32_t     filter_tick;
    /* Diagnostic meters (0..1) */
    float        last_peak;
    float        last_b1_rms;
    float        last_b2_rms;
    /* 47-tap linear-phase FIR 2x decimator (48k -> 24k) */
    float        decim_buf[ASD_DECIM_HIST];
    uint32_t     decim_pos;
} AsdDsp;

/* Built-in pure-C float math (no libm) */
float asd_fabs(float x);
float asd_clamp(float x, float lo, float hi);
int   asd_isfinite(float x);
float asd_sqrt(float x);
float asd_sin(float x);
float asd_cos(float x);
float asd_exp(float x);
float asd_tanh(float x);

const AsdPresetSpec *asd_preset_get(uint8_t idx);
void asd_dsp_init(AsdDsp *st);
void asd_dsp_set_params(AsdDsp *st, const AsdParams *p);
void asd_dsp_feed(AsdDsp *st, float rpm, float torque_nm, float speed_kmh, float dt_s);
void asd_dsp_feed_ex(AsdDsp *st, float rpm, float torque_nm, float speed_kmh,
                     float dt_rpm_s, float dt_torque_s, uint8_t fresh_mask);
void asd_dsp_advance_stale(AsdDsp *st, float dt_s);

/* Render `frames` samples (48 kHz mono float in [-1, 1], soft-limited). */
void asd_dsp_render_48k(AsdDsp *st, float *out, uint32_t frames);

/* Render `frames` 48 kHz float samples -> 24 kHz mono S16_LE (`frames/2` samples). */
void asd_dsp_render_24k_s16(AsdDsp *st, int16_t *out, uint32_t out_frames);

/* Render `frames` 48 kHz float samples -> 48 kHz stereo S16_LE (`frames * 2` int16). */
void asd_dsp_render_48k_stereo_s16(AsdDsp *st, int16_t *out, uint32_t frames);

/* Decimate `2 * out_frames` samples from 48 kHz to 24 kHz using 47-tap FIR. */
void asd_decim_2x(AsdDsp *st, const float *in48, float *out24, uint32_t out_frames);

/* Built-in B47D20 + ZF 8HP drive cycle generator for bench/demo (time in seconds). */
void asd_demo_step(float t_s, float *rpm_out, float *torque_out, float *speed_out);

#endif /* ASD20D_DSP_H */
