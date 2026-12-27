/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 *
 * Clean-room two-band engine-order + dynamic-filter Active Sound synthesizer
 * tailored for BMW G31/G30 LCI 520d (B47D20 MHEV + ZF 8HP + SA688 HK).
 *
 * Zero libm dependency, zero heap allocations, fixed-latency RT-safe block DSP.
 */
#include "asd20d_dsp.h"
#include <string.h>

#define ASD_PI      3.14159265358979323846f
#define ASD_TWO_PI  6.28318530717958647692f
#define ASD_FOUR_PI 12.56637061435917295385
#define ASD_SR      48000.0f
#define ASD_INV_SR  (1.0f / 48000.0f)

/* Soft-knee limiter thresholds (-2.5 dBFS knee, -0.5 dBFS hard ceiling) */
#define ASD_KNEE_LIN 0.749894f
#define ASD_CEIL_LIN 0.944061f

/* Order multipliers relative to crankshaft revolutions per second (RPM/60). */
static const float kOrders[ASD_ORDER_COUNT] = {
    0.5f, 1.0f, 1.5f, 2.0f, 2.5f, 3.0f, 4.5f, 6.0f
};

/* 47-tap Blackman-windowed sinc LPF (fc=10 kHz @ 48 kHz, unit DC gain). */
static const float kDecimTaps[ASD_DECIM_TAPS] = {
    0.00000000f, -0.00001223f, 0.00007390f, 0.00022051f, -0.00012833f, -0.00085626f,
    -0.00035505f, 0.00180679f, 0.00215824f, -0.00216567f, -0.00579199f, 0.00000000f,
    0.01047792f, 0.00713568f, -0.01313911f, -0.02080902f, 0.00802127f, 0.04009709f,
    0.01357908f, -0.06092249f, -0.07001490f, 0.07717472f, 0.30511782f, 0.41666404f,
    0.30511782f, 0.07717472f, -0.07001490f, -0.06092249f, 0.01357908f, 0.04009709f,
    0.00802127f, -0.02080902f, -0.01313911f, 0.00713568f, 0.01047792f, 0.00000000f,
    -0.00579199f, -0.00216567f, 0.00215824f, 0.00180679f, -0.00035505f, -0.00085626f,
    -0.00012833f, 0.00022051f, 0.00007390f, -0.00001223f, 0.00000000f
};

/* Presets: Band 1 avoids heavy 2.0x to prevent beating with real B47 4-cyl firing. */
static const AsdPresetSpec kPresets[ASD_PRESET_COUNT] = {
    /* 0: B57_DEEP — G31 540d-inspired warm I6 diesel body + restrained upper bloom */
    {
        "B57_DEEP",
        /* b1: 0.5x  1.0x  1.5x  2.0x  2.5x  3.0x  4.5x  6.0x */
        { 0.04f, 0.42f, 0.72f, 0.04f, 0.00f, 0.48f, 0.08f, 0.00f },
        /* b2: 0.5x  1.0x  1.5x  2.0x  2.5x  3.0x  4.5x  6.0x */
        { 0.00f, 0.00f, 0.08f, 0.00f, 0.00f, 0.48f, 0.36f, 0.24f },
        165.0f, 225.0f,
        240.0f, 980.0f, 1280.0f,
        0.38f, 1650.0f,
        1.45f, 0.22f, 560.0f, 1.3f,
        0.85f, 0.56f, 0.72f,
        0.140f, 0.210f, 0.300f, 0.050f
    },
    /* 1: B57_SPORT — M550d/M340d punchy I6 diesel with stronger mid-high bloom */
    {
        "B57_SPORT",
        { 0.05f, 0.40f, 0.70f, 0.05f, 0.00f, 0.56f, 0.14f, 0.00f },
        { 0.00f, 0.00f, 0.10f, 0.00f, 0.00f, 0.52f, 0.44f, 0.32f },
        180.0f, 240.0f,
        260.0f, 1180.0f, 1450.0f,
        0.32f, 1500.0f,
        1.85f, 0.30f, 680.0f, 1.2f,
        0.88f, 0.68f, 0.74f,
        0.125f, 0.195f, 0.270f, 0.045f
    },
    /* 2: B58_SILK — smoother gasoline inline-6 character (slightly lifted 4.5x/6.0x) */
    {
        "B58_SILK",
        { 0.02f, 0.34f, 0.68f, 0.03f, 0.00f, 0.58f, 0.20f, 0.05f },
        { 0.00f, 0.00f, 0.06f, 0.00f, 0.00f, 0.46f, 0.52f, 0.40f },
        175.0f, 235.0f,
        260.0f, 1250.0f, 1480.0f,
        0.35f, 1750.0f,
        1.65f, 0.26f, 760.0f, 1.4f,
        0.78f, 0.64f, 0.72f,
        0.135f, 0.200f, 0.310f, 0.050f
    },
    /* 3: V8_LOW — deep rumble using 1.0x/1.5x/2.5x/3.0x (still keeping 2.0x restrained) */
    {
        "V8_LOW",
        { 0.16f, 0.56f, 0.38f, 0.06f, 0.28f, 0.34f, 0.08f, 0.00f },
        { 0.00f, 0.00f, 0.08f, 0.00f, 0.34f, 0.44f, 0.28f, 0.22f },
        155.0f, 215.0f,
        230.0f, 920.0f, 1220.0f,
        0.34f, 1450.0f,
        1.95f, 0.28f, 490.0f, 1.1f,
        0.92f, 0.54f, 0.70f,
        0.150f, 0.220f, 0.290f, 0.052f
    }
};

