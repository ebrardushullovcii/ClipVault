#include "wasapi_loopback.h"
#include "logger.h"

#include <ksmedia.h>
#include <objidlbase.h>
#include <propidl.h>

#include <cmath>
#include <cstring>
#include <vector>

namespace clipvault {
namespace {

// Explicit GUID definitions to avoid MinGW missing-symbol link errors.
const IID kIidCompletionHandler = {
    0x41D949AB, 0x9862, 0x444A, {0x80, 0xF6, 0xC2, 0x61, 0x33, 0x4D, 0xA5, 0xEB}
};
const IID kIidAgileObject = {
    0x94EA2B94, 0xE9CC, 0x49E0, {0xC0, 0xFF, 0xEE, 0x64, 0xCA, 0x8F, 0x5B, 0x90}
};
const IID kIidAudioClient = {
    0x1CB9AD4C, 0xDBFA, 0x4C32, {0xB1, 0x78, 0xC2, 0xF5, 0x68, 0xA7, 0x03, 0xB2}
};
const IID kIidAudioCaptureClient = {
    0xC8ADBD64, 0xE71E, 0x48A0, {0xA4, 0xDE, 0x18, 0x5C, 0x39, 0x5C, 0xD3, 0x17}
};
const GUID kSubformatIeeeFloat = {
    0x00000003, 0x0000, 0x0010, {0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71}
};

using ActivateAudioInterfaceAsyncFn = HRESULT(WINAPI*)(
    LPCWSTR deviceInterfacePath,
    REFIID riid,
    PROPVARIANT* activationParams,
    IActivateAudioInterfaceCompletionHandler* completionHandler,
    IActivateAudioInterfaceAsyncOperation** activationOperation);

using AvSetMmThreadCharacteristicsWFn = HANDLE(WINAPI*)(LPCWSTR taskName, LPDWORD taskIndex);
using AvRevertMmThreadCharacteristicsFn = BOOL(WINAPI*)(HANDLE avrtHandle);

struct RtlOsVersionInfoW {
    ULONG dwOSVersionInfoSize;
    ULONG dwMajorVersion;
    ULONG dwMinorVersion;
    ULONG dwBuildNumber;
    ULONG dwPlatformId;
    WCHAR szCSDVersion[128];
};
using RtlGetVersionFn = LONG(WINAPI*)(RtlOsVersionInfoW*);

ActivateAudioInterfaceAsyncFn resolve_activate_audio_interface_async()
{
    static HMODULE mmdevapi = LoadLibraryW(L"Mmdevapi.dll");
    static auto fn = mmdevapi
        ? reinterpret_cast<ActivateAudioInterfaceAsyncFn>(
              reinterpret_cast<void*>(GetProcAddress(mmdevapi, "ActivateAudioInterfaceAsync")))
        : nullptr;
    return fn;
}

DWORD get_windows_build_number()
{
    static DWORD cached_build = []() -> DWORD {
        HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
        if (!ntdll) return 0;
        auto rtl_get_version = reinterpret_cast<RtlGetVersionFn>(
            reinterpret_cast<void*>(GetProcAddress(ntdll, "RtlGetVersion")));
        if (!rtl_get_version) return 0;
        RtlOsVersionInfoW info{};
        info.dwOSVersionInfoSize = sizeof(info);
        if (rtl_get_version(&info) == 0) {
            return info.dwBuildNumber;
        }
        return 0;
    }();
    return cached_build;
}

// Lightweight free-threaded COM completion handler implementing both
// IActivateAudioInterfaceCompletionHandler and IAgileObject.
class LoopbackActivationHandler final
    : public IActivateAudioInterfaceCompletionHandler
    , public IAgileObject {
public:
    LoopbackActivationHandler()
        : done_event_(CreateEventW(nullptr, TRUE, FALSE, nullptr))
    {
    }

    ~LoopbackActivationHandler()
    {
        if (activated_interface_) {
            activated_interface_->Release();
            activated_interface_ = nullptr;
        }
        if (done_event_) {
            CloseHandle(done_event_);
            done_event_ = nullptr;
        }
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** ppvObject) override
    {
        if (!ppvObject) return E_POINTER;
        if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, kIidCompletionHandler)) {
            *ppvObject = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
            AddRef();
            return S_OK;
        }
        if (IsEqualIID(riid, kIidAgileObject)) {
            *ppvObject = static_cast<IAgileObject*>(this);
            AddRef();
            return S_OK;
        }
        *ppvObject = nullptr;
        return E_NOINTERFACE;
    }

