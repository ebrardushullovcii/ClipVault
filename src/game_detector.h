#pragma once

#include <windows.h>
#include <deque>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

#include "capture_windows.h"

namespace clipvault {

// Game information structure
struct GameInfo {
    std::string name;
    std::vector<std::string> process_names;
    std::string twitch_id;

    bool matches_process(const std::string& process_name) const;
};

// Game database manager
class GameDatabase {
public:
    static GameDatabase& instance();

    // Load game database from JSON file
    bool load(const std::string& filepath);

    // Find game by process name
    std::optional<GameInfo> find_game_by_process(const std::string& process_name) const;

    // Get all games
    const std::vector<GameInfo>& games() const { return games_; }

    // Check if database is loaded
    bool is_loaded() const { return loaded_; }

private:
    GameDatabase() = default;
    ~GameDatabase() = default;
    GameDatabase(const GameDatabase&) = delete;
    GameDatabase& operator=(const GameDatabase&) = delete;

    std::vector<GameInfo> games_;
    bool loaded_ = false;
    std::string version_;
};

// Currently locked/tracked game state (persists across Alt-Tab until game exits or another game opens)
struct ActiveGameState {
    std::string name;
    std::string executable;
    std::string full_path;
    DWORD pid = 0;
    bool foreground = false;
};

// Game detection functionality + rolling clip-window game timeline
class GameDetector {
public:
    static GameDetector& instance();

    // Initialize the detector (loads game database + scans local launcher manifests & GameConfigStore)
    bool initialize();

    // Detect game from foreground window right now (4-layer, anti-cheat safe, excludes non-game apps)
    std::string detect_game_from_foreground();

    // Sample active game once per second into the rolling buffer_seconds history and update locked game.
    // `running_game` is this second's find_game_capture_window() result.
    void poll_active_game(const CaptureWindow& captured_game_window, const CaptureWindow& running_game, int buffer_seconds);

    // Returns the currently locked running game (stays locked across Alt-Tab to Discord/browser).
    ActiveGameState locked_game() const;

    // Returns the dominant game played during the last `window_seconds` of the rolling buffer.
    // Falls back to locked_game() / foreground if history is empty.
    std::string dominant_game_in_window(int window_seconds) const;

    // Get process name from window handle
    static std::string get_process_name_from_window(HWND hwnd);

    // Check if window is fullscreen
    static bool is_window_fullscreen(HWND hwnd);

    // Get foreground window handle
    static HWND get_foreground_window();

    // Check if a process name matches any known game
    bool is_known_game(const std::string& process_name) const;

    // Sanitize game name for use in filename (remove spaces, special chars)
    static std::string sanitize_for_filename(const std::string& game_name);

private:
    struct TimelineSample {
        uint64_t tick_ms = 0;
        std::string game_name;
        std::string executable;
        DWORD pid = 0;
        bool foreground = false;
    };

    GameDetector() = default;
    ~GameDetector() = default;
    GameDetector(const GameDetector&) = delete;
    GameDetector& operator=(const GameDetector&) = delete;

    bool initialized_ = false;
    mutable std::mutex state_mutex_;
    ActiveGameState locked_game_;
    std::deque<TimelineSample> timeline_;
};

} // namespace clipvault
