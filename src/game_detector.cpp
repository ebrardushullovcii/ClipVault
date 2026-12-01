#include "game_detector.h"
#include "game_catalog.h"

#include <windows.h>
#include <psapi.h>
#include <tlhelp32.h>
#include <algorithm>
#include <cctype>
#include <fstream>
#include <unordered_map>
#include <unordered_set>

#include "json.hpp"
#include "config.h"
#include "logger.h"

namespace clipvault {

namespace {

bool is_process_still_alive(DWORD pid)
{
    if (pid == 0) return false;
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (h) {
        DWORD code = 0;
        const bool alive = GetExitCodeProcess(h, &code) && code == STILL_ACTIVE;
        CloseHandle(h);
        return alive;
    }
    // Protected anti-cheat processes may deny OpenProcess; fall back to snapshot lookup.
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return false;
    PROCESSENTRY32 pe{};
    pe.dwSize = sizeof(pe);
    bool found = false;
    if (Process32First(snap, &pe)) {
        do {
            if (pe.th32ProcessID == pid) {
                found = true;
                break;
            }
        } while (Process32Next(snap, &pe));
    }
    CloseHandle(snap);
    return found;
}

} // namespace

// ============================================================================
// GameInfo Implementation
// ============================================================================

bool GameInfo::matches_process(const std::string& process_name) const
{
    const std::string lower_process = to_lower_ascii(process_name);
    for (const auto& pattern : process_names) {
        if (lower_process == to_lower_ascii(pattern)) {
            return true;
        }
    }
    return false;
}

// ============================================================================
// GameDatabase Implementation
// ============================================================================

GameDatabase& GameDatabase::instance()
{
    static GameDatabase instance;
    return instance;
}

bool GameDatabase::load(const std::string& filepath)
{
    loaded_ = false;
    version_.clear();
    games_.clear();

    LOG_INFO("[GAME_DB] Loading game database from: " + filepath);

    char exe_buf[MAX_PATH]{};
    std::string exe_dir;
    if (GetModuleFileNameA(nullptr, exe_buf, MAX_PATH) > 0) {
        std::string exe_path(exe_buf);
        const size_t slash = exe_path.find_last_of("\\/");
        if (slash != std::string::npos) {
            exe_dir = exe_path.substr(0, slash);
        }
    }

    std::vector<std::string> possible_paths = {
        filepath,
        exe_dir.empty() ? "" : (exe_dir + "\\config\\games_database.json"),
        "config/games_database.json",
        "./config/games_database.json",
        "../config/games_database.json",
        "bin/config/games_database.json",
        "./bin/config/games_database.json",
        "resources/bin/config/games_database.json",
        "./resources/bin/config/games_database.json"
    };

    std::ifstream file;
    std::string actual_path;

    for (const auto& path : possible_paths) {
        if (path.empty()) continue;
        file.open(path);
        if (file.is_open()) {
            actual_path = path;
            LOG_INFO("[GAME_DB] Found database at: " + path);
            break;
        }
        file.clear();
    }

    if (!file.is_open()) {
        LOG_ERROR("[GAME_DB] Failed to open game database file from any path");
        return false;
    }

    std::string content((std::istreambuf_iterator<char>(file)),
                        std::istreambuf_iterator<char>());
    file.close();

    games_.clear();

    try {
        auto json = nlohmann::json::parse(content);

        if (json.contains("version") && json["version"].is_string()) {
            version_ = json["version"];
        }

        if (json.contains("games") && json["games"].is_array()) {
            for (const auto& game_json : json["games"]) {
                GameInfo game;

                if (game_json.contains("name") && game_json["name"].is_string()) {
                    game.name = game_json["name"];
                }

                if (game_json.contains("processNames") && game_json["processNames"].is_array()) {
                    for (const auto& proc_name : game_json["processNames"]) {
                        if (proc_name.is_string() && !proc_name.get<std::string>().empty()) {
                            game.process_names.push_back(proc_name);
                        }
                    }
                }

                if (game_json.contains("twitchId") && game_json["twitchId"].is_string()) {
                    game.twitch_id = game_json["twitchId"];
                }

                if (!game.name.empty() && !game.process_names.empty()) {
                    games_.push_back(game);
                }
            }
        } else {
            LOG_ERROR("[GAME_DB] Could not find 'games' array in database");
            return false;
        }
    } catch (const nlohmann::json::parse_error& e) {
        LOG_ERROR("[GAME_DB] JSON parse error: " + std::string(e.what()));
        return false;
    } catch (const std::exception& e) {
        LOG_ERROR("[GAME_DB] Error parsing database: " + std::string(e.what()));
        return false;
    }

    loaded_ = !games_.empty();
    LOG_INFO("[GAME_DB] Loaded " + std::to_string(games_.size()) + " games from database");
    return loaded_;
}

std::optional<GameInfo> GameDatabase::find_game_by_process(const std::string& process_name) const
{
    for (const auto& game : games_) {
        if (game.matches_process(process_name)) {
            return game;
        }
    }
    return std::nullopt;
}

// ============================================================================
// GameDetector Implementation
// ============================================================================

GameDetector& GameDetector::instance()
{
    static GameDetector instance;
    return instance;
}

bool GameDetector::initialize()
{
    if (initialized_) {
        return true;
    }

    LOG_INFO("[GAME_DETECTOR] Initializing smart 4-layer game detector...");

    std::string db_path = "config/games_database.json";
    if (!GameDatabase::instance().load(db_path)) {
        LOG_WARNING("[GAME_DETECTOR] Failed to load game database; relying on launcher manifests, GameConfigStore, and heuristics");
    }

    GameCatalog::instance().initialize();

    initialized_ = true;
    LOG_INFO("[GAME_DETECTOR] Initialization complete");
    return true;
}

std::string GameDetector::detect_game_from_foreground()
{
    HWND hwnd = get_foreground_window();
    if (!hwnd) {
        return "";
    }

    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0 || pid == GetCurrentProcessId()) {
        return "";
    }

