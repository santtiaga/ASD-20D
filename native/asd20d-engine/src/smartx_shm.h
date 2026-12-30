/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 *
 * Lock-free seqlock shared-memory bridge between asd20d-engine and the
 * native Intel SmartX 4.0.23 DSP plugin inside AlsaRoutingAdapters.
 *
 * Zero locks, zero heap allocations, zero syscalls on the RT audio thread.
 * Shared cleanly between C11 (asd20d-engine) and C++11 (libasd20d_smartx_plugin.so).
 */
#ifndef ASD20D_SMARTX_SHM_H
#define ASD20D_SMARTX_SHM_H

#include "protocol.h"
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define ASD20D_SMARTX_SHM_PATH    "/dev/shm/asd20d_smartx_shm"
#define ASD20D_SMARTX_SHM_MAGIC   0x58534441u /* "ADSX" LE */
#define ASD20D_SMARTX_SHM_VERSION 1u

#ifdef __cplusplus
extern "C" {
#endif

#define ASD_SHM_DIAG_PROC_CALLED    0x01u
#define ASD_SHM_DIAG_ORIG_DISABLED  0x02u
#define ASD_SHM_DIAG_ORIG_ERR       0x04u
#define ASD_SHM_DIAG_STALE_ASK      0x08u
#define ASD_SHM_DIAG_NO_STREAMS     0x10u
#define ASD_SHM_DIAG_RATE_MISMATCH  0x20u
#define ASD_SHM_DIAG_ASK_ON         0x40u
#define ASD_SHM_DIAG_MIXED_ANY      0x80u

typedef struct AsdSmartxStat {
    uint64_t plugin_mono_ns;
    uint32_t plugin_pid;
    uint32_t sample_rate;
    uint32_t frame_length;
    uint32_t channels;
    uint32_t mixed_blocks;
    uint32_t max_block_us;
    uint32_t active_zones;
    uint8_t  wrapped_ok;
    uint8_t  level_pct;
    uint8_t  band1_pct;
    uint8_t  band2_pct;
    uint8_t  rear_pct;
    uint8_t  turbo_pct;
    uint8_t  cut_active;
    uint8_t  delta_phase;
    int8_t   delta_tq_pct;
    uint8_t  diag_flags;   /* ASD_SHM_DIAG_* bitmask */
    uint8_t  last_orig_rc; /* last return code from mOrigCore->process() (0=OK, 2=disabled, ...) */
    uint8_t  num_streams;  /* cached output stream count from init() */
    float    eff_rpm;
    char     wrapped_type[32];
    char     instance_name[64];
} AsdSmartxStat;

typedef struct AsdSmartxShm {
    uint32_t magic;
    uint32_t version;
    uint32_t struct_size;
    uint32_t reserved0;

    /* Writer: asd20d-engine (seqlock: odd during write, even when quiescent) */
    uint32_t ask_seq;
    uint32_t ask_flags;
    uint64_t ask_mono_ns;
    AsdAsk   ask;
    uint8_t  pad_ask[64 - sizeof(AsdAsk)];

    /* Writer: libasd20d_smartx_plugin.so (seqlock) */
    uint32_t stat_seq;
    uint32_t reserved1;
    AsdSmartxStat stat;
} AsdSmartxShm;

static inline void asd_shm_init_header(AsdSmartxShm *shm) {
    memset(shm, 0, sizeof(*shm));
    shm->struct_size = (uint32_t)sizeof(*shm);
    shm->version = ASD20D_SMARTX_SHM_VERSION;
    shm->ask.pedal_pct = ASD_PEDAL_UNAVAIL;
    shm->ask.boost_002bar = ASD_BOOST_UNAVAIL;
    shm->ask.gear = ASD_GEAR_UNKNOWN;
    __atomic_store_n(&shm->magic, ASD20D_SMARTX_SHM_MAGIC, __ATOMIC_RELEASE);
}

static inline int asd_shm_is_valid(const AsdSmartxShm *shm) {
    if (!shm) return 0;
    uint32_t m = __atomic_load_n(&shm->magic, __ATOMIC_ACQUIRE);
    return (m == ASD20D_SMARTX_SHM_MAGIC &&
            shm->version == ASD20D_SMARTX_SHM_VERSION &&
            shm->struct_size == (uint32_t)sizeof(*shm));
}

static inline void asd_shm_write_ask(AsdSmartxShm *shm, const AsdAsk *ask,
                                     uint32_t ask_flags, uint64_t mono_ns) {
    if (!shm || !ask) return;
    uint32_t seq = __atomic_load_n(&shm->ask_seq, __ATOMIC_RELAXED);
    __atomic_store_n(&shm->ask_seq, seq + 1u, __ATOMIC_RELEASE);
    __atomic_thread_fence(__ATOMIC_RELEASE);
    shm->ask_flags = ask_flags;
    shm->ask_mono_ns = mono_ns;
    shm->ask = *ask;
    __atomic_thread_fence(__ATOMIC_RELEASE);
    __atomic_store_n(&shm->ask_seq, seq + 2u, __ATOMIC_RELEASE);
}

static inline int asd_shm_read_ask(const AsdSmartxShm *shm, AsdAsk *ask_out,
                                   uint32_t *flags_out, uint64_t *mono_ns_out) {
    if (!asd_shm_is_valid(shm) || !ask_out) return 0;
    for (int tries = 0; tries < 4; ++tries) {
        uint32_t s1 = __atomic_load_n(&shm->ask_seq, __ATOMIC_ACQUIRE);
        if (s1 & 1u) continue;
        AsdAsk tmp = shm->ask;
        uint32_t fl = shm->ask_flags;
        uint64_t ts = shm->ask_mono_ns;
        __atomic_thread_fence(__ATOMIC_ACQUIRE);
        uint32_t s2 = __atomic_load_n(&shm->ask_seq, __ATOMIC_RELAXED);
        if (s1 == s2) {
            if (tmp.magic != ASD20D_ASK_MAGIC) return 0;
            *ask_out = tmp;
            if (flags_out) *flags_out = fl;
            if (mono_ns_out) *mono_ns_out = ts;
            return 1;
        }
    }
    return 0;
}

static inline void asd_shm_write_stat(AsdSmartxShm *shm, const AsdSmartxStat *st) {
    if (!shm || !st) return;
    uint32_t seq = __atomic_load_n(&shm->stat_seq, __ATOMIC_RELAXED);
    __atomic_store_n(&shm->stat_seq, seq + 1u, __ATOMIC_RELEASE);
    __atomic_thread_fence(__ATOMIC_RELEASE);
    shm->stat = *st;
    __atomic_thread_fence(__ATOMIC_RELEASE);
    __atomic_store_n(&shm->stat_seq, seq + 2u, __ATOMIC_RELEASE);
}

static inline int asd_shm_read_stat(const AsdSmartxShm *shm, AsdSmartxStat *st_out) {
    if (!asd_shm_is_valid(shm) || !st_out) return 0;
    for (int tries = 0; tries < 4; ++tries) {
        uint32_t s1 = __atomic_load_n(&shm->stat_seq, __ATOMIC_ACQUIRE);
        if (s1 & 1u) continue;
        AsdSmartxStat tmp = shm->stat;
        __atomic_thread_fence(__ATOMIC_ACQUIRE);
        uint32_t s2 = __atomic_load_n(&shm->stat_seq, __ATOMIC_RELAXED);
        if (s1 == s2) {
            *st_out = tmp;
            return 1;
        }
    }
    return 0;
}

#ifdef __cplusplus
}
#endif

#endif /* ASD20D_SMARTX_SHM_H */
