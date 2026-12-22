#pragma once

#include <windows.h>

#include <mutex>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace clipvault {

struct InstalledGame {
    std::string name;
    std::string executable;
    std::string install_dir;
    std::string source; // steam, epic, riot, gog, battlenet, xbox, gameconfigstore
};

struct CuratedAppInfo {
    std::string executable;
    std::string display_name;
    std::string category;        // voice, music, browser, media, other
    std::string suggested_track; // voice, music, browser, or ""
    bool installed = false;
};

struct ActiveAudioSessionInfo {
    DWORD pid = 0;
    std::string executable;
    std::string full_path;
    bool active = false; // AudioSessionStateActive
};

std::string to_lower_ascii(std::string s);
std::string normalize_win_path(std::string path);
std::string extract_exe_name(const std::string& full_path);
std::string get_process_full_path_utf8(DWORD pid);
std::vector<ActiveAudioSessionInfo> enumerate_audio_sessions();

class GameCatalog {
public:
    static GameCatalog& instance();

    // Scans local launcher manifests & Windows GameConfigStore (fast, ~5-20ms, no injection).
    void initialize();
    bool is_initialized() const { return initialized_; }

    // Precedence rule: apps on explicit non-game tracks, user-ignored apps, launchers,
    // crash handlers, and known non-game desktop apps are NEVER treated as games.
    bool is_excluded_from_game_detection(
        const std::string& exe_name,
        const std::string& full_path = "") const;

    // 4-layer anti-cheat-safe game identification.
    // Returns official/clean game display name, or empty string if not a game.
    std::string identify_game(
        const std::string& exe_name,
        const std::string& full_path,
        const std::string& window_title = "",
        const std::string& window_class = "",
        bool is_fullscreen = false,
        bool has_active_audio = false) const;

    // True for programs that only count as a game while fullscreen and playing sound.
    bool is_game_when_fullscreen_with_sound(
        const std::string& exe_name,
        const std::string& full_path) const;

    // Apps detected as installed on this PC (curated matches + clean Windows Registry/Store discoveries).
    std::vector<CuratedAppInfo> detect_installed_curated_apps(
        const std::unordered_set<std::string>& running_exes_lower = {}) const;

    // Full premade popular-apps catalog (90+ entries), annotated with whether each app is installed on this PC.
    std::vector<CuratedAppInfo> get_full_curated_catalog(
        const std::unordered_set<std::string>& running_exes_lower = {}) const;

    // Friendly display name (curated catalog -> PE FileDescription/ProductName -> clean stem).
    std::string friendly_app_name(
        const std::string& exe_name,
        const std::string& full_path = "") const;

    // Curated category ("voice", "music", "browser", "media", or "other").
    std::string app_category(const std::string& exe_name) const;

    const std::vector<InstalledGame>& installed_games() const { return installed_games_; }

private:
    GameCatalog() = default;

    void scan_steam();
    void scan_epic();
    void scan_riot();
    void scan_gog();
    void scan_battlenet();
    void scan_xbox();
    void scan_game_config_store();

    bool check_engine_or_graphics_heuristic(
        const std::string& exe_lower,
        const std::string& full_path,
        bool is_fullscreen,
        bool has_active_audio) const;

    struct GameConfigStoreEntry {
        std::string title;
        std::string full_path_lower;
        std::string exe_lower;
    };

    bool initialized_ = false;
    std::vector<InstalledGame> installed_games_;
    // Lowercase normalized install_dir (with trailing backslash) -> game display name
    std::vector<std::pair<std::string, std::string>> install_dir_prefixes_;
    // Lowercase exact executable from manifests -> game display name
    std::unordered_map<std::string, std::string> manifest_exe_map_;
    // GameConfigStore entries keyed by full_path_lower and exe_lower
    std::unordered_map<std::string, std::string> gcs_path_map_;
    std::unordered_map<std::string, std::string> gcs_exe_map_;

    // Cached heuristic results per full_path_lower (0 = unknown/no, 1 = engine/game, 2 = graphics PE)
    mutable std::mutex heuristic_mutex_;
    mutable std::unordered_map<std::string, int> heuristic_cache_;
};

} // namespace clipvault