    const std::string full_path = get_process_full_path_utf8(pid);
    const std::string process_name = !full_path.empty() ? extract_exe_name(full_path) : get_process_name_from_window(hwnd);
    if (process_name.empty()) {
        return "";
    }

    char title_buf[256]{};
    GetWindowTextA(hwnd, title_buf, sizeof(title_buf));
    char class_buf[256]{};
    GetClassNameA(hwnd, class_buf, sizeof(class_buf));

    const bool is_fs = is_window_fullscreen(hwnd);
    bool has_audio = false;
    if (is_fs) {
        for (const auto& sess : enumerate_audio_sessions()) {
            if (sess.pid == pid && sess.active) {
                has_audio = true;
                break;
            }
        }
    }

    return GameCatalog::instance().identify_game(
        process_name, full_path, title_buf, class_buf, is_fs, has_audio);
}

void GameDetector::poll_active_game(const CaptureWindow& captured_game_window, int buffer_seconds)
{
    const uint64_t now_ms = GetTickCount64();
    ActiveGameState previous_locked;
    {
        std::lock_guard<std::mutex> lock(state_mutex_);
        previous_locked = locked_game_;
    }

    ActiveGameState resolved;
    const HWND fg = GetForegroundWindow();
    DWORD fg_pid = 0;
    if (fg) GetWindowThreadProcessId(fg, &fg_pid);

    // 1. If Game/Hybrid capture is currently attached to a game window, prefer it.
    if (captured_game_window.handle != 0 && !captured_game_window.game.empty() && captured_game_window.process_id != 0) {
        resolved.name = captured_game_window.game;
        resolved.executable = captured_game_window.executable;
        resolved.full_path = captured_game_window.full_path;
        resolved.pid = captured_game_window.process_id;
        resolved.foreground = (fg_pid == captured_game_window.process_id);
    }

    // 2. Check foreground window directly (catches games immediately in Monitor mode or when switching games).
    if (resolved.pid == 0 && fg && fg_pid != 0 && fg_pid != GetCurrentProcessId()) {
        const std::string fg_path = get_process_full_path_utf8(fg_pid);
        const std::string fg_exe = !fg_path.empty() ? extract_exe_name(fg_path) : get_process_name_from_window(fg);
        if (!fg_exe.empty()) {
            char title_buf[256]{};
            GetWindowTextA(fg, title_buf, sizeof(title_buf));
            char class_buf[256]{};
            GetClassNameA(fg, class_buf, sizeof(class_buf));
            const bool is_fs = is_window_fullscreen(fg);
            bool has_audio = false;
            if (is_fs) {
                for (const auto& s : enumerate_audio_sessions()) {
                    if (s.pid == fg_pid && s.active) { has_audio = true; break; }
                }
            }
            const std::string fg_game = GameCatalog::instance().identify_game(
                fg_exe, fg_path, title_buf, class_buf, is_fs, has_audio);
            if (!fg_game.empty()) {
                resolved.name = fg_game;
                resolved.executable = fg_exe;
                resolved.full_path = fg_path;
                resolved.pid = fg_pid;
                resolved.foreground = true;
            }
        }
    }

    // 3. Alt-Tab persistence: if foreground is NOT a game (e.g. Discord/Chrome),
    // keep the lock on the previously running game as long as its process is still alive!
    if (resolved.pid == 0 && previous_locked.pid != 0) {
        if (is_process_still_alive(previous_locked.pid) &&
            !GameCatalog::instance().is_excluded_from_game_detection(previous_locked.executable, previous_locked.full_path)) {
            resolved = previous_locked;
            resolved.foreground = (fg_pid == previous_locked.pid);
        }
    }

    // 4. Fallback: check all open windows for a running detected game (handles launched/background games).
    if (resolved.pid == 0) {
        CaptureWindow current_stub;
        current_stub.process_id = previous_locked.pid;
        const CaptureWindow found = find_game_capture_window(current_stub);
        if (found.handle != 0 && !found.game.empty()) {
            resolved.name = found.game;
            resolved.executable = found.executable;
            resolved.full_path = found.full_path;
            resolved.pid = found.process_id;
            resolved.foreground = (fg_pid == found.process_id);
        }
    }

    // Update locked game & append to rolling timeline.
    const uint64_t keep_ms = static_cast<uint64_t>(std::max(buffer_seconds, 10) + 10) * 1000ULL;
    {
        std::lock_guard<std::mutex> lock(state_mutex_);
        if (locked_game_.pid != resolved.pid || locked_game_.name != resolved.name) {
            if (!resolved.name.empty()) {
                LOG_INFO("[GAME_DETECTOR] Active game locked: " + resolved.name +
                         " (" + resolved.executable + ", PID=" + std::to_string(resolved.pid) + ")");
            } else if (!locked_game_.name.empty()) {
                LOG_INFO("[GAME_DETECTOR] Active game cleared (was: " + locked_game_.name + ")");
            }
        }
        locked_game_ = resolved;

        timeline_.push_back({now_ms, resolved.name, resolved.executable, resolved.pid, resolved.foreground});
        while (!timeline_.empty() && (now_ms - timeline_.front().tick_ms) > keep_ms) {
            timeline_.pop_front();
        }
    }
}

