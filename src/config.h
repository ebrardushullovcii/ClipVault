#pragma once

#include <string>
#include <vector>

namespace clipvault {

std::string escape_json_string(const std::string& input);
std::string default_clips_path();

struct VideoConfig {
    int width = 1920;
    int height = 1080;
    int fps = 60;
    std::string encoder = "auto";
    std::string codec = "h264";
    bool adaptive_quantization = true;
    int quality = 23;
    std::string nvenc_preset = "p3";
    std::string capture_method = "dxgi";
    std::string capture_target = "monitor"; // monitor, game, hybrid, or window
    std::string capture_window;
    bool capture_cursor = true;
    int monitor = 0;
    std::string monitor_id; // Windows device path. Survives other displays coming and going.
    bool pause_when_away = true;
};

struct PerAppTrackConfig {
    std::string id;       // e.g. "game", "voice", "music", "browser"
    std::string name;     // User-facing label
    std::string role;     // "game" or "custom"
    bool enabled = true;
    std::vector<std::string> apps; // Executable names (case-insensitive)
};

std::vector<PerAppTrackConfig> default_per_app_tracks();

struct AudioConfig {
    int sample_rate = 48000;
    int bitrate = 160;
    bool system_audio_enabled = true;
    bool microphone_enabled = true;
    std::string system_audio_device_id = "default";
    std::string microphone_device_id = "default";
    std::string capture_mode = "classic"; // "classic" or "per_app"
    std::vector<PerAppTrackConfig> per_app_tracks = default_per_app_tracks();
};

struct CustomGameConfig {
    std::string name;
    std::string executable;
};

struct GamesConfig {
    std::vector<CustomGameConfig> custom_games;
    std::vector<std::string> ignored_executables;
};

struct HotkeyConfig {
    std::string save_clip = "F9";
};

struct UIConfig {
    bool show_notifications = true;
    bool play_sound = true;
    bool minimize_to_tray = true;
    bool start_with_windows = false;
};

struct LauncherConfig {
    bool autostart_backend = true;
    std::string backend_mode = "tray";
    bool single_instance = true;
    std::string ui_path = "";
};

struct Config {
    std::string output_path;
    int buffer_seconds = 120;
    VideoConfig video;
    AudioConfig audio;
    GamesConfig games;
    HotkeyConfig hotkey;
    UIConfig ui;
    LauncherConfig launcher;
};

class ConfigManager {
public:
    static ConfigManager& instance();

    bool load(const std::string& filepath);
    bool save(const std::string& filepath);

    const Config& get() const { return config_; }
    Config& get() { return config_; }

    // Convenience accessors
    const std::string& output_path() const { return config_.output_path; }
    int buffer_seconds() const { return config_.buffer_seconds; }
    const VideoConfig& video() const { return config_.video; }
    const AudioConfig& audio() const { return config_.audio; }
    const GamesConfig& games() const { return config_.games; }
    const HotkeyConfig& hotkey() const { return config_.hotkey; }
    const UIConfig& ui() const { return config_.ui; }
    const LauncherConfig& launcher() const { return config_.launcher; }

private:
    ConfigManager() = default;
    Config config_;
};

} // namespace clipvault
