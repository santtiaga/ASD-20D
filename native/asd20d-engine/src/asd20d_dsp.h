/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 *
 * Pure-C 4-stem spatial Active Sound synthesizer for BMW G31/G30 LCI 520d
 * (B47D20 MHEV + ZF 8HP + SA688 Harman Kardon):
 *   - Stem 1 (body, 34-205 Hz): underseat subs + front low-end foundation (2.0x suppressed)
 *   - Stem 2 (rear_door, 105-330 Hz): warm baritone rear-door low-mids (5 ms Haas delay)
 *   - Stem 3 (roof_exhaust, 185-1050 Hz): dark, smooth rear-roof exhaust growl via Logic 7
 *     difference steering (8 ms Haas delay, rolled off above ~950-1050 Hz to avoid B47 clatter)
 *   - Stem 4 (turbo_intake, 1100-3600 Hz): quiet, subtle passenger-side VTG turbo
 *     whistle, intake rush, tip-in burst, and soft lift-off decompression flutter
 *
 * Zero libm dependency, zero heap allocation, real-time safe.
 */
#ifndef ASD20D_DSP_H
#define ASD20D_DSP_H

#include "protocol.h"
#include <stdint.h>

#define ASD_ORDER_COUNT   8
#define ASD_DECIM_TAPS    47
#define ASD_DECIM_HIST    64  /* power of two ring */
#define ASD_RD_DELAY_MAX  256 /* power of two ring (~5.33 ms @ 48 kHz) */
#define ASD_RF_DELAY_MAX  512 /* power of two ring (~10.67 ms @ 48 kHz) */
#define ASD_RD_DELAY_SMP  240u /* 5.0 ms rear-door distance match */
#define ASD_RF_DELAY_SMP  384u /* 8.0 ms roof/D-pillar Haas depth */
#define ASD_WG_MAX        512u /* power-of-two ring (~10.67 ms @ 48 kHz) for stereo pipe waveguide */

typedef struct AsdBiquad {
    float b0, b1, b2, a1, a2;
    float z1, z2;
} AsdBiquad;

typedef struct AsdAllpass {
    float c;
    float z1;
} AsdAllpass;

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
    float turbo_gain;
    float turbo_base_hz;
    float turbo_max_hz;
} AsdPresetSpec;

typedef struct AsdParams {
    uint8_t preset;
    float   volume;           /* 0.0 .. 1.0 (daemon hard-caps at 0.70) */
    float   hump_gain;        /* 0.0 .. 1.5 Stem 1 body */
    float   high_gain;        /* 0.0 .. 1.5 Stem 3 roof exhaust */
    float   spatial_rear_gain;/* 0.0 .. 1.5 rear steering depth */
    float   rear_door_gain;   /* 0.0 .. 1.0 quieter rear-door mid-lows */
    float   turbo_right_gain; /* 0.0 .. 1.5 right-tweeter + center turbo/intake */
    float   high_attack_s;    /* 0.10 .. 0.60 */
    float   high_release_s;   /* 0.02 .. 0.25 */
    float   max_torque_nm;    /* 100 .. 1200 */
    uint8_t logic7_matrix;    /* 0=plain stereo, 1=Logic 7 difference steering */
    uint8_t auto_drive_mode;  /* 0=manual, 1=scale by BMW drive mode */
    uint8_t straight_pipe;    /* 0=stock DPF+muffler, 1=downpipe DPF OFF + straight pipe */
    uint8_t anc_mode;         /* 0=ASD synth, 1=B47 anti-phase idle ANC test */
    uint8_t on;
} AsdParams;

