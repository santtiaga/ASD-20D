/* SPDX-License-Identifier: MIT
 * Host-side C++ unit test for libasd20d_smartx_plugin.so using a mock
 * SmartX 4.0.23 runtime and mock OEM mgu.mixer plugin library.
 */
#include "smartx_abi_4_0_23.hpp"
#include "protocol.h"
#include "smartx_shm.h"

#include <dlfcn.h>
#include <fcntl.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#include <cassert>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <list>
#include <map>
#include <string>
#include <vector>

static uint64_t nowNs() {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return static_cast<uint64_t>(ts.tv_sec) * 1000000000ull + static_cast<uint64_t>(ts.tv_nsec);
}

struct MockConfig final : public IasAudio::IasIGenericAudioCompConfig {
    IasAudio::IasStreamPointerList streams;
    IasAudio::IasStreamMappingMap mapping;

    void addStreamToProcess(IasAudio::IasAudioStream* s, const std::string&) override {
        streams.push_back(s);
    }
    void addStreamMapping(IasAudio::IasAudioStream* inS, const std::string&,
                          IasAudio::IasAudioStream* outS, const std::string&) override {
        mapping[outS].push_back(inS);
    }
    const void* getStreamIdList() const override { return nullptr; }
    const void* getStreamMappingIds() const override { return nullptr; }
    const IasAudio::IasStreamPointerList& getStreams() const override { return streams; }
    const IasAudio::IasStreamMappingMap& getStreamMapping() const override { return mapping; }
    const void* getPinNameMap() const override { return nullptr; }
    const void* getProperties() const override { return nullptr; }
    void setProperties(const IasAudio::IasProperties&) override {}
    void setModuleLayout(uint32_t) override {}
    uint32_t getModuleLayout() const override { return 0; }
    int getStreamId(const std::string&, int&) const override { return 0; }
    int getPinName(int, std::string&) const override { return 0; }
    int getStreamById(IasAudio::IasAudioStream**, int) const override { return 0; }
};

static IasAudio::IasAudioStream* makeMockStream(uint32_t numCh, uint32_t sid,
                                                std::vector<std::vector<float>>& storage,
                                                uint32_t frames) {
    storage.assign(numCh, std::vector<float>(frames, 0.0f));
    auto* simple = new IasAudio::IasSimpleAudioStream();
    simple->mId = static_cast<int32_t>(sid);
    simple->mNumberChannels = numCh;
    simple->mType = 0u;
    simple->mSidAvailable = false;
    simple->mPad38 = 0u;
    simple->mSampleLayout = 0u; /* non-interleaved */
    simple->mFrameLength = frames;
    simple->mAudioBuffers.resize(numCh, nullptr);
    for (uint32_t c = 0; c < numCh; ++c) simple->mAudioBuffers[c] = storage[c].data();

    auto* s = new IasAudio::IasAudioStream();
    std::memset(s->mOpaque, 0, sizeof(s->mOpaque));
    s->mId = static_cast<int32_t>(sid);
    s->mNumberChannels = numCh;
    s->mType = 0u;
    s->mSidAvailable = false;
    *reinterpret_cast<IasAudio::IasSimpleAudioStream**>(reinterpret_cast<char*>(s) + 0xa8) = simple;
    return s;
}

static void freeMockStream(IasAudio::IasAudioStream* s) {
    auto* simple = *reinterpret_cast<IasAudio::IasSimpleAudioStream**>(reinterpret_cast<char*>(s) + 0xa8);
    delete simple;
    delete s;
}

static float rms(const std::vector<float>& v) {
    double sum = 0.0;
    for (float x : v) sum += static_cast<double>(x) * static_cast<double>(x);
    return static_cast<float>(std::sqrt(sum / (v.empty() ? 1.0 : static_cast<double>(v.size()))));
}

