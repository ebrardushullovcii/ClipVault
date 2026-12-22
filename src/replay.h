#pragma once

#include <string>
#include <vector>
#include <functional>
#include <atomic>
#include <condition_variable>
#include <mutex>
#include "app_audio.h"
#include "obs_core.h"

// Forward declaration
struct obs_output;
typedef struct obs_output obs_output_t;

namespace clipvault {

class ReplayManager {
public:
    static ReplayManager& instance();

    // Initialize replay buffer
    bool initialize();
    void shutdown();

    // Start/stop the replay buffer
    bool start();
    void stop();
    // Stops at once and forgets what was recorded.
    void discard();

    // Save the current buffer to file
    bool save_clip();
    // Pausing keeps what is already in the buffer. Fails while a save is starting,
    // and resuming fails right after pausing; just try again a moment later.
    bool set_capture_paused(bool paused);
    bool is_paused() const { return capture_paused_; }
    // Call regularly: notices failed saves and a stuck encoder, and logs performance.
    void maintain();
    // Lets a save that is still being written finish.
    void wait_for_save(uint32_t timeout_ms);

    // Set the current game for the next save operation (thread-safe)
    void set_current_game(const std::string& game_name) {
        std::lock_guard<std::mutex> lock(current_game_mutex_);
        current_game_ = game_name;
    }
    // Get the current game (thread-safe, returns a copy)
    std::string current_game() const {
        std::lock_guard<std::mutex> lock(current_game_mutex_);
        return current_game_;
    }

    // Check status
    bool is_initialized() const { return initialized_; }
    bool is_active() const;
    bool is_stopped() const { return lifecycle_state() == LifecycleState::Inactive; }
    bool is_save_pending() const { return save_pending_.load(); }
    const std::string& last_error() const { return last_error_; }
    const std::string& last_saved_file() const { return last_saved_file_; }

    // Callback for when a save completes or fails. Can run on an OBS thread.
    using SaveCallback = std::function<void(const std::string& path, bool success)>;
    void set_save_callback(SaveCallback callback) { save_callback_ = callback; }

    // Acknowledge an accepted request without waiting for MP4 finalization.
    using SaveAcceptedCallback = std::function<void()>;
    void set_save_accepted_callback(SaveAcceptedCallback callback) { save_accepted_callback_ = callback; }

private:
    enum class LifecycleState {
        Inactive,
        Starting,
        Active,
        Stopping,
    };

    ReplayManager() = default;
    ~ReplayManager();

    ReplayManager(const ReplayManager&) = delete;
    ReplayManager& operator=(const ReplayManager&) = delete;

    obs_output_t* replay_output_ = nullptr;

    bool initialized_ = false;
    mutable std::mutex lifecycle_mutex_;
    std::condition_variable lifecycle_cv_;
    LifecycleState lifecycle_state_ = LifecycleState::Inactive;
    bool shutting_down_ = false;
    std::atomic<bool> save_pending_{false};
    std::string last_error_;
    bool capture_paused_ = false;
    uint64_t paused_at_ = 0;
    std::string last_saved_file_;
    std::string current_game_;  // Game name for next save operation (protected by mutex)
    std::vector<ClipAudioTrackSnapshot> pending_audio_tracks_; // Snapshot taken on save_clip()
    mutable std::mutex current_game_mutex_;
    SaveCallback save_callback_;
    SaveAcceptedCallback save_accepted_callback_;

    // Performance metrics
    uint64_t next_stats_ = 0;
    std::atomic<uint64_t> save_start_tick_{0};
    uint64_t save_stalled_since_ = 0;
    uint64_t next_encoder_check_ = 0;
    uint32_t encoded_frames_ = 0;
    int encoder_checks_without_frames_ = 0;
    std::atomic<uint64_t> started_at_{0};
    std::atomic<int> quick_failures_{0};

    struct PerformanceSnapshot {
        uint64_t tick_ms = 0;
        uint64_t process_cpu_100ns = 0;
        uint32_t rendered_frames = 0;
        uint32_t lagged_frames = 0;
        uint32_t video_frames = 0;
        uint32_t skipped_frames = 0;
        uint32_t encoded_frames = 0;
        int output_frames = 0;
    };

    PerformanceSnapshot previous_performance_snapshot_{};

    // Performance logging
    PerformanceSnapshot capture_performance_snapshot() const;
    void restart_performance_log();
    void log_performance_stats();
    void finish_save(const std::string& path);

    // Lifecycle helpers
    LifecycleState lifecycle_state() const;
    void set_lifecycle_state(LifecycleState state);
    static const char* lifecycle_state_name(LifecycleState state);
    void clear_save_pending(const char* context);

    // Signal callbacks
    static void on_replay_saved(void* data, calldata_t* calldata);
    static void on_replay_stopped(void* data, calldata_t* calldata);
};

} // namespace clipvault