    ULONG STDMETHODCALLTYPE AddRef() override
    {
        return static_cast<ULONG>(ref_count_.fetch_add(1, std::memory_order_relaxed) + 1);
    }

    ULONG STDMETHODCALLTYPE Release() override
    {
        const ULONG next = static_cast<ULONG>(ref_count_.fetch_sub(1, std::memory_order_acq_rel) - 1);
        if (next == 0) {
            delete this;
        }
        return next;
    }

    HRESULT STDMETHODCALLTYPE ActivateCompleted(
        IActivateAudioInterfaceAsyncOperation* activateOperation) override
    {
        HRESULT hr_activate = E_FAIL;
        IUnknown* punk = nullptr;
        HRESULT hr = activateOperation ? activateOperation->GetActivateResult(&hr_activate, &punk) : E_INVALIDARG;
        if (SUCCEEDED(hr) && SUCCEEDED(hr_activate)) {
            activated_interface_ = punk;
            activate_hr_ = S_OK;
        } else {
            if (punk) punk->Release();
            activate_hr_ = SUCCEEDED(hr) ? hr_activate : hr;
        }
        if (done_event_) {
            SetEvent(done_event_);
        }
        return S_OK;
    }

    HRESULT wait_for_client(IAudioClient** out_client, DWORD timeout_ms)
    {
        if (!out_client) return E_POINTER;
        *out_client = nullptr;
        if (!done_event_) return E_HANDLE;

        const DWORD wait = WaitForSingleObject(done_event_, timeout_ms);
        if (wait != WAIT_OBJECT_0) {
            return HRESULT_FROM_WIN32(ERROR_TIMEOUT);
        }
        if (FAILED(activate_hr_) || !activated_interface_) {
            return FAILED(activate_hr_) ? activate_hr_ : E_FAIL;
        }

        HRESULT hr = activated_interface_->QueryInterface(kIidAudioClient, reinterpret_cast<void**>(out_client));
        activated_interface_->Release();
        activated_interface_ = nullptr;
        return hr;
    }

private:
    std::atomic<ULONG> ref_count_{1};
    HANDLE done_event_ = nullptr;
    HRESULT activate_hr_ = E_PENDING;
    IUnknown* activated_interface_ = nullptr;
};

// Mitigate Windows/OBS #8064 long-session crackling by recycling loopback clients
// during natural silence gaps after 30 minutes of uptime.
constexpr uint64_t kRecycleMinUptimeMs = 30ULL * 60ULL * 1000ULL;
constexpr uint64_t kOldestPacketNs = 300000000ULL;
constexpr uint64_t kRecycleSilenceGapMs = 3000ULL;
constexpr uint32_t kMaxConsecutiveTimestampErrors = 8;
constexpr float kSilencePeakThreshold = 0.0005f; // ~ -66 dBFS

uint64_t qpc_frequency()
{
    static uint64_t freq = []() -> uint64_t {
        LARGE_INTEGER li{};
        QueryPerformanceFrequency(&li);
        return li.QuadPart > 0 ? static_cast<uint64_t>(li.QuadPart) : 10000000ULL;
    }();
    return freq;
}

uint64_t mul_div_u64(uint64_t num, uint64_t mul, uint64_t div)
{
    const uint64_t q = num / div;
    const uint64_t r = num % div;
    return q * mul + (r * mul) / div;
}

} // namespace

bool is_process_loopback_supported()
{
    return get_windows_build_number() >= 19041 && resolve_activate_audio_interface_async() != nullptr;
}