int main(int argc, char** argv) {
    if (argc < 4) {
        std::fprintf(stderr, "Usage: %s <plugin.so> <mock_orig.so> <tmp_dir>\n", argv[0]);
        return 2;
    }
    const std::string pluginPath = argv[1];
    const std::string mockOrigPath = argv[2];
    const std::string tmpDir = argv[3];
    const std::string shmPath = tmpDir + "/asd20d_smartx_shm_test";
    const std::string confPath = tmpDir + "/plugin.conf";

    /* 1. Create and initialize SHM */
    int fd = ::open(shmPath.c_str(), O_CREAT | O_RDWR | O_TRUNC, 0600);
    assert(fd >= 0);
    assert(::ftruncate(fd, static_cast<off_t>(sizeof(AsdSmartxShm))) == 0);
    auto* shm = static_cast<AsdSmartxShm*>(
        ::mmap(nullptr, sizeof(AsdSmartxShm), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0));
    ::close(fd);
    assert(shm != MAP_FAILED);
    asd_shm_init_header(shm);

    /* 2. Write plugin config wrapping mgu.mixer */
    {
        FILE* fp = std::fopen(confPath.c_str(), "w");
        assert(fp != nullptr);
        std::fprintf(fp, "wrap_type=mgu.mixer\norig_plugin=%s\nshm_path=%s\nmix_sample_rate=48000\nmax_mix_gain=0.70\n",
                     mockOrigPath.c_str(), shmPath.c_str());
        std::fclose(fp);
    }
    ::setenv("ASD20D_PLUGIN_CONF", confPath.c_str(), 1);

    /* 3. Load plugin exactly like IasPluginEngine::loadPluginLibraries() */
    void* h = ::dlopen(pluginPath.c_str(), RTLD_NOW | RTLD_LOCAL);
    if (!h) {
        std::fprintf(stderr, "dlopen failed: %s\n", ::dlerror());
        return 1;
    }
    using InfoFn = Ias::IasModuleInfo (*)();
    using CreateFn = Ias::IasModuleInterface* (*)();
    using DestroyFn = void (*)(Ias::IasModuleInterface*);
    auto infoFn = reinterpret_cast<InfoFn>(::dlsym(h, "getModuleInfo"));
    auto createFn = reinterpret_cast<CreateFn>(::dlsym(h, "create"));
    auto destroyFn = reinterpret_cast<DestroyFn>(::dlsym(h, "destroy"));
    assert(infoFn && createFn && destroyFn);

    Ias::IasModuleInfo info = infoFn();
    assert(info.mTypeName == "smartx-audio-modules");
    std::printf("PASS: getModuleInfo() == '%s'\n", info.mTypeName.c_str());

    Ias::IasModuleInterface* iface = createFn();
    auto* lib = dynamic_cast<IasAudio::IasPluginLibrary*>(iface);
    assert(lib != nullptr);
    std::printf("PASS: dynamic_cast<IasPluginLibrary*>(create()) succeeded\n");

    /* 4. Prepare active engine telemetry in SHM (mode 5, 3200 RPM, 320 Nm) */
    AsdAsk ask;
    std::memset(&ask, 0, sizeof(ask));
    ask.magic = ASD20D_ASK_MAGIC;
    ask.rpm = 3200.0f;
    ask.torque_nm = 320.0f;
    ask.max_torque_nm = 400.0f;
    ask.speed_kmh = 85.0f;
    ask.dt_s = 0.02f;
    ask.dt_torque_s = 0.02f;
    ask.on = 1u;
    ask.fresh = ASD_FRESH_BOTH;
    ask.preset = ASD_PRESET_B57_SPORT;
    ask.output_mode = ASD_OUT_SMARTX_PLUGIN;
    ask.volume = 65u;
    ask.hump_pct = 100u;
    ask.high_pct = 100u;
    ask.high_attack_10ms = 20u;
    ask.high_release_10ms = 5u;
    ask.pedal_pct = 75u;
    ask.boost_002bar = 80u;
    ask.gear = 3;
    ask.drive_mode = ASD_MODE_SPORT;
    ask.engine_run = 3u;
    ask.spatial_rear_pct = 100u;
    ask.rear_door_pct = 60u;
    ask.turbo_right_pct = 100u;
    ask.dt_pedal_ms = 20u;
    ask.flags2 = ASD_FLAG2_PEDAL_FRESH | ASD_FLAG2_BOOST_FRESH | ASD_FLAG2_LOGIC7;
    asd_shm_write_ask(shm, &ask, 31u, nowNs());

    /* 5. Test wrapped mgu.mixer on 6ch 5.1 @ 48 kHz (must mix additively onto OEM audio) */
    const uint32_t frames = 256;
    std::vector<std::vector<float>> inData, outData6;
    IasAudio::IasAudioStream* inStream = makeMockStream(2, 1, inData, frames);
    IasAudio::IasAudioStream* outStream6 = makeMockStream(6, 2, outData6, frames);
    MockConfig cfg6;
    cfg6.addStreamMapping(inStream, "in0", outStream6, "out0");

    IasAudio::IasGenericAudioComp* mod = lib->createModule(&cfg6, "mgu.mixer", "BRZ_2_mix");
    assert(mod != nullptr && mod->mCore != nullptr && mod->mCmdInterface != nullptr);
    mod->mCore->mFrameLength = frames;
    mod->mCore->mSampleRate = 48000u;
    assert(mod->mCore->init() == IasAudio::eIasAudioProcOK);

    /* Run 50 blocks (~267 ms) so body, turbo, and roof_exhaust envelopes bloom cleanly */
    for (int b = 0; b < 50; ++b) {
        asd_shm_write_ask(shm, &ask, 31u, nowNs());
        assert(mod->mCore->processChild() == IasAudio::eIasAudioProcOK);
    }

    auto deltaRms = [](const std::vector<float>& v, float ref) {
        double sum = 0.0;
        for (float x : v) {
            double d = static_cast<double>(x) - static_cast<double>(ref);
            sum += d * d;
        }
        return static_cast<float>(std::sqrt(sum / (v.empty() ? 1.0 : static_cast<double>(v.size()))));
    };

    float rIn = rms(inData[0]);
    float rOemRef = 0.05f;
    float dLfe = deltaRms(outData6[3], rOemRef);
    float dFr = deltaRms(outData6[1], rOemRef);
    float dRl = deltaRms(outData6[4], rOemRef);
    float dRr = deltaRms(outData6[5], rOemRef);
    assert(rIn == 0.0f); /* Input stream MUST stay untouched! */
    assert(dLfe > 0.05f);
    assert(dFr > 0.01f);
    assert(dRl > 0.01f);
    assert(dRr > 0.01f);
    std::printf("PASS: wrapped mgu.mixer 6ch 5.1 additive mix delta (LFE=%.4f FR=%.4f RL=%.4f RR=%.4f, input untouched=%.4f)\n",
                dLfe, dFr, dRl, dRr, rIn);

    /* Check SHM stat readback */
    static_assert(sizeof(AsdSmartxShm) == 256, "AsdSmartxShm must remain 256 bytes");
    AsdSmartxStat st;
    assert(asd_shm_read_stat(shm, &st));
    assert(st.wrapped_ok == 1u);
    assert(st.channels == 6u);
    assert(st.sample_rate == 48000u);
    assert(st.mixed_blocks == 50u);
    assert(st.level_pct > 0u);
    assert((st.diag_flags & (ASD_SHM_DIAG_PROC_CALLED | ASD_SHM_DIAG_ASK_ON | ASD_SHM_DIAG_MIXED_ANY)) ==
           (ASD_SHM_DIAG_PROC_CALLED | ASD_SHM_DIAG_ASK_ON | ASD_SHM_DIAG_MIXED_ANY));
    assert(st.num_streams >= 1u);
    assert(st.last_orig_rc == 0u || st.last_orig_rc == 2u);
    assert(std::strcmp(st.wrapped_type, "mgu.mixer") == 0);
    std::printf("PASS: SHM stat readback (blocks=%u level=%u%% max_us=%u wrapped=%s diag=0x%02x rc=%u streams=%u)\n",
                st.mixed_blocks, st.level_pct, st.max_block_us, st.wrapped_type,
                st.diag_flags, st.last_orig_rc, st.num_streams);

    /* 6. Test stale SHM fade-to-silence (OEM passthrough preserved at 0.05f) */
    asd_shm_write_ask(shm, &ask, 0u, nowNs() - 2500000000ull);
    for (int b = 0; b < 200; ++b) {
        assert(mod->mCore->processChild() == IasAudio::eIasAudioProcOK);
    }
    float rAfterFade = rms(outData6[3]);
    assert(std::fabs(rAfterFade - rOemRef) < 0.002f);
    AsdSmartxStat stStale;
    assert(asd_shm_read_stat(shm, &stStale));
    assert((stStale.diag_flags & ASD_SHM_DIAG_STALE_ASK) != 0u);
    /* Fresh ask must clear STALE_ASK immediately */
    asd_shm_write_ask(shm, &ask, 31u, nowNs());
    assert(mod->mCore->processChild() == IasAudio::eIasAudioProcOK);
    AsdSmartxStat stRecovered;
    assert(asd_shm_read_stat(shm, &stRecovered));
    assert((stRecovered.diag_flags & ASD_SHM_DIAG_STALE_ASK) == 0u);
    std::printf("PASS: stale SHM fades cleanly and clears STALE_ASK on recovery (%.4f ~= %.4f, diag=0x%02x)\n",
                rAfterFade, rOemRef, stRecovered.diag_flags);

    lib->destroyModule(mod);
    freeMockStream(inStream);
    freeMockStream(outStream6);

    /* 7. Test 24 kHz BRZ_1 safety guard (must NEVER modify audio) */
    std::vector<std::vector<float>> br1In, br1Out;
    IasAudio::IasAudioStream* s24In = makeMockStream(1, 10, br1In, 128);
    IasAudio::IasAudioStream* s24Out = makeMockStream(1, 11, br1Out, 128);
    MockConfig cfg24;
    cfg24.addStreamMapping(s24In, "in", s24Out, "out");
    IasAudio::IasGenericAudioComp* mod24 = lib->createModule(&cfg24, "mgu.mixer", "BRZ_1_mix");
    assert(mod24 != nullptr);
    mod24->mCore->mFrameLength = 128;
    mod24->mCore->mSampleRate = 24000u;
    assert(mod24->mCore->init() == IasAudio::eIasAudioProcOK);
    asd_shm_write_ask(shm, &ask, 31u, nowNs());
    assert(mod24->mCore->processChild() == IasAudio::eIasAudioProcOK);
    assert(std::fabs(rms(br1Out[0]) - rOemRef) < 1e-5f);
    std::printf("PASS: 24 kHz BRZ_1 safety guard leaves handsfree/speech untouched (%.4f)\n", rms(br1Out[0]));
    lib->destroyModule(mod24);
    freeMockStream(s24In);
    freeMockStream(s24Out);

    /* 8. Test standalone asd20d.synth 2ch stereo */
    std::vector<std::vector<float>> synData;
    IasAudio::IasAudioStream* synStream = makeMockStream(2, 20, synData, frames);
    MockConfig cfgSyn;
    cfgSyn.addStreamToProcess(synStream, "main");
    IasAudio::IasGenericAudioComp* modSyn = lib->createModule(&cfgSyn, "asd20d.synth", "asd_standalone");
    assert(modSyn != nullptr);
    modSyn->mCore->mFrameLength = frames;
    modSyn->mCore->mSampleRate = 48000u;
    assert(modSyn->mCore->init() == IasAudio::eIasAudioProcOK);
    for (int b = 0; b < 20; ++b) {
        asd_shm_write_ask(shm, &ask, 31u, nowNs());
        assert(modSyn->mCore->processChild() == IasAudio::eIasAudioProcOK);
    }
    assert(rms(synData[0]) > 0.01f && rms(synData[1]) > 0.01f);
    std::printf("PASS: standalone asd20d.synth 2ch stereo (L=%.4f R=%.4f)\n",
                rms(synData[0]), rms(synData[1]));
    lib->destroyModule(modSyn);
    freeMockStream(synStream);

    /* 9. Test late-bound stream mapping added AFTER init() (mirrors dynamic SmartX routing) */
    std::vector<std::vector<float>> lateInData, lateOutData;
    IasAudio::IasAudioStream* lateIn = makeMockStream(2, 30, lateInData, frames);
    IasAudio::IasAudioStream* lateOut = makeMockStream(6, 31, lateOutData, frames);
    MockConfig cfgLate;
    IasAudio::IasGenericAudioComp* modLate = lib->createModule(&cfgLate, "mgu.mixer", "BRZ_2_late");
    assert(modLate != nullptr);
    modLate->mCore->mFrameLength = frames;
    modLate->mCore->mSampleRate = 48000u;
    assert(modLate->mCore->init() == IasAudio::eIasAudioProcOK);
    asd_shm_write_ask(shm, &ask, 31u, nowNs());
    assert(modLate->mCore->processChild() == IasAudio::eIasAudioProcOK);
    AsdSmartxStat stLate0;
    assert(asd_shm_read_stat(shm, &stLate0));
    assert((stLate0.diag_flags & ASD_SHM_DIAG_NO_STREAMS) != 0u);
    cfgLate.addStreamMapping(lateIn, "in0", lateOut, "out0");
    for (int b = 0; b < 30; ++b) {
        asd_shm_write_ask(shm, &ask, 31u, nowNs());
        assert(modLate->mCore->processChild() == IasAudio::eIasAudioProcOK);
    }
    AsdSmartxStat stLate1;
    assert(asd_shm_read_stat(shm, &stLate1));
    assert(stLate1.num_streams >= 1u);
    assert((stLate1.diag_flags & ASD_SHM_DIAG_MIXED_ANY) != 0u);
    assert(deltaRms(lateOutData[3], rOemRef) > 0.02f);
    std::printf("PASS: late-bound stream mapping discovered after init() (streams=%u diag=0x%02x LFE=%.4f)\n",
                stLate1.num_streams, stLate1.diag_flags, deltaRms(lateOutData[3], rOemRef));
    lib->destroyModule(modLate);
    freeMockStream(lateIn);
    freeMockStream(lateOut);

    /* 10. Test stock 1024-frame 48 kHz BRZ_2 period in Demo and Ping modes */
    const uint32_t frames1024 = 1024u;
    std::vector<std::vector<float>> s1024InData, s1024OutData;
    IasAudio::IasAudioStream* s1024In = makeMockStream(2, 40, s1024InData, frames1024);
    IasAudio::IasAudioStream* s1024Out = makeMockStream(6, 41, s1024OutData, frames1024);
    MockConfig cfg1024;
    cfg1024.addStreamMapping(s1024In, "in0", s1024Out, "out0");
    IasAudio::IasGenericAudioComp* mod1024 = lib->createModule(&cfg1024, "mgu.mixer", "BRZ_2_1024");
    assert(mod1024 != nullptr);
    mod1024->mCore->mFrameLength = frames1024;
    mod1024->mCore->mSampleRate = 48000u;
    assert(mod1024->mCore->init() == IasAudio::eIasAudioProcOK);
    ask.ping_ch = 0u;
    for (int b = 0; b < 20; ++b) {
        asd_shm_write_ask(shm, &ask, 31u, nowNs());
        assert(mod1024->mCore->processChild() == IasAudio::eIasAudioProcOK);
    }
    AsdSmartxStat st1024Demo;
    assert(asd_shm_read_stat(shm, &st1024Demo));
    assert(st1024Demo.frame_length == 1024u);
    assert(st1024Demo.mixed_blocks > 0u);
    assert((st1024Demo.diag_flags & (ASD_SHM_DIAG_PROC_CALLED | ASD_SHM_DIAG_ASK_ON | ASD_SHM_DIAG_MIXED_ANY)) ==
           (ASD_SHM_DIAG_PROC_CALLED | ASD_SHM_DIAG_ASK_ON | ASD_SHM_DIAG_MIXED_ANY));
    float d1024DemoLfe = deltaRms(s1024OutData[3], rOemRef);
    assert(d1024DemoLfe > 0.02f);

    ask.ping_ch = 1u;
    for (int b = 0; b < 10; ++b) {
        asd_shm_write_ask(shm, &ask, 31u, nowNs());
        assert(mod1024->mCore->processChild() == IasAudio::eIasAudioProcOK);
    }
    AsdSmartxStat st1024Ping;
    assert(asd_shm_read_stat(shm, &st1024Ping));
    assert(st1024Ping.frame_length == 1024u);
    assert(st1024Ping.mixed_blocks > st1024Demo.mixed_blocks);
    assert((st1024Ping.diag_flags & (ASD_SHM_DIAG_PROC_CALLED | ASD_SHM_DIAG_ASK_ON | ASD_SHM_DIAG_MIXED_ANY)) ==
           (ASD_SHM_DIAG_PROC_CALLED | ASD_SHM_DIAG_ASK_ON | ASD_SHM_DIAG_MIXED_ANY));
    float d1024PingCh0 = deltaRms(s1024OutData[0], rOemRef);
    assert(d1024PingCh0 > 0.02f);
    ask.ping_ch = 0u;
    std::printf("PASS: stock 1024-frame mgu.mixer Demo+Ping (blocks=%u demoLFE=%.4f pingCh0=%.4f diag=0x%02x)\n",
                st1024Ping.mixed_blocks, d1024DemoLfe, d1024PingCh0, st1024Ping.diag_flags);
    lib->destroyModule(mod1024);
    freeMockStream(s1024In);
    freeMockStream(s1024Out);

    destroyFn(iface);

    /* 11. Test target_instances=65929_mix,131465_mix,65930_mix,131466_mix,65932_mix,131468_mix
     *     Instantiate all 7 BRZ_2 mixers (6 GW + FingerPrintSink 65792_mix) and verify:
     *       - FingerPrintSink 65792_mix is completely untouched
     *       - All 6 GW mixers receive audio
     *       - All three 6ch GW mixers are bit-identical on all 6 channels
     *       - mixed_blocks == 15 (single DSP render per tick, NOT 90)
     *       - Ping ch=3 isolates to ch 2 on 131466_mix; Ping ch=4 plays dual-tone on ch 3 */
    {
        FILE* fp = std::fopen(confPath.c_str(), "w");
        assert(fp != nullptr);
        std::fprintf(fp,
                     "wrap_type=mgu.mixer\norig_plugin=%s\nshm_path=%s\n"
                     "mix_sample_rate=48000\nmax_mix_gain=0.70\n"
                     "target_instances=65929_mix,131465_mix,65930_mix,131466_mix,65932_mix,131468_mix\n",
                     mockOrigPath.c_str(), shmPath.c_str());
        std::fclose(fp);
    }
    Ias::IasModuleInterface* ifaceTgt = createFn();
    auto* libTgt = dynamic_cast<IasAudio::IasPluginLibrary*>(ifaceTgt);
    assert(libTgt != nullptr);

    struct MixerSlot {
        const char* name;
        uint32_t outCh;
        std::vector<std::vector<float>> inData;
        std::vector<std::vector<float>> outData;
        IasAudio::IasAudioStream* inSt;
        IasAudio::IasAudioStream* outSt;
        MockConfig cfg;
        IasAudio::IasGenericAudioComp* mod;
    };
    MixerSlot slots[7] = {
        { "65792_mix",  2u, {}, {}, nullptr, nullptr, {}, nullptr }, /* FingerPrintSink (excluded) */
        { "65929_mix",  2u, {}, {}, nullptr, nullptr, {}, nullptr }, /* GW1 2ch */
        { "131465_mix", 6u, {}, {}, nullptr, nullptr, {}, nullptr }, /* GW1 6ch */
        { "65930_mix",  2u, {}, {}, nullptr, nullptr, {}, nullptr }, /* GW2 2ch */
        { "131466_mix", 6u, {}, {}, nullptr, nullptr, {}, nullptr }, /* GW2 6ch */
        { "65932_mix",  2u, {}, {}, nullptr, nullptr, {}, nullptr }, /* GW5 2ch */
        { "131468_mix", 6u, {}, {}, nullptr, nullptr, {}, nullptr }  /* GW5 6ch */
    };
    for (int i = 0; i < 7; ++i) {
        slots[i].inSt = makeMockStream(2, 60 + i * 2, slots[i].inData, frames1024);
        slots[i].outSt = makeMockStream(slots[i].outCh, 61 + i * 2, slots[i].outData, frames1024);
        slots[i].cfg.addStreamMapping(slots[i].inSt, "in0", slots[i].outSt, "out0");
        slots[i].mod = libTgt->createModule(&slots[i].cfg, "mgu.mixer", slots[i].name);
        assert(slots[i].mod != nullptr);
        slots[i].mod->mCore->mFrameLength = frames1024;
        slots[i].mod->mCore->mSampleRate = 48000u;
        assert(slots[i].mod->mCore->init() == IasAudio::eIasAudioProcOK);
    }

    ask.ping_ch = 0u;
    for (int b = 0; b < 15; ++b) {
        asd_shm_write_ask(shm, &ask, 31u, nowNs());
        for (int i = 0; i < 7; ++i) {
            assert(slots[i].mod->mCore->processChild() == IasAudio::eIasAudioProcOK);
        }
    }

    assert(std::fabs(deltaRms(slots[0].outData[0], rOemRef)) < 1e-5f); /* FingerPrintSink untouched */
    assert(std::fabs(deltaRms(slots[0].outData[1], rOemRef)) < 1e-5f);
    for (int i = 1; i < 7; ++i) {
        if (slots[i].outCh == 2u) {
            assert(deltaRms(slots[i].outData[0], rOemRef) > 0.01f);
            assert(deltaRms(slots[i].outData[1], rOemRef) > 0.01f);
        } else {
            assert(deltaRms(slots[i].outData[3], rOemRef) > 0.02f);
        }
    }
    /* All three 6ch GW mixers (slots 2, 4, 6) must be bit-identical on all 6 channels */
    for (uint32_t c = 0; c < 6u; ++c) {
        assert(std::memcmp(slots[2].outData[c].data(), slots[4].outData[c].data(),
                           frames1024 * sizeof(float)) == 0);
        assert(std::memcmp(slots[2].outData[c].data(), slots[6].outData[c].data(),
                           frames1024 * sizeof(float)) == 0);
    }
    AsdSmartxStat stTgt;
    assert(asd_shm_read_stat(shm, &stTgt));
    assert(stTgt.active_zones == 6u);
    assert(stTgt.mixed_blocks == 15u);

    /* Ping ch=3 -> strictly ch 2 on 131466_mix (slot 4) */
    ask.ping_ch = 3u;
    for (int b = 0; b < 10; ++b) {
        asd_shm_write_ask(shm, &ask, 31u, nowNs());
        for (int i = 0; i < 7; ++i) {
            assert(slots[i].mod->mCore->processChild() == IasAudio::eIasAudioProcOK);
        }
    }
    float p3Hit = deltaRms(slots[4].outData[2], rOemRef);
    assert(p3Hit > 0.02f);
    for (uint32_t c = 0; c < 6u; ++c) {
        if (c == 2u) continue;
        float rms = std::fabs(deltaRms(slots[4].outData[c], rOemRef));
        if (c == 0u || c == 1u) {
            assert(rms > 1e-4f && rms < 5e-4f);
        } else {
            assert(rms < 1e-5f);
        }
    }

    /* Ping ch=4 -> dual-tone strictly on ch 3 on 131466_mix (slot 4) */
    ask.ping_ch = 4u;
    for (int b = 0; b < 10; ++b) {
        asd_shm_write_ask(shm, &ask, 31u, nowNs());
        for (int i = 0; i < 7; ++i) {
            assert(slots[i].mod->mCore->processChild() == IasAudio::eIasAudioProcOK);
        }
    }
    float p4Hit = deltaRms(slots[4].outData[3], rOemRef);
    assert(p4Hit > 0.02f);
    for (uint32_t c = 0; c < 6u; ++c) {
        if (c == 3u) continue;
        float rms = std::fabs(deltaRms(slots[4].outData[c], rOemRef));
        if (c == 0u || c == 1u) {
            assert(rms > 1e-4f && rms < 5e-4f);
        } else {
            assert(rms < 1e-5f);
        }
    }

    std::printf("PASS: 6-GW shared DSP (zones=%u blocks=%u fpDelta=%.6f gw2LFE=%.4f p3=%.4f p4=%.4f owner=%s)\n",
                stTgt.active_zones, stTgt.mixed_blocks,
                deltaRms(slots[0].outData[0], rOemRef),
                deltaRms(slots[4].outData[3], rOemRef),
                p3Hit, p4Hit, stTgt.instance_name);

    for (int i = 0; i < 7; ++i) {
        libTgt->destroyModule(slots[i].mod);
        freeMockStream(slots[i].inSt);
        freeMockStream(slots[i].outSt);
    }
    destroyFn(ifaceTgt);

    ::dlclose(h);
    ::munmap(shm, sizeof(AsdSmartxShm));
    ::unlink(shmPath.c_str());
    ::unlink(confPath.c_str());
    std::printf("SUMMARY: SMARTX PLUGIN TESTS ALL PASSED\n");
    return 0;
}
