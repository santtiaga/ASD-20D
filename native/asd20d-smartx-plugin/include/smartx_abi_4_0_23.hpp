/* SPDX-License-Identifier: MIT
 * Copyright (c) 2026 santtiaga (ASD-20D)
 *
 * Binary-compatible C++11 ABI declarations for Intel SmartX 4.0.23 (x86_64)
 * recovered directly from BMW HU_MGU ID7 runtime binaries:
 *   - /usr/lib/libias-audio-smartx.so.4.0.23
 *   - /usr/lib/pluginias-audio-modules.so
 *   - /usr/bin/AlsaRoutingAdapters
 */
#ifndef ASD20D_SMARTX_ABI_4_0_23_HPP
#define ASD20D_SMARTX_ABI_4_0_23_HPP

#include <cstddef>
#include <cstdint>
#include <list>
#include <map>
#include <memory>
#include <string>
#include <vector>

namespace Ias {

class IasModuleInfo {
public:
    explicit IasModuleInfo(const std::string& typeName);
    /* Layout mirrors libias-audio-common.so.3 (vptr + std::string) */
    virtual ~IasModuleInfo() = default;
    std::string mTypeName;
};

class IasModuleInterface {
public:
    virtual ~IasModuleInterface() = default;
    uint8_t mBasePad[0x00];
};

} /* namespace Ias */

namespace IasAudio {

class IasAudioStream;
class IasGenericAudioComp;
class IasGenericAudioCompCore;
class IasIGenericAudioCompConfig;
class IasProperties;

enum IasAudioProcessingResult {
    eIasAudioProcOK = 0,
    eIasAudioProcError = 1
};

enum IasAudioCompConfigResult {
    eIasCompConfigOK = 0
};

/* Binary-verified layout from IasAudioChainEnvironment::IasAudioChainEnvironment() (0x1a23d0)
 * in libias-audio-smartx.so.4.0.23: sizeof == 0x18 (24 bytes). */
class IasAudioChainEnvironment {
public:
    IasAudioChainEnvironment();
    virtual ~IasAudioChainEnvironment();
    void setFrameLength(uint32_t frameLength);
    void setSampleRate(uint32_t sampleRate);
    uint32_t mFrameLength;
    uint32_t mSampleRate;
    void* mLogContext;
};

/* Binary-verified layout from IasSimpleAudioStream::setProperties (0x1aa7f0)
 * and IasSimpleAudioStream::getAudioDataPointers (0x1aa080):
 *   0x00: vptr (8)
 *   0x08..0x27: std::string mName (32)
 *   0x28: int32_t mId (4)
 *   0x2c: uint32_t mNumberChannels (4)
 *   0x30: uint32_t mType (4)
 *   0x34: bool mSidAvailable (1 + 3 pad)
 *   0x38: uint32_t mPad38 (4)
 *   0x3c: uint32_t mSampleLayout (4)
 *   0x40..0x57: std::vector<float*> mAudioBuffers (24)
 *   0x58: uint32_t mFrameLength (4)
 */
class IasSimpleAudioStream {
public:
    virtual ~IasSimpleAudioStream() = default;
    uint32_t getAudioDataPointers(std::vector<float*>& audioFrame, uint32_t* stride) const;

    uint32_t getNumberChannels() const { return mNumberChannels; }

    std::string mName;                  /* 0x08..0x27 */
    int32_t mId;                        /* 0x28 */
    uint32_t mNumberChannels;           /* 0x2c */
    uint32_t mType;                     /* 0x30 */
    bool mSidAvailable;                 /* 0x34 */
    uint8_t mPad35[3];                  /* 0x35..0x37 */
    uint32_t mPad38;                    /* 0x38 */
    uint32_t mSampleLayout;             /* 0x3c */
    std::vector<float*> mAudioBuffers;  /* 0x40..0x57 */
    uint32_t mFrameLength;              /* 0x58 */
    uint8_t mSimplePad[0x100 - 0x5c];
};

/* Binary-verified layout from IasAudioStream::IasAudioStream (0x1976e0)
 * and IasAudioStream::asNonInterleavedStream (0x197f20):
 *   0x00: vptr (8)
 *   0x08..0x27: std::string mName (32)
 *   0x28: int32_t mId (4)
 *   0x2c: uint32_t mNumberChannels (4)
 *   0x30: uint32_t mType (4)
 *   0x34: bool mSidAvailable (1 + 3 pad)
 */
class IasAudioStream {
public:
    virtual ~IasAudioStream() = default;
    IasSimpleAudioStream* asNonInterleavedStream();
    void getAudioDataPointers(std::vector<float*>& audioFrame);