uint64_t qpc_now_ns()
{
    LARGE_INTEGER now{};
    QueryPerformanceCounter(&now);
    return mul_div_u64(static_cast<uint64_t>(now.QuadPart), 1000000000ULL, qpc_frequency());
}

ProcessLoopbackStream::ProcessLoopbackStream(
    DWORD target_pid,
    uint32_t sample_rate,
    PacketCallback callback)
    : target_pid_(target_pid)
    , sample_rate_(sample_rate > 0 ? sample_rate : 48000)
    , callback_(std::move(callback))
{
}

ProcessLoopbackStream::~ProcessLoopbackStream()
{
    stop();
}

bool ProcessLoopbackStream::start()
{
    if (running_.load()) return true;
    if (target_pid_ == 0 || !is_process_loopback_supported()) {
        return false;
    }

    stop_event_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!stop_event_) {
        return false;
    }

    target_exited_.store(false);
    connected_.store(false);
    running_.store(true);
    thread_ = std::thread(&ProcessLoopbackStream::capture_thread_main, this);
    return true;
}

void ProcessLoopbackStream::stop()
{
    if (!running_.exchange(false)) {
        if (thread_.joinable()) thread_.join();
        if (stop_event_) {
            CloseHandle(stop_event_);
            stop_event_ = nullptr;
        }
        return;
    }

    if (stop_event_) {
        SetEvent(stop_event_);
    }
    if (thread_.joinable()) {
        thread_.join();
    }
    if (stop_event_) {
        CloseHandle(stop_event_);
        stop_event_ = nullptr;
    }
    connected_.store(false);
}

bool ProcessLoopbackStream::activate_and_initialize(
    IAudioClient** out_client,
    IAudioCaptureClient** out_capture,
    HANDLE receive_event)
{
    *out_client = nullptr;
    *out_capture = nullptr;

    auto activate_fn = resolve_activate_audio_interface_async();
    if (!activate_fn) return false;

    CLIPVAULT_AUDIOCLIENT_ACTIVATION_PARAMS params{};
    params.ActivationType = CLIPVAULT_AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    params.ProcessLoopbackParams.TargetProcessId = target_pid_;
    params.ProcessLoopbackParams.ProcessLoopbackMode =
        CLIPVAULT_PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;

    PROPVARIANT activate_prop{};
    activate_prop.vt = VT_BLOB;
    activate_prop.blob.cbSize = sizeof(params);
    activate_prop.blob.pBlobData = reinterpret_cast<BYTE*>(&params);

    auto* handler = new LoopbackActivationHandler();
    IActivateAudioInterfaceAsyncOperation* async_op = nullptr;
    HRESULT hr = activate_fn(
        VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
        kIidAudioClient,
        &activate_prop,
        handler,
        &async_op);

    if (FAILED(hr)) {
        handler->Release();
        if (async_op) async_op->Release();
        return false;
    }

    IAudioClient* client = nullptr;
    hr = handler->wait_for_client(&client, 5000);
    if (async_op) async_op->Release();
    handler->Release();

    if (FAILED(hr) || !client) {
        if (client) client->Release();
        return false;
    }

    WAVEFORMATEXTENSIBLE wf{};
    wf.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE;
    wf.Format.nChannels = 2;
    wf.Format.nSamplesPerSec = sample_rate_;
    wf.Format.wBitsPerSample = 32;
    wf.Format.nBlockAlign = (wf.Format.nChannels * wf.Format.wBitsPerSample) / 8;
    wf.Format.nAvgBytesPerSec = wf.Format.nSamplesPerSec * wf.Format.nBlockAlign;
    wf.Format.cbSize = sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX);
    wf.Samples.wValidBitsPerSample = 32;
    wf.dwChannelMask = KSAUDIO_SPEAKER_STEREO;
    wf.SubFormat = kSubformatIeeeFloat;

    // 200ms shared-mode loopback buffer (matches OBS win-wasapi).
    constexpr REFERENCE_TIME kBufferTime100Ns = 2000000;
    const DWORD stream_flags = AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
    hr = client->Initialize(
        AUDCLNT_SHAREMODE_SHARED,
        stream_flags,
        kBufferTime100Ns,
        0,
        &wf.Format,
        nullptr);
    if (FAILED(hr)) {
        client->Release();
        return false;
    }

    IAudioCaptureClient* capture = nullptr;
    hr = client->GetService(kIidAudioCaptureClient, reinterpret_cast<void**>(&capture));
    if (FAILED(hr) || !capture) {
        client->Release();
        return false;
    }

    ResetEvent(receive_event);
    hr = client->SetEventHandle(receive_event);
    if (FAILED(hr)) {
        capture->Release();
        client->Release();
        return false;
    }

    hr = client->Start();
    if (FAILED(hr)) {
        capture->Release();
        client->Release();
        return false;
    }

    *out_client = client;
    *out_capture = capture;
    return true;
}

