/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 * Binary little-endian Unix-socket protocol between apps/asd20d and asd20d-engine.
 */
#ifndef ASD20D_PROTOCOL_H
#define ASD20D_PROTOCOL_H

#include <stdint.h>

#define ASD20D_VERSION "0.5.11"
#define ASD20D_SOCKET_PATH "/run/asd20d/engine.sock"
#define ASD20D_CTRL_DIR "/run/asd20d-ctrl"
#define ASD20D_RESTORE_REQ_PATH "/run/asd20d-ctrl/restore-request"
#define ASD20D_CARPLAY_MIX_SOCK "/run/mgu-equalizer-dsp/mix.sock"

#define ASD20D_ASK_MAGIC 0x31445341u /* "ASD1" LE */
#define ASD20D_SAY_MAGIC 0x32445341u /* "ASD2" LE */

#define ASD20D_INTERNAL_RATE 48000u
#define ASD20D_OVERLAY_RATE  24000u
#define ASD20D_BLOCK_48K     256u    /* 5.333 ms */
#define ASD20D_BLOCK_24K     128u    /* 5.333 ms */

enum AsdOutputMode {
    ASD_OUT_SMARTX_OVERLAY = 0, /* 24 kHz mono overlay (pre-matrix mono-safe) */
    ASD_OUT_CARPLAY_MIX    = 1, /* 48 kHz stereo via mgu-equalizer-dsp mix.sock */
    ASD_OUT_SMARTX_51      = 2, /* 48 kHz 8ch/6ch/2ch COMBINED_STEREO_MULTICHANNEL */
    ASD_OUT_AVB_GW5_51     = 3, /* 48 kHz 6ch MGU_GW_5_SINK_CF_48_MULTICHANNEL */
    ASD_OUT_SMARTX_NAVI    = 4, /* 24 kHz mono Nuance_Navi_physical_Source */
    ASD_OUT_SMARTX_PLUGIN  = 5, /* Direct SmartX 4.0.23 DSP plugin mix via SHM (zero focus stealing) */
    ASD_OUT_SMARTX_STEREO  = ASD_OUT_SMARTX_51
};

enum AsdState {
    ASD_ST_CLOSED       = 0,
    ASD_ST_OPENING      = 1,
    ASD_ST_RUNNING      = 2,
    ASD_ST_NO_INPUT     = 3,
    ASD_ST_STALLED      = 4,
    ASD_ST_CARPLAY_WAIT = 5
};

enum AsdPreset {
    ASD_PRESET_B57_DEEP  = 0,
    ASD_PRESET_B57_SPORT = 1,
    ASD_PRESET_B58_SILK  = 2,
    ASD_PRESET_V8_LOW    = 3,
    ASD_PRESET_B47_WARM  = 4,
    ASD_PRESET_COUNT     = 5
};

enum AsdDriveMode {
    ASD_MODE_COMFORT    = 0,
    ASD_MODE_ECO        = 1,
    ASD_MODE_SPORT      = 2,
    ASD_MODE_SPORT_PLUS = 3
};

enum AsdDeltaPhase {
    ASD_PHASE_IDLE      = 0,
    ASD_PHASE_SPOOL     = 1,
    ASD_PHASE_ON_TARGET = 2,
    ASD_PHASE_SHIFT_CUT = 3,
    ASD_PHASE_LIFT_OFF  = 4
};

#define ASD_FRESH_RPM    1u
#define ASD_FRESH_TORQUE 2u
#define ASD_FRESH_BOTH   3u

#define ASD_FLAG2_PEDAL_FRESH   1u
#define ASD_FLAG2_BOOST_FRESH   2u
#define ASD_FLAG2_LOGIC7        4u
#define ASD_FLAG2_AUTO_MODE     8u
#define ASD_FLAG2_STRAIGHT_PIPE 16u
#define ASD_FLAG2_WAKE_OK       32u
#define ASD_FLAG2_RESTORE_SYS   64u
#define ASD_FLAG2_ANC_TEST      128u

#define ASD_PEDAL_UNAVAIL 255u
#define ASD_BOOST_UNAVAIL 255u
#define ASD_GEAR_UNKNOWN  127