/* ---------------- Pure-C float math (zero libm) ---------------- */

float asd_fabs(float x) {
    return x < 0.0f ? -x : x;
}

float asd_clamp(float x, float lo, float hi) {
    if (x < lo) return lo;
    if (x > hi) return hi;
    return x;
}

int asd_isfinite(float x) {
    union { float f; uint32_t u; } v;
    v.f = x;
    return ((v.u >> 23) & 0xFFu) != 0xFFu;
}

float asd_sqrt(float x) {
    union { float f; uint32_t u; } v;
    if (x <= 0.0f || !asd_isfinite(x)) return 0.0f;
    v.f = x;
    v.u = 0x5f375a86u - (v.u >> 1); /* fast inv sqrt seed */
    float y = v.f;
    float hx = 0.5f * x;
    y = y * (1.5f - hx * y * y);
    y = y * (1.5f - hx * y * y);
    y = y * (1.5f - hx * y * y);
    return x * y;
}

static float reduce_pi(float x) {
    /* Range-reduce to [-pi, pi] accurately for small/moderate angles. */
    float k = (float)((int)(x * (1.0f / ASD_TWO_PI) + (x >= 0.0f ? 0.5f : -0.5f)));
    return x - k * ASD_TWO_PI;
}

float asd_sin(float x) {
    float r = reduce_pi(x);
    /* Bhaskara-free minimax odd polynomial on [-pi/2, pi/2] */
    if (r > 1.5707963268f) r = ASD_PI - r;
    else if (r < -1.5707963268f) r = -ASD_PI - r;
    float r2 = r * r;
    return r * (1.0f + r2 * (-0.16666667f + r2 * (0.008333331f + r2 * (-0.0001984127f + r2 * 0.0000027557f))));
}

float asd_cos(float x) {
    return asd_sin(x + 1.5707963268f);
}

float asd_exp(float x) {
    if (x < -16.0f) return 0.0f;
    if (x > 16.0f) x = 16.0f;
    /* e^x = 2^(x / ln2), 6-term Taylor on reduced fractional part in [-0.5, 0.5] */
    const float LOG2E = 1.44269504089f;
    const float LN2   = 0.69314718056f;
    float y = x * LOG2E;
    int k = (int)(y >= 0.0f ? y + 0.5f : y - 0.5f);
    float f = (y - (float)k) * LN2;
    float p = 1.0f + f * (1.0f + f * (0.5f + f * (0.16666667f + f * (0.04166667f + f * (0.00833333f + f * 0.00138889f)))));
    union { uint32_t u; float f; } s;
    int e = k + 127;
    if (e <= 0) return 0.0f;
    if (e >= 254) return 1e30f;
    s.u = (uint32_t)e << 23;
    return p * s.f;
}

