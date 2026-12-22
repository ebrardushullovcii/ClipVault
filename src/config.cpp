#include "config.h"
#include "logger.h"
#include "json.hpp"
#include "paths.h"

#include <filesystem>
#include <fstream>
#include <sstream>
#include <algorithm>

#include <windows.h>
#include <shlobj.h>

namespace clipvault {

std::vector<PerAppTrackConfig> default_per_app_tracks()
{
    return {
        {
            "game",
            "Game",
            "game",
            true,
            {}
        },
        {
            "voice",
            "Voice Chat",
            "custom",
            true,
            {"Discord.exe", "DiscordPTB.exe", "DiscordCanary.exe", "ts3client_win64.exe", "ts5client_win64.exe", "Guilded.exe", "Mumble.exe"}
        },
        {
            "music",
            "Music",
            "custom",
            true,
            {"Spotify.exe", "AppleMusic.exe", "TIDAL.exe", "iTunes.exe", "foobar2000.exe"}
        },
        {
            "browser",
            "Browser",
            "custom",
            true,
            {"chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "vivaldi.exe", "arc.exe", "zen.exe"}
        }
    };
}

static std::string known_folder(const KNOWNFOLDERID& id)
{
    PWSTR folder = nullptr;
    std::string path;
    if (SUCCEEDED(SHGetKnownFolderPath(id, 0, nullptr, &folder)) && folder) path = paths::to_utf8(folder);
    CoTaskMemFree(folder);
    return path;
}

std::string default_clips_path()
{
    std::string videos = known_folder(FOLDERID_Videos);
    // OneDrive can take over the Videos folder, and would upload every clip.
    // The window makes the same choice in main.ts.
    for (const wchar_t* name : {L"OneDrive", L"OneDriveConsumer", L"OneDriveCommercial"}) {
        const wchar_t* synced = _wgetenv(name);
        if (synced && *synced && _wcsnicmp(paths::to_wide(videos).c_str(), synced, wcslen(synced)) == 0) videos.clear();
    }
    return (videos.empty() ? known_folder(FOLDERID_Profile) : videos) + "\\ClipVault";
}

std::string escape_json_string(const std::string& input)
{
    std::string output;
    for (char c : input) {
        switch (c) {
            case '"':  output += "\\\""; break;
            case '\\': output += "\\\\"; break;
            case '\b': output += "\\b"; break;
            case '\f': output += "\\f"; break;
            case '\n': output += "\\n"; break;
            case '\r': output += "\\r"; break;
            case '\t': output += "\\t"; break;
            default:   output += c;    break;
        }
    }
    return output;
}

namespace {

std::string get_string(const nlohmann::json& obj, const char* key, const std::string& fallback = "")
{
    if (obj.is_object() && obj.contains(key) && obj[key].is_string()) {
        return obj[key].get<std::string>();
    }
    return fallback;
}

int get_int(const nlohmann::json& obj, const char* key, int fallback = 0)
{
    if (obj.is_object() && obj.contains(key) && obj[key].is_number_integer()) {
        return obj[key].get<int>();
    }
    return fallback;
}

bool get_bool(const nlohmann::json& obj, const char* key, bool fallback = false)
{
    if (obj.is_object() && obj.contains(key) && obj[key].is_boolean()) {
        return obj[key].get<bool>();
    }
    return fallback;
}

} // anonymous namespace

ConfigManager& ConfigManager::instance()
{
    static ConfigManager instance;
    return instance;
}

bool ConfigManager::load(const std::string& filepath)
{
    LOG_INFO("Loading config from: " + filepath);

    std::ifstream file(std::filesystem::path(paths::to_wide(filepath)));
    if (!file.is_open()) {
        LOG_WARNING("Config file not found, using defaults: " + filepath);
        if (config_.output_path.empty()) {
            config_.output_path = default_clips_path();
        }
        return false;
    }

    std::stringstream buffer;
    buffer << file.rdbuf();
    std::string json_str = buffer.str();

    const auto root = nlohmann::json::parse(json_str, nullptr, false);
    if (!root.is_object()) {
        LOG_ERROR("Settings are not a valid UTF-8 JSON object; refusing to change the capture target");
        return false;
    }

    // Parse root level
    std::string output_path = get_string(root, "output_path");
    if (!output_path.empty()) {
        config_.output_path = output_path;
    }

    if (config_.output_path.empty()) {
        config_.output_path = default_clips_path();
    }

    config_.buffer_seconds = get_int(root, "buffer_seconds", config_.buffer_seconds);

    // Parse video section
    if (root.contains("video") && root["video"].is_object()) {
        const auto& video = root["video"];
        const auto capture_target = get_string(video, "capture_target");
        config_.video.capture_target =
            (capture_target == "game" || capture_target == "hybrid" || capture_target == "window")
            ? capture_target
            : "monitor";
        config_.video.capture_window = get_string(video, "capture_window");
        config_.video.width = get_int(video, "width", config_.video.width);
        config_.video.height = get_int(video, "height", config_.video.height);
        config_.video.fps = get_int(video, "fps", config_.video.fps);
        config_.video.quality = get_int(video, "quality", config_.video.quality);
        config_.video.monitor = get_int(video, "monitor", config_.video.monitor);
        config_.video.monitor_id = get_string(video, "monitor_id");
        std::string encoder = get_string(video, "encoder");
        if (!encoder.empty()) config_.video.encoder = encoder;
        config_.video.codec = get_string(video, "codec") == "av1" ? "av1" : "h264";
        config_.video.adaptive_quantization = get_bool(video, "adaptive_quantization", true);
        std::string nvenc_preset = get_string(video, "nvenc_preset");
        if (!nvenc_preset.empty()) config_.video.nvenc_preset = nvenc_preset;
        std::string capture_method = get_string(video, "capture_method");
        if (!capture_method.empty()) config_.video.capture_method = capture_method;
        config_.video.capture_cursor = get_bool(video, "capture_cursor", config_.video.capture_cursor);
        config_.video.pause_when_away = get_bool(video, "pause_when_away", config_.video.pause_when_away);
    } else {
        config_.video.capture_target = "monitor";
        config_.video.capture_window.clear();
    }

    // Parse audio section
    if (root.contains("audio") && root["audio"].is_object()) {
        const auto& audio = root["audio"];
        config_.audio.sample_rate = get_int(audio, "sample_rate", config_.audio.sample_rate);
        config_.audio.bitrate = get_int(audio, "bitrate", config_.audio.bitrate);
        config_.audio.system_audio_enabled = get_bool(audio, "system_audio_enabled", config_.audio.system_audio_enabled);
        config_.audio.microphone_enabled = get_bool(audio, "microphone_enabled", config_.audio.microphone_enabled);
        std::string system_device_id = get_string(audio, "system_audio_device_id");
        if (!system_device_id.empty()) config_.audio.system_audio_device_id = system_device_id;
        std::string mic_device_id = get_string(audio, "microphone_device_id");
        if (!mic_device_id.empty()) config_.audio.microphone_device_id = mic_device_id;

        std::string capture_mode = get_string(audio, "capture_mode", "classic");
        config_.audio.capture_mode = (capture_mode == "per_app") ? "per_app" : "classic";

        if (audio.contains("per_app_tracks") && audio["per_app_tracks"].is_array()) {
            std::vector<PerAppTrackConfig> parsed_tracks;
            for (const auto& item : audio["per_app_tracks"]) {
                if (!item.is_object()) continue;
                PerAppTrackConfig track;
                track.id = get_string(item, "id");
                track.name = get_string(item, "name");
                track.role = get_string(item, "role", "custom") == "game" ? "game" : "custom";
                track.enabled = get_bool(item, "enabled", true);
                if (item.contains("apps") && item["apps"].is_array()) {
                    for (const auto& app : item["apps"]) {
                        if (app.is_string()) {
                            std::string exe = app.get<std::string>();
                            if (!exe.empty()) track.apps.push_back(std::move(exe));
                        }
                    }
                }
                if (track.id.empty()) {
                    track.id = "track_" + std::to_string(parsed_tracks.size() + 1);
                }
                if (track.name.empty()) {
                    track.name = track.role == "game" ? "Game" : ("Track " + std::to_string(parsed_tracks.size() + 3));
                }
                parsed_tracks.push_back(std::move(track));
                if (parsed_tracks.size() >= 4) break; // OBS MAX_AUDIO_MIXES = 6 (System + Mic + up to 4 per-app)
            }
            if (!parsed_tracks.empty()) {
                config_.audio.per_app_tracks = std::move(parsed_tracks);
            }
        }
    }

    // Parse games overrides section
    config_.games = GamesConfig{};
    if (root.contains("games") && root["games"].is_object()) {
        const auto& games = root["games"];
        if (games.contains("custom_games") && games["custom_games"].is_array()) {
            for (const auto& entry : games["custom_games"]) {
                if (!entry.is_object()) continue;
                CustomGameConfig custom;
                custom.name = get_string(entry, "name");
                custom.executable = get_string(entry, "executable");
                if (!custom.executable.empty()) {
                    if (custom.name.empty()) custom.name = custom.executable;
                    config_.games.custom_games.push_back(std::move(custom));
                }
            }
        }
        if (games.contains("ignored_executables") && games["ignored_executables"].is_array()) {
            for (const auto& entry : games["ignored_executables"]) {
                if (entry.is_string()) {
                    std::string exe = entry.get<std::string>();
                    if (!exe.empty()) config_.games.ignored_executables.push_back(std::move(exe));
                }
            }
        }
    }

    // Parse hotkey section
    if (root.contains("hotkey") && root["hotkey"].is_object()) {
        std::string save_clip = get_string(root["hotkey"], "save_clip");
        if (!save_clip.empty()) config_.hotkey.save_clip = save_clip;
    }

    // Parse UI section
    if (root.contains("ui") && root["ui"].is_object()) {
        const auto& ui = root["ui"];
        config_.ui.show_notifications = get_bool(ui, "show_notifications", config_.ui.show_notifications);
        config_.ui.play_sound = get_bool(ui, "play_sound", config_.ui.play_sound);
        config_.ui.minimize_to_tray = get_bool(ui, "minimize_to_tray", config_.ui.minimize_to_tray);
        config_.ui.start_with_windows = get_bool(ui, "start_with_windows", config_.ui.start_with_windows);
    }

    // Parse launcher section
    if (root.contains("launcher") && root["launcher"].is_object()) {
        const auto& launcher = root["launcher"];
        config_.launcher.autostart_backend = get_bool(launcher, "autostart_backend", config_.launcher.autostart_backend);
        std::string mode = get_string(launcher, "backend_mode");
        if (!mode.empty()) config_.launcher.backend_mode = mode;
        config_.launcher.single_instance = get_bool(launcher, "single_instance", config_.launcher.single_instance);
        std::string ui_path = get_string(launcher, "ui_path");
        if (!ui_path.empty()) config_.launcher.ui_path = ui_path;
    }

    LOG_INFO("Config loaded successfully");
    LOG_INFO("  output_path: " + config_.output_path);
    LOG_INFO("  buffer_seconds: " + std::to_string(config_.buffer_seconds));
    LOG_INFO("  video: " + std::to_string(config_.video.width) + "x" + std::to_string(config_.video.height) + "@" + std::to_string(config_.video.fps) + "fps");
    LOG_INFO("  encoder: " + config_.video.encoder);
    LOG_INFO("  requested codec: " + config_.video.codec);
    LOG_INFO("  adaptive quantization: " + std::string(config_.video.adaptive_quantization ? "on" : "off"));
    LOG_INFO("  NVENC preset: " + config_.video.nvenc_preset);
    LOG_INFO("  capture method: " + config_.video.capture_method);
    LOG_INFO("  capture cursor: " + std::string(config_.video.capture_cursor ? "yes" : "no"));
    LOG_INFO("  audio capture mode: " + config_.audio.capture_mode + " (" + std::to_string(config_.audio.per_app_tracks.size()) + " per-app track slots)");

    return true;
}

bool ConfigManager::save(const std::string& filepath)
{
    LOG_INFO("Saving config to: " + filepath);

    nlohmann::json per_app_json = nlohmann::json::array();
    for (const auto& track : config_.audio.per_app_tracks) {
        per_app_json.push_back({
            {"id", track.id},
            {"name", track.name},
            {"role", track.role},
            {"enabled", track.enabled},
            {"apps", track.apps}
        });
    }

    nlohmann::json custom_games_json = nlohmann::json::array();
    for (const auto& cg : config_.games.custom_games) {
        custom_games_json.push_back({
            {"name", cg.name},
            {"executable", cg.executable}
        });
    }

    nlohmann::json root = {
        {"output_path", config_.output_path},
        {"buffer_seconds", config_.buffer_seconds},
        {"video", {
            {"width", config_.video.width},
            {"height", config_.video.height},
            {"fps", config_.video.fps},
            {"encoder", config_.video.encoder},
            {"codec", config_.video.codec},
            {"adaptive_quantization", config_.video.adaptive_quantization},
            {"quality", config_.video.quality},
            {"nvenc_preset", config_.video.nvenc_preset},
            {"capture_method", config_.video.capture_method},
            {"capture_target", config_.video.capture_target},
            {"capture_window", config_.video.capture_window},
            {"capture_cursor", config_.video.capture_cursor},
            {"monitor", config_.video.monitor},
            {"monitor_id", config_.video.monitor_id},
            {"pause_when_away", config_.video.pause_when_away}
        }},
        {"audio", {
            {"sample_rate", config_.audio.sample_rate},
            {"bitrate", config_.audio.bitrate},
            {"system_audio_enabled", config_.audio.system_audio_enabled},
            {"microphone_enabled", config_.audio.microphone_enabled},
            {"system_audio_device_id", config_.audio.system_audio_device_id},
            {"microphone_device_id", config_.audio.microphone_device_id},
            {"capture_mode", config_.audio.capture_mode},
            {"per_app_tracks", per_app_json}
        }},
        {"games", {
            {"custom_games", custom_games_json},
            {"ignored_executables", config_.games.ignored_executables}
        }},
        {"hotkey", {
            {"save_clip", config_.hotkey.save_clip}
        }},
        {"ui", {
            {"show_notifications", config_.ui.show_notifications},
            {"play_sound", config_.ui.play_sound},
            {"minimize_to_tray", config_.ui.minimize_to_tray},
            {"start_with_windows", config_.ui.start_with_windows}
        }}
    };

    std::ofstream file(std::filesystem::path(paths::to_wide(filepath)));
    if (!file.is_open()) {
        LOG_ERROR("Failed to open config file for writing: " + filepath);
        return false;
    }

    file << root.dump(4) << "\n";
    LOG_INFO("Config saved successfully");
    return true;
}

} // namespace clipvault