typedef struct AsdTelemetry {
    float   rpm;
    float   rpm_rate;       /* rpm / s */
    float   torque_nm;
    float   torque_rate;    /* Nm / s */
    float   speed_kmh;
    float   load;           /* 0..1 */
    float   pedal_pct;      /* 0..100, or -1 if unavailable */
    float   pedal_rate;     /* % / s */
    float   boost_bar;      /* -1..5, or -1 if unavailable */
    int8_t  gear;           /* -1=R, 0=N/P, 1..8, 127=unknown */
    uint8_t drive_mode;     /* enum AsdDriveMode */
    uint8_t engine_run;     /* 0=unk, 1=off, 2=starting, 3=running */
    float   req_torque_nm;
    float   req_boost_bar;
    float   delta_tq_nm;    /* req_torque_nm - torque_nm */
    float   delta_boost_bar;/* req_boost_bar - boost_bar */
    uint8_t delta_phase;    /* enum AsdDeltaPhase */
    float   stale_s;
    float   stale_rpm_s;
    float   stale_torque_s;
    float   stale_pedal_s;
    float   extrap_s;
    int     cut_active;
} AsdTelemetry;

typedef struct AsdDsp {
    AsdParams    params;
    AsdTelemetry tel;
    double       crank_phase;     /* 0 .. 4*pi (720 deg 4-stroke cycle) */
    double       turbo_phase;     /* 0 .. 2*pi (kept for ABI layout compatibility) */
    float        env_master;
    float        env_b1;
    float        env_b2;
    float        env_turbo;
    float        tipin_pulse;
    float        flutter_env;
    float        flutter_phase;
    float        shift_thump_env;
    float        shift_thump_phase;
    float        shift_thump_cooldown_s;
    float        cut_hold_s;
    float        smooth_rpm;
    float        smooth_load;
    float        smooth_boost;
    float        smooth_sp;       /* 0..1 smooth crossfade for straight_pipe */
    float        b1_lpf_fc;
    float        b2_lpf_fc;
    float        turbo_hz;
    /* 3-pole Paul Kellet pink noise state */
    float        pk0, pk1, pk2;
    /* Slow organic LFO phases & 2-pole random RPM drift */
    float        wander_ph1, wander_ph2, drift_ph;
    float        drift_a, drift_b;
    /* 1-pole DC blocker after warm asymmetric saturation */
    float        sat_dc_x, sat_dc_y;
    /* Stem 1 (underseat body) */
    AsdBiquad    b1_hpf;
    AsdBiquad    b1_lpf1;
    AsdBiquad    b1_lpf2;
    /* Stem 2 (rear-door mid-lows, 95-345 Hz) */
    AsdBiquad    rd_hpf;
    AsdBiquad    rd_lpf;
    /* Stem 3 (roof/pipe exhaust highs, 165-1050 Hz stereo / <=920 Hz mono) */
    AsdBiquad    b2_hpf;
    AsdBiquad    b2_lpf1;
    AsdBiquad    b2_lpf2;
    AsdBiquad    air_bp;
    /* Stationary physical exhaust/cabin formants + CR 2800 bar clatter notch */
    AsdBiquad    form_sub;
    AsdBiquad    form_warm;
    AsdBiquad    form_pipe;
    AsdBiquad    cr_notch;
    /* Stem 4 (right-tweeter + center turbo/intake) & DPF-off BV45 VTG owl */
    AsdBiquad    intake_bp;
    AsdBiquad    turbo_hpf;
    AsdBiquad    b01_hp_bp;
    AsdBiquad    bv45_lp_bp;
    AsdBiquad    owl_bp;
    /* B47D20 anti-phase idle ANC filters */
    AsdBiquad    anc_low_hpf;
    AsdBiquad    anc_low_lpf;
    AsdBiquad    anc_clat_bp1;
    AsdBiquad    anc_clat_bp2;
    /* Quadrature all-pass decorrelators for Logic 7 rear steering */
    AsdAllpass   ap_l1, ap_l2;
    AsdAllpass   ap_r1, ap_r2;
    /* Haas delay lines */
    float        rd_delay[ASD_RD_DELAY_MAX];
    uint32_t     rd_pos;
    float        rf_delay[ASD_RF_DELAY_MAX];
    uint32_t     rf_pos;
    /* Heavily-damped 3.2 m stereo straight-pipe waveguide */
    float        wg_buf[ASD_WG_MAX];
    uint32_t     wg_pos;
    float        wg_damp;
    uint32_t     rng;
    /* Diagnostic meters (0..1) */
    float        last_peak;
    float        last_b1_rms;
    float        last_rear_rms;
    float        last_b2_rms;
    float        last_turbo_rms;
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
void asd_dsp_feed_predictive(AsdDsp *st, float pedal_pct, float dt_pedal_s,
                             float boost_bar, int8_t gear, uint8_t drive_mode,
                             uint8_t engine_run, uint8_t flags2);
void asd_dsp_advance_stale(AsdDsp *st, float dt_s);

/* Render `frames` pre-matrix mono samples (48 kHz float in [-1, 1], mono-safe). */
void asd_dsp_render_48k(AsdDsp *st, float *out, uint32_t frames);

/* Render `out_frames` 24 kHz mono S16_LE (smartx_overlay, pre-matrix mono-safe). */
void asd_dsp_render_24k_s16(AsdDsp *st, int16_t *out, uint32_t out_frames);

/* Render `frames` 48 kHz stereo float (`frames * 2`, Logic 7 spatial matrix). */
void asd_dsp_render_48k_stereo_f32(AsdDsp *st, float *out_lr, uint32_t frames);

/* Render `frames` 48 kHz stereo S16_LE (`frames * 2` int16, Logic 7 matrix). */
void asd_dsp_render_48k_stereo_s16(AsdDsp *st, int16_t *out, uint32_t frames);

/* Render `frames` discrete 5.1 (FL,FR,FC,LFE,RL,RR) 48 kHz S16_LE (`frames * 6` int16). */
void asd_dsp_render_48k_51_s16(AsdDsp *st, int16_t *out, uint32_t frames);

/* Render `frames` 8ch combined (ch 0..1 stereo Logic 7 + ch 2..7 discrete 5.1) in a SINGLE pass. */
void asd_dsp_render_48k_combined8_s16(AsdDsp *st, int16_t *out8, uint32_t frames);

/* Additively mix 48 kHz float32 synthesis (or channel ping when ping_ch in 1..8) directly into
 * planar per-channel SmartX output buffers (`1ch` mono, `2ch` Logic 7 stereo, `6ch` 5.1, `8ch` combined).
 * Zero heap allocation, zero libm, soft-clip protected. */
void asd_dsp_mix_48k_planar_f32(AsdDsp *st, float * const *ch_ptrs, uint32_t num_ch,
                                uint32_t frames, uint8_t ping_ch, float mix_gain,
                                double *ping_phase, double *ping_sub_phase, double *ping_clock_s);

/* Render BOTH 2ch stereo (Logic 7) and 6ch discrete 5.1 (FL,FR,FC,LFE,RL,RR) in a SINGLE DSP pass
 * into caller-provided planar buffers (zero heap allocation, zero libm). */
void asd_dsp_render_48k_dual_planar_f32(AsdDsp *st,
                                        float *buf2_l, float *buf2_r,
                                        float * const buf6[6],
                                        uint32_t frames, uint8_t ping_ch, float mix_gain,
                                        double *ping_phase, double *ping_sub_phase, double *ping_clock_s);

/* Additively mix pre-rendered dual-planar 2ch/6ch buffers into destination planar channels
 * with soft-knee limiting (zero heap allocation, zero libm). */
void asd_dsp_add_planar_f32(float * const *dst_ch, uint32_t dst_num_ch,
                            const float *src2_l, const float *src2_r,
                            const float * const src6[6], uint32_t frames);

/* Render isolated single stem into 48 kHz stereo float for acoustic verification tests.
 * stem: 1=body, 2=rear_door, 3=roof_exhaust, 4=turbo_intake. */
void asd_dsp_render_stem_stereo_f32(AsdDsp *st, float *out_lr, uint32_t frames, int stem);

/* Decimate `2 * out_frames` samples from 48 kHz to 24 kHz using 47-tap FIR. */
void asd_decim_2x(AsdDsp *st, const float *in48, float *out24, uint32_t out_frames);

/* Built-in B47D20 + ZF 8HP drive cycle generator for bench/demo (time in seconds). */
void asd_demo_step(float t_s, float *rpm_out, float *torque_out, float *speed_out);
void asd_demo_step_ex(float t_s, float *rpm_out, float *torque_out, float *speed_out,
                      float *pedal_out, float *boost_out, int8_t *gear_out);

#endif /* ASD20D_DSP_H */