float asd_tanh(float x) {
    if (x > 3.5f) return 1.0f;
    if (x < -3.5f) return -1.0f;
    float x2 = x * x;
    return x * (27.0f + x2) / (27.0f + 9.0f * x2);
}

/* ---------------- Biquad helpers (W3C Audio EQ Cookbook) ---------------- */

static void bq_lpf(AsdBiquad *b, float fc, float q) {
    fc = asd_clamp(fc, 20.0f, 16000.0f);
    q = asd_clamp(q, 0.35f, 4.0f);
    float w0 = ASD_TWO_PI * fc * ASD_INV_SR;
    float cw = asd_cos(w0);
    float alpha = asd_sin(w0) / (2.0f * q);
    float inv_a0 = 1.0f / (1.0f + alpha);
    b->b0 = ((1.0f - cw) * 0.5f) * inv_a0;
    b->b1 = (1.0f - cw) * inv_a0;
    b->b2 = b->b0;
    b->a1 = (-2.0f * cw) * inv_a0;
    b->a2 = (1.0f - alpha) * inv_a0;
}

static void bq_hpf(AsdBiquad *b, float fc, float q) {
    fc = asd_clamp(fc, 15.0f, 8000.0f);
    q = asd_clamp(q, 0.35f, 4.0f);
    float w0 = ASD_TWO_PI * fc * ASD_INV_SR;
    float cw = asd_cos(w0);
    float alpha = asd_sin(w0) / (2.0f * q);
    float inv_a0 = 1.0f / (1.0f + alpha);
    b->b0 = ((1.0f + cw) * 0.5f) * inv_a0;
    b->b1 = (-(1.0f + cw)) * inv_a0;
    b->b2 = b->b0;
    b->a1 = (-2.0f * cw) * inv_a0;
    b->a2 = (1.0f - alpha) * inv_a0;
}

static void bq_bpf(AsdBiquad *b, float fc, float q) {
    fc = asd_clamp(fc, 80.0f, 6000.0f);
    q = asd_clamp(q, 0.35f, 6.0f);
    float w0 = ASD_TWO_PI * fc * ASD_INV_SR;
    float sw = asd_sin(w0);
    float cw = asd_cos(w0);
    float alpha = sw / (2.0f * q);
    float inv_a0 = 1.0f / (1.0f + alpha);
    b->b0 = alpha * inv_a0;
    b->b1 = 0.0f;
    b->b2 = -alpha * inv_a0;
    b->a1 = (-2.0f * cw) * inv_a0;
    b->a2 = (1.0f - alpha) * inv_a0;
}

static float bq_step(AsdBiquad *b, float x) {
    float y = b->b0 * x + b->z1;
    b->z1 = b->b1 * x - b->a1 * y + b->z2;
    b->z2 = b->b2 * x - b->a2 * y;
    return y;
}

/* Soft-knee limiter preserving clean headroom for SA688 HK speakers */
static float soft_limit(float x) {
    float a = asd_fabs(x);
    if (a <= ASD_KNEE_LIN) return x;
    float span = ASD_CEIL_LIN - ASD_KNEE_LIN;
    float y = ASD_KNEE_LIN + span * asd_tanh((a - ASD_KNEE_LIN) / span);
    if (y > ASD_CEIL_LIN) y = ASD_CEIL_LIN;
    return x < 0.0f ? -y : y;
}

static float xorshift_noise(uint32_t *state) {
    uint32_t x = *state;
    x ^= x << 13;
    x ^= x >> 17;
    x ^= x << 5;
    *state = x ? x : 0x6D2B79F5u;
    /* Map to [-1, 1] */
    return ((float)((int32_t)(x >> 8)) * (1.0f / 8388608.0f)) - 1.0f;
}

/* ---------------- Public DSP API ---------------- */

const AsdPresetSpec *asd_preset_get(uint8_t idx) {
    if (idx >= ASD_PRESET_COUNT) idx = 0;
    return &kPresets[idx];
}

