#include "away.h"
#include "logger.h"

#include <mmdeviceapi.h>
#include <wtsapi32.h>

#include <algorithm>
#include <string>

namespace clipvault {
namespace {

constexpr ULONGLONG kQuietBeforeAwayMs = 5 * 60 * 1000;
constexpr ULONGLONG kUnavailableBeforeAwayMs = 10 * 1000;
constexpr float kSoundThreshold = 0.001f; // About -60 dBFS

// Spelled out because MinGW does not provide these for linking.
const GUID kConsoleDisplayState = {0x6fe69556, 0x704a, 0x47a0, {0x8f, 0x24, 0xc2, 0x8d, 0x93, 0x6f, 0xda, 0x47}};
const CLSID kDeviceEnumerator = {0xBCDE0395, 0xE52F, 0x467C, {0x8E, 0x3D, 0xC4, 0x57, 0x92, 0x91, 0x69, 0x2E}};
const IID kIidDeviceEnumerator = {0xA95664D2, 0x9614, 0x4F35, {0xA7, 0x46, 0xDE, 0x8D, 0xB6, 0x36, 0x17, 0xE6}};
const IID kIidMeter = {0xC02216F6, 0x8C67, 0x4B5B, {0x9D, 0x00, 0xD0, 0x08, 0xE7, 0x3E, 0x00, 0x64}};

ULONGLONG last_input_tick(ULONGLONG now)
{
    LASTINPUTINFO info{sizeof(info), 0};
    if (!GetLastInputInfo(&info)) return now;
    // dwTime is a 32-bit tick count.
    return now - static_cast<DWORD>(static_cast<DWORD>(now) - info.dwTime);
}

} // namespace

AwayMonitor::~AwayMonitor()
{
    release_meters();
}

void AwayMonitor::start(HWND window)
{
    last_active_ = GetTickCount64();
    if (!WTSRegisterSessionNotification(window, NOTIFY_FOR_THIS_SESSION)) {
        LOG_WARNING("Cannot tell when the PC is locked: " + std::to_string(GetLastError()));
    }
    display_notification_ = RegisterPowerSettingNotification(window, &kConsoleDisplayState, DEVICE_NOTIFY_WINDOW_HANDLE);
}

void AwayMonitor::stop(HWND window)
{
    WTSUnRegisterSessionNotification(window);
    if (display_notification_) UnregisterPowerSettingNotification(display_notification_);
    display_notification_ = nullptr;
    release_meters();
}

void AwayMonitor::handle_message(UINT message, WPARAM wparam, LPARAM lparam)
{
    if (message == WM_WTSSESSION_CHANGE) {
        // Another user on the console counts as locked: nothing here is visible.
        if (wparam == WTS_SESSION_LOCK || wparam == WTS_CONSOLE_DISCONNECT) locked_ = true;
        else if (wparam == WTS_SESSION_UNLOCK || wparam == WTS_CONSOLE_CONNECT) locked_ = false;
    } else if (message == WM_POWERBROADCAST && wparam == PBT_POWERSETTINGCHANGE && lparam) {
        const auto& setting = *reinterpret_cast<const POWERBROADCAST_SETTING*>(lparam);
        if (IsEqualGUID(setting.PowerSetting, kConsoleDisplayState)) {
            display_off_ = *reinterpret_cast<const DWORD*>(setting.Data) == 0;
        }
    }
}

bool AwayMonitor::update(bool playing)
{
    const ULONGLONG now = GetTickCount64();
    if (locked_ || display_off_) {
        if (!unavailable_since_) unavailable_since_ = now;
        away_ = away_ || now - unavailable_since_ >= kUnavailableBeforeAwayMs;
        return away_;
    }
    if (unavailable_since_) {
        unavailable_since_ = 0;
        last_active_ = now;
    }

    last_active_ = std::max(last_active_, playing ? now : last_input_tick(now));
    // Watching or listening without touching anything is not being away. Only
    // worth asking once it would make a difference, and while waiting for it.
    if (now - last_active_ > kQuietBeforeAwayMs / 5 && now >= next_sound_check_) {
        next_sound_check_ = now + 1000;
        if (is_making_sound()) last_active_ = now;
    }
    away_ = now - last_active_ >= kQuietBeforeAwayMs;
    return away_;
}

bool AwayMonitor::is_making_sound()
{
    const ULONGLONG now = GetTickCount64();
    if (now >= meters_expire_) release_meters(); // Outputs come and go.
    if (meters_.empty()) {
        meters_expire_ = now + 30000;
        IMMDeviceEnumerator* enumerator = nullptr;
        IMMDeviceCollection* outputs = nullptr;
        if (SUCCEEDED(CoCreateInstance(kDeviceEnumerator, nullptr, CLSCTX_ALL, kIidDeviceEnumerator,
                reinterpret_cast<void**>(&enumerator)))) {
            if (SUCCEEDED(enumerator->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, &outputs))) {
                UINT count = 0;
                outputs->GetCount(&count);
                for (UINT i = 0; i < count; ++i) {
                    IMMDevice* output = nullptr;
                    AudioMeter* meter = nullptr;
                    if (FAILED(outputs->Item(i, &output))) continue;
                    if (SUCCEEDED(output->Activate(kIidMeter, CLSCTX_ALL, nullptr, reinterpret_cast<void**>(&meter)))) {
                        meters_.push_back(meter);
                    }
                    output->Release();
                }
                outputs->Release();
            }
            enumerator->Release();
        }
    }
    return std::any_of(meters_.begin(), meters_.end(), [](AudioMeter* meter) {
        float peak = 0.0f;
        return SUCCEEDED(meter->GetPeakValue(&peak)) && peak >= kSoundThreshold;
    });
}

void AwayMonitor::release_meters()
{
    for (AudioMeter* meter : meters_) meter->Release();
    meters_.clear();
}

} // namespace clipvault