ActiveGameState GameDetector::locked_game() const
{
    std::lock_guard<std::mutex> lock(state_mutex_);
    return locked_game_;
}

std::string GameDetector::dominant_game_in_window(int window_seconds) const
{
    const uint64_t now_ms = GetTickCount64();
    const uint64_t window_ms = static_cast<uint64_t>(std::max(window_seconds, 5)) * 1000ULL;

    struct GameScore {
        uint64_t score = 0;
        uint64_t last_seen_ms = 0;
    };

    std::unordered_map<std::string, GameScore> scores;
    std::string fallback_locked;
    {
        std::lock_guard<std::mutex> lock(state_mutex_);
        fallback_locked = locked_game_.name;
        for (const auto& sample : timeline_) {
            if (sample.game_name.empty()) continue;
            if (now_ms >= sample.tick_ms && (now_ms - sample.tick_ms) > window_ms) continue;
            auto& entry = scores[sample.game_name];
            // Foreground ticks count 2 points, background-locked ticks count 1 point.
            entry.score += sample.foreground ? 2 : 1;
            if (sample.tick_ms > entry.last_seen_ms) {
                entry.last_seen_ms = sample.tick_ms;
            }
        }
    }

    if (scores.empty()) {
        return fallback_locked;
    }

    std::string best_game;
    uint64_t best_score = 0;
    uint64_t best_last_seen = 0;
    for (const auto& kv : scores) {
        if (kv.second.score > best_score ||
            (kv.second.score == best_score && kv.second.last_seen_ms > best_last_seen)) {
            best_game = kv.first;
            best_score = kv.second.score;
            best_last_seen = kv.second.last_seen_ms;
        }
    }
    return best_game;
}