void asd_dsp_init(AsdDsp *st) {
    memset(st, 0, sizeof(*st));
    st->params.preset = ASD_PRESET_B57_DEEP;
    st->params.volume = 0.55f;
    st->params.hump_gain = 1.0f;
    st->params.high_gain = 1.0f;
    st->params.high_attack_s = kPresets[0].b2_attack_s;
    st->params.high_release_s = kPresets[0].b2_release_s;
    st->params.max_torque_nm = 400.0f;
    st->params.on = 0;
    st->tel.stale_s = 10.0f;
    st->tel.stale_rpm_s = 10.0f;
    st->tel.stale_torque_s = 10.0f;
    st->rng = 0xB47D2055u;

    const AsdPresetSpec *sp = asd_preset_get(0);
    st->b1_lpf_fc = sp->b1_lpf_idle_hz;
    st->b2_lpf_fc = sp->b2_lpf_idle_hz;
    bq_hpf(&st->b1_hpf, 38.0f, 0.7071f);
    bq_lpf(&st->b1_lpf1, st->b1_lpf_fc, 0.5412f); /* 4th-order Butterworth Q pair */
    bq_lpf(&st->b1_lpf2, st->b1_lpf_fc, 1.3065f);
    bq_hpf(&st->b2_hpf, 220.0f, 0.7071f);
    bq_lpf(&st->b2_lpf1, st->b2_lpf_fc, 0.5412f);
    bq_lpf(&st->b2_lpf2, st->b2_lpf_fc, 1.3065f);
    bq_bpf(&st->air_bp, sp->air_bp_hz, sp->air_bp_q);
}

void asd_dsp_set_params(AsdDsp *st, const AsdParams *p) {
    uint8_t prev_preset = st->params.preset;
    st->params.preset = (p->preset < ASD_PRESET_COUNT) ? p->preset : 0;
    st->params.volume = asd_clamp(asd_isfinite(p->volume) ? p->volume : 0.0f, 0.0f, 1.0f);
    st->params.hump_gain = asd_clamp(asd_isfinite(p->hump_gain) ? p->hump_gain : 1.0f, 0.0f, 1.5f);
    st->params.high_gain = asd_clamp(asd_isfinite(p->high_gain) ? p->high_gain : 1.0f, 0.0f, 1.5f);
    st->params.high_attack_s = asd_clamp(asd_isfinite(p->high_attack_s) ? p->high_attack_s : 0.30f, 0.10f, 0.60f);
    st->params.high_release_s = asd_clamp(asd_isfinite(p->high_release_s) ? p->high_release_s : 0.05f, 0.02f, 0.25f);
    st->params.max_torque_nm = asd_clamp(asd_isfinite(p->max_torque_nm) ? p->max_torque_nm : 400.0f, 100.0f, 1200.0f);
    st->params.on = p->on ? 1 : 0;

    if (prev_preset != st->params.preset) {
        const AsdPresetSpec *sp = asd_preset_get(st->params.preset);
        bq_bpf(&st->air_bp, sp->air_bp_hz, sp->air_bp_q);
    }
}

