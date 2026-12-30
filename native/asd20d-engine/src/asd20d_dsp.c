/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 *
 * Clean-room 4-stem spatial engine-order Active Sound synthesizer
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
    /* 0: B57_DEEP — G31 540d-inspired deep warm I6 diesel body + dark smooth growl */
    {
        "B57_DEEP",
        /* b1: 0.5x  1.0x  1.5x  2.0x  2.5x  3.0x  4.5x  6.0x */
        { 0.12f, 0.54f, 0.84f, 0.03f, 0.00f, 0.50f, 0.05f, 0.00f },
        /* b2: 0.5x  1.0x  1.5x  2.0x  2.5x  3.0x  4.5x  6.0x */
        { 0.00f, 0.00f, 0.16f, 0.00f, 0.00f, 0.54f, 0.28f, 0.14f },
        145.0f, 205.0f,
        195.0f, 640.0f, 840.0f,
        0.38f, 1650.0f,
        1.15f, 0.12f, 380.0f, 1.15f,
        0.96f, 0.44f, 0.74f,
        0.140f, 0.210f, 0.300f, 0.050f,
        0.10f, 1450.0f, 3100.0f
    },
    /* 1: B57_SPORT — M550d/M340d punchy I6 diesel with restrained low-mid bloom */
    {
        "B57_SPORT",
        { 0.10f, 0.50f, 0.80f, 0.04f, 0.00f, 0.56f, 0.08f, 0.00f },
        { 0.00f, 0.00f, 0.18f, 0.00f, 0.00f, 0.56f, 0.34f, 0.18f },
        155.0f, 215.0f,
        210.0f, 760.0f, 960.0f,
        0.32f, 1500.0f,
        1.40f, 0.16f, 440.0f, 1.10f,
        0.98f, 0.54f, 0.76f,
        0.125f, 0.195f, 0.270f, 0.045f,
        0.14f, 1550.0f, 3500.0f
    },
    /* 2: B58_SILK — smoother gasoline inline-6 character without shrill highs */
    {
        "B58_SILK",
        { 0.08f, 0.44f, 0.78f, 0.02f, 0.00f, 0.58f, 0.12f, 0.02f },
        { 0.00f, 0.00f, 0.14f, 0.00f, 0.00f, 0.52f, 0.38f, 0.22f },
        155.0f, 215.0f,
        210.0f, 820.0f, 1020.0f,
        0.35f, 1750.0f,
        1.25f, 0.14f, 480.0f, 1.20f,
        0.90f, 0.50f, 0.74f,
        0.135f, 0.200f, 0.310f, 0.050f,
        0.11f, 1600.0f, 3600.0f
    },
    /* 3: V8_LOW — deep rumble using 0.5x/1.0x/1.5x/2.5x/3.0x (very subtle turbo) */
    {
        "V8_LOW",
        { 0.24f, 0.66f, 0.44f, 0.04f, 0.32f, 0.36f, 0.04f, 0.00f },
        { 0.00f, 0.00f, 0.16f, 0.00f, 0.34f, 0.48f, 0.22f, 0.12f },
        135.0f, 195.0f,
        185.0f, 580.0f, 780.0f,
        0.34f, 1450.0f,
        1.45f, 0.14f, 350.0f, 1.05f,
        1.02f, 0.42f, 0.72f,
        0.150f, 0.220f, 0.290f, 0.052f,
        0.08f, 1350.0f, 2800.0f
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
    v.u = 0x5f375a86u - (v.u >> 1);
    float y = v.f;
    float hx = 0.5f * x;
    y = y * (1.5f - hx * y * y);
    y = y * (1.5f - hx * y * y);
    y = y * (1.5f - hx * y * y);
    return x * y;
}

static float reduce_pi(float x) {
    float k = (float)((int)(x * (1.0f / ASD_TWO_PI) + (x >= 0.0f ? 0.5f : -0.5f)));
    return x - k * ASD_TWO_PI;
}