#pragma pack(push, 1)
typedef struct AsdAsk {
    uint32_t magic;            /* 0..3:  ASD20D_ASK_MAGIC */
    float    rpm;              /* 4..7:  0..9000 */
    float    torque_nm;        /* 8..11: -200..1200 */
    float    max_torque_nm;    /* 12..15: 100..1200 (default 400 for B47D20) */
    float    speed_kmh;        /* 16..19: 0..350 */
    float    dt_s;             /* 20..23: 0.001..2.0 seconds since prev fresh RPM */
    uint8_t  on;               /* 24: 0 or 1 */
    uint8_t  fresh;            /* 25: bitmask 0=hb, 1=RPM, 2=torque, 3=both */
    uint8_t  preset;           /* 26: 0..ASD_PRESET_COUNT-1 */
    uint8_t  output_mode;      /* 27: 0=smartx_overlay, 1=carplay_mix, 2=smartx_stereo */
    uint8_t  volume;           /* 28: 0..100 */
    uint8_t  hump_pct;         /* 29: Stem 1 underseat body gain, 0..150 */
    uint8_t  high_pct;         /* 30: Stem 3 roof exhaust highs gain, 0..150 */
    uint8_t  high_attack_10ms; /* 31: 10..60 -> 100..600 ms */
    uint8_t  high_release_10ms;/* 32: 2..25  -> 20..250 ms */
    float    dt_torque_s;      /* 33..36: seconds since prev fresh torque (0=use dt_s) */
    uint8_t  pedal_pct;        /* 37: 0..100, 255=unavailable */
    uint8_t  boost_002bar;     /* 38: 0..250 -> 0.00..5.00 bar (0.02 step), 255=unavail */
    int8_t   gear;             /* 39: -1=R, 0=N/P, 1..8=G1..G8, 127=unknown */
    uint8_t  drive_mode;       /* 40: enum AsdDriveMode */
    uint8_t  engine_run;       /* 41: 0=unknown, 1=off, 2=starting, 3=running */
    uint8_t  spatial_rear_pct; /* 42: 0..150 rear roof exhaust steering depth */
    uint8_t  rear_door_pct;    /* 43: 0..100 rear door mid-low level */
    uint8_t  turbo_right_pct;  /* 44: 0..150 right tweeter turbo/intake level */
    uint8_t  dt_pedal_ms;      /* 45: 5..250 ms since prev pedal sample (0=not fresh) */
    uint8_t  flags2;           /* 46: ASD_FLAG2_* bitmask */
    uint8_t  ping_ch;          /* 47: 0=DSP, 1..8=isolated raw channel ping CH1..CH8 */
} AsdAsk;

typedef struct AsdSay {
    uint32_t magic;        /* 0..3:  ASD20D_SAY_MAGIC */
    uint8_t  state;        /* 4:     enum AsdState */
    uint8_t  active_mode;  /* 5:     enum AsdOutputMode */
    uint8_t  realtime;     /* 6:     1 if SCHED_RR granted */
    uint8_t  level_pct;    /* 7:     0..100 peak master output */
    uint8_t  band1_pct;    /* 8:     0..100 Stem 1 underseat body meter */
    uint8_t  band2_pct;    /* 9:     0..100 Stem 3 roof exhaust highs meter */
    uint8_t  preset_count; /* 10:    ASD_PRESET_COUNT */
    uint8_t  turbo_pct;    /* 11:    0..100 Stem 4 right-tweeter turbo/intake meter */
    uint32_t underruns;    /* 12..15 */
    float    eff_rpm;      /* 16..19 */
    uint32_t max_block_us; /* 20..23 */
    uint32_t mixed_blocks; /* 24..27 */
    uint8_t  cut_active;   /* 28:    1 while torque/pedal/shift cut is active */
    uint8_t  rear_pct;     /* 29:    0..100 Stem 2 rear door mid-low meter */
    uint8_t  delta_phase;  /* 30:    enum AsdDeltaPhase */
    int8_t   delta_tq_pct; /* 31:    signed -100..+100 (T_req - T_act) / max_torque */
} AsdSay;
#pragma pack(pop)

typedef int asd_check_ask_size[(sizeof(AsdAsk) == 48) ? 1 : -1];
typedef int asd_check_say_size[(sizeof(AsdSay) == 32) ? 1 : -1];

#endif /* ASD20D_PROTOCOL_H */
