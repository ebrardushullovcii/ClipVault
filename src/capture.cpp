#include "capture.h"
#include "app_audio.h"
#include "logger.h"
#include "config.h"
#include "json.hpp"
#include "obs_core.h"
#include "window_capture.h"
#include <windows.h>
#include <dxgi.h>
#include <algorithm>
#include <utility>
#include <vector>

namespace clipvault {

namespace {

constexpr int kMethodDxgi = 1;
constexpr int kMethodWgc = 2;
constexpr unsigned int kFirstFrameTimeoutMs = 3000;
constexpr ULONGLONG kSwitchTimeoutMs = 5000;
// The first picture Windows hands out for a display can be blank.
constexpr ULONGLONG kBlankDisplayMs = 50;

struct MonitorDescriptor {
    HMONITOR handle = nullptr;
    std::string device_id;
    std::string device_name;
    RECT bounds{};
    bool primary = false;
};

BOOL CALLBACK collect_monitor(HMONITOR handle, HDC, LPRECT rect, LPARAM param)
{
    auto* monitors = reinterpret_cast<std::vector<MonitorDescriptor>*>(param);

    MONITORINFOEXA monitor_info{};
    monitor_info.cbSize = sizeof(monitor_info);
    if (!GetMonitorInfoA(handle, &monitor_info)) {
        return TRUE;
    }

    MonitorDescriptor monitor;
    monitor.handle = handle;
    monitor.bounds = *rect;
    monitor.primary = (monitor_info.dwFlags & MONITORINFOF_PRIMARY) != 0;
    monitor.device_id = monitor_info.szDevice;
    monitor.device_name = monitor_info.szDevice;

    DISPLAY_DEVICEA display_device{};
    display_device.cb = sizeof(display_device);
    if (EnumDisplayDevicesA(
            monitor_info.szDevice,
            0,
            &display_device,
            EDD_GET_DEVICE_INTERFACE_NAME)) {
        if (display_device.DeviceID[0] != '\0') {
            monitor.device_id = display_device.DeviceID;
        }
        if (display_device.DeviceString[0] != '\0') {
            monitor.device_name = display_device.DeviceString;
        }
    }

    monitors->push_back(std::move(monitor));
    return TRUE;
}

bool resolve_monitor(MonitorDescriptor& selected)
{
    const auto& video = ConfigManager::instance().video();
    const int configured_index = video.monitor;
    std::vector<MonitorDescriptor> monitors;
    if (!EnumDisplayMonitors(nullptr, nullptr, collect_monitor, reinterpret_cast<LPARAM>(&monitors)) || monitors.empty()) {
        return false;
    }

    // The number changes when displays come and go; the device does not.
    const auto chosen = std::find_if(monitors.begin(), monitors.end(), [&video](const MonitorDescriptor& monitor) {
        return !video.monitor_id.empty() && monitor.device_id == video.monitor_id;
    });
    if (chosen != monitors.end()) {
        selected = *chosen;
        return true;
    }

    int selected_index = configured_index;
    if (selected_index < 0 || selected_index >= static_cast<int>(monitors.size())) {
        auto primary = std::find_if(monitors.begin(), monitors.end(), [](const MonitorDescriptor& monitor) {
            return monitor.primary;
        });
        selected_index = primary == monitors.end() ? 0 : static_cast<int>(primary - monitors.begin());
        LOG_WARNING(
            "  Configured monitor index " + std::to_string(configured_index) +
            " is unavailable; using monitor " + std::to_string(selected_index));
    }

    selected = monitors[static_cast<size_t>(selected_index)];
    return true;
}

// Desktop Duplication only sees displays driven by the GPU OBS runs on. On
// laptops the screen often hangs off the other one.
bool is_on_first_adapter(HMONITOR monitor)
{
    IDXGIFactory1* factory = nullptr;
    if (FAILED(CreateDXGIFactory1(__uuidof(IDXGIFactory1), reinterpret_cast<void**>(&factory)))) return true;
    bool found = false;
    IDXGIAdapter1* adapter = nullptr;
    if (SUCCEEDED(factory->EnumAdapters1(0, &adapter))) {
        IDXGIOutput* output = nullptr;
        for (UINT i = 0; !found && adapter->EnumOutputs(i, &output) == S_OK; ++i) {
            DXGI_OUTPUT_DESC description{};
            found = SUCCEEDED(output->GetDesc(&description)) && description.Monitor == monitor;
            output->Release();
        }
        adapter->Release();
    }
    factory->Release();
    return found;
}

const char* capture_method_name(int method)
{
    return method == kMethodWgc ? "WGC" : "DXGI";
}

// The display a borderless or fullscreen window covers completely.
bool fills_display(HWND window, MonitorDescriptor& display)
{
    RECT client{};
    POINT corner{};
    if (!GetClientRect(window, &client) || !ClientToScreen(window, &corner)) return false;
    std::vector<MonitorDescriptor> monitors;
    EnumDisplayMonitors(nullptr, nullptr, collect_monitor, reinterpret_cast<LPARAM>(&monitors));
    for (const auto& monitor : monitors) {
        if (corner.x == monitor.bounds.left && corner.y == monitor.bounds.top &&
            client.right == monitor.bounds.right - monitor.bounds.left &&
            client.bottom == monitor.bounds.bottom - monitor.bounds.top) {
            display = monitor;
            return true;
        }
    }
    return false;
}

bool is_window_recordable(const CaptureWindow& window)
{
    const HWND handle = reinterpret_cast<HWND>(window.handle);
    DWORD process_id = 0;
    return handle && IsWindowVisible(handle) && !IsIconic(handle) &&
        GetWindowThreadProcessId(handle, &process_id) && process_id == window.process_id;
}

} // namespace

std::string list_capture_monitors_json()
{
    std::vector<MonitorDescriptor> monitors;
    EnumDisplayMonitors(nullptr, nullptr, collect_monitor, reinterpret_cast<LPARAM>(&monitors));
    auto result = nlohmann::json::array();
    for (size_t i = 0; i < monitors.size(); ++i) {
        const auto& monitor = monitors[i];
        result.push_back({{"id", i}, {"device_id", monitor.device_id}, {"name", monitor.device_name}, {"primary", monitor.primary},
            {"x", monitor.bounds.left}, {"y", monitor.bounds.top},
            {"width", monitor.bounds.right - monitor.bounds.left},
            {"height", monitor.bounds.bottom - monitor.bounds.top}});
    }
    return result.dump();
}

CaptureManager& CaptureManager::instance()
{
    static CaptureManager instance;
    return instance;
}

CaptureManager::~CaptureManager()
{
    shutdown();
}

bool CaptureManager::initialize()
{
    if (initialized_) {
        LOG_WARNING("Capture already initialized");
        return true;
    }

    LOG_INFO("Initializing capture sources...");

    if (!create_video_source()) {
        shutdown();
        return false;
    }

    if (!create_audio_sources()) {
        shutdown();
        return false;
    }

    initialized_ = true;
    LOG_INFO("Capture sources initialized successfully!");
    return true;
}

void CaptureManager::shutdown()
{
    if (!initialized_ && !microphone_ && !desktop_audio_ && !scene_ && !AppAudioManager::instance().is_active()) {
        return;
    }

    LOG_INFO("Shutting down capture sources...");

    // Stop and detach per-app audio sources first (channels 3..6)
    AppAudioManager::instance().shutdown();

    if (microphone_) {
        obs_api::set_output_source(2, nullptr);
        obs_api::source_deactivate(microphone_);
        obs_api::source_release(microphone_);
        microphone_ = nullptr;
    }

    if (desktop_audio_) {
        obs_api::set_output_source(1, nullptr);
        obs_api::source_deactivate(desktop_audio_);
        obs_api::source_release(desktop_audio_);
        desktop_audio_ = nullptr;
    }

    cancel_switch();
    obs_api::set_output_source(0, nullptr);
    release_layer(parked_);
    release_layer(window_);
    release_layer(monitor_);
    if (scene_) {
        obs_api::scene_release(scene_);
        scene_ = nullptr;
    }
    game_window_ = {};
    initialized_ = false;
    LOG_INFO("Capture sources shutdown complete");
}

bool CaptureManager::has_frames(const Layer& layer)
{
    return layer.source && obs_api::source_get_width(layer.source) > 0 &&
        obs_api::source_get_height(layer.source) > 0;
}

bool CaptureManager::has_video() const
{
    // On the way to the display, the last picture of the game stands in for it.
    if (game_window_.handle && !switching_ && !is_window_recordable(game_window_)) return false;
    return has_frames(recorded());
}

bool CaptureManager::add_layer(Layer& layer)
{
    const auto& video = ConfigManager::instance().video();
    layer.item = obs_api::scene_add(scene_, layer.source);
    if (!layer.item) {
        release_layer(layer);
        last_error_ = "Failed to add a capture source to the recording";
        return false;
    }
    // OBS recomputes the fit when the source resizes, preserving its aspect ratio.
    obs_api::scene_fit_item(layer.item, video.width, video.height);
    return true;
}

void CaptureManager::release_layer(Layer& layer)
{
    if (layer.item) obs_api::scene_item_remove(layer.item);
    if (layer.source) obs_api::source_release(layer.source);
    layer = {};
}

bool CaptureManager::create_window_layer(const CaptureWindow& window, Layer& layer)
{
    // On Windows 10 record the display under a game that fills it instead, which
    // looks the same without a yellow border around the game.
    MonitorDescriptor display;
    if (window_capture_shows_border() && fills_display(reinterpret_cast<HWND>(window.handle), display) &&
        is_on_first_adapter(display.handle)) {
        layer = {};
        layer.source = create_display_source(display.device_id, kMethodDxgi);
        if (layer.source) {
            LOG_INFO("Recording the display this game fills");
            return add_layer(layer);
        }
    }

    obs_data_t* settings = obs_api::data_create();
    if (!settings) return false;
    obs_api::data_set_int(settings, "window", static_cast<long long>(window.handle));
    obs_api::data_set_bool(settings, "cursor", ConfigManager::instance().video().capture_cursor);
    layer = {};
    const std::string source_name = "window_" + std::to_string(++window_source_id_);
    layer.source = obs_api::source_create(kWindowCaptureId, source_name.c_str(), settings, nullptr);
    obs_api::data_release(settings);
    if (!layer.source) {
        last_error_ = "Failed to create the window capture source";
        return false;
    }
    return add_layer(layer);
}

bool CaptureManager::begin_switch(const CaptureWindow& window)
{
    cancel_switch();
    if (window.handle) {
        // The new layer sits on top and shows nothing until its first frame.
        if (parked_window_.handle == window.handle && parked_window_.process_id == window.process_id) {
            next_window_ = std::exchange(parked_, {});
            parked_window_ = {};
            obs_api::scene_item_set_visible(next_window_.item, true);
        } else if (!create_window_layer(window, next_window_)) {
            return false;
        }
    } else {
        // A stopgap from maintain() ends here, where the game still covers the change.
        if ((!monitor_.source || monitor_method_ != preferred_method_) && !create_monitor_layer(preferred_method_)) return false;
        obs_api::scene_item_set_visible(monitor_.item, true);
        next_monitor_attempt_ = GetTickCount64() + 500;
    }
    next_game_window_ = window;
    switching_ = true;
    switch_deadline_ = GetTickCount64() + kSwitchTimeoutMs;
    display_ready_ = 0;
    return true;
}

CaptureManager::Switch CaptureManager::update_switch()
{
    if (!switching_) return Switch::Idle;

    const bool to_window = next_game_window_.handle != 0;
    const bool ready = to_window
        ? has_frames(next_window_) && is_window_recordable(next_game_window_)
        : has_frames(monitor_);
    if (!ready) {
        if (GetTickCount64() < switch_deadline_) {
            if (!to_window) maintain();
            return Switch::Preparing;
        }
        LOG_WARNING(to_window ? "[AUTO_GAME] Game has no video; keeping the current picture"
                              : "Display capture has no video yet");
        cancel_switch();
        return Switch::Failed;
    }
    if (!to_window) {
        const ULONGLONG now = GetTickCount64();
        if (!display_ready_) display_ready_ = now;
        if (now - display_ready_ < kBlankDisplayMs) return Switch::Preparing;
    }

    if (to_window) obs_api::scene_item_set_visible(monitor_.item, false); // Also stops capturing it.
    DWORD owner = 0;
    GetWindowThreadProcessId(reinterpret_cast<HWND>(game_window_.handle), &owner);
    if (window_.source && owner && owner == game_window_.process_id && game_window_.handle != next_game_window_.handle) {
        release_layer(parked_);
        obs_api::scene_item_set_visible(window_.item, false);
        parked_ = std::exchange(window_, {});
        parked_window_ = game_window_;
    }
    release_layer(window_);
    std::swap(window_, next_window_);
    game_window_ = std::exchange(next_game_window_, {});
    switching_ = false;
    LOG_INFO(to_window ? "[AUTO_GAME] Selected " + game_window_.game + " (" + game_window_.executable + ")"
                       : "Recording the display (" + std::string(capture_method_name(monitor_method_)) + ")");
    return Switch::Done;
}

void CaptureManager::cancel_switch()
{
    if (!switching_) return;
    release_layer(next_window_);
    if (window_.source) obs_api::scene_item_set_visible(monitor_.item, false);
    next_game_window_ = {};
    switching_ = false;
}

bool CaptureManager::set_game_window(const CaptureWindow& window)
{
    release_layer(window_);
    game_window_ = {};
    if (!window.handle) return true;
    if (!create_window_layer(window, window_)) return false;
    game_window_ = window;
    LOG_INFO("Selected window: " + (window.game.empty() ? window.title : window.game) + " (" + window.executable + ")");
    return true;
}

bool CaptureManager::create_video_source()
{
    const auto& video = ConfigManager::instance().video();
    scene_ = obs_api::scene_create("recording");
    if (!scene_) {
        last_error_ = "Failed to create the recording scene";
        return false;
    }
    obs_api::set_output_source(0, obs_api::scene_get_source(scene_));

    if (video.capture_target == "game" || video.capture_target == "window") return true; // Starts once it is found.

    MonitorDescriptor monitor;
    monitor_method_ = video.capture_method == "wgc" ? kMethodWgc : kMethodDxgi;
    if (monitor_method_ == kMethodDxgi && resolve_monitor(monitor) && !is_on_first_adapter(monitor.handle)) {
        LOG_INFO("The display is driven by another GPU; using WGC");
        monitor_method_ = kMethodWgc;
    }
    preferred_method_ = monitor_method_;
    // A source can exist without ever producing a frame, so try both ways.
    for (int attempt = 0; attempt < 2; ++attempt) {
        if (create_monitor_layer(monitor_method_) && wait_for_monitor(kFirstFrameTimeoutMs)) {
            preferred_method_ = monitor_method_;
            LOG_INFO("Monitor capture has frames: " + std::string(capture_method_name(monitor_method_)));
            return true;
        }
        LOG_WARNING("Monitor capture unavailable: " + std::string(capture_method_name(monitor_method_)));
        monitor_method_ = monitor_method_ == kMethodDxgi ? kMethodWgc : kMethodDxgi;
    }
    // The display can be asleep or unplugged at sign-in. maintain() keeps trying.
    LOG_WARNING("No display picture yet; waiting for one");
    return true;
}

obs_source_t* CaptureManager::create_display_source(const std::string& device_id, int method) const
{
    obs_data_t* settings = obs_api::data_create();
    if (!settings) return nullptr;
    obs_api::data_set_string(settings, "monitor_id", device_id.c_str());
    obs_api::data_set_bool(settings, "capture_cursor", ConfigManager::instance().video().capture_cursor);
    obs_api::data_set_bool(settings, "force_sdr", false);
    obs_api::data_set_int(settings, "method", method);
    obs_source_t* source = obs_api::source_create("monitor_capture", "monitor_capture", settings, nullptr);
    obs_api::data_release(settings);
    return source;
}

bool CaptureManager::create_monitor_layer(int method)
{
    release_layer(monitor_);
    monitor_method_ = method;
    MonitorDescriptor monitor;
    if (!resolve_monitor(monitor)) {
        last_error_ = "Failed to resolve a Windows monitor for capture";
        return false;
    }
    monitor_.source = create_display_source(monitor.device_id, method);
    if (!monitor_.source) {
        last_error_ = "Failed to create monitor capture";
        return false;
    }
    if (!add_layer(monitor_)) return false;
    LOG_INFO("Monitor capture: " + monitor.device_name + ", " +
        std::to_string(monitor.bounds.right - monitor.bounds.left) + "x" +
        std::to_string(monitor.bounds.bottom - monitor.bounds.top) + ", " + capture_method_name(method));
    return true;
}

bool CaptureManager::wait_for_monitor(unsigned int timeout_ms) const
{
    const ULONGLONG deadline = GetTickCount64() + timeout_ms;
    while (!has_frames(monitor_)) {
        if (GetTickCount64() >= deadline) return false;
        MSG message;
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        Sleep(10);
    }
    return true;
}

void CaptureManager::maintain()
{
    const auto& video = ConfigManager::instance().video();
    if (parked_.source && !IsWindow(reinterpret_cast<HWND>(parked_window_.handle))) {
        release_layer(parked_);
        parked_window_ = {};
    }
    for (Layer* layer : {&monitor_, &window_}) {
        if (!has_frames(*layer)) continue;
        const uint32_t width = obs_api::source_get_width(layer->source);
        const uint32_t height = obs_api::source_get_height(layer->source);
        if (width == layer->width && height == layer->height) continue;
        layer->width = width;
        layer->height = height;
        const bool scaled = static_cast<int>(width) != video.width || static_cast<int>(height) != video.height;
        obs_api::scene_item_set_scaled(layer->item, scaled);
        LOG_INFO("Recording " + std::to_string(width) + "x" + std::to_string(height) +
            (scaled ? " scaled to fit " + std::to_string(video.width) + "x" + std::to_string(video.height) : ""));
    }

    // A display picture is lost when Windows changes the display mode, shows the
    // secure desktop, or the monitor goes away. OBS retries every 3 seconds.
    const bool monitor_needed = (video.capture_target == "monitor" || video.capture_target == "hybrid") &&
        (!window_.source || (switching_ && !next_game_window_.handle));
    if (!monitor_needed) return;
    const ULONGLONG now = GetTickCount64();
    if (has_frames(monitor_)) {
        monitor_attempts_ = 0;
        next_monitor_attempt_ = now + 500;
        return;
    }
    if (now < next_monitor_attempt_) return;
    // Settle down after a while. A permission prompt or a changing display mode
    // passes, so only try the other method after about a minute.
    const int other_method = preferred_method_ == kMethodDxgi ? kMethodWgc : kMethodDxgi;
    const bool use_other = ++monitor_attempts_ >= 24 && monitor_attempts_ % 4 == 0;
    next_monitor_attempt_ = now + (monitor_attempts_ < 12 ? 500 : 5000);
    create_monitor_layer(use_other ? other_method : preferred_method_);
}

void CaptureManager::set_idle(bool idle)
{
    if (idle) cancel_switch();
    if (monitor_.source && monitor_method_ != preferred_method_) create_monitor_layer(preferred_method_);
    obs_api::scene_item_set_visible(window_.item, !idle);
    obs_api::scene_item_set_visible(monitor_.item, !idle && !window_.source);
    next_monitor_attempt_ = GetTickCount64() + 1000;
}

bool CaptureManager::create_audio_sources()
{
    const auto& audio_cfg = ConfigManager::instance().audio();
    const bool per_app_mode = audio_cfg.capture_mode == "per_app";

    // Create desktop audio (Track 1: full system audio, or muted-by-default System Backup in per_app mode)
    if (audio_cfg.system_audio_enabled || per_app_mode) {
        LOG_INFO(per_app_mode
            ? "  Creating System Audio (Backup) capture on Track 1..."
            : "  Creating desktop audio capture...");

        obs_data_t* settings = obs_api::data_create();
        // Use device_id from config, default to "default" if empty
        std::string device_id = audio_cfg.system_audio_device_id.empty() ? "default" : audio_cfg.system_audio_device_id;
        LOG_INFO("    Using device: " + device_id);
        obs_api::data_set_string(settings, "device_id", device_id.c_str());
        // use_device_timing is recommended for output capture
        obs_api::data_set_bool(settings, "use_device_timing", true);

        desktop_audio_ = obs_api::source_create("wasapi_output_capture", "desktop_audio", settings, nullptr);
        obs_api::data_release(settings);

        if (!desktop_audio_) {
            last_error_ = "Failed to create desktop audio source";
            LOG_ERROR(last_error_);
            return false;
        }

        // CRITICAL: Activate the source to start capturing
        obs_api::source_activate(desktop_audio_);
        LOG_INFO("    Desktop audio source activated");

        // CRITICAL: Connect to output channel 1 (desktop audio channel)
        obs_api::set_output_source(1, desktop_audio_);
        LOG_INFO("    Desktop audio connected to output channel 1");

        // Route desktop audio to mixer track 1 (bit 0 = 0x01)
        obs_api::source_set_audio_mixers(desktop_audio_, 1);
        LOG_INFO("    Desktop audio -> Track 1");
    }

    // Create microphone capture
    if (audio_cfg.microphone_enabled) {
        LOG_INFO("  Creating microphone capture...");

        obs_data_t* settings = obs_api::data_create();
        // Use device_id from config, default to "default" if empty
        std::string device_id = audio_cfg.microphone_device_id.empty() ? "default" : audio_cfg.microphone_device_id;
        LOG_INFO("    Using device: " + device_id);
        obs_api::data_set_string(settings, "device_id", device_id.c_str());

        microphone_ = obs_api::source_create("wasapi_input_capture", "microphone", settings, nullptr);
        obs_api::data_release(settings);

        if (!microphone_) {
            last_error_ = "Failed to create microphone source";
            LOG_ERROR(last_error_);
            return false;
        }

        // CRITICAL: Activate the source to start capturing
        obs_api::source_activate(microphone_);
        LOG_INFO("    Microphone source activated");

        // CRITICAL: Connect to output channel 2 (microphone channel)
        obs_api::set_output_source(2, microphone_);
        LOG_INFO("    Microphone connected to output channel 2");

        // Route microphone to mixer track 2 (bit 1 = 0x02)
        obs_api::source_set_audio_mixers(microphone_, 2);
        LOG_INFO("    Microphone -> Track 2");
    }

    // Tracks 3..6: Per-App Audio sources (if enabled and Windows 10 2004+ supports process loopback)
    if (!AppAudioManager::instance().initialize()) {
        LOG_WARNING("  Per-app audio initialization failed; falling back to classic 2-track audio");
        AppAudioManager::instance().shutdown();
    }

    return true;
}

size_t CaptureManager::total_audio_tracks() const
{
    return 2 + AppAudioManager::instance().slot_count();
}

obs_source_t* CaptureManager::get_output_source() const
{
    return scene_ ? obs_api::scene_get_source(scene_) : nullptr;
}

} // namespace clipvault
