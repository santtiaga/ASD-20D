#!/bin/sh
# SPDX-License-Identifier: MIT
# Build libasd20d_smartx_plugin.so for BMW HU_MGU ID7 (Intel SmartX 4.0.23, x86_64)
# and run host-side C++ unit tests against a mock SmartX runtime + mock OEM mgu.mixer.
set -eu
cd "$(dirname "$0")"
ROOT="$(cd ../.. && pwd)"
ENG="../asd20d-engine"
OUT="prebuilt"
mkdir -p "$OUT"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# 1. Versioned libdl.so.2 link stub for glibc 2.34+ build hosts (MGU uses glibc 2.24-2.28).
cat > "$TMP/libdl.ver" << 'EOF'
GLIBC_2.2.5 { global: dlopen; dlsym; dlerror; dlclose; local: *; };
EOF
cat > "$TMP/libdl_stub.c" << 'EOF'
void dlopen(void) {}
void dlsym(void) {}
void dlerror(void) {}
void dlclose(void) {}
EOF
gcc -shared -fPIC -nostdlib -Wl,-soname,libdl.so.2 -Wl,--version-script="$TMP/libdl.ver" \
    -o "$TMP/libdl.so.2" "$TMP/libdl_stub.c"

# 2. Shared SmartX 4.0.23 link-stub / mock runtime implementation.
cat > "$TMP/smartx_mock_runtime.cpp" << 'EOF'
#include "smartx_abi_4_0_23.hpp"
#include <cstring>
#include <map>
#include <string>
#include <vector>

namespace Ias {
IasModuleInfo::IasModuleInfo(const std::string& typeName) : mTypeName(typeName) {}
}

namespace IasAudio {

struct FactoryPair {
    IasCreateModuleFunc createFn;
    IasDestroyModuleFunc destroyFn;
};

static std::map<const IasPluginLibrary*, std::map<std::string, FactoryPair>> g_factories;

IasAudioChainEnvironment::IasAudioChainEnvironment() : mFrameLength(0), mSampleRate(0), mLogContext(nullptr) {}
IasAudioChainEnvironment::~IasAudioChainEnvironment() = default;
void IasAudioChainEnvironment::setFrameLength(uint32_t fl) { mFrameLength = fl; }
void IasAudioChainEnvironment::setSampleRate(uint32_t sr) { mSampleRate = sr; }

uint32_t IasSimpleAudioStream::getAudioDataPointers(std::vector<float*>& out, uint32_t* stride) const {
    if (out.size() != mNumberChannels) return 1u;
    if (stride) *stride = mSampleLayout == 1u ? mNumberChannels : 1u;
    if (mAudioBuffers.size() < mNumberChannels) return 1u;
    for (uint32_t i = 0; i < mNumberChannels; ++i) out[i] = mAudioBuffers[i];
    return 0u;
}

IasSimpleAudioStream* IasAudioStream::asNonInterleavedStream() {
    return *reinterpret_cast<IasSimpleAudioStream* const*>(reinterpret_cast<const char*>(this) + 0xa8);
}

void IasAudioStream::getAudioDataPointers(std::vector<float*>& out) {
    IasSimpleAudioStream* simple = asNonInterleavedStream();
    if (!simple) return;
    uint32_t stride = 0;
    simple->getAudioDataPointers(out, &stride);
}

IasGenericAudioComp::IasGenericAudioComp(const std::string& typeName, const std::string& instanceName)
    : mCmdInterface(nullptr), mCore(nullptr), mTypeName(typeName), mInstanceName(instanceName) {}
IasGenericAudioComp::~IasGenericAudioComp() = default;

IasGenericAudioCompCore::IasGenericAudioCompCore(const IasIGenericAudioCompConfig* config,
                                                 const std::string& componentName)
    : mFrameLength(0), mSampleRate(0), mState(-1), mPad14(0), mLogContext(nullptr),
      mConfig(config), mProcessingState(0), mPad2c(0), mComponentName(componentName) {
    std::memset(mBasePrivate, 0, sizeof(mBasePrivate));
}
IasGenericAudioCompCore::~IasGenericAudioCompCore() = default;

IasAudioProcessingResult IasGenericAudioCompCore::init(std::shared_ptr<IasAudioChainEnvironment> env) {
    if (env) {
        mFrameLength = env->mFrameLength;
        mSampleRate = env->mSampleRate;
    }
    return init();
}

IasAudioProcessingResult IasGenericAudioCompCore::process() {
    if (mProcessingState == 1) return eIasAudioProcOK;
    return processChild();
}

IasPluginLibrary::IasPluginLibrary(const std::string&) {
    std::memset(mLibPrivate, 0, sizeof(mLibPrivate));
}
IasPluginLibrary::~IasPluginLibrary() {
    g_factories.erase(this);
}
int IasPluginLibrary::registerFactoryMethods(const std::string& typeName,
                                             IasCreateModuleFunc createFunc,
                                             IasDestroyModuleFunc destroyFunc) {
    g_factories[this][typeName] = { createFunc, destroyFunc };
    return 0;
}
int IasPluginLibrary::unregisterFactoryMethods(const std::string& typeName) {
    auto it = g_factories.find(this);
    if (it != g_factories.end()) it->second.erase(typeName);
    return 0;
}
IasGenericAudioComp* IasPluginLibrary::createModule(const IasIGenericAudioCompConfig* config,
                                                    const std::string& typeName,
                                                    const std::string& instanceName) {
    auto it = g_factories.find(this);
    if (it == g_factories.end()) return nullptr;
    auto fit = it->second.find(typeName);
    if (fit == it->second.end() || !fit->second.createFn) return nullptr;
    return fit->second.createFn(config, typeName, instanceName);
}
void IasPluginLibrary::destroyModule(IasGenericAudioComp* module) {
    if (!module) return;
    auto it = g_factories.find(this);
    if (it != g_factories.end()) {
        auto fit = it->second.find(module->mTypeName);
        if (fit != it->second.end() && fit->second.destroyFn) {
            fit->second.destroyFn(module);
            return;
        }
    }
    delete module;
}

} /* namespace IasAudio */
EOF