void asd_dsp_feed_ex(AsdDsp *st, float rpm, float torque_nm, float speed_kmh,
                     float dt_rpm_s, float dt_torque_s, uint8_t fresh_mask) {
    if (!fresh_mask) return;
    if (!asd_isfinite(speed_kmh)) speed_kmh = st->tel.speed_kmh;
    st->tel.speed_kmh = asd_clamp(speed_kmh, 0.0f, 350.0f);

    if ((fresh_mask & ASD_FRESH_RPM) && asd_isfinite(rpm) && asd_isfinite(dt_rpm_s)) {
        float r = asd_clamp(rpm, 0.0f, 9000.0f);
        float dt_r = asd_clamp(dt_rpm_s, 0.005f, 0.50f);
        float inst_rpm_rate = asd_clamp((r - st->tel.rpm) / dt_r, -5000.0f, 5000.0f);
        if (st->tel.stale_rpm_s > 0.8f) {
            st->tel.rpm_rate = 0.0f;
            st->smooth_rpm = r;
        } else {
            st->tel.rpm_rate = st->tel.rpm_rate * 0.45f + inst_rpm_rate * 0.55f;
        }
        st->tel.rpm = r;
        st->tel.stale_rpm_s = 0.0f;
        st->tel.stale_s = 0.0f;
        st->tel.extrap_s = 0.0f;
    }

    if ((fresh_mask & ASD_FRESH_TORQUE) && asd_isfinite(torque_nm) && asd_isfinite(dt_torque_s)) {
        float tq = asd_clamp(torque_nm, -200.0f, 1200.0f);
        float dt_t = asd_clamp(dt_torque_s, 0.005f, 0.50f);
        float inst_tq_rate = asd_clamp((tq - st->tel.torque_nm) / dt_t, -4000.0f, 4000.0f);
        if (st->tel.stale_torque_s > 0.8f) {
            st->tel.torque_rate = 0.0f;
        } else {
            st->tel.torque_rate = st->tel.torque_rate * 0.25f + inst_tq_rate * 0.75f;
        }
        st->tel.torque_nm = tq;
        st->tel.load = asd_clamp(tq / st->params.max_torque_nm, 0.0f, 1.0f);
        st->tel.stale_torque_s = 0.0f;
        st->tel.stale_s = 0.0f;

        /* ZF 8HP torque-intervention / lift-off detector: hold cut for 80 ms so Band 2 drops cleanly */
        if (st->tel.torque_rate < -350.0f || inst_tq_rate < -450.0f) {
            st->cut_hold_s = 0.080f;
            st->tel.cut_active = 1;
        }
    }
}

void asd_dsp_feed(AsdDsp *st, float rpm, float torque_nm, float speed_kmh, float dt_s) {
    asd_dsp_feed_ex(st, rpm, torque_nm, speed_kmh, dt_s, dt_s, ASD_FRESH_BOTH);
}

void asd_dsp_advance_stale(AsdDsp *st, float dt_s) {
    if (!asd_isfinite(dt_s) || dt_s <= 0.0f) return;
    st->tel.stale_s = asd_clamp(st->tel.stale_s + dt_s, 0.0f, 60.0f);
    st->tel.stale_rpm_s = asd_clamp(st->tel.stale_rpm_s + dt_s, 0.0f, 60.0f);
    st->tel.stale_torque_s = asd_clamp(st->tel.stale_torque_s + dt_s, 0.0f, 60.0f);
    st->tel.extrap_s = asd_clamp(st->tel.extrap_s + dt_s, 0.0f, 1.0f);
    if (st->cut_hold_s > 0.0f) {
        st->cut_hold_s -= dt_s;
        if (st->cut_hold_s <= 0.0f) {
            st->cut_hold_s = 0.0f;
            st->tel.cut_active = 0;
        }
    }
}

