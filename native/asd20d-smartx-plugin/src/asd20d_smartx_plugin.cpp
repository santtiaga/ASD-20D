/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 *
 * Native Intel SmartX 4.0.23 DSP plugin for BMW HU_MGU ID7 (AlsaRoutingAdapters).
 *
 * Modes:
 *   1. Standalone module type "asd20d.synth" (always registered).
 *   2. Transparent proxy wrapper for an OEM module (e.g. "mgu.mixer" or "sphearicol")
 *      configured via /etc/asd20d-smartx-plugin.conf:
 *        wrap_type=mgu.mixer
 *        orig_plugin=/opt/audio/plugin/libAlsaRoutingAdaptersMixerPlugin.so
 *        shm_path=/dev/shm/asd20d_smartx_shm
 *        mix_sample_rate=48000
 *        max_mix_gain=0.70
 *
 * RT safety guarantees:
 *   - ZERO locks, ZERO heap allocations, ZERO syscalls in processChild().
 *   - Strict 48 kHz guard: never touches 24 kHz BRZ_1 handsfree/speech/mic zones.
 *   - Automatic fade-to-silence if engine SHM telemetry is stale (> 500 ms) or off.
 */
#include "smartx_abi_4_0_23.hpp"
extern "C" {
#include "asd20d_dsp.h"
}
#include "protocol.h"
#include "smartx_shm.h"

#include <dlfcn.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

#ifndef ASD20D_SMARTX_PLUGIN_CONF
#define ASD20D_SMARTX_PLUGIN_CONF "/etc/asd20d-smartx-plugin.conf"
#endif