std::string GameDetector::get_process_name_from_window(HWND hwnd)
{
    if (!hwnd) {
        return "";
    }

    DWORD process_id = 0;
    GetWindowThreadProcessId(hwnd, &process_id);
    if (process_id == 0) {
        return "";
    }

    const std::string full_path = get_process_full_path_utf8(process_id);
    if (!full_path.empty()) {
        return extract_exe_name(full_path);
    }
    return "";
}

bool GameDetector::is_window_fullscreen(HWND hwnd)
{
    if (!hwnd || !IsWindowVisible(hwnd) || IsIconic(hwnd)) {
        return false;
    }

    const LONG style = GetWindowLong(hwnd, GWL_STYLE);
    const bool has_caption = (style & WS_CAPTION) != 0;
    const bool is_popup = (style & WS_POPUP) != 0;

    RECT window_rect{};
    if (!GetWindowRect(hwnd, &window_rect)) {
        return false;
    }

    HMONITOR h_monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    MONITORINFO monitor_info = {};
    monitor_info.cbSize = sizeof(MONITORINFO);

    if (GetMonitorInfo(h_monitor, &monitor_info)) {
        const RECT& monitor_rect = monitor_info.rcMonitor;
        const bool covers_monitor = (
            window_rect.left <= monitor_rect.left &&
            window_rect.top <= monitor_rect.top &&
            window_rect.right >= monitor_rect.right &&
            window_rect.bottom >= monitor_rect.bottom
        );

        if (covers_monitor && !has_caption) {
            return true;
        }
    }

    if (IsZoomed(hwnd) && is_popup && !has_caption) {
        return true;
    }

    return false;
}

HWND GameDetector::get_foreground_window()
{
    return GetForegroundWindow();
}

bool GameDetector::is_known_game(const std::string& process_name) const
{
    if (!GameDatabase::instance().is_loaded()) {
        return false;
    }
    return GameDatabase::instance().find_game_by_process(process_name).has_value();
}

std::string GameDetector::sanitize_for_filename(const std::string& game_name)
{
    std::string result = game_name;
    std::replace(result.begin(), result.end(), ' ', '_');

    std::string invalid_chars = "<>:\"/\\|?*";
    for (char& c : result) {
        if (invalid_chars.find(c) != std::string::npos) {
            c = '_';
        }
    }
    size_t exe_pos = result.find(".exe");
    if (exe_pos != std::string::npos) {
        result.resize(exe_pos);
    }

    if (result.length() > 50) {
        result.resize(50);
    }

    return result;
}

} // namespace clipvault