void asd_dsp_render_48k(AsdDsp *st, float *out, uint32_t frames) {
    const AsdPresetSpec *sp = asd_preset_get(st->params.preset);
    const float block_dt = (float)frames * ASD_INV_SR;

    /* Bounded predictive RPM extrapolation (max 35 ms lead) to smooth 16 Hz CDS updates */
    float lead_s = st->tel.extrap_s < 0.035f ? st->tel.extrap_s : 0.035f;
    float pred_rpm = st->tel.rpm + st->tel.rpm_rate * lead_s;
    pred_rpm = asd_clamp(pred_rpm, 0.0f, 9000.0f);

    /* Master enable gate: MHEV Segeln / Start-Stop (RPM < 450) or stale (> 1.2 s) -> smooth fade */
    int engine_alive = st->params.on && (st->tel.rpm >= 450.0f) && (st->tel.stale_s < 1.20f);
    float master_target = engine_alive ? 1.0f : 0.0f;

    /* Smooth RPM/load targets per block */
    float rpm_alpha = 1.0f - asd_exp(-block_dt / 0.025f);
    st->smooth_rpm += (pred_rpm - st->smooth_rpm) * rpm_alpha;

    float load_now = st->tel.load;
    float load_alpha = 1.0f - asd_exp(-block_dt / 0.030f);
    st->smooth_load += (load_now - st->smooth_load) * load_alpha;

    /* Band 1 ("Горб") target: always gives warm body above idle, scales smoothly with load */
    float b1_target = engine_alive ? (0.30f + 0.70f * asd_clamp(load_now * 1.15f, 0.0f, 1.0f)) : 0.0f;
    /* Subtle RPM taper below 700 rpm so start/stop feels organic */
    if (st->smooth_rpm < 700.0f) {
        b1_target *= asd_clamp((st->smooth_rpm - 420.0f) / 280.0f, 0.0f, 1.0f);
    }

    /* Band 2 ("Яркий верх / Накал") target: nonlinear gate above load + RPM threshold, fast cut on shift/lift */
    float b2_target = 0.0f;
    int fast_cut = (!engine_alive) || st->tel.cut_active || (st->tel.torque_rate < -350.0f);
    if (engine_alive && !st->tel.cut_active) {
        float load_n = asd_clamp((load_now - sp->b2_load_thresh) / (1.0f - sp->b2_load_thresh), 0.0f, 1.0f);
        float rpm_n  = asd_clamp((st->smooth_rpm - sp->b2_rpm_thresh) / 2100.0f, 0.0f, 1.0f);
        /* Nonlinear curve keeps cruise quiet while blooming richly under hard pull */
        b2_target = load_n * (0.28f + 0.72f * rpm_n);
        b2_target = b2_target * (0.65f + 0.35f * load_n);
    }

    /* Envelope time constants (per-sample one-pole coefficients) */
    float c_m  = 1.0f - asd_exp(-ASD_INV_SR / (master_target > st->env_master ? 0.060f : 0.180f));
    float c_b1 = 1.0f - asd_exp(-ASD_INV_SR / (b1_target > st->env_b1 ? sp->b1_attack_s : sp->b1_release_s));
    float b2_tau = (b2_target > st->env_b2)
        ? st->params.high_attack_s
        : (fast_cut ? st->params.high_release_s : (st->params.high_release_s * 1.35f));
    float c_b2 = 1.0f - asd_exp(-ASD_INV_SR / b2_tau);

    /* Update dynamic filters every block (saves CPU while staying click-free) */
    float load_filt = asd_clamp(st->smooth_load, 0.0f, 1.0f);
    float rpm_filt = asd_clamp((st->smooth_rpm - 800.0f) / 3800.0f, 0.0f, 1.0f);
    float b1_fc_t = sp->b1_lpf_idle_hz + (sp->b1_lpf_load_hz - sp->b1_lpf_idle_hz) * (0.65f * load_filt + 0.35f * rpm_filt);
    float b2_fc_t = sp->b2_lpf_idle_hz + (sp->b2_lpf_load_hz - sp->b2_lpf_idle_hz) * (0.55f * load_filt + 0.45f * rpm_filt);
    b2_fc_t = asd_clamp(b2_fc_t, sp->b2_lpf_idle_hz, sp->b2_lpf_ceil_hz);
    /* Never exceed 1500 Hz to prevent tweeter localization on SA688 HK */
    if (b2_fc_t > 1500.0f) b2_fc_t = 1500.0f;

    float f_a = 1.0f - asd_exp(-block_dt / 0.040f);
    st->b1_lpf_fc += (b1_fc_t - st->b1_lpf_fc) * f_a;
    st->b2_lpf_fc += (b2_fc_t - st->b2_lpf_fc) * f_a;
    bq_lpf(&st->b1_lpf1, st->b1_lpf_fc, 0.5412f);
    bq_lpf(&st->b1_lpf2, st->b1_lpf_fc, 1.3065f);
    bq_lpf(&st->b2_lpf1, st->b2_lpf_fc, 0.5412f);
    bq_lpf(&st->b2_lpf2, st->b2_lpf_fc, 1.3065f);

    /* Crank phase step per sample: rpm/60 revolutions/sec * 2*pi rad/rev */
    const double dphase = (double)(st->smooth_rpm * (ASD_TWO_PI / (60.0f * ASD_SR)));
    const float b1_scale = sp->b1_gain * st->params.hump_gain;
    const float b2_scale = sp->b2_gain * st->params.high_gain;
    const float master_gain = sp->master_trim * st->params.volume;
    const float drive = 1.0f + sp->b2_drive * load_filt;

    float peak = 0.0f;
    float b1_sq = 0.0f;
    float b2_sq = 0.0f;

    for (uint32_t i = 0; i < frames; ++i) {
        st->env_master += (master_target - st->env_master) * c_m;
        st->env_b1 += (b1_target - st->env_b1) * c_b1;
        st->env_b2 += (b2_target - st->env_b2) * c_b2;

        float ph = (float)st->crank_phase;
        float s1 = 0.0f;
        float s2 = 0.0f;

        /* Phase-locked additive engine orders from single 720-degree crank accumulator */
        for (int k = 0; k < ASD_ORDER_COUNT; ++k) {
            float w1 = sp->b1_orders[k];
            float w2 = sp->b2_orders[k];
            if (w1 > 0.0f || w2 > 0.0f) {
                float osc = asd_sin(ph * kOrders[k]);
                s1 += osc * w1;
                s2 += osc * w2;
            }
        }

        /* Gentle firing-cycle air/exhaust turbulence for Band 2 realism */
        float n_raw = xorshift_noise(&st->rng);
        float n_bp = bq_step(&st->air_bp, n_raw);
        float pulse_mod = 0.55f + 0.45f * asd_sin(ph * 3.0f);
        s2 = asd_tanh(s2 * drive) + n_bp * (sp->b2_air_gain * pulse_mod * (0.35f + 0.65f * load_filt));

        /* Band 1 filtering (38 Hz HPF + 24 dB/oct dynamic LPF) */
        float y1 = bq_step(&st->b1_hpf, s1);
        y1 = bq_step(&st->b1_lpf1, y1);
        y1 = bq_step(&st->b1_lpf2, y1);
        y1 *= st->env_b1 * b1_scale;

        /* Band 2 filtering (220 Hz HPF + 24 dB/oct dynamic LPF <= 1500 Hz) */
        float y2 = bq_step(&st->b2_hpf, s2);
        y2 = bq_step(&st->b2_lpf1, y2);
        y2 = bq_step(&st->b2_lpf2, y2);
        y2 *= st->env_b2 * b2_scale;

        float sum = (y1 + y2) * st->env_master * master_gain;
        float lim = soft_limit(sum);
        out[i] = lim;

        float ab = asd_fabs(lim);
        if (ab > peak) peak = ab;
        b1_sq += y1 * y1;
        b2_sq += y2 * y2;

        st->crank_phase += dphase;
        if (st->crank_phase >= ASD_FOUR_PI) {
            st->crank_phase -= ASD_FOUR_PI;
        }
    }

    st->last_peak = peak;
    if (frames > 0) {
        float inv_n = 1.0f / (float)frames;
        st->last_b1_rms = asd_clamp(asd_sqrt(b1_sq * inv_n), 0.0f, 1.0f);
        st->last_b2_rms = asd_clamp(asd_sqrt(b2_sq * inv_n), 0.0f, 1.0f);
    }
    asd_dsp_advance_stale(st, block_dt);
}