# Build mock libias-audio-smartx.so.4 with exact SONAME.
g++ -std=c++11 -O2 -fPIC -shared -Iinclude -Wl,-soname,libias-audio-smartx.so.4 \
    -o "$TMP/libias-audio-smartx.so.4" "$TMP/smartx_mock_runtime.cpp"

# 3. Compile DSP C module and SmartX C++ plugin (RTTI ON for dynamic_cast<IasPluginLibrary*>, zero libm).
CFLAGS="-std=c11 -O2 -fPIC -Wall -Wextra -Werror -fno-stack-protector -U_FORTIFY_SOURCE"
CXXFLAGS="-std=c++11 -O2 -fPIC -Wall -Wextra -Werror -fno-stack-protector -U_FORTIFY_SOURCE -fvisibility=hidden"

gcc -c $CFLAGS -I"$ENG/src" -o "$TMP/dsp.o" "$ENG/src/asd20d_dsp.c"
g++ -c $CXXFLAGS -Iinclude/compat -Iinclude -I"$ENG/src" -o "$TMP/plugin.o" src/asd20d_smartx_plugin.cpp

g++ -shared -fPIC -Wl,-soname,libasd20d_smartx_plugin.so \
    -o "$OUT/libasd20d_smartx_plugin.so" \
    "$TMP/plugin.o" "$TMP/dsp.o" \
    -L"$TMP" -Wl,--no-as-needed -l:libias-audio-smartx.so.4 "$TMP/libdl.so.2" -Wl,--as-needed \
    -Wl,-s

# 4. Strict ABI & compatibility checks.
DYN="$(readelf -d "$OUT/libasd20d_smartx_plugin.so")"
VERN="$(readelf -V "$OUT/libasd20d_smartx_plugin.so")"
TSYM="$(nm -D "$OUT/libasd20d_smartx_plugin.so")"

if printf '%s\n' "$DYN" | grep -q 'libm\.so'; then
    echo "ERROR: unexpected libm dependency!" >&2
    exit 1
fi
if printf '%s\n' "$DYN" | grep -qE '/tmp/|RPATH|RUNPATH'; then
    echo "ERROR: unexpected RPATH/RUNPATH or /tmp/ reference!" >&2
    printf '%s\n' "$DYN" >&2
    exit 1
fi
for sym in ' T getModuleInfo$' ' T create$' ' T destroy$'; do
    if ! printf '%s\n' "$TSYM" | grep -qE "$sym"; then
        echo "ERROR: missing exported symbol matching $sym!" >&2
        exit 1
    fi
done

BAD_GLIBC="$(readelf -V "$OUT/libasd20d_smartx_plugin.so" | grep -oE 'GLIBC_[0-9.]+' | sort -Vu | awk -F'[_.]' '$2 > 2 || ($2 == 2 && $3 > 17)')"
BAD_GLIBCXX="$(readelf -V "$OUT/libasd20d_smartx_plugin.so" | grep -oE 'GLIBCXX_[0-9.]+' | sort -Vu | awk -F'[_.]' '$2 > 3 || ($2 == 3 && ($3 > 4 || ($3 == 4 && $4 > 22)))')"
BAD_CXXABI="$(readelf -V "$OUT/libasd20d_smartx_plugin.so" | grep -oE 'CXXABI_[0-9.]+' | sort -Vu | awk -F'[_.]' '$2 > 1 || ($2 == 1 && $3 > 3 || ($3 == 3 && $4 > 9))')"

if [ -n "$BAD_GLIBC$BAD_GLIBCXX$BAD_CXXABI" ]; then
    echo "ERROR: symbol versions exceed BMW MGU baseline (GLIBC<=2.17, GLIBCXX<=3.4.22, CXXABI<=1.3.9):" >&2
    echo "  GLIBC:   $BAD_GLIBC" >&2
    echo "  GLIBCXX: $BAD_GLIBCXX" >&2
    echo "  CXXABI:  $BAD_CXXABI" >&2
    echo "--- Full undefined versioned symbols ---" >&2
    nm -Du "$OUT/libasd20d_smartx_plugin.so" | grep '@' >&2
    exit 1
fi