    uint32_t getNumberChannels() const { return mNumberChannels; }
    uint32_t getSid() const { return static_cast<uint32_t>(mId); }

    std::string mName;                  /* 0x08..0x27 */
    int32_t mId;                        /* 0x28 */
    uint32_t mNumberChannels;           /* 0x2c */
    uint32_t mType;                     /* 0x30 */
    bool mSidAvailable;                 /* 0x34 */
    uint8_t mOpaque[0x100 - 0x35];
};

using IasStreamPointerList = std::list<IasAudioStream*>;
using IasStreamMappingMap = std::map<IasAudioStream*, IasStreamPointerList>;

/* Primary vtable verified against _ZTVN8IasAudio25IasGenericAudioCompConfigE + 0x90 */
class IasIGenericAudioCompConfig {
public:
    virtual ~IasIGenericAudioCompConfig() = default;                                                               /* +0x00 / +0x08 */
    virtual void addStreamToProcess(IasAudioStream* stream, const std::string& pinName) = 0;                       /* +0x10 */
    virtual void addStreamMapping(IasAudioStream* inStream, const std::string& inPin,
                                  IasAudioStream* outStream, const std::string& outPin) = 0;                       /* +0x18 */
    virtual const void* getStreamIdList() const = 0;                                                               /* +0x20 */
    virtual const void* getStreamMappingIds() const = 0;                                                           /* +0x28 */
    virtual const IasStreamPointerList& getStreams() const = 0;                                                    /* +0x30 */
    virtual const IasStreamMappingMap& getStreamMapping() const = 0;                                               /* +0x38 */
    virtual const void* getPinNameMap() const = 0;                                                                 /* +0x40 */
    virtual const void* getProperties() const = 0;                                                                 /* +0x48 */
    virtual void setProperties(const IasProperties& props) = 0;                                                    /* +0x50 */
    virtual void setModuleLayout(uint32_t layout) = 0;                                                             /* +0x58 */
    virtual uint32_t getModuleLayout() const = 0;                                                                  /* +0x60 */
    virtual int getStreamId(const std::string& pinName, int& streamId) const = 0;                                  /* +0x68 */
    virtual int getPinName(int streamId, std::string& pinName) const = 0;                                          /* +0x70 */
    virtual int getStreamById(IasAudioStream** stream, int streamId) const = 0;                                    /* +0x78 */
};

class IasIModuleId {
public:
    virtual ~IasIModuleId() = default;
    virtual int init() = 0;
    virtual int processCmd(const IasProperties& cmdProperties, IasProperties& returnProperties) = 0;
};

/* Verified sizeof(IasGenericAudioCompCore) == 0x188 from IasMixerCore::IasMixerCore (0x519bf) */
class IasGenericAudioCompCore {
public:
    IasGenericAudioCompCore(const IasIGenericAudioCompConfig* config, const std::string& componentName);
    virtual ~IasGenericAudioCompCore();
    virtual IasAudioProcessingResult reset() = 0;        /* +0x10 */
    virtual IasAudioProcessingResult init() = 0;         /* +0x18 */
    virtual IasAudioProcessingResult processChild() = 0; /* +0x20 */

    IasAudioProcessingResult init(std::shared_ptr<IasAudioChainEnvironment> env);
    IasAudioProcessingResult process();

    uint32_t mFrameLength;                        /* 0x08 */
    uint32_t mSampleRate;                         /* 0x0c */
    int32_t  mState;                              /* 0x10 */
    uint32_t mPad14;                              /* 0x14 */
    void*    mLogContext;                         /* 0x18 */
    const IasIGenericAudioCompConfig* mConfig;    /* 0x20 */
    uint32_t mProcessingState;                    /* 0x28: 0=enabled, 1=disabled */
    uint32_t mPad2c;                              /* 0x2c */
    std::string mComponentName;                   /* 0x30..0x4f */
    uint8_t  mBasePrivate[0x188 - 0x50];          /* 0x50..0x187 */
};

/* Verified sizeof(IasGenericAudioComp) == 0x58 from pluginias-audio-modules.so factory (0x18e29) */
class IasGenericAudioComp {
public:
    IasGenericAudioComp(const std::string& typeName, const std::string& instanceName);
    virtual ~IasGenericAudioComp();