void asd_decim_2x(AsdDsp *st, const float *in48, float *out24, uint32_t out_frames) {
    const uint32_t mask = ASD_DECIM_HIST - 1u;
    for (uint32_t i = 0; i < out_frames; ++i) {
        /* Push two 48 kHz samples into ring buffer */
        st->decim_buf[st->decim_pos & mask] = in48[i * 2u];
        st->decim_pos++;
        st->decim_buf[st->decim_pos & mask] = in48[i * 2u + 1u];
        st->decim_pos++;

        float acc = 0.0f;
        uint32_t idx = st->decim_pos - 1u;
        for (uint32_t t = 0; t < ASD_DECIM_TAPS; ++t) {
            acc += st->decim_buf[(idx - t) & mask] * kDecimTaps[t];
        }
        out24[i] = soft_limit(acc);
    }
}

static int16_t f_to_s16(float x) {
    float v = asd_clamp(x, -1.0f, 1.0f) * 32767.0f;
    return (int16_t)(v >= 0.0f ? v + 0.5f : v - 0.5f);
}

void asd_dsp_render_24k_s16(AsdDsp *st, int16_t *out, uint32_t out_frames) {
    float buf48[ASD20D_BLOCK_48K];
    float buf24[ASD20D_BLOCK_24K];
    uint32_t done = 0;
    while (done < out_frames) {
        uint32_t chunk = out_frames - done;
        if (chunk > ASD20D_BLOCK_24K) chunk = ASD20D_BLOCK_24K;
        asd_dsp_render_48k(st, buf48, chunk * 2u);
        asd_decim_2x(st, buf48, buf24, chunk);
        for (uint32_t i = 0; i < chunk; ++i) {
            out[done + i] = f_to_s16(buf24[i]);
        }
        done += chunk;
    }
}