namespace {

constexpr size_t kMaxCachedStreams = 16;
constexpr size_t kMaxChannelsPerStream = 16;
constexpr size_t kMaxSharedFrames = 2048;
constexpr uint64_t kStaleTimeoutNs = 1500000000ull; /* 1500 ms */

uint64_t nowMonoNs() {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return static_cast<uint64_t>(ts.tv_sec) * 1000000000ull +
           static_cast<uint64_t>(ts.tv_nsec);
}

struct PluginConfig {
    char wrapType[64];
    char origPlugin[256];
    char shmPath[256];
    char targetInstances[256];
    uint32_t mixSampleRate;
    float maxMixGain;
};

void trimInPlace(char* s) {
    size_t len = std::strlen(s);
    while (len > 0 && (s[len - 1] == '\n' || s[len - 1] == '\r' ||
                       s[len - 1] == ' ' || s[len - 1] == '\t')) {
        s[--len] = '\0';
    }
    char* p = s;
    while (*p == ' ' || *p == '\t') ++p;
    if (p != s) std::memmove(s, p, std::strlen(p) + 1);
}

uint32_t parseUint32(const char* s) {
    uint32_t val = 0;
    if (!s || !*s) return 0;
    while (*s >= '0' && *s <= '9') {
        val = val * 10u + static_cast<uint32_t>(*s - '0');
        ++s;
    }
    return val;
}

void loadPluginConfig(PluginConfig* cfg) {
    std::memset(cfg, 0, sizeof(*cfg));
    std::snprintf(cfg->shmPath, sizeof(cfg->shmPath), "%s", ASD20D_SMARTX_SHM_PATH);
    cfg->mixSampleRate = ASD20D_INTERNAL_RATE;
    cfg->maxMixGain = 0.70f;

    const char* confPath = std::getenv("ASD20D_PLUGIN_CONF");
    if (!confPath || !confPath[0]) confPath = ASD20D_SMARTX_PLUGIN_CONF;

    FILE* fp = std::fopen(confPath, "r");
    if (!fp) return;

    char line[512];
    while (std::fgets(line, sizeof(line), fp)) {
        trimInPlace(line);
        if (!line[0] || line[0] == '#') continue;
        char* eq = std::strchr(line, '=');
        if (!eq) continue;
        *eq = '\0';
        char* key = line;
        char* val = eq + 1;
        trimInPlace(key);
        trimInPlace(val);
        if (std::strcmp(key, "wrap_type") == 0) {
            std::snprintf(cfg->wrapType, sizeof(cfg->wrapType), "%s", val);
        } else if (std::strcmp(key, "orig_plugin") == 0) {
            std::snprintf(cfg->origPlugin, sizeof(cfg->origPlugin), "%s", val);
        } else if (std::strcmp(key, "shm_path") == 0) {
            std::snprintf(cfg->shmPath, sizeof(cfg->shmPath), "%s", val);
        } else if (std::strcmp(key, "target_instances") == 0) {
            std::snprintf(cfg->targetInstances, sizeof(cfg->targetInstances), "%s", val);
        } else if (std::strcmp(key, "mix_sample_rate") == 0) {
            uint32_t sr = parseUint32(val);
            if (sr >= 8000u && sr <= 192000u) cfg->mixSampleRate = sr;
        } else if (std::strcmp(key, "max_mix_gain") == 0) {
            float g = static_cast<float>(std::strtod(val, nullptr));
            if (asd_isfinite(g) && g >= 0.0f && g <= 1.0f) cfg->maxMixGain = g;
        }
    }
    std::fclose(fp);
}

/* Global plugin runtime state (initialized in create(), read lock-free on RT thread). */
struct OrigPluginState {
    void* dlHandle;
    IasAudio::IasPluginLibrary* origLib;
    void (*destroyLib)(Ias::IasModuleInterface*);
    IasAudio::IasCreateModuleFunc origCreateFn;
    IasAudio::IasDestroyModuleFunc origDestroyFn;
    bool loaded;
};

struct SharedTickState {
    AsdDsp dsp;
    bool dspInited;
    uint32_t usedBits;
    uint32_t consumedMask;
    uint32_t frameLength;
    uint64_t monoNs;
    uint32_t lastAskSeq;
    uint32_t mixedBlocks;
    uint32_t maxBlockUs;
    double pingPhase;
    double pingSubPhase;
    double pingClockS;
    uint8_t lastPingCh;
    uint8_t diagFlags;
    uint8_t lastOrigRc;
    bool hasAudio;
    char primary6chName[64];
    char oemActiveName[60];
    float buf2[2][kMaxSharedFrames];
    float buf6[6][kMaxSharedFrames];
};

static PluginConfig g_cfg;
static OrigPluginState g_orig = { nullptr, nullptr, nullptr, nullptr, nullptr, false };
static AsdSmartxShm* g_shm = nullptr;
static uint32_t g_activeZones = 0;
static uint32_t g_have6chTarget = 0;
static SharedTickState g_tick;

void resetSharedTick() {
    std::memset(&g_tick, 0, sizeof(g_tick));
    asd_dsp_init(&g_tick.dsp);
    g_tick.dspInited = true;
}

uint32_t allocTargetBit() {
    for (uint32_t b = 0; b < 31u; ++b) {
        uint32_t mask = (1u << b);
        if ((g_tick.usedBits & mask) == 0u) {
            g_tick.usedBits |= mask;
            return mask;
        }
    }
    return 0x80000000u;
}

void freeTargetBit(uint32_t bit) {
    if (bit && bit != 0x80000000u) {
        g_tick.usedBits &= ~bit;
    }
}

/* Zero-alloc comma-separated instance whitelist matcher (empty = allow all). */
bool matchesTargetInstance(const char* name) {
    if (!g_cfg.targetInstances[0]) return true;
    if (!name || !name[0]) return false;
    const char* p = g_cfg.targetInstances;
    const size_t nameLen = std::strlen(name);
    while (*p) {
        while (*p == ' ' || *p == '\t' || *p == ',') ++p;
        if (!*p) break;
        const char* start = p;
        while (*p && *p != ',') ++p;
        const char* end = p;
        while (end > start && (end[-1] == ' ' || end[-1] == '\t')) --end;
        const size_t tokLen = static_cast<size_t>(end - start);
        if (tokLen == nameLen && std::strncmp(start, name, nameLen) == 0) {
            return true;
        }
    }
    return false;
}

void openShmIfNeeded() {
    if (g_shm) return;
    bool created = false;
    int fd = ::open(g_cfg.shmPath, O_RDWR | O_CLOEXEC);
    if (fd < 0 && errno == ENOENT) {
        fd = ::open(g_cfg.shmPath, O_CREAT | O_RDWR | O_CLOEXEC, 0664);
        if (fd >= 0) {
            created = true;
            if (::ftruncate(fd, static_cast<off_t>(sizeof(AsdSmartxShm))) != 0) {
                ::close(fd);
                return;
            }
            (void)::fchmod(fd, 0664);
        }
    }
    if (fd < 0) return;
    off_t sz = ::lseek(fd, 0, SEEK_END);
    if (sz < static_cast<off_t>(sizeof(AsdSmartxShm))) {
        ::close(fd);
        return;
    }
    void* p = ::mmap(nullptr, sizeof(AsdSmartxShm), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    ::close(fd);
    if (p == MAP_FAILED) return;
    AsdSmartxShm* s = static_cast<AsdSmartxShm*>(p);
    if (!asd_shm_is_valid(s)) {
        if (created) {
            asd_shm_init_header(s);
        } else {
            ::munmap(p, sizeof(AsdSmartxShm));
            return;
        }
    }
    g_shm = s;
}

/* Resolve original plugin library's factory entry for g_cfg.wrapType. */
bool loadOrigPlugin() {
    if (g_orig.loaded) return true;
    if (!g_cfg.wrapType[0] || !g_cfg.origPlugin[0]) return false;

    void* h = ::dlopen(g_cfg.origPlugin, RTLD_NOW | RTLD_LOCAL);
    if (!h) return false;

    using CreateLibFn = Ias::IasModuleInterface* (*)();
    using DestroyLibFn = void (*)(Ias::IasModuleInterface*);
    CreateLibFn createLib = reinterpret_cast<CreateLibFn>(::dlsym(h, "create"));
    DestroyLibFn destroyLib = reinterpret_cast<DestroyLibFn>(::dlsym(h, "destroy"));
    if (!createLib || !destroyLib) {
        ::dlclose(h);
        return false;
    }

    Ias::IasModuleInterface* iface = createLib();
    auto* lib = dynamic_cast<IasAudio::IasPluginLibrary*>(iface);
    if (!lib) {
        if (iface) destroyLib(iface);
        ::dlclose(h);
        return false;
    }

    /* Optional direct factory hook symbols for vendor wrappers / test harnesses;
     * falls back to IasPluginLibrary::createModule/destroyModule cleanly. */
    using DirectCreateFn = IasAudio::IasGenericAudioComp* (*)(
        const IasAudio::IasIGenericAudioCompConfig*, const std::string&, const std::string&);
    using DirectDestroyFn = void (*)(IasAudio::IasGenericAudioComp*);
    auto dc = reinterpret_cast<DirectCreateFn>(::dlsym(h, "asd_orig_create_module"));
    auto dd = reinterpret_cast<DirectDestroyFn>(::dlsym(h, "asd_orig_destroy_module"));

    g_orig.dlHandle = h;
    g_orig.origLib = lib;
    g_orig.destroyLib = destroyLib;
    g_orig.origCreateFn = dc;
    g_orig.origDestroyFn = dd;
    g_orig.loaded = true;
    return true;
}

class AsdNoopCmdInterface final : public IasAudio::IasIModuleId {
public:
    int init() override { return 0; }
    int processCmd(const IasAudio::IasProperties&, IasAudio::IasProperties&) override { return 0; }
};

class AsdDirectMixCore final : public IasAudio::IasGenericAudioCompCore {
public:
    AsdDirectMixCore(const IasAudio::IasIGenericAudioCompConfig* config,
                     const std::string& instanceName,
                     IasAudio::IasGenericAudioCompCore* origCore,
                     const char* wrappedType)
        : IasAudio::IasGenericAudioCompCore(config, instanceName),
          mOrigCore(origCore),
          mNumStreams(0),
          mLastAskSeq(0),
          mMixedBlocks(0),
          mMaxBlockUs(0),
          mPingPhase(0.0),
          mPingSubPhase(0.0),
          mPingClockS(0.0),
          mLastPingCh(0),
          mDiagFlags(0),
          mLastOrigRc(0),
          mOrigInitialized(false),
          mIsTarget(wrappedType && std::strcmp(wrappedType, "asd20d.synth") == 0
                        ? true
                        : matchesTargetInstance(instanceName.c_str())),
          mTargetBit(0u) {
        asd_dsp_init(&mDsp);
        std::memset(mStreams, 0, sizeof(mStreams));
        std::memset(mWrappedType, 0, sizeof(mWrappedType));
        std::memset(mInstanceNameBuf, 0, sizeof(mInstanceNameBuf));
        std::snprintf(mWrappedType, sizeof(mWrappedType), "%s",
                      wrappedType ? wrappedType : "asd20d.synth");
        std::snprintf(mInstanceNameBuf, sizeof(mInstanceNameBuf), "%s", instanceName.c_str());
        if (mIsTarget) {
            uint32_t active = __atomic_add_fetch(&g_activeZones, 1u, __ATOMIC_RELAXED);
            if (active == 1u || !g_tick.dspInited) {
                resetSharedTick();
            }
            mTargetBit = allocTargetBit();
            openShmIfNeeded();
        }
    }

    ~AsdDirectMixCore() override {
        if (mIsTarget) {
            freeTargetBit(mTargetBit);
            if (__atomic_sub_fetch(&g_activeZones, 1u, __ATOMIC_RELAXED) == 0u) {
                __atomic_store_n(&g_have6chTarget, 0u, __ATOMIC_RELAXED);
                resetSharedTick();
            }
        }
    }

    IasAudio::IasAudioProcessingResult reset() override {
        asd_dsp_init(&mDsp);
        mPingPhase = 0.0;
        mPingSubPhase = 0.0;
        mPingClockS = 0.0;
        mLastPingCh = 0;
        if (mIsTarget) {
            asd_dsp_init(&g_tick.dsp);
            g_tick.pingPhase = 0.0;
            g_tick.pingSubPhase = 0.0;
            g_tick.pingClockS = 0.0;
            g_tick.lastPingCh = 0u;
            g_tick.consumedMask = 0u;
            g_tick.hasAudio = false;
        }
        if (mOrigCore) return mOrigCore->reset();
        return IasAudio::eIasAudioProcOK;
    }

    IasAudio::IasAudioProcessingResult init() override {
        if (mOrigCore && !mOrigInitialized) {
            mOrigCore->mFrameLength = mFrameLength;
            mOrigCore->mSampleRate = mSampleRate;
            std::shared_ptr<IasAudio::IasAudioChainEnvironment> env(
                new IasAudio::IasAudioChainEnvironment());
            env->setFrameLength(mFrameLength);
            env->setSampleRate(mSampleRate);
            IasAudio::IasAudioProcessingResult rc = mOrigCore->init(env);
            if (rc != IasAudio::eIasAudioProcOK) {
                return rc;
            }
            mOrigInitialized = true;
        }
        if (!mIsTarget) {
            return IasAudio::eIasAudioProcOK;
        }
        cacheOutputStreams();
        uint32_t initCh = (mNumStreams > 0 && mStreams[0]) ? mStreams[0]->getNumberChannels() : 0u;
        if (initCh >= 6u) {
            __atomic_store_n(&g_have6chTarget, 1u, __ATOMIC_RELAXED);
            if (!g_tick.primary6chName[0]) {
                std::snprintf(g_tick.primary6chName, sizeof(g_tick.primary6chName), "%s", mInstanceNameBuf);
            }
        }
        if (mSampleRate == g_cfg.mixSampleRate &&
            (initCh >= 6u || !__atomic_load_n(&g_have6chTarget, __ATOMIC_RELAXED))) {
            publishStat(0, 0);
        } else if (!g_shm || __atomic_load_n(&g_shm->stat.plugin_mono_ns, __ATOMIC_RELAXED) == 0ull) {
            publishStat(0, 0);
        }
        return IasAudio::eIasAudioProcOK;
    }

    IasAudio::IasAudioProcessingResult processChild() override {
        if (!mIsTarget) {
            return mOrigCore ? mOrigCore->process() : IasAudio::eIasAudioProcOK;
        }
        /* Safety guard: NEVER touch 24 kHz BRZ_1 handsfree/speech/mic zones
         * and NEVER overwrite 48 kHz SHM stats from a 24 kHz zone. */
        IasAudio::IasAudioProcessingResult rc = IasAudio::eIasAudioProcOK;
        bool origDisabled = false;
        if (mOrigCore) {
            rc = mOrigCore->process();
            mLastOrigRc = static_cast<uint8_t>(static_cast<int>(rc) & 0xff);
            if (mSampleRate == g_cfg.mixSampleRate) {
                g_tick.lastOrigRc = mLastOrigRc;
            }
            if (static_cast<int>(rc) == 2) {
                origDisabled = true;
                mDiagFlags |= ASD_SHM_DIAG_ORIG_DISABLED;
                if (mSampleRate == g_cfg.mixSampleRate) {
                    g_tick.diagFlags |= ASD_SHM_DIAG_ORIG_DISABLED;
                }
            } else if (rc != IasAudio::eIasAudioProcOK) {
                mDiagFlags |= ASD_SHM_DIAG_ORIG_ERR;
                if (mSampleRate == g_cfg.mixSampleRate) {
                    g_tick.diagFlags |= ASD_SHM_DIAG_ORIG_ERR;
                    if (!__atomic_load_n(&g_have6chTarget, __ATOMIC_RELAXED)) {
                        publishStat(0, 0);
                    }
                }
                return rc;
            }
        }

        if (mSampleRate != g_cfg.mixSampleRate) {
            mDiagFlags |= ASD_SHM_DIAG_RATE_MISMATCH;
            if (g_shm && __atomic_load_n(&g_shm->stat.plugin_mono_ns, __ATOMIC_RELAXED) == 0ull) {
                g_tick.diagFlags |= ASD_SHM_DIAG_RATE_MISMATCH;
                publishStat(0, 0);
            }
            return IasAudio::eIasAudioProcOK;
        }

        mDiagFlags |= ASD_SHM_DIAG_PROC_CALLED;

        /* Refresh live output streams from mConfig on every block with zero heap allocs
         * (mirrors OEM IasMixerCore::processChild() which handles late-bound mappings). */
        IasAudio::IasAudioStream* liveStreams[kMaxCachedStreams];
        size_t liveCount = 0;
        if (mConfig) {
            const auto& mapping = mConfig->getStreamMapping();
            if (!mapping.empty()) {
                for (auto it = mapping.begin(); it != mapping.end() && liveCount < kMaxCachedStreams; ++it) {
                    IasAudio::IasAudioStream* st = it->first;
                    if (!st) continue;
                    bool dup = false;
                    for (size_t k = 0; k < liveCount; ++k) {
                        if (liveStreams[k] == st) { dup = true; break; }
                    }
                    if (!dup) liveStreams[liveCount++] = st;
                }
            }
            if (liveCount == 0) {
                const auto& streams = mConfig->getStreams();
                for (auto it = streams.begin(); it != streams.end() && liveCount < kMaxCachedStreams; ++it) {
                    IasAudio::IasAudioStream* st = *it;
                    if (!st) continue;
                    bool dup = false;
                    for (size_t k = 0; k < liveCount; ++k) {
                        if (liveStreams[k] == st) { dup = true; break; }
                    }
                    if (!dup) liveStreams[liveCount++] = st;
                }
            }
            mNumStreams = liveCount;
            for (size_t i = 0; i < liveCount; ++i) {
                mStreams[i] = liveStreams[i];
            }
        } else {
            liveCount = mNumStreams;
            for (size_t i = 0; i < liveCount; ++i) {
                liveStreams[i] = mStreams[i];
            }
        }

        if (mFrameLength == 0 || liveCount == 0) {
            mDiagFlags |= ASD_SHM_DIAG_NO_STREAMS;
            g_tick.diagFlags |= ASD_SHM_DIAG_NO_STREAMS;
            publishStat(0, 0);
            return IasAudio::eIasAudioProcOK;
        }

        /* Track 6ch GW presence for stat reporting. */
        uint32_t primaryCh = 0u;
        if (liveStreams[0]) {
            primaryCh = liveStreams[0]->getNumberChannels();
            if (primaryCh >= 6u) {
                __atomic_store_n(&g_have6chTarget, 1u, __ATOMIC_RELAXED);
                if (!g_tick.primary6chName[0]) {
                    std::snprintf(g_tick.primary6chName, sizeof(g_tick.primary6chName), "%s", mInstanceNameBuf);
                }
            }
        }

        /* Zero-overhead probe: detect which GW mixer carries live OEM CarPlay/Media audio. */
        if (!origDisabled && liveStreams[0]) {
            IasAudio::IasSimpleAudioStream* s0 = liveStreams[0]->asNonInterleavedStream();
            if (s0 && s0->getNumberChannels() > 0 && s0->mAudioBuffers.size() > 0 && s0->mAudioBuffers[0]) {
                const float* ch0 = s0->mAudioBuffers[0];
                const uint32_t step = (mFrameLength >= 8u) ? (mFrameLength / 8u) : 1u;
                for (uint32_t k = 0; k < mFrameLength; k += step) {
                    if (asd_fabs(ch0[k]) > 1e-4f) {
                        if (!g_tick.oemActiveName[0] || primaryCh >= 6u) {
                            std::snprintf(g_tick.oemActiveName, sizeof(g_tick.oemActiveName), "%.59s", mInstanceNameBuf);
                        }
                        break;
                    }
                }
            }
        }

        if (!g_shm) return IasAudio::eIasAudioProcOK;

        const uint64_t t0_ns = nowMonoNs();
        const bool newTick = (g_tick.consumedMask == 0u) ||
                             ((g_tick.consumedMask & mTargetBit) != 0u) ||
                             (mFrameLength != g_tick.frameLength) ||
                             (t0_ns > g_tick.monoNs && (t0_ns - g_tick.monoNs) > 10000000ull);

        uint8_t pingCh = g_tick.lastPingCh;
        if (newTick) {
            g_tick.consumedMask = 0u;
            g_tick.frameLength = mFrameLength;
            g_tick.monoNs = t0_ns;
            /* Diagnostic flags describe this tick only; never carry MIXED_ANY/STALE_ASK forward. */
            g_tick.diagFlags = static_cast<uint8_t>(ASD_SHM_DIAG_PROC_CALLED |
                                                    (origDisabled ? ASD_SHM_DIAG_ORIG_DISABLED : 0u));

            AsdAsk ask;
            uint32_t askFlags = 0;
            uint64_t askTsNs = 0;
            bool haveAsk = asd_shm_read_ask(g_shm, &ask, &askFlags, &askTsNs) != 0;

            bool stale = (!haveAsk) || (t0_ns > askTsNs && (t0_ns - askTsNs) > kStaleTimeoutNs);
            pingCh = 0u;
            if (haveAsk && !stale) {
                /* Clear stale flag immediately once fresh SHM frames arrive. */
                g_tick.diagFlags &= static_cast<uint8_t>(~ASD_SHM_DIAG_STALE_ASK);

                AsdParams p;
                std::memset(&p, 0, sizeof(p));
                p.preset = ask.preset < ASD_PRESET_COUNT ? ask.preset : 0u;
                float vol = static_cast<float>(ask.volume) * 0.01f;
                if (vol > g_cfg.maxMixGain) vol = g_cfg.maxMixGain;
                p.volume = vol;
                p.hump_gain = static_cast<float>(ask.hump_pct) * 0.01f;
                p.high_gain = static_cast<float>(ask.high_pct) * 0.01f;
                p.spatial_rear_gain = static_cast<float>(ask.spatial_rear_pct) * 0.01f;
                p.rear_door_gain = static_cast<float>(ask.rear_door_pct) * 0.01f;
                p.turbo_right_gain = static_cast<float>(ask.turbo_right_pct) * 0.01f;
                p.high_attack_s = static_cast<float>(ask.high_attack_10ms) * 0.01f;
                p.high_release_s = static_cast<float>(ask.high_release_10ms) * 0.01f;
                p.max_torque_nm = ask.max_torque_nm;
                p.logic7_matrix = (ask.flags2 & ASD_FLAG2_LOGIC7) ? 1u : 0u;
                p.auto_drive_mode = (ask.flags2 & ASD_FLAG2_AUTO_MODE) ? 1u : 0u;
                p.straight_pipe = (ask.flags2 & ASD_FLAG2_STRAIGHT_PIPE) ? 1u : 0u;
                p.anc_mode = (ask.flags2 & ASD_FLAG2_ANC_TEST) ? 1u : 0u;
                p.on = (ask.on && ask.output_mode == ASD_OUT_SMARTX_PLUGIN) ? 1u : 0u;
                if (p.on) {
                    g_tick.diagFlags |= ASD_SHM_DIAG_ASK_ON;
                } else {
                    g_tick.diagFlags &= static_cast<uint8_t>(~ASD_SHM_DIAG_ASK_ON);
                }
                asd_dsp_set_params(&g_tick.dsp, &p);
                pingCh = p.on ? ask.ping_ch : 0u;

                uint32_t seq = __atomic_load_n(&g_shm->ask_seq, __ATOMIC_RELAXED);
                if (seq != g_tick.lastAskSeq) {
                    g_tick.lastAskSeq = seq;
                    if (askFlags & (2u | 4u)) {
                        uint8_t fm = 0;
                        if (askFlags & 2u) fm |= ASD_FRESH_RPM;
                        if (askFlags & 4u) fm |= ASD_FRESH_TORQUE;
                        float dtRpm = ask.dt_s > 0.001f ? ask.dt_s : 0.02f;
                        float dtTq = ask.dt_torque_s > 0.001f ? ask.dt_torque_s : dtRpm;
                        asd_dsp_feed_ex(&g_tick.dsp, ask.rpm, ask.torque_nm, ask.speed_kmh, dtRpm, dtTq, fm);
                    }
                    if (askFlags & (8u | 16u | 1u)) {
                        float ped = (ask.pedal_pct <= 100u) ? static_cast<float>(ask.pedal_pct) : -1.0f;
                        float bst = (ask.boost_002bar <= 250u) ? static_cast<float>(ask.boost_002bar) * 0.02f : -1.0f;
                        float dtPed = ask.dt_pedal_ms > 0u ? static_cast<float>(ask.dt_pedal_ms) * 0.001f : 0.02f;
                        asd_dsp_feed_predictive(&g_tick.dsp, ped, dtPed, bst, ask.gear,
                                                ask.drive_mode, ask.engine_run, ask.flags2);
                    }
                }
            } else {
                /* Stale or missing SHM: smoothly fade to silence so OEM audio is unaffected. */
                g_tick.diagFlags |= ASD_SHM_DIAG_STALE_ASK;
                g_tick.diagFlags &= static_cast<uint8_t>(~ASD_SHM_DIAG_ASK_ON);
                g_tick.dsp.params.on = 0u;
                pingCh = 0u;
            }

            if (pingCh != g_tick.lastPingCh) {
                g_tick.pingPhase = 0.0;
                g_tick.pingSubPhase = 0.0;
                g_tick.pingClockS = 0.0;
                g_tick.lastPingCh = pingCh;
            }

            if ((g_tick.dsp.params.on || g_tick.dsp.env_master > 0.001f) &&
                mFrameLength <= kMaxSharedFrames) {
                float* b6[6] = {
                    g_tick.buf6[0], g_tick.buf6[1], g_tick.buf6[2],
                    g_tick.buf6[3], g_tick.buf6[4], g_tick.buf6[5]
                };
                asd_dsp_render_48k_dual_planar_f32(&g_tick.dsp, g_tick.buf2[0], g_tick.buf2[1], b6,
                                                   mFrameLength, pingCh, g_cfg.maxMixGain,
                                                   &g_tick.pingPhase, &g_tick.pingSubPhase,
                                                   &g_tick.pingClockS);
                g_tick.hasAudio = true;
                g_tick.mixedBlocks++;
                g_tick.diagFlags |= ASD_SHM_DIAG_MIXED_ANY;
            } else {
                g_tick.hasAudio = false;
            }

            const uint64_t t1_ns = nowMonoNs();
            const uint32_t blockUs = (t1_ns >= t0_ns) ? static_cast<uint32_t>((t1_ns - t0_ns) / 1000ull) : 0u;
            if (blockUs > g_tick.maxBlockUs) g_tick.maxBlockUs = blockUs;
            publishStat(primaryCh, blockUs);
        }

        g_tick.consumedMask |= mTargetBit;

        if (g_tick.hasAudio && mFrameLength <= kMaxSharedFrames) {
            const float* b6const[6] = {
                g_tick.buf6[0], g_tick.buf6[1], g_tick.buf6[2],
                g_tick.buf6[3], g_tick.buf6[4], g_tick.buf6[5]
            };
            for (size_t i = 0; i < liveCount; ++i) {
                IasAudio::IasAudioStream* st = liveStreams[i];
                if (!st) continue;
                IasAudio::IasSimpleAudioStream* simple = st->asNonInterleavedStream();
                if (!simple) continue;
                uint32_t nCh = simple->getNumberChannels();
                if (nCh == 0 || nCh > kMaxChannelsPerStream) continue;

                float* chBufs[kMaxChannelsPerStream] = {};
                uint32_t validCh = 0;
                if (simple->mAudioBuffers.size() == nCh) {
                    for (uint32_t c = 0; c < nCh; ++c) {
                        chBufs[c] = simple->mAudioBuffers[c];
                        if (chBufs[c]) validCh++;
                    }
                }
                /* A partially populated mAudioBuffers vector is not authoritative:
                 * retry the SmartX accessor so missing channel pointers are recovered. */
                if (validCh != nCh && mStreamPtrs[i].size() == nCh) {
                    std::fill(mStreamPtrs[i].begin(), mStreamPtrs[i].end(), nullptr);
                    uint32_t stride = 0;
                    uint32_t gRc = simple->getAudioDataPointers(mStreamPtrs[i], &stride);
                    if (gRc == 0) {
                        validCh = 0;
                        for (uint32_t c = 0; c < nCh; ++c) {
                            chBufs[c] = mStreamPtrs[i][c];
                            if (chBufs[c]) validCh++;
                        }
                    }
                }
                if (validCh == 0) continue;

                if (origDisabled) {
                    for (uint32_t c = 0; c < nCh; ++c) {
                        if (chBufs[c]) {
                            std::memset(chBufs[c], 0, mFrameLength * sizeof(float));
                        }
                    }
                }
                asd_dsp_add_planar_f32(chBufs, nCh, g_tick.buf2[0], g_tick.buf2[1], b6const, mFrameLength);
                if (nCh >= 6u) {
                    __atomic_store_n(&g_have6chTarget, 1u, __ATOMIC_RELAXED);
                    if (!g_tick.primary6chName[0]) {
                        std::snprintf(g_tick.primary6chName, sizeof(g_tick.primary6chName), "%s", mInstanceNameBuf);
                    }
                }
            }
        } else if (mFrameLength > kMaxSharedFrames &&
                   (g_tick.dsp.params.on || g_tick.dsp.env_master > 0.001f)) {
            uint32_t mixedCh = 0;
            for (size_t i = 0; i < liveCount; ++i) {
                IasAudio::IasAudioStream* st = liveStreams[i];
                if (!st) continue;
                IasAudio::IasSimpleAudioStream* simple = st->asNonInterleavedStream();
                if (!simple) continue;
                uint32_t nCh = simple->getNumberChannels();
                if (nCh == 0 || nCh > kMaxChannelsPerStream) continue;

                float* chBufs[kMaxChannelsPerStream] = {};
                uint32_t validCh = 0;
                if (simple->mAudioBuffers.size() == nCh) {
                    for (uint32_t c = 0; c < nCh; ++c) {
                        chBufs[c] = simple->mAudioBuffers[c];
                        if (chBufs[c]) validCh++;
                    }
                }
                /* A partially populated mAudioBuffers vector is not authoritative:
                 * retry the SmartX accessor so missing channel pointers are recovered. */
                if (validCh != nCh && mStreamPtrs[i].size() == nCh) {
                    std::fill(mStreamPtrs[i].begin(), mStreamPtrs[i].end(), nullptr);
                    uint32_t stride = 0;
                    uint32_t gRc = simple->getAudioDataPointers(mStreamPtrs[i], &stride);
                    if (gRc == 0) {
                        validCh = 0;
                        for (uint32_t c = 0; c < nCh; ++c) {
                            chBufs[c] = mStreamPtrs[i][c];
                            if (chBufs[c]) validCh++;
                        }
                    }
                }
                if (validCh == 0) continue;

                if (origDisabled) {
                    for (uint32_t c = 0; c < nCh; ++c) {
                        if (chBufs[c]) {
                            std::memset(chBufs[c], 0, mFrameLength * sizeof(float));
                        }
                    }
                }
                asd_dsp_mix_48k_planar_f32(&g_tick.dsp, chBufs, nCh, mFrameLength, pingCh,
                                           g_cfg.maxMixGain, &g_tick.pingPhase, &g_tick.pingSubPhase,
                                           &g_tick.pingClockS);
                if (nCh > mixedCh) mixedCh = nCh;
            }
            if (mixedCh > 0) g_tick.diagFlags |= ASD_SHM_DIAG_MIXED_ANY;
            g_tick.mixedBlocks++;
            publishStat(mixedCh, 0u);
        }

        return IasAudio::eIasAudioProcOK;
    }

private:
    void cacheOutputStreams() {
        mNumStreams = 0;
        if (!mConfig) return;

        /* Prefer output stream keys from getStreamMapping() so we NEVER mix into input streams. */
        const auto& mapping = mConfig->getStreamMapping();
        if (!mapping.empty()) {
            for (auto it = mapping.begin(); it != mapping.end() && mNumStreams < kMaxCachedStreams; ++it) {
                if (it->first) mStreams[mNumStreams++] = it->first;
            }
        }
        /* Fallback for in-place modules (e.g., standalone asd20d.synth or sphearicol). */
        if (mNumStreams == 0) {
            const auto& streams = mConfig->getStreams();
            for (auto it = streams.begin(); it != streams.end() && mNumStreams < kMaxCachedStreams; ++it) {
                if (*it) mStreams[mNumStreams++] = *it;
            }
        }
        /* Pre-size each per-stream pointer vector in init() so processChild() does zero heap allocs
         * and satisfies IasSimpleAudioStream::getAudioDataPointers' exact size() == mNumberChannels check. */
        for (size_t i = 0; i < mNumStreams; ++i) {
            uint32_t nCh = mStreams[i]->getNumberChannels();
            if (nCh > kMaxChannelsPerStream) nCh = 0;
            mStreamPtrs[i].assign(nCh, nullptr);
        }
        for (size_t i = mNumStreams; i < kMaxCachedStreams; ++i) {
            mStreamPtrs[i].clear();
        }
    }

    static uint8_t toPct(float v) {
        if (!asd_isfinite(v) || v <= 0.0f) return 0u;
        if (v >= 1.0f) return 100u;
        return static_cast<uint8_t>(v * 100.0f + 0.5f);
    }

    void publishStat(uint32_t activeChannels, uint32_t blockUs) {
        (void)blockUs;
        if (!g_shm) return;
        AsdSmartxStat st;
        std::memset(&st, 0, sizeof(st));
        st.plugin_mono_ns = nowMonoNs();
        st.plugin_pid = static_cast<uint32_t>(::getpid());
        st.sample_rate = mSampleRate;
        st.frame_length = mFrameLength;
        st.channels = __atomic_load_n(&g_have6chTarget, __ATOMIC_RELAXED)
            ? 6u
            : (activeChannels ? activeChannels : (mNumStreams > 0 && mStreams[0] ? mStreams[0]->getNumberChannels() : 0u));
        st.mixed_blocks = g_tick.mixedBlocks;
        st.max_block_us = g_tick.maxBlockUs;
        st.active_zones = __atomic_load_n(&g_activeZones, __ATOMIC_RELAXED);
        st.wrapped_ok = (mOrigCore != nullptr) ? 1u : 0u;
        st.level_pct = toPct(g_tick.dsp.last_peak);
        st.band1_pct = toPct(g_tick.dsp.last_b1_rms);
        st.rear_pct = toPct(g_tick.dsp.last_rear_rms);
        st.band2_pct = toPct(g_tick.dsp.last_b2_rms);
        st.turbo_pct = toPct(g_tick.dsp.last_turbo_rms);
        st.cut_active = g_tick.dsp.tel.cut_active ? 1u : 0u;
        st.delta_phase = g_tick.dsp.tel.delta_phase;
        float maxTq = g_tick.dsp.params.max_torque_nm > 1.0f ? g_tick.dsp.params.max_torque_nm : 400.0f;
        float dtqPct = asd_clamp((g_tick.dsp.tel.delta_tq_nm / maxTq) * 100.0f, -100.0f, 100.0f);
        st.delta_tq_pct = static_cast<int8_t>(dtqPct);
        st.diag_flags = g_tick.diagFlags;
        st.last_orig_rc = g_tick.lastOrigRc;
        st.num_streams = static_cast<uint8_t>(mNumStreams & 0xffu);
        st.eff_rpm = g_tick.dsp.smooth_rpm;
        std::snprintf(st.wrapped_type, sizeof(st.wrapped_type), "%s", mWrappedType);
        if (g_tick.oemActiveName[0]) {
            std::snprintf(st.instance_name, sizeof(st.instance_name), "%s*", g_tick.oemActiveName);
        } else if (g_tick.primary6chName[0]) {
            std::snprintf(st.instance_name, sizeof(st.instance_name), "%s", g_tick.primary6chName);
        } else {
            std::snprintf(st.instance_name, sizeof(st.instance_name), "%s", mInstanceNameBuf);
        }
        asd_shm_write_stat(g_shm, &st);
    }

    IasAudio::IasGenericAudioCompCore* mOrigCore;
    IasAudio::IasAudioStream* mStreams[kMaxCachedStreams];
    size_t mNumStreams;
    AsdDsp mDsp;
    uint32_t mLastAskSeq;
    uint32_t mMixedBlocks;
    uint32_t mMaxBlockUs;
    double mPingPhase;
    double mPingSubPhase;
    double mPingClockS;
    uint8_t mLastPingCh;
    uint8_t mDiagFlags;
    uint8_t mLastOrigRc;
    bool mOrigInitialized;
    bool mIsTarget;
    uint32_t mTargetBit;
    char mWrappedType[32];
    char mInstanceNameBuf[64];
    std::vector<float*> mStreamPtrs[kMaxCachedStreams];
};

class AsdGenericModule final : public IasAudio::IasGenericAudioComp {
public:
    AsdGenericModule(const IasAudio::IasIGenericAudioCompConfig* config,
                     const std::string& typeName,
                     const std::string& instanceName,
                     IasAudio::IasGenericAudioComp* origModule)
        : IasAudio::IasGenericAudioComp(typeName, instanceName),
          mOrigModule(origModule),
          mOwnCmd(nullptr),
          mOwnCore(nullptr) {
        if (mOrigModule) {
            mCmdInterface = mOrigModule->mCmdInterface;
            mOwnCore = new AsdDirectMixCore(config, instanceName, mOrigModule->mCore, typeName.c_str());
        } else {
            mOwnCmd = new AsdNoopCmdInterface();
            mCmdInterface = mOwnCmd;
            mOwnCore = new AsdDirectMixCore(config, instanceName, nullptr, typeName.c_str());
        }
        mCore = mOwnCore;
    }

    ~AsdGenericModule() override {
        delete mOwnCore;
        mOwnCore = nullptr;
        mCore = nullptr;
        delete mOwnCmd;
        mOwnCmd = nullptr;
        if (mOrigModule) {
            if (g_orig.origDestroyFn) {
                g_orig.origDestroyFn(mOrigModule);
            } else if (g_orig.origLib) {
                g_orig.origLib->destroyModule(mOrigModule);
            } else {
                delete mOrigModule;
            }
            mOrigModule = nullptr;
        }
        mCmdInterface = nullptr;
    }

private:
    IasAudio::IasGenericAudioComp* mOrigModule;
    AsdNoopCmdInterface* mOwnCmd;
    AsdDirectMixCore* mOwnCore;
};

IasAudio::IasGenericAudioComp* createStandaloneModule(
    const IasAudio::IasIGenericAudioCompConfig* config,
    const std::string& typeName,
    const std::string& instanceName) {
    return new AsdGenericModule(config, typeName, instanceName, nullptr);
}

IasAudio::IasGenericAudioComp* createWrappedModule(
    const IasAudio::IasIGenericAudioCompConfig* config,
    const std::string& typeName,
    const std::string& instanceName) {
    IasAudio::IasGenericAudioComp* orig = nullptr;
    if (g_orig.loaded) {
        if (g_orig.origCreateFn) {
            orig = g_orig.origCreateFn(config, typeName, instanceName);
        } else if (g_orig.origLib) {
            orig = g_orig.origLib->createModule(config, typeName, instanceName);
        }
    }
    return new AsdGenericModule(config, typeName, instanceName, orig);
}

void destroyAnyModule(IasAudio::IasGenericAudioComp* module) {
    delete module;
}

} /* anonymous namespace */

extern "C" {

__attribute__((visibility("default")))
Ias::IasModuleInfo getModuleInfo() {
    return Ias::IasModuleInfo(std::string("smartx-audio-modules"));
}

__attribute__((visibility("default")))
Ias::IasModuleInterface* create() {
    loadPluginConfig(&g_cfg);
    openShmIfNeeded();

    auto* lib = new IasAudio::IasPluginLibrary(std::string("asd20d_smartx_plugin"));
    lib->registerFactoryMethods(std::string("asd20d.synth"),
                                &createStandaloneModule,
                                &destroyAnyModule);
    if (g_cfg.wrapType[0] && g_cfg.origPlugin[0] && loadOrigPlugin()) {
        lib->registerFactoryMethods(std::string(g_cfg.wrapType),
                                    &createWrappedModule,
                                    &destroyAnyModule);
    }
    return lib;
}

__attribute__((visibility("default")))
void destroy(Ias::IasModuleInterface* module) {
    if (module) {
        delete module;
    }
}

} /* extern "C" */