    IasIModuleId* mCmdInterface;          /* 0x08 */
    IasGenericAudioCompCore* mCore;       /* 0x10 */
    std::string mTypeName;                /* 0x18..0x37 */
    std::string mInstanceName;            /* 0x38..0x57 */
};

using IasCreateModuleFunc = IasGenericAudioComp* (*)(
    const IasIGenericAudioCompConfig*,
    const std::string&,
    const std::string&);
using IasDestroyModuleFunc = void (*)(IasGenericAudioComp*);

/* Verified sizeof(IasPluginLibrary) == 0x60 from pluginias-audio-modules.so create() (0x190f2) */
class IasPluginLibrary : public Ias::IasModuleInterface {
public:
    explicit IasPluginLibrary(const std::string& libraryName);
    virtual ~IasPluginLibrary();

    int registerFactoryMethods(const std::string& typeName,
                               IasCreateModuleFunc createFunc,
                               IasDestroyModuleFunc destroyFunc);
    int unregisterFactoryMethods(const std::string& typeName);
    IasGenericAudioComp* createModule(const IasIGenericAudioCompConfig* config,
                                      const std::string& typeName,
                                      const std::string& instanceName);
    void destroyModule(IasGenericAudioComp* module);

    uint8_t mLibPrivate[0x60 - 0x08];
};

} /* namespace IasAudio */

#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Winvalid-offsetof"
static_assert(sizeof(IasAudio::IasAudioChainEnvironment) == 0x18,
              "IasAudioChainEnvironment size mismatch for SmartX 4.0.23");
static_assert(sizeof(IasAudio::IasGenericAudioComp) == 0x58,
              "IasGenericAudioComp size mismatch for SmartX 4.0.23");
static_assert(offsetof(IasAudio::IasGenericAudioComp, mCmdInterface) == 0x08,
              "mCmdInterface offset mismatch");
static_assert(offsetof(IasAudio::IasGenericAudioComp, mCore) == 0x10,
              "mCore offset mismatch");
static_assert(sizeof(IasAudio::IasGenericAudioCompCore) == 0x188,
              "IasGenericAudioCompCore size mismatch for SmartX 4.0.23");
static_assert(offsetof(IasAudio::IasGenericAudioCompCore, mFrameLength) == 0x08,
              "mFrameLength offset mismatch");
static_assert(offsetof(IasAudio::IasGenericAudioCompCore, mSampleRate) == 0x0c,
              "mSampleRate offset mismatch");
static_assert(offsetof(IasAudio::IasGenericAudioCompCore, mConfig) == 0x20,
              "mConfig offset mismatch");
static_assert(sizeof(IasAudio::IasPluginLibrary) == 0x60,
              "IasPluginLibrary size mismatch for SmartX 4.0.23");
static_assert(offsetof(IasAudio::IasAudioStream, mId) == 0x28,
              "IasAudioStream::mId offset mismatch");
static_assert(offsetof(IasAudio::IasAudioStream, mNumberChannels) == 0x2c,
              "IasAudioStream::mNumberChannels offset mismatch");
static_assert(offsetof(IasAudio::IasSimpleAudioStream, mNumberChannels) == 0x2c,
              "IasSimpleAudioStream::mNumberChannels offset mismatch");
static_assert(offsetof(IasAudio::IasSimpleAudioStream, mAudioBuffers) == 0x40,
              "IasSimpleAudioStream::mAudioBuffers offset mismatch");
static_assert(offsetof(IasAudio::IasSimpleAudioStream, mFrameLength) == 0x58,
              "IasSimpleAudioStream::mFrameLength offset mismatch");
#pragma GCC diagnostic pop

#endif /* ASD20D_SMARTX_ABI_4_0_23_HPP */