float asd_sin(float x) {
    float r = reduce_pi(x);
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

/* ---------------- Biquad & All-pass helpers ---------------- */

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

static float ap_step(AsdAllpass *a, float x) {
    float y = -a->c * x + a->z1;
    a->z1 = x + a->c * y;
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
    return ((float)((int32_t)(x >> 8)) * (1.0f / 8388608.0f)) - 1.0f;
}

static int16_t f_to_s16(float x) {
    float v = asd_clamp(x, -1.0f, 1.0f) * 32767.0f;
    return (int16_t)(v >= 0.0f ? v + 0.5f : v - 0.5f);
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
    st->params.hump_gain = 1.10f;
    st->params.high_gain = 0.85f;
    st->params.spatial_rear_gain = 1.0f;
    st->params.rear_door_gain = 0.75f;
    st->params.turbo_right_gain = 0.35f;
    st->params.high_attack_s = kPresets[0].b2_attack_s;
    st->params.high_release_s = kPresets[0].b2_release_s;
    st->params.max_torque_nm = 400.0f;
    st->params.logic7_matrix = 1u;
    st->params.auto_drive_mode = 1u;
    st->params.on = 0;

    st->tel.pedal_pct = -1.0f;
    st->tel.boost_bar = -1.0f;
    st->tel.gear = ASD_GEAR_UNKNOWN;
    st->tel.drive_mode = ASD_MODE_COMFORT;
    st->tel.engine_run = 0;
    st->tel.stale_s = 10.0f;
    st->tel.stale_rpm_s = 10.0f;
    st->tel.stale_torque_s = 10.0f;
    st->tel.stale_pedal_s = 10.0f;
    st->rng = 0xB47D2055u;

    const AsdPresetSpec *sp = asd_preset_get(0);
    st->b1_lpf_fc = sp->b1_lpf_idle_hz;
    st->b2_lpf_fc = sp->b2_lpf_idle_hz;
    st->turbo_hz = sp->turbo_base_hz;

    /* Stem 1: Underseat subs + front low-end foundation (34-205 Hz) */
    bq_hpf(&st->b1_hpf, 34.0f, 0.7071f);
    bq_lpf(&st->b1_lpf1, st->b1_lpf_fc, 0.5412f);
    bq_lpf(&st->b1_lpf2, st->b1_lpf_fc, 1.3065f);

    /* Stem 2: Warm baritone rear-door low-mids (105-330 Hz) */
    bq_hpf(&st->rd_hpf, 105.0f, 0.7071f);
    bq_lpf(&st->rd_lpf, 330.0f, 0.7071f);

    /* Stem 3: Dark smooth rear-roof/D-pillar exhaust growl (185-1050 Hz) */
    bq_hpf(&st->b2_hpf, 185.0f, 0.7071f);
    bq_lpf(&st->b2_lpf1, st->b2_lpf_fc, 0.5412f);
    bq_lpf(&st->b2_lpf2, st->b2_lpf_fc, 1.3065f);
    bq_bpf(&st->air_bp, sp->air_bp_hz, sp->air_bp_q);

    /* Stem 4: Quiet, soft passenger-side VTG turbo/intake whisper */
    bq_bpf(&st->intake_bp, 1350.0f, 0.85f);
    bq_hpf(&st->turbo_hpf, 1100.0f, 0.7071f);

    /* Quadrature all-pass decorrelation pair for Logic 7 surround steering */
    st->ap_l1.c =  0.72f;
    st->ap_l2.c =  0.25f;
    st->ap_r1.c = -0.35f;
    st->ap_r2.c = -0.78f;
}

void asd_dsp_set_params(AsdDsp *st, const AsdParams *p) {
    uint8_t prev_preset = st->params.preset;
    st->params.preset = (p->preset < ASD_PRESET_COUNT) ? p->preset : 0;
    st->params.volume = asd_clamp(asd_isfinite(p->volume) ? p->volume : 0.0f, 0.0f, 1.0f);
    st->params.hump_gain = asd_clamp(asd_isfinite(p->hump_gain) ? p->hump_gain : 1.10f, 0.0f, 1.5f);
    st->params.high_gain = asd_clamp(asd_isfinite(p->high_gain) ? p->high_gain : 0.85f, 0.0f, 1.5f);
    st->params.spatial_rear_gain = asd_clamp(asd_isfinite(p->spatial_rear_gain) ? p->spatial_rear_gain : 1.0f, 0.0f, 1.5f);
    st->params.rear_door_gain = asd_clamp(asd_isfinite(p->rear_door_gain) ? p->rear_door_gain : 0.75f, 0.0f, 1.0f);
    st->params.turbo_right_gain = asd_clamp(asd_isfinite(p->turbo_right_gain) ? p->turbo_right_gain : 0.35f, 0.0f, 1.5f);
    st->params.high_attack_s = asd_clamp(asd_isfinite(p->high_attack_s) ? p->high_attack_s : 0.30f, 0.10f, 0.60f);
    st->params.high_release_s = asd_clamp(asd_isfinite(p->high_release_s) ? p->high_release_s : 0.05f, 0.02f, 0.25f);
    st->params.max_torque_nm = asd_clamp(asd_isfinite(p->max_torque_nm) ? p->max_torque_nm : 400.0f, 100.0f, 1200.0f);
    st->params.logic7_matrix = p->logic7_matrix ? 1u : 0u;
    st->params.auto_drive_mode = p->auto_drive_mode ? 1u : 0u;
    st->params.on = p->on ? 1u : 0u;

    if (prev_preset != st->params.preset) {
        const AsdPresetSpec *sp = asd_preset_get(st->params.preset);
        bq_bpf(&st->air_bp, sp->air_bp_hz, sp->air_bp_q);
    }
}

static float b47_req_torque_nm(float pedal_pct, float rpm, float max_torque_nm) {
    if (pedal_pct < 2.0f) return -15.0f;
    float p = asd_clamp(pedal_pct * 0.01f, 0.0f, 1.0f);
    float p_curve = p * (0.65f + 0.35f * p);
    float rpm_env = 1.0f;
    if (rpm < 1400.0f) {
        rpm_env = 0.45f + 0.55f * asd_clamp((rpm - 700.0f) / 700.0f, 0.0f, 1.0f);
    } else if (rpm > 2800.0f) {
        rpm_env = 1.0f - 0.32f * asd_clamp((rpm - 2800.0f) / 1800.0f, 0.0f, 1.0f);
    }
    return max_torque_nm * rpm_env * p_curve;
}

static float b47_req_boost_bar(float req_tq, float max_torque_nm, float rpm) {
    if (req_tq <= 0.0f || max_torque_nm <= 1.0f) return 0.0f;
    float rpm_fac = asd_clamp((rpm - 900.0f) / 1100.0f, 0.0f, 1.0f);
    return asd_clamp((req_tq / max_torque_nm) * 1.95f * rpm_fac, 0.0f, 2.2f);
}

static void trigger_shift_thump(AsdDsp *st) {
    if (st->shift_thump_cooldown_s <= 0.0f) {
        st->shift_thump_env = 1.0f;
        st->shift_thump_phase = 0.0f;
        st->shift_thump_cooldown_s = 0.280f;
    }
}

static void update_delta_model(AsdDsp *st) {
    if (st->tel.pedal_pct >= 0.0f) {
        float req_tq = b47_req_torque_nm(st->tel.pedal_pct, st->tel.rpm, st->params.max_torque_nm);
        float req_bst = b47_req_boost_bar(req_tq, st->params.max_torque_nm, st->tel.rpm);
        float dtq = req_tq - st->tel.torque_nm;
        float dbst = (st->tel.boost_bar >= 0.0f)
            ? (req_bst - st->tel.boost_bar)
            : ((dtq / st->params.max_torque_nm) * 1.5f);

        st->tel.req_torque_nm = req_tq;
        st->tel.req_boost_bar = req_bst;
        st->tel.delta_tq_nm = dtq;
        st->tel.delta_boost_bar = dbst;

        if (st->tel.pedal_pct > 45.0f && st->tel.cut_active) {
            st->tel.delta_phase = ASD_PHASE_SHIFT_CUT;
        } else if (st->tel.cut_active || dtq < -75.0f || dbst < -0.25f) {
            st->tel.delta_phase = ASD_PHASE_LIFT_OFF;
        } else if (st->tel.pedal_pct > 25.0f && (dtq > 75.0f || dbst > 0.25f)) {
            st->tel.delta_phase = ASD_PHASE_SPOOL;
        } else if (st->tel.load > 0.35f && asd_fabs(dtq) <= 80.0f) {
            st->tel.delta_phase = ASD_PHASE_ON_TARGET;
        } else {
            st->tel.delta_phase = ASD_PHASE_IDLE;
        }
    } else {
        st->tel.req_torque_nm = st->tel.torque_nm;
        st->tel.req_boost_bar = (st->tel.boost_bar >= 0.0f) ? st->tel.boost_bar : 0.0f;
        st->tel.delta_tq_nm = 0.0f;
        st->tel.delta_boost_bar = 0.0f;
        if (st->tel.cut_active) st->tel.delta_phase = ASD_PHASE_SHIFT_CUT;
        else if (st->tel.load > 0.35f) st->tel.delta_phase = ASD_PHASE_ON_TARGET;
        else st->tel.delta_phase = ASD_PHASE_IDLE;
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

        /* ZF 8HP torque-intervention / lift-off detector */
        if (st->tel.torque_rate < -350.0f || inst_tq_rate < -450.0f) {
            st->cut_hold_s = 0.085f;
            st->tel.cut_active = 1;
            update_delta_model(st);
            if (st->tel.pedal_pct > 45.0f) {
                /* Foot stays planted -> ZF 8HP torque intervention shift-thump */
                trigger_shift_thump(st);
            } else if (st->tel.boost_bar > 0.55f || st->tel.load > 0.55f) {
                float flt = (st->tel.pedal_pct >= 0.0f)
                    ? asd_clamp((-st->tel.delta_boost_bar) * 1.0f + (-st->tel.delta_tq_nm / st->params.max_torque_nm) * 0.55f, 0.35f, 1.0f)
                    : asd_clamp(0.65f + 0.35f * st->tel.load, 0.5f, 1.0f);
                if (flt > st->flutter_env) st->flutter_env = flt;
            }
        }
    }
    update_delta_model(st);
}

void asd_dsp_feed(AsdDsp *st, float rpm, float torque_nm, float speed_kmh, float dt_s) {
    asd_dsp_feed_ex(st, rpm, torque_nm, speed_kmh, dt_s, dt_s, ASD_FRESH_BOTH);
}

void asd_dsp_feed_predictive(AsdDsp *st, float pedal_pct, float dt_pedal_s,
                             float boost_bar, int8_t gear, uint8_t drive_mode,
                             uint8_t engine_run, uint8_t flags2) {
    if (drive_mode <= ASD_MODE_SPORT_PLUS) {
        st->tel.drive_mode = drive_mode;
    }
    if (engine_run <= 3u) {
        st->tel.engine_run = engine_run;
    }

    /* Upshift under load triggers a crisp cut + shift-thump immediately */
    if (gear != ASD_GEAR_UNKNOWN && gear >= -1 && gear <= 10) {
        int8_t prev_g = st->tel.gear;
        if (prev_g >= 1 && prev_g <= 9 && gear > prev_g && st->tel.load > 0.30f) {
            st->cut_hold_s = 0.085f;
            st->tel.cut_active = 1;
            trigger_shift_thump(st);
        }
        st->tel.gear = gear;
    }

    if ((flags2 & ASD_FLAG2_BOOST_FRESH) && asd_isfinite(boost_bar)) {
        if (boost_bar < 0.0f) {
            st->tel.boost_bar = -1.0f;
        } else {
            st->tel.boost_bar = asd_clamp(boost_bar, 0.0f, 5.0f);
        }
    }

    if ((flags2 & ASD_FLAG2_PEDAL_FRESH) && asd_isfinite(pedal_pct)) {
        if (pedal_pct < 0.0f) {
            st->tel.pedal_pct = -1.0f;
            st->tel.pedal_rate = 0.0f;
        } else {
            float ped = asd_clamp(pedal_pct, 0.0f, 100.0f);
            float prev_ped = st->tel.pedal_pct;
            float dt_p = asd_clamp(asd_isfinite(dt_pedal_s) ? dt_pedal_s : 0.050f, 0.005f, 0.50f);
            int is_lift = 0;
            if (prev_ped >= 0.0f && st->tel.stale_pedal_s <= 0.8f) {
                float inst_pr = asd_clamp((ped - prev_ped) / dt_p, -2000.0f, 2000.0f);
                st->tel.pedal_rate = st->tel.pedal_rate * 0.30f + inst_pr * 0.70f;

                /* Predictive tip-in intake rush pulse (leads boost & torque by ~40-120 ms) */
                if (inst_pr > 140.0f && ped > 18.0f) {
                    float boost_tip = asd_clamp(inst_pr / 600.0f, 0.25f, 1.0f);
                    if (boost_tip > st->tipin_pulse) st->tipin_pulse = boost_tip;
                }

                /* Predictive pedal lift-off pre-cut BEFORE torque even drops */
                if (st->tel.pedal_rate < -180.0f || inst_pr < -240.0f || (prev_ped > 25.0f && ped < 4.0f)) {
                    is_lift = 1;
                }
            } else {
                st->tel.pedal_rate = 0.0f;
            }
            st->tel.pedal_pct = ped;
            st->tel.stale_pedal_s = 0.0f;

            if (is_lift) {
                st->cut_hold_s = 0.085f;
                st->tel.cut_active = 1;
                update_delta_model(st);
                if (st->tel.boost_bar > 0.55f || st->tel.load > 0.55f || prev_ped > 45.0f) {
                    float flt = asd_clamp((-st->tel.delta_boost_bar) * 1.0f + (-st->tel.delta_tq_nm / st->params.max_torque_nm) * 0.55f, 0.35f, 1.0f);
                    if (flt > st->flutter_env) st->flutter_env = flt;
                }
            }
        }
    }
    update_delta_model(st);
}

void asd_dsp_advance_stale(AsdDsp *st, float dt_s) {
    if (!asd_isfinite(dt_s) || dt_s <= 0.0f) return;
    st->tel.stale_s = asd_clamp(st->tel.stale_s + dt_s, 0.0f, 60.0f);
    st->tel.stale_rpm_s = asd_clamp(st->tel.stale_rpm_s + dt_s, 0.0f, 60.0f);
    st->tel.stale_torque_s = asd_clamp(st->tel.stale_torque_s + dt_s, 0.0f, 60.0f);
    st->tel.stale_pedal_s = asd_clamp(st->tel.stale_pedal_s + dt_s, 0.0f, 60.0f);
    st->tel.extrap_s = asd_clamp(st->tel.extrap_s + dt_s, 0.0f, 1.0f);
    if (st->shift_thump_cooldown_s > 0.0f) {
        st->shift_thump_cooldown_s -= dt_s;
        if (st->shift_thump_cooldown_s < 0.0f) st->shift_thump_cooldown_s = 0.0f;
    }
    if (st->cut_hold_s > 0.0f) {
        st->cut_hold_s -= dt_s;
        if (st->cut_hold_s <= 0.0f) {
            st->cut_hold_s = 0.0f;
            st->tel.cut_active = 0;
        }
    }
}

/* Internal 4-stem block generator.
 * If stereo_mode==1, Band 2 LPF ceiling opens to 2200 Hz (safe behind rear roof speakers)
 * and Logic 7 quadrature difference steering + Haas delays are applied.
 * If stereo_mode==0, Band 2 LPF stays <= 1500 Hz and stems sum pre-matrix (mono-safe).
 */
static void render_block_internal(AsdDsp *st, float *mono_out, float *stereo_out,
                                  int16_t *s51_out, uint32_t frames, int stereo_mode,
                                  int isolate_stem) {
    const AsdPresetSpec *sp = asd_preset_get(st->params.preset);
    const float block_dt = (float)frames * ASD_INV_SR;

    /* Bounded predictive RPM extrapolation (max 35 ms lead) */
    float lead_s = st->tel.extrap_s < 0.035f ? st->tel.extrap_s : 0.035f;
    float pred_rpm = asd_clamp(st->tel.rpm + st->tel.rpm_rate * lead_s, 0.0f, 9000.0f);

    /* Drive mode auto scaling */
    float mode_master = 1.0f;
    float mode_b2_mult = 1.0f;
    float mode_b2_thresh_delta = 0.0f;
    float mode_turbo_mult = 1.0f;
    if (st->params.auto_drive_mode) {
        if (st->tel.drive_mode == ASD_MODE_ECO) {
            mode_master = 0.45f;
            mode_b2_mult = 0.15f;
            mode_turbo_mult = 0.40f;
        } else if (st->tel.drive_mode == ASD_MODE_SPORT) {
            mode_master = 1.15f;
            mode_b2_mult = 1.10f;
            mode_b2_thresh_delta = -0.06f;
            mode_turbo_mult = 1.15f;
        } else if (st->tel.drive_mode == ASD_MODE_SPORT_PLUS) {
            mode_master = 1.22f;
            mode_b2_mult = 1.20f;
            mode_b2_thresh_delta = -0.08f;
            mode_turbo_mult = 1.28f;
        }
    }

    /* Master enable gate: MHEV Segeln (engine_run == 1 MOTOR_AUS or RPM < 450) or stale (> 1.2 s) */
    int engine_alive = st->params.on &&
                       (st->tel.engine_run != 1u) &&
                       (st->tel.rpm >= 450.0f) &&
                       (st->tel.stale_s < 1.20f);
    float master_target = engine_alive ? 1.0f : 0.0f;

    /* Smooth RPM, load, and boost (tightened for low-latency pedal response) */
    float rpm_alpha = 1.0f - asd_exp(-block_dt / 0.010f);
    st->smooth_rpm += (pred_rpm - st->smooth_rpm) * rpm_alpha;

    float load_now = st->tel.load;
    float load_alpha = 1.0f - asd_exp(-block_dt / 0.012f);
    st->smooth_load += (load_now - st->smooth_load) * load_alpha;

    float raw_boost = (st->tel.boost_bar >= 0.0f)
        ? asd_clamp(st->tel.boost_bar / 2.2f, 0.0f, 1.0f)
        : asd_clamp(load_now * asd_clamp((st->smooth_rpm - 1100.0f) / 1400.0f, 0.0f, 1.0f), 0.0f, 1.0f);
    float boost_alpha = 1.0f - asd_exp(-block_dt / 0.020f);
    st->smooth_boost += (raw_boost - st->smooth_boost) * boost_alpha;

    /* Classify Req - Act DME delta phase */
    update_delta_model(st);
    float spool_effort = 0.0f;
    if (engine_alive && st->tel.delta_phase == ASD_PHASE_SPOOL) {
        float max_tq = st->params.max_torque_nm > 1.0f ? st->params.max_torque_nm : 400.0f;
        float tq_def = asd_clamp(st->tel.delta_tq_nm / max_tq, 0.0f, 1.0f);
        float bst_def = asd_clamp(st->tel.delta_boost_bar / 1.5f, 0.0f, 1.0f);
        spool_effort = tq_def > bst_def ? tq_def : bst_def;
    }

    /* Stem 1 ("Горб" / underseat subs + front low-end foundation) target */
    float b1_target = engine_alive ? (0.36f + 0.64f * asd_clamp(load_now * 1.15f, 0.0f, 1.0f)) : 0.0f;
    if (st->smooth_rpm < 700.0f) {
        b1_target *= asd_clamp((st->smooth_rpm - 420.0f) / 280.0f, 0.0f, 1.0f);
    }
    if (spool_effort > 0.0f) {
        b1_target = asd_clamp(b1_target + 0.22f * spool_effort, 0.0f, 1.35f);
    }

    /* Stem 3 ("Тёмный рык" / rear roof exhaust) target */
    float b2_target = 0.0f;
    int fast_cut = (!engine_alive) || st->tel.cut_active || (st->tel.torque_rate < -350.0f);
    float b2_thresh = asd_clamp(sp->b2_load_thresh + mode_b2_thresh_delta, 0.15f, 0.75f);
    if (engine_alive && !st->tel.cut_active) {
        float load_n = asd_clamp((load_now - b2_thresh) / (1.0f - b2_thresh), 0.0f, 1.0f);
        float rpm_n  = asd_clamp((st->smooth_rpm - sp->b2_rpm_thresh) / 2100.0f, 0.0f, 1.0f);
        b2_target = load_n * (0.28f + 0.72f * rpm_n);
        b2_target = b2_target * (0.65f + 0.35f * load_n) * mode_b2_mult;
        if (spool_effort > 0.0f) {
            b2_target *= (1.0f - 0.35f * spool_effort);
        }
        b2_target = asd_clamp(b2_target, 0.0f, 1.35f);
    }

    /* Stem 4 (quiet passenger-side VTG turbo/intake) target */
    float turbo_target = 0.0f;
    if (engine_alive) {
        float rpm_spool = asd_clamp((st->smooth_rpm - 1150.0f) / 2200.0f, 0.0f, 1.0f);
        float spool = st->smooth_boost * (0.40f + 0.60f * rpm_spool);
        if (st->tel.cut_active) spool *= 0.28f;
        turbo_target = asd_clamp(spool + st->tipin_pulse * 0.55f + 0.55f * spool_effort, 0.0f, 1.45f) * mode_turbo_mult;
    }

    /* Per-sample one-pole envelope coefficients */
    float c_m  = 1.0f - asd_exp(-ASD_INV_SR / (master_target > st->env_master ? 0.060f : 0.180f));
    float c_b1 = 1.0f - asd_exp(-ASD_INV_SR / (b1_target > st->env_b1 ? sp->b1_attack_s : sp->b1_release_s));
    float b2_tau = (b2_target > st->env_b2)
        ? st->params.high_attack_s
        : (fast_cut ? st->params.high_release_s : (st->params.high_release_s * 1.35f));
    float c_b2 = 1.0f - asd_exp(-ASD_INV_SR / b2_tau);
    float c_tb = 1.0f - asd_exp(-ASD_INV_SR / (turbo_target > st->env_turbo ? 0.055f : (fast_cut ? 0.080f : 0.160f)));
    float c_tip = 1.0f - asd_exp(-ASD_INV_SR / 0.140f);
    float c_flt = 1.0f - asd_exp(-ASD_INV_SR / 0.160f);
    float c_thump = 1.0f - asd_exp(-ASD_INV_SR / 0.045f);

    /* Update dynamic filters once per block (rolled off above ~950-1050 Hz to avoid B47 clatter) */
    float load_filt = asd_clamp(st->smooth_load, 0.0f, 1.0f);
    float rpm_filt = asd_clamp((st->smooth_rpm - 800.0f) / 3800.0f, 0.0f, 1.0f);
    float b1_fc_t = sp->b1_lpf_idle_hz + (sp->b1_lpf_load_hz - sp->b1_lpf_idle_hz) * (0.65f * load_filt + 0.35f * rpm_filt);
    float max_b2_ceil = stereo_mode ? 1050.0f : 900.0f;
    float b2_hi_target = stereo_mode ? asd_clamp(sp->b2_lpf_load_hz * 1.20f, 680.0f, 1050.0f) : sp->b2_lpf_load_hz;
    float b2_fc_t = sp->b2_lpf_idle_hz + (b2_hi_target - sp->b2_lpf_idle_hz) * (0.55f * load_filt + 0.45f * rpm_filt);
    float b2_ceil = stereo_mode ? max_b2_ceil : sp->b2_lpf_ceil_hz;
    if (b2_ceil > max_b2_ceil) b2_ceil = max_b2_ceil;
    b2_fc_t = asd_clamp(b2_fc_t, sp->b2_lpf_idle_hz, b2_ceil);

    float f_a = 1.0f - asd_exp(-block_dt / 0.040f);
    st->b1_lpf_fc += (b1_fc_t - st->b1_lpf_fc) * f_a;
    st->b2_lpf_fc += (b2_fc_t - st->b2_lpf_fc) * f_a;
    bq_lpf(&st->b1_lpf1, st->b1_lpf_fc, 0.5412f);
    bq_lpf(&st->b1_lpf2, st->b1_lpf_fc, 1.3065f);
    bq_lpf(&st->b2_lpf1, st->b2_lpf_fc, 0.5412f);
    bq_lpf(&st->b2_lpf2, st->b2_lpf_fc, 1.3065f);

    float turbo_hz_t = sp->turbo_base_hz + (sp->turbo_max_hz - sp->turbo_base_hz) * asd_clamp(0.65f * st->smooth_boost + 0.35f * rpm_filt, 0.0f, 1.0f);
    turbo_hz_t += 350.0f * spool_effort;
    st->turbo_hz += (turbo_hz_t - st->turbo_hz) * f_a;

    const double dphase = (double)(st->smooth_rpm * (ASD_TWO_PI / (60.0f * ASD_SR)));
    const double dturb  = (double)(st->turbo_hz * (ASD_TWO_PI * ASD_INV_SR));
    const float dflt    = 16.0f * ASD_TWO_PI * ASD_INV_SR; /* ~16 Hz VTG flutter */
    const float dthump  = 78.0f * ASD_TWO_PI * ASD_INV_SR; /* 78 Hz ZF 8HP shift-thump */

    const float b1_scale = sp->b1_gain * st->params.hump_gain;
    const float b2_scale = sp->b2_gain * st->params.high_gain;
    const float rd_scale = st->params.rear_door_gain * 0.80f; /* warm baritone rear-door body */
    const float sp_rear  = st->params.spatial_rear_gain;
    const float tb_scale = sp->turbo_gain * st->params.turbo_right_gain;
    const float master_gain = sp->master_trim * st->params.volume * mode_master;
    const float drive = 1.0f + sp->b2_drive * load_filt;
    const int use_logic7 = st->params.logic7_matrix ? 1 : 0;

    float peak = 0.0f;
    float b1_sq = 0.0f, rd_sq = 0.0f, b2_sq = 0.0f, tb_sq = 0.0f;

    for (uint32_t i = 0; i < frames; ++i) {
        st->env_master += (master_target - st->env_master) * c_m;
        st->env_b1 += (b1_target - st->env_b1) * c_b1;
        st->env_b2 += (b2_target - st->env_b2) * c_b2;
        st->env_turbo += (turbo_target - st->env_turbo) * c_tb;
        st->tipin_pulse -= st->tipin_pulse * c_tip;
        st->flutter_env -= st->flutter_env * c_flt;
        st->shift_thump_env -= st->shift_thump_env * c_thump;
        float thump = st->shift_thump_env * asd_sin(st->shift_thump_phase);

        float ph = (float)st->crank_phase;
        float s1 = 0.0f;
        float s2 = 0.0f;
        for (int k = 0; k < ASD_ORDER_COUNT; ++k) {
            float w1 = sp->b1_orders[k];
            float w2 = sp->b2_orders[k];
            if (w1 > 0.0f || w2 > 0.0f) {
                float osc = asd_sin(ph * kOrders[k]);
                s1 += osc * w1;
                s2 += osc * w2;
            }
        }

        float n_raw = xorshift_noise(&st->rng);
        float n_bp = bq_step(&st->air_bp, n_raw);
        float pulse_mod = 0.55f + 0.45f * asd_sin(ph * 3.0f);
        s2 = asd_tanh(s2 * drive) + n_bp * (sp->b2_air_gain * pulse_mod * (0.35f + 0.65f * load_filt));

        /* Stem 1: underseat subs + front low-end foundation (34-205 Hz) + ZF 8HP shift-thump */
        float body = bq_step(&st->b1_hpf, s1);
        body = bq_step(&st->b1_lpf1, body);
        body = bq_step(&st->b1_lpf2, body);
        body = body * st->env_b1 * b1_scale + 0.26f * thump * st->params.hump_gain;

        /* Stem 2: warm baritone rear-door low-mids (105-330 Hz) + shift-thump punch */
        float rd_src = s1 * 0.70f + s2 * 0.30f;
        float rd = bq_step(&st->rd_hpf, rd_src);
        rd = bq_step(&st->rd_lpf, rd);
        rd = rd * (0.45f * st->env_b1 + 0.55f * st->env_b2) * rd_scale + 0.30f * thump * st->params.rear_door_gain;

        /* Stem 3: dark smooth rear-roof/D-pillar exhaust growl (slow bloom, sharp cut) */
        float roof = bq_step(&st->b2_hpf, s2);
        roof = bq_step(&st->b2_lpf1, roof);
        roof = bq_step(&st->b2_lpf2, roof);
        roof *= st->env_b2 * b2_scale;

        /* Stem 4: quiet, soft passenger-side VTG turbo & intake whisper */
        float intake_n = bq_step(&st->intake_bp, n_raw);
        float t_osc = asd_sin((float)st->turbo_phase);
        float flt_mod = 0.5f + 0.5f * asd_sin(st->flutter_phase);
        float flutter = st->flutter_env * flt_mod * (0.65f * intake_n + 0.35f * t_osc);
        float turbo_raw = (t_osc * 0.28f + intake_n * 0.62f) * st->env_turbo + flutter * 0.45f;
        float turbo = bq_step(&st->turbo_hpf, turbo_raw) * tb_scale;

        /* Haas delay lines for rear depth */
        st->rd_delay[st->rd_pos & (ASD_RD_DELAY_MAX - 1u)] = rd;
        float rd_del = st->rd_delay[(st->rd_pos - ASD_RD_DELAY_SMP) & (ASD_RD_DELAY_MAX - 1u)];
        st->rd_pos++;

        st->rf_delay[st->rf_pos & (ASD_RF_DELAY_MAX - 1u)] = roof;
        float rf_del = st->rf_delay[(st->rf_pos - ASD_RF_DELAY_SMP) & (ASD_RF_DELAY_MAX - 1u)];
        st->rf_pos++;

        /* Quadrature all-pass decorrelation for rear exhaust */
        float rf_ap_l = ap_step(&st->ap_l2, ap_step(&st->ap_l1, rf_del));
        float rf_ap_r = ap_step(&st->ap_r2, ap_step(&st->ap_r1, rf_del));

        float m_g = st->env_master * master_gain;

        float use_body  = (!isolate_stem || isolate_stem == 1) ? body : 0.0f;
        float use_rd    = (!isolate_stem || isolate_stem == 2) ? rd_del : 0.0f;
        float use_roof  = (!isolate_stem || isolate_stem == 3) ? rf_del : 0.0f;
        float use_rfl   = (!isolate_stem || isolate_stem == 3) ? rf_ap_l : 0.0f;
        float use_rfr   = (!isolate_stem || isolate_stem == 3) ? rf_ap_r : 0.0f;
        float use_turbo = (!isolate_stem || isolate_stem == 4) ? turbo : 0.0f;

        if (mono_out) {
            /* Strictly pre-matrix mono sum: ZERO anti-phase cancellation */
            float sum = (use_body + 0.65f * (isolate_stem == 2 ? rd : use_rd) +
                         (isolate_stem == 3 ? roof : roof * sp_rear) +
                         0.35f * use_turbo) * m_g;
            float lim = soft_limit(sum);
            mono_out[i] = lim;
            float ab = asd_fabs(lim);
            if (ab > peak) peak = ab;
        }

        if (stereo_out) {
            float roof_l, roof_r, rd_l, rd_r;
            if (use_logic7) {
                /* Strong L-R difference energy pushes exhaust growl to G31 rear roof speakers */
                roof_l = ( 0.50f * use_rfl + 0.40f * use_roof) * sp_rear;
                roof_r = (-0.50f * use_rfr - 0.40f * use_roof) * sp_rear;
                /* Warm baritone rear-door steering */
                rd_l =  0.52f * use_rd;
                rd_r = -0.34f * use_rd;
            } else {
                roof_l = 0.58f * use_rfl * sp_rear;
                roof_r = 0.58f * use_rfr * sp_rear;
                rd_l = 0.58f * use_rd;
                rd_r = 0.58f * use_rd;
            }
            /* Turbo/intake biased strongly to Front Right tweeter (R/L = 4.8), much quieter */
            float l = soft_limit((use_body + 0.10f * use_turbo + rd_l + roof_l) * m_g);
            float r = soft_limit((use_body + 0.48f * use_turbo + rd_r + roof_r) * m_g);
            stereo_out[i * 2u] = l;
            stereo_out[i * 2u + 1u] = r;
            float ab = asd_fabs(l) > asd_fabs(r) ? asd_fabs(l) : asd_fabs(r);
            if (ab > peak) peak = ab;
        }

        if (s51_out) {
            /* Discrete 5.1 layout: FL, FR, FC, LFE, RL, RR */
            float fl  = soft_limit((0.45f * use_body + 0.20f * use_rd + 0.08f * use_turbo) * m_g);
            float fr  = soft_limit((0.45f * use_body + 0.20f * use_rd + 0.48f * use_turbo) * m_g);
            float fc  = soft_limit((0.30f * use_body + 0.16f * use_rd + 0.10f * use_turbo) * m_g);
            float lfe = soft_limit((0.95f * use_body) * m_g);
            float rl  = soft_limit((0.75f * use_rd + 0.65f * use_rfl * sp_rear) * m_g);
            float rr  = soft_limit((0.75f * use_rd + 0.65f * use_rfr * sp_rear) * m_g);
            uint32_t base = i * 6u;
            s51_out[base + 0u] = f_to_s16(fl);
            s51_out[base + 1u] = f_to_s16(fr);
            s51_out[base + 2u] = f_to_s16(fc);
            s51_out[base + 3u] = f_to_s16(lfe);
            s51_out[base + 4u] = f_to_s16(rl);
            s51_out[base + 5u] = f_to_s16(rr);
            float ab = asd_fabs(fr) > asd_fabs(lfe) ? asd_fabs(fr) : asd_fabs(lfe);
            if (asd_fabs(rl) > ab) ab = asd_fabs(rl);
            if (ab > peak) peak = ab;
        }

        b1_sq += body * body;
        rd_sq += rd * rd;
        b2_sq += roof * roof;
        tb_sq += turbo * turbo;

        st->crank_phase += dphase;
        if (st->crank_phase >= ASD_FOUR_PI) st->crank_phase -= ASD_FOUR_PI;
        st->turbo_phase += dturb;
        if (st->turbo_phase >= ASD_TWO_PI) st->turbo_phase -= ASD_TWO_PI;
        st->flutter_phase += dflt;
        if (st->flutter_phase >= ASD_TWO_PI) st->flutter_phase -= ASD_TWO_PI;
        st->shift_thump_phase += dthump;
        if (st->shift_thump_phase >= ASD_TWO_PI) st->shift_thump_phase -= ASD_TWO_PI;
    }

    st->last_peak = peak;
    if (frames > 0) {
        float inv_n = 1.0f / (float)frames;
        st->last_b1_rms    = asd_clamp(asd_sqrt(b1_sq * inv_n), 0.0f, 1.0f);
        st->last_rear_rms  = asd_clamp(asd_sqrt(rd_sq * inv_n), 0.0f, 1.0f);
        st->last_b2_rms    = asd_clamp(asd_sqrt(b2_sq * inv_n), 0.0f, 1.0f);
        st->last_turbo_rms = asd_clamp(asd_sqrt(tb_sq * inv_n), 0.0f, 1.0f);
    }
    asd_dsp_advance_stale(st, block_dt);
}

void asd_dsp_render_48k(AsdDsp *st, float *out, uint32_t frames) {
    render_block_internal(st, out, NULL, NULL, frames, 0, 0);
}

void asd_dsp_render_48k_stereo_f32(AsdDsp *st, float *out_lr, uint32_t frames) {
    render_block_internal(st, NULL, out_lr, NULL, frames, 1, 0);
}

void asd_dsp_render_stem_stereo_f32(AsdDsp *st, float *out_lr, uint32_t frames, int stem) {
    render_block_internal(st, NULL, out_lr, NULL, frames, 1, stem);
}

void asd_decim_2x(AsdDsp *st, const float *in48, float *out24, uint32_t out_frames) {
    const uint32_t mask = ASD_DECIM_HIST - 1u;
    for (uint32_t i = 0; i < out_frames; ++i) {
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
    float buf_lr[ASD20D_BLOCK_48K * 2u];
    uint32_t done = 0;
    while (done < frames) {
        uint32_t chunk = frames - done;
        if (chunk > ASD20D_BLOCK_48K) chunk = ASD20D_BLOCK_48K;
        asd_dsp_render_48k_stereo_f32(st, buf_lr, chunk);
        for (uint32_t i = 0; i < chunk * 2u; ++i) {
            out[done * 2u + i] = f_to_s16(buf_lr[i]);
        }
        done += chunk;
    }
}

void asd_dsp_render_48k_51_s16(AsdDsp *st, int16_t *out, uint32_t frames) {
    uint32_t done = 0;
    while (done < frames) {
        uint32_t chunk = frames - done;
        if (chunk > ASD20D_BLOCK_48K) chunk = ASD20D_BLOCK_48K;
        render_block_internal(st, NULL, NULL, out + done * 6u, chunk, 1, 0);
        done += chunk;
    }
}

void asd_dsp_render_48k_combined8_s16(AsdDsp *st, int16_t *out8, uint32_t frames) {
    float buf_lr[ASD20D_BLOCK_48K * 2u];
    int16_t buf_51[ASD20D_BLOCK_48K * 6u];
    uint32_t done = 0;
    while (done < frames) {
        uint32_t chunk = frames - done;
        if (chunk > ASD20D_BLOCK_48K) chunk = ASD20D_BLOCK_48K;
        render_block_internal(st, NULL, buf_lr, buf_51, chunk, 1, 0);
        for (uint32_t i = 0; i < chunk; ++i) {
            int16_t *d = out8 + (done + i) * 8u;
            int16_t l_s16 = f_to_s16(buf_lr[i * 2u + 0u]);
            int16_t r_s16 = f_to_s16(buf_lr[i * 2u + 1u]);
            d[0] = l_s16;
            d[1] = r_s16;
            d[2] = l_s16;           /* Active CF_48_STEREO L slot on MGU SmartXbar */
            d[3] = r_s16;           /* Active CF_48_STEREO R slot on MGU SmartXbar */
            d[4] = buf_51[i * 6u + 2u];
            d[5] = buf_51[i * 6u + 3u];
            d[6] = buf_51[i * 6u + 4u];
            d[7] = buf_51[i * 6u + 5u];
        }
        done += chunk;
    }
}

void asd_dsp_mix_48k_planar_f32(AsdDsp *st, float * const *ch_ptrs, uint32_t num_ch,
                                uint32_t frames, uint8_t ping_ch, float mix_gain,
                                double *ping_phase, double *ping_sub_phase, double *ping_clock_s) {
    if (!st || !ch_ptrs || num_ch == 0u || frames == 0u) return;
    float gain = asd_clamp(asd_isfinite(mix_gain) ? mix_gain : 1.0f, 0.0f, 1.0f);

    if (st->params.on && ping_ch >= 1u && ping_ch <= 8u &&
        ping_phase && ping_sub_phase && ping_clock_s) {
        const double dt = 1.0 / (double)ASD_SR;
        const double dphase = (double)(1000.0f * ASD_TWO_PI) * dt;
        const double dsub   = (double)(80.0f * ASD_TWO_PI) * dt;
        float amp = asd_clamp(st->params.volume * gain * 0.40f, 0.0f, 0.35f);
        float peak = 0.0f;
        for (uint32_t i = 0; i < frames; ++i) {
            float gate = (*ping_clock_s < 1.0) ? 1.0f : 0.0f;
            float s = asd_sin((float)(*ping_phase)) * amp * gate;
            float sub = asd_sin((float)(*ping_sub_phase)) * amp * gate;
            uint32_t target = (uint32_t)(ping_ch - 1u);
            if (target < num_ch && ch_ptrs[target]) {
                float val = (ping_ch == 4u && num_ch >= 6u) ? sub : s;
                ch_ptrs[target][i] = soft_limit(ch_ptrs[target][i] + val);
                float ab = asd_fabs(val);
                if (ab > peak) peak = ab;
            } else if (num_ch == 2u && ch_ptrs[0] && ch_ptrs[1]) {
                if (ping_ch == 1u) ch_ptrs[0][i] = soft_limit(ch_ptrs[0][i] + s);
                else if (ping_ch == 2u) ch_ptrs[1][i] = soft_limit(ch_ptrs[1][i] + s);
                else if (ping_ch == 4u) {
                    ch_ptrs[0][i] = soft_limit(ch_ptrs[0][i] + sub);
                    ch_ptrs[1][i] = soft_limit(ch_ptrs[1][i] + sub);
                } else {
                    ch_ptrs[0][i] = soft_limit(ch_ptrs[0][i] + s);
                    ch_ptrs[1][i] = soft_limit(ch_ptrs[1][i] + s);
                }
                float ab = asd_fabs(s);
                if (ab > peak) peak = ab;
            } else if (num_ch == 1u && ch_ptrs[0]) {
                ch_ptrs[0][i] = soft_limit(ch_ptrs[0][i] + s);
                float ab = asd_fabs(s);
                if (ab > peak) peak = ab;
            }
            *ping_phase += dphase;
            if (*ping_phase >= (double)ASD_TWO_PI) *ping_phase -= (double)ASD_TWO_PI;
            *ping_sub_phase += dsub;
            if (*ping_sub_phase >= (double)ASD_TWO_PI) *ping_sub_phase -= (double)ASD_TWO_PI;
            *ping_clock_s += dt;
            if (*ping_clock_s >= 3.0) *ping_clock_s -= 3.0;
        }
        st->last_peak = peak;
        return;
    }

    float buf_mono[ASD20D_BLOCK_48K];
    float buf_lr[ASD20D_BLOCK_48K * 2u];
    int16_t buf_51[ASD20D_BLOCK_48K * 6u];
    const float inv_s16 = 1.0f / 32767.0f;
    uint32_t done = 0;

    while (done < frames) {
        uint32_t chunk = frames - done;
        if (chunk > ASD20D_BLOCK_48K) chunk = ASD20D_BLOCK_48K;

        if (num_ch == 1u) {
            render_block_internal(st, buf_mono, NULL, NULL, chunk, 0, 0);
            if (ch_ptrs[0]) {
                float *dst = ch_ptrs[0] + done;
                for (uint32_t i = 0; i < chunk; ++i) {
                    dst[i] = soft_limit(dst[i] + buf_mono[i] * gain);
                }
            }
        } else if (num_ch == 2u) {
            render_block_internal(st, NULL, buf_lr, NULL, chunk, 1, 0);
            for (uint32_t c = 0; c < 2u; ++c) {
                if (!ch_ptrs[c]) continue;
                float *dst = ch_ptrs[c] + done;
                for (uint32_t i = 0; i < chunk; ++i) {
                    dst[i] = soft_limit(dst[i] + buf_lr[i * 2u + c] * gain);
                }
            }
        } else if (num_ch >= 6u && num_ch < 8u) {
            render_block_internal(st, NULL, NULL, buf_51, chunk, 1, 0);
            for (uint32_t c = 0; c < 6u; ++c) {
                if (!ch_ptrs[c]) continue;
                float *dst = ch_ptrs[c] + done;
                for (uint32_t i = 0; i < chunk; ++i) {
                    float s = (float)buf_51[i * 6u + c] * inv_s16 * gain;
                    dst[i] = soft_limit(dst[i] + s);
                }
            }
        } else if (num_ch >= 8u) {
            render_block_internal(st, NULL, buf_lr, buf_51, chunk, 1, 0);
            for (uint32_t i = 0; i < chunk; ++i) {
                if (ch_ptrs[0]) ch_ptrs[0][done + i] = soft_limit(ch_ptrs[0][done + i] + buf_lr[i * 2u + 0u] * gain);
                if (ch_ptrs[1]) ch_ptrs[1][done + i] = soft_limit(ch_ptrs[1][done + i] + buf_lr[i * 2u + 1u] * gain);
                for (uint32_t c = 0; c < 6u; ++c) {
                    if (!ch_ptrs[2u + c]) continue;
                    float s = (float)buf_51[i * 6u + c] * inv_s16 * gain;
                    ch_ptrs[2u + c][done + i] = soft_limit(ch_ptrs[2u + c][done + i] + s);
                }
            }
        } else {
            /* 3..5ch fallback: mix L/R onto first two channels, mono onto remaining */
            render_block_internal(st, buf_mono, buf_lr, NULL, chunk, 1, 0);
            for (uint32_t c = 0; c < num_ch; ++c) {
                if (!ch_ptrs[c]) continue;
                float *dst = ch_ptrs[c] + done;
                for (uint32_t i = 0; i < chunk; ++i) {
                    float s = (c < 2u) ? buf_lr[i * 2u + c] : buf_mono[i];
                    dst[i] = soft_limit(dst[i] + s * gain);
                }
            }
        }
        done += chunk;
    }
}

/* Built-in 12-second B47D20 + ZF 8HP drive profile for bench/demo preview */
void asd_demo_step_ex(float t_s, float *rpm_out, float *torque_out, float *speed_out,
                      float *pedal_out, float *boost_out, int8_t *gear_out) {
    float t = t_s;
    while (t >= 12.0f) t -= 12.0f;
    while (t < 0.0f) t += 12.0f;

    float rpm = 820.0f, tq = 18.0f, spd = 0.0f, ped = 0.0f, boost = 0.05f;
    int8_t gear = 1;
    if (t < 1.0f) {
        rpm = 820.0f; tq = 18.0f; spd = 0.0f; ped = 0.0f; boost = 0.05f; gear = 0;
    } else if (t < 3.0f) { /* 1st gear pull */
        float u = (t - 1.0f) / 2.0f;
        rpm = 1200.0f + u * 3100.0f;
        tq = 340.0f + 45.0f * (1.0f - asd_fabs(u - 0.5f));
        spd = u * 44.0f;
        ped = 88.0f;
        boost = 0.45f + u * 1.35f;
        gear = 1;
    } else if (t < 3.16f) { /* ZF 8HP 1->2 shift torque cut */
        float u = (t - 3.0f) / 0.16f;
        rpm = 4300.0f - u * 1650.0f; tq = 20.0f; spd = 44.0f + u * 2.0f;
        ped = 85.0f; boost = 0.90f - u * 0.45f; gear = 2;
    } else if (t < 5.3f) { /* 2nd gear pull */
        float u = (t - 3.16f) / 2.14f;
        rpm = 2650.0f + u * 1850.0f; tq = 395.0f; spd = 46.0f + u * 42.0f;
        ped = 95.0f; boost = 1.25f + u * 0.65f; gear = 2;
    } else if (t < 5.46f) { /* ZF 8HP 2->3 shift torque cut */
        float u = (t - 5.3f) / 0.16f;
        rpm = 4500.0f - u * 1550.0f; tq = 15.0f; spd = 88.0f + u * 2.0f;
        ped = 90.0f; boost = 0.95f - u * 0.50f; gear = 3;
    } else if (t < 7.2f) { /* 3rd gear pull */
        float u = (t - 5.46f) / 1.74f;
        rpm = 2950.0f + u * 1250.0f; tq = 375.0f; spd = 90.0f + u * 36.0f;
        ped = 92.0f; boost = 1.35f + u * 0.55f; gear = 3;
    } else if (t < 9.2f) { /* Sharp throttle lift + decompression flutter */
        float u = (t - 7.2f) / 2.0f;
        rpm = 4200.0f - u * 2200.0f; tq = -25.0f; spd = 126.0f - u * 22.0f;
        ped = 0.0f; boost = 0.35f * (1.0f - u); gear = 4;
    } else if (t < 10.8f) { /* 48V MHEV Segeln coasting (ICE off) */
        rpm = 0.0f; tq = 0.0f; spd = 104.0f - (t - 9.2f) * 6.0f;
        ped = 0.0f; boost = 0.0f; gear = 4;
    } else { /* Restart to idle */
        rpm = 850.0f; tq = 22.0f; spd = 90.0f;
        ped = 2.0f; boost = 0.05f; gear = 4;
    }
    if (rpm_out) *rpm_out = rpm;
    if (torque_out) *torque_out = tq;
    if (speed_out) *speed_out = spd;
    if (pedal_out) *pedal_out = ped;
    if (boost_out) *boost_out = boost;
    if (gear_out) *gear_out = gear;
}

void asd_demo_step(float t_s, float *rpm_out, float *torque_out, float *speed_out) {
    asd_demo_step_ex(t_s, rpm_out, torque_out, speed_out, NULL, NULL, NULL);
}