void asd_dsp_render_48k_stereo_s16(AsdDsp *st, int16_t *out, uint32_t frames) {
    float buf48[ASD20D_BLOCK_48K];
    uint32_t done = 0;
    while (done < frames) {
        uint32_t chunk = frames - done;
        if (chunk > ASD20D_BLOCK_48K) chunk = ASD20D_BLOCK_48K;
        asd_dsp_render_48k(st, buf48, chunk);
        for (uint32_t i = 0; i < chunk; ++i) {
            int16_t s = f_to_s16(buf48[i]);
            out[(done + i) * 2u] = s;
            out[(done + i) * 2u + 1u] = s;
        }
        done += chunk;
    }
}

/* Built-in 12-second B47D20 + ZF 8HP demo profile for bench preview */
void asd_demo_step(float t_s, float *rpm_out, float *torque_out, float *speed_out) {
    /* Loop every 12 s: idle -> WOT 1->2->3 -> lift -> MHEV coast -> restart */
    float t = t_s;
    while (t >= 12.0f) t -= 12.0f;
    while (t < 0.0f) t += 12.0f;

    float rpm = 820.0f, tq = 18.0f, spd = 0.0f;
    if (t < 1.0f) {
        rpm = 820.0f; tq = 18.0f; spd = 0.0f;
    } else if (t < 3.0f) { /* 1st gear pull */
        float u = (t - 1.0f) / 2.0f;
        rpm = 1200.0f + u * 3100.0f; tq = 340.0f + 45.0f * (1.0f - asd_fabs(u - 0.5f)); spd = u * 44.0f;
    } else if (t < 3.16f) { /* ZF 8HP 1->2 shift torque cut */
        float u = (t - 3.0f) / 0.16f;
        rpm = 4300.0f - u * 1650.0f; tq = 20.0f; spd = 44.0f + u * 2.0f;
    } else if (t < 5.3f) { /* 2nd gear pull */
        float u = (t - 3.16f) / 2.14f;
        rpm = 2650.0f + u * 1850.0f; tq = 395.0f; spd = 46.0f + u * 42.0f;
    } else if (t < 5.46f) { /* ZF 8HP 2->3 shift torque cut */
        float u = (t - 5.3f) / 0.16f;
        rpm = 4500.0f - u * 1550.0f; tq = 15.0f; spd = 88.0f + u * 2.0f;
    } else if (t < 7.2f) { /* 3rd gear pull */
        float u = (t - 5.46f) / 1.74f;
        rpm = 2950.0f + u * 1250.0f; tq = 375.0f; spd = 90.0f + u * 36.0f;
    } else if (t < 9.2f) { /* Sharp throttle lift */
        float u = (t - 7.2f) / 2.0f;
        rpm = 4200.0f - u * 2200.0f; tq = -25.0f; spd = 126.0f - u * 22.0f;
    } else if (t < 10.8f) { /* 48V MHEV Segeln coasting (ICE off) */
        rpm = 0.0f; tq = 0.0f; spd = 104.0f - (t - 9.2f) * 6.0f;
    } else { /* Restart to idle */
        rpm = 850.0f; tq = 22.0f; spd = 90.0f;
    }
    if (rpm_out) *rpm_out = rpm;
    if (torque_out) *torque_out = tq;
    if (speed_out) *speed_out = spd;
}
