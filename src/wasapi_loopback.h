#pragma once

#include <windows.h>
#include <audioclient.h>
#include <mmdeviceapi.h>

#include <atomic>
#include <cstdint>
#include <functional>
#include <string>
#include <thread>

// MinGW does not ship audioclientactivationparams.h; define the official Win32 ABI.
#ifndef VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK
#define VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK L"VAD\\Process_Loopback"
#endif

#ifndef AUDIOCLIENT_ACTIVATION_PARAMS_DEFINED
#define AUDIOCLIENT_ACTIVATION_PARAMS_DEFINED

typedef enum CLIPVAULT_PROCESS_LOOPBACK_MODE {
    CLIPVAULT_PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0,
    CLIPVAULT_PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE = 1
} CLIPVAULT_PROCESS_LOOPBACK_MODE;

typedef struct CLIPVAULT_AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
    DWORD TargetProcessId;
    CLIPVAULT_PROCESS_LOOPBACK_MODE ProcessLoopbackMode;
} CLIPVAULT_AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS;

typedef enum CLIPVAULT_AUDIOCLIENT_ACTIVATION_TYPE {
    CLIPVAULT_AUDIOCLIENT_ACTIVATION_TYPE_DEFAULT = 0,
    CLIPVAULT_AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK = 1
} CLIPVAULT_AUDIOCLIENT_ACTIVATION_TYPE;

typedef struct CLIPVAULT_AUDIOCLIENT_ACTIVATION_PARAMS {
    CLIPVAULT_AUDIOCLIENT_ACTIVATION_TYPE ActivationType;
    union {
        CLIPVAULT_AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams;
    };
} CLIPVAULT_AUDIOCLIENT_ACTIVATION_PARAMS;

#endif

namespace clipvault {

// Returns true on Windows 10 build 19041+ with ActivateAudioInterfaceAsync available.
bool is_process_loopback_supported();

// Returns current QPC time in nanoseconds (compatible with OBS os_gettime_ns()).
uint64_t qpc_now_ns();

// Captures stereo 32-bit float PCM from a target process tree via WASAPI Process Loopback.
class ProcessLoopbackStream {
public:
    using PacketCallback = std::function<void(
        const float* samples,
        uint32_t frames,
        uint64_t timestamp_ns,
        bool silent,
        uint32_t buffer_flags)>;

    ProcessLoopbackStream(DWORD target_pid, uint32_t sample_rate, PacketCallback callback);
    ~ProcessLoopbackStream();

    ProcessLoopbackStream(const ProcessLoopbackStream&) = delete;
    ProcessLoopbackStream& operator=(const ProcessLoopbackStream&) = delete;

    bool start();
    void stop();

    DWORD target_pid() const { return target_pid_; }
    uint32_t sample_rate() const { return sample_rate_; }
    bool is_running() const { return running_.load(); }
    bool is_connected() const { return connected_.load(); }
    bool target_exited() const { return target_exited_.load(); }
    uint64_t recycle_count() const { return recycle_count_.load(); }

private:
    void capture_thread_main();
    bool activate_and_initialize(IAudioClient** out_client, IAudioCaptureClient** out_capture, HANDLE receive_event);

    DWORD target_pid_ = 0;
    uint32_t sample_rate_ = 48000;
    PacketCallback callback_;

    HANDLE stop_event_ = nullptr;
    std::thread thread_;
    std::atomic<bool> running_{false};
    std::atomic<bool> connected_{false};
    std::atomic<bool> target_exited_{false};
    std::atomic<uint64_t> recycle_count_{0};
};

} // namespace clipvault