echo "NEEDED libs:"
printf '%s\n' "$DYN" | grep NEEDED
echo "GLIBC versions:   $(readelf -V "$OUT/libasd20d_smartx_plugin.so" | grep -oE 'GLIBC_[0-9.]+' | sort -Vu | tr '\n' ' ')"
echo "GLIBCXX versions: $(readelf -V "$OUT/libasd20d_smartx_plugin.so" | grep -oE 'GLIBCXX_[0-9.]+' | sort -Vu | tr '\n' ' ')"
echo "CXXABI versions:  $(readelf -V "$OUT/libasd20d_smartx_plugin.so" | grep -oE 'CXXABI_[0-9.]+' | sort -Vu | tr '\n' ' ')"

# 5. Build mock OEM mgu.mixer plugin and run host-side C++ end-to-end tests.
cat > "$TMP/mock_orig_mixer.cpp" << 'EOF'
#include "smartx_abi_4_0_23.hpp"
#include <vector>

class MockCmd final : public IasAudio::IasIModuleId {
public:
    int init() override { return 0; }
    int processCmd(const IasAudio::IasProperties&, IasAudio::IasProperties&) override { return 0; }
};

class MockMixerCore final : public IasAudio::IasGenericAudioCompCore {
public:
    using IasAudio::IasGenericAudioCompCore::IasGenericAudioCompCore;
    IasAudio::IasAudioProcessingResult reset() override { return IasAudio::eIasAudioProcOK; }
    IasAudio::IasAudioProcessingResult init() override { return IasAudio::eIasAudioProcOK; }
    IasAudio::IasAudioProcessingResult processChild() override {
        if (!mConfig) return IasAudio::eIasAudioProcOK;
        const auto& m = mConfig->getStreamMapping();
        for (const auto& kv : m) {
            IasAudio::IasAudioStream* outS = kv.first;
            if (!outS) continue;
            IasAudio::IasSimpleAudioStream* simple = outS->asNonInterleavedStream();
            if (!simple) continue;
            uint32_t nCh = simple->getNumberChannels();
            std::vector<float*> ptrs(nCh, nullptr);
            uint32_t stride = 0;
            if (simple->getAudioDataPointers(ptrs, &stride) != 0) continue;
            for (uint32_t c = 0; c < nCh; ++c) {
                if (!ptrs[c]) continue;
                for (uint32_t i = 0; i < mFrameLength; ++i) ptrs[c][i] = 0.05f;
            }
        }
        return IasAudio::eIasAudioProcOK;
    }
};

class MockMixerModule final : public IasAudio::IasGenericAudioComp {
public:
    MockMixerModule(const IasAudio::IasIGenericAudioCompConfig* cfg,
                    const std::string& t, const std::string& inst)
        : IasAudio::IasGenericAudioComp(t, inst) {
        mCmdInterface = new MockCmd();
        mCore = new MockMixerCore(cfg, inst);
    }
    ~MockMixerModule() override {
        delete mCore;
        delete mCmdInterface;
    }
};

static IasAudio::IasGenericAudioComp* createMock(const IasAudio::IasIGenericAudioCompConfig* c,
                                                  const std::string& t, const std::string& i) {
    return new MockMixerModule(c, t, i);
}
static void destroyMock(IasAudio::IasGenericAudioComp* m) { delete m; }

extern "C" {
__attribute__((visibility("default")))
Ias::IasModuleInfo getModuleInfo() { return Ias::IasModuleInfo("smartx-audio-modules"); }
__attribute__((visibility("default")))
Ias::IasModuleInterface* create() {
    auto* lib = new IasAudio::IasPluginLibrary("mock_orig_mixer");
    lib->registerFactoryMethods("mgu.mixer", &createMock, &destroyMock);
    return lib;
}
__attribute__((visibility("default")))
void destroy(Ias::IasModuleInterface* m) { delete m; }
}
EOF

g++ -std=c++11 -O2 -fPIC -shared -Iinclude -o "$TMP/libmock_orig_mixer.so" \
    "$TMP/mock_orig_mixer.cpp" -L"$TMP" -l:libias-audio-smartx.so.4 -Wl,-rpath,"$TMP"

g++ -std=c++11 -O2 -Wall -Wextra -Werror -Iinclude -I"$ENG/src" \
    -o "$TMP/test_plugin" tests/test_plugin.cpp \
    -L"$TMP" -l:libias-audio-smartx.so.4 -ldl -Wl,-rpath,"$TMP"

LD_LIBRARY_PATH="$TMP" "$TMP/test_plugin" "$OUT/libasd20d_smartx_plugin.so" "$TMP/libmock_orig_mixer.so" "$TMP"

cp "$ROOT/LICENSE" "$OUT/LICENSE"
sha256sum include/smartx_abi_4_0_23.hpp src/asd20d_smartx_plugin.cpp tests/test_plugin.cpp "$ENG/src/smartx_shm.h" "$ENG/src/asd20d_dsp.c" > "$OUT/SOURCE_SHA256"
echo "Built $OUT/libasd20d_smartx_plugin.so ($(wc -c < "$OUT/libasd20d_smartx_plugin.so") bytes)"
