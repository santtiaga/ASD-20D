/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 * Binary little-endian Unix-socket protocol between apps/asd20d and asd20d-engine.
 */
#ifndef ASD20D_PROTOCOL_H
#define ASD20D_PROTOCOL_H

#include <stdint.h>

#define ASD20D_VERSION "0.1.0"
#define ASD20D_SOCKET_PATH "/run/asd20d/engine.sock"
#define ASD20D_CARPLAY_MIX_SOCK "/run/mgu-equalizer-dsp/mix.sock"

#define ASD20D_ASK_MAGIC 0x31445341u /* "ASD1" LE */
#define ASD20D_SAY_MAGIC 0x32445341u /* "ASD2" LE */

#define ASD20D_INTERNAL_RATE 48000u
#define ASD20D_OVERLAY_RATE  24000u
#define ASD20D_BLOCK_48K     256u    /* 5.333 ms */
#define ASD20D_BLOCK_24K     128u    /* 5.333 ms */

enum AsdOutputMode {
    ASD_OUT_SMARTX_OVERLAY = 0,
    ASD_OUT_CARPLAY_MIX    = 1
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
    ASD_PRESET_COUNT     = 4
};

#define ASD_FRESH_RPM    1u
#define ASD_FRESH_TORQUE 2u
#define ASD_FRESH_BOTH   3u

#pragma pack(push, 1)
typedef struct AsdAsk {
    uint32_t magic;            /* ASD20D_ASK_MAGIC */
    float    rpm;              /* 0..9000 */
    float    torque_nm;        /* -200..1200 */
    float    max_torque_nm;    /* 100..1200 (default 400 for B47D20) */
    float    speed_kmh;        /* 0..350 */
    float    dt_s;             /* 0.001..2.0 seconds since previous fresh RPM sample */
    uint8_t  on;               /* 0 or 1 */
    uint8_t  fresh;            /* bitmask: 0=heartbeat, 1=RPM, 2=torque, 3=both */
    uint8_t  preset;           /* 0..ASD_PRESET_COUNT-1 */
    uint8_t  output_mode;      /* 0=smartx_overlay, 1=carplay_mix */
    uint8_t  volume;           /* 0..100 */
    uint8_t  hump_pct;         /* Band 1 gain, 0..150 */
    uint8_t  high_pct;         /* Band 2 gain, 0..150 */
    uint8_t  high_attack_10ms; /* 10..60 -> 100..600 ms */
    uint8_t  high_release_10ms;/* 2..25  -> 20..250 ms */
    float    dt_torque_s;      /* seconds since previous fresh torque sample (0=use dt_s) */
    uint8_t  pad[11];
} AsdAsk;

typedef struct AsdSay {
    uint32_t magic;        /* ASD20D_SAY_MAGIC */
    uint8_t  state;        /* enum AsdState */
    uint8_t  active_mode;  /* enum AsdOutputMode */
    uint8_t  realtime;     /* 1 if SCHED_RR granted */
    uint8_t  level_pct;    /* 0..100 peak master output */
    uint8_t  band1_pct;    /* 0..100 Band 1 envelope/meter */
    uint8_t  band2_pct;    /* 0..100 Band 2 envelope/meter */
    uint8_t  preset_count; /* ASD_PRESET_COUNT */
    uint8_t  pad;
    uint32_t underruns;
    float    eff_rpm;
    uint32_t max_block_us;
    uint32_t mixed_blocks;
    uint32_t pad2;
} AsdSay;
#pragma pack(pop)

typedef int asd_check_ask_size[(sizeof(AsdAsk) == 48) ? 1 : -1];
typedef int asd_check_say_size[(sizeof(AsdSay) == 32) ? 1 : -1];

#endif /* ASD20D_PROTOCOL_H */
