#pragma once

#include "config.h"
#include "obs_core.h"

#include <atomic>
#include <cstdint>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

namespace clipvault {

struct ClipAudioTrackSnapshot {
    int index = 0;               // 1-based MP4 track index (1..6)
    std::string id;              // "system", "microphone", "game", "voice", "music", "browser", ...
    std::string label;           // Display label for Editor sidebar (e.g. "VALORANT", "Voice Chat")
    std::string role;            // "system-backup", "microphone", "game", "custom"
    std::vector<std::string> apps; // Executables/app names heard or configured on this track
    bool has_audio = false;      // True if non-silent audio occurred in the clip window
    bool enabled = true;         // Initial editor enabled state
    bool muted = false;          // Initial editor muted state
    double volume = 1.0;         // Initial editor volume
};

class AppAudioTrackSlot;

class AppAudioManager {
public:
    static AppAudioManager& instance();

    // Initializes per-app OBS audio sources if capture_mode == "per_app" and OS supports loopback.
    bool initialize();

    // Stops all loopback streams and cleanly detaches/releases OBS sources.
    void shutdown();

    // Re-evaluates running processes, active audio sessions, and locked game to update targets.
    void sync_routes();

    // Returns true if per-app tracks are active in the current session.
    bool is_active() const { return active_.load(); }

    // Number of active per-app OBS audio tracks (0..4).
    size_t slot_count() const;

    // True if a new audio session notification arrived since last sync_routes().
    bool consume_session_dirty() { return sessions_dirty_.exchange(false); }

    // Snapshot all 2..6 tracks for writing into clips-metadata/<clip>.json on F9 save.
    std::vector<ClipAudioTrackSnapshot> snapshot_clip_tracks(
        int window_seconds,
        const std::string& dominant_game) const;

private:
    AppAudioManager() = default;
    ~AppAudioManager();

    AppAudioManager(const AppAudioManager&) = delete;
    AppAudioManager& operator=(const AppAudioManager&) = delete;

    void start_session_watcher();
    void stop_session_watcher();

    std::atomic<bool> active_{false};
    std::atomic<bool> sessions_dirty_{false};
    mutable std::mutex slots_mutex_;
    std::vector<std::unique_ptr<AppAudioTrackSlot>> slots_;

    // COM session watcher state (kept opaque to avoid pulling COM headers into app_audio.h)
    struct SessionWatcherState;
    std::unique_ptr<SessionWatcherState> watcher_;
};

// Standalone JSON generator for `ClipVault.exe --list-audio-apps` (does not initialize OBS).
std::string build_list_audio_apps_json();

} // namespace clipvault