void ProcessLoopbackStream::capture_thread_main()
{
    const HRESULT com_hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool com_initialized = SUCCEEDED(com_hr);

    // Elevate thread priority for low-jitter audio capture if avrt.dll is available.
    HMODULE avrt_mod = LoadLibraryW(L"avrt.dll");
    HANDLE avrt_handle = nullptr;
    AvRevertMmThreadCharacteristicsFn av_revert = nullptr;
    if (avrt_mod) {
        auto av_set = reinterpret_cast<AvSetMmThreadCharacteristicsWFn>(
            reinterpret_cast<void*>(GetProcAddress(avrt_mod, "AvSetMmThreadCharacteristicsW")));
        av_revert = reinterpret_cast<AvRevertMmThreadCharacteristicsFn>(
            reinterpret_cast<void*>(GetProcAddress(avrt_mod, "AvRevertMmThreadCharacteristics")));
        if (av_set) {
            DWORD task_index = 0;
            avrt_handle = av_set(L"Audio", &task_index);
        }
    }

    HANDLE receive_event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    // Optional: anti-cheat protected processes may deny SYNCHRONIZE; never require it.
    HANDLE proc_handle = OpenProcess(SYNCHRONIZE, FALSE, target_pid_);

    std::vector<float> silence_buf;

    while (running_.load()) {
        if (proc_handle && WaitForSingleObject(proc_handle, 0) == WAIT_OBJECT_0) {
            target_exited_.store(true);
            break;
        }

        IAudioClient* client = nullptr;
        IAudioCaptureClient* capture = nullptr;
        if (!receive_event || !activate_and_initialize(&client, &capture, receive_event)) {
            connected_.store(false);
            if (WaitForSingleObject(stop_event_, 1000) == WAIT_OBJECT_0) {
                break;
            }
            continue;
        }

        connected_.store(true);
        const uint64_t session_start_ms = GetTickCount64();
        uint64_t silence_start_ms = 0;
        uint32_t consecutive_ts_errors = 0;
        uint64_t last_ts_ns = 0;
        bool reported_bad_time = false;
        bool need_reconnect = false;

        HANDLE wait_handles[3] = {stop_event_, receive_event, proc_handle};
        const DWORD handle_count = proc_handle ? 3 : 2;

        while (running_.load() && !need_reconnect) {
            // The event drives this. The timeout only covers a missed signal.
            const DWORD wait = WaitForMultipleObjects(handle_count, wait_handles, FALSE, 200);
            if (wait == WAIT_OBJECT_0) {
                break;
            }
            if (proc_handle && wait == WAIT_OBJECT_0 + 2) {
                target_exited_.store(true);
                break;
            }

            while (running_.load()) {
                UINT32 packet_frames = 0;
                HRESULT hr = capture->GetNextPacketSize(&packet_frames);
                if (FAILED(hr)) {
                    need_reconnect = true;
                    break;
                }
                if (packet_frames == 0) {
                    break;
                }

                BYTE* data = nullptr;
                UINT32 frames = 0;
                DWORD flags = 0;
                UINT64 device_pos = 0;
                UINT64 qpc_pos_100ns = 0;
                hr = capture->GetBuffer(&data, &frames, &flags, &device_pos, &qpc_pos_100ns);
                if (FAILED(hr)) {
                    need_reconnect = true;
                    break;
                }

                const bool flag_silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
                const bool ts_error = (flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR) != 0;

                if (ts_error) {
                    consecutive_ts_errors++;
                } else {
                    consecutive_ts_errors = 0;
                }

                const float* samples = nullptr;
                bool packet_silent = flag_silent;
                if (flag_silent || !data) {
                    const size_t needed = static_cast<size_t>(frames) * 2;
                    if (silence_buf.size() < needed) {
                        silence_buf.assign(needed, 0.0f);
                    }
                    samples = silence_buf.data();
                    packet_silent = true;
                } else {
                    samples = reinterpret_cast<const float*>(data);
                    float peak = 0.0f;
                    const size_t count = static_cast<size_t>(frames) * 2;
                    for (size_t i = 0; i < count; ++i) {
                        const float a = std::fabs(samples[i]);
                        if (a > peak) peak = a;
                    }
                    packet_silent = peak < kSilencePeakThreshold;
                }

                uint64_t ts_ns = 0;
                if (!ts_error && qpc_pos_100ns > 0) {
                    ts_ns = qpc_pos_100ns * 100ULL;
                } else {
                    const uint64_t dur_ns = mul_div_u64(frames, 1000000000ULL, sample_rate_);
                    const uint64_t now_ns = qpc_now_ns();
                    ts_ns = now_ns > dur_ns ? (now_ns - dur_ns) : now_ns;
                }

                // Packets can carry a time that stands still or lies far back, for
                // example before an app has played anything. OBS would delay every
                // track by up to a second to wait for them, so leave them out.
                const uint64_t now_ns = qpc_now_ns();
                const bool usable = ts_ns > last_ts_ns && ts_ns + kOldestPacketNs > now_ns;
                if (!usable && !reported_bad_time) {
                    reported_bad_time = true;
                    LOG_WARNING("[APP_AUDIO] PID " + std::to_string(target_pid_) + ": skipping sound with a wrong time (" +
                        std::to_string((static_cast<int64_t>(now_ns) - static_cast<int64_t>(ts_ns)) / 1000000) + " ms old, " +
                        (ts_ns > last_ts_ns ? "late" : "standing still") + ")");
                }
                last_ts_ns = std::max(last_ts_ns, ts_ns);
                if (callback_ && frames > 0 && usable) {
                    callback_(samples, frames, ts_ns, packet_silent, flags);
                }

                capture->ReleaseBuffer(frames);

                const uint64_t now_ms = GetTickCount64();
                if (packet_silent) {
                    if (silence_start_ms == 0) silence_start_ms = now_ms;
                } else {
                    silence_start_ms = 0;
                }

                const bool uptime_due = (now_ms - session_start_ms) >= kRecycleMinUptimeMs;
                const bool silence_due = silence_start_ms > 0 && (now_ms - silence_start_ms) >= kRecycleSilenceGapMs;
                if ((uptime_due && silence_due) || consecutive_ts_errors >= kMaxConsecutiveTimestampErrors) {
                    recycle_count_.fetch_add(1, std::memory_order_relaxed);
                    need_reconnect = true;
                    break;
                }
            }
        }

        connected_.store(false);
        client->Stop();
        capture->Release();
        client->Release();

        if (target_exited_.load() || !running_.load()) {
            break;
        }
        if (need_reconnect) {
            // Brief backoff before reconnecting (short on planned silence recycle).
            const DWORD backoff_ms = (consecutive_ts_errors == 0) ? 50 : 500;
            if (WaitForSingleObject(stop_event_, backoff_ms) == WAIT_OBJECT_0) {
                break;
            }
        }
    }

    if (proc_handle) CloseHandle(proc_handle);
    if (receive_event) CloseHandle(receive_event);
    if (avrt_handle && av_revert) av_revert(avrt_handle);
    if (avrt_mod) FreeLibrary(avrt_mod);
    if (com_initialized) CoUninitialize();
}

} // namespace clipvault
