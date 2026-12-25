#include "replay.h"
#include "app_audio.h"
#include "crash_recovery.h"
#include "logger.h"
#include "config.h"
#include "encoder.h"
#include "capture.h"
#include "json.hpp"
#include "game_detector.h"
#include "paths.h"

#include <windows.h>
#include <psapi.h>
#include <algorithm>
#include <chrono>
#include <iomanip>
#include <sstream>
#include <filesystem>
#include <fstream>

namespace clipvault {

namespace {

constexpr uint64_t kStatsIntervalMs = 60000;
constexpr uint64_t kEncoderCheckMs = 2000;
constexpr int kEncoderChecksWithoutFrames = 5;
// An encoder can start fine and then fail over and over.
constexpr uint64_t kQuickFailureMs = 30000;
constexpr int kQuickFailuresPerEncoder = 2;
// A save starts within a moment and OBS stays silent when it fails.
constexpr uint64_t kSaveStallMs = 5000;
// When a pause begins and ends within one audio packet (21 ms), OBS misses its
// end and that audio track stays silent for good, which stalls the whole buffer.
constexpr uint64_t kShortestPauseMs = 100;
constexpr auto kStopTimeout = std::chrono::seconds(3);

// Enough for a long clip in high quality.
bool has_room(const std::string& folder)
{
    ULARGE_INTEGER available{};
    return !GetDiskFreeSpaceExW(paths::to_wide(folder).c_str(), &available, nullptr, nullptr) ||
        available.QuadPart >= 1024ULL * 1024 * 1024;
}

bool is_usable_folder(const std::string& folder)
{
    if (!paths::ensure_directory(folder)) return false;
    const std::wstring probe = paths::to_wide(folder + "\\.clipvault-write-test");
    const HANDLE file = CreateFileW(probe.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS,
        FILE_ATTRIBUTE_HIDDEN | FILE_FLAG_DELETE_ON_CLOSE, nullptr);
    if (file == INVALID_HANDLE_VALUE) return false;
    CloseHandle(file);
    return true;
}

} // namespace

static bool apply_clip_tag_and_metadata(
    const std::string& original_path,
    const std::string& output_dir,
    const std::string& current_game,
    const std::vector<ClipAudioTrackSnapshot>& audio_tracks,
    std::string& out_final_path)
{
    const bool has_per_app_tracks = audio_tracks.size() > 2;
    if (current_game.empty() && !has_per_app_tracks) {
        return false;
    }

    try {
        std::filesystem::path fspath = paths::to_wide(original_path);
        std::filesystem::path final_path = fspath;

        if (!current_game.empty()) {
            std::string sanitized_game = GameDetector::sanitize_for_filename(current_game);
            if (!sanitized_game.empty()) {
                std::filesystem::path new_path = fspath.parent_path() /
                    (fspath.stem().wstring() + L"_" + paths::to_wide(sanitized_game) + fspath.extension().wstring());

                // Antivirus can hold a new file for a moment. The name is cosmetic; the tag below is not.
                std::error_code error;
                std::filesystem::rename(fspath, new_path, error);
                if (error) LOG_WARNING("[GAME_TAG] Could not rename the clip: " + error.message());
                else final_path = new_path;
            }
        }
        out_final_path = paths::to_utf8(final_path.wstring());

        const std::filesystem::path metadata_dir = paths::to_wide(output_dir + "\\clips-metadata");
        std::filesystem::create_directories(metadata_dir);
        const std::filesystem::path metadata_path = metadata_dir / (final_path.stem().wstring() + L".json");

        auto now_utc = std::chrono::system_clock::now();
        auto time_utc = std::chrono::system_clock::to_time_t(now_utc);
        std::stringstream ts;
        ts << std::put_time(std::gmtime(&time_utc), "%Y-%m-%dT%H:%M:%S.000Z");

        nlohmann::json metadata = {
            {"favorite", false},
            {"tags", nlohmann::json::array()},
            {"playheadPosition", 0},
            {"lastModified", ts.str()}
        };

        if (!current_game.empty()) {
            metadata["game"] = current_game;
        }

        if (has_per_app_tracks) {
            bool any_per_app_audio = false;
            nlohmann::json tracks_json = nlohmann::json::array();
            for (const auto& t : audio_tracks) {
                if ((t.role == "game" || t.role == "custom") && t.has_audio) {
                    any_per_app_audio = true;
                }
                nlohmann::json entry = {
                    {"index", t.index},
                    {"id", t.id},
                    {"label", t.label},
                    {"role", t.role},
                    {"hasAudio", t.has_audio},
                    {"enabled", t.enabled},
                    {"muted", t.muted},
                    {"volume", t.volume}
                };
                if (!t.apps.empty()) {
                    entry["apps"] = t.apps;
                }
                tracks_json.push_back(std::move(entry));
            }

            const auto& t1 = audio_tracks[0];
            const auto& t2 = audio_tracks[1];
            metadata["audio"] = {
                {"mode", any_per_app_audio ? "per-app" : "system-backup"},
                {"track1", {{"enabled", t1.enabled}, {"muted", t1.muted}, {"volume", t1.volume}}},
                {"track2", {{"enabled", t2.enabled}, {"muted", t2.muted}, {"volume", t2.volume}}},
                {"tracks", std::move(tracks_json)}
            };
        } else {
            metadata["audio"] = {
                {"track1", true},
                {"track2", true}
            };
        }

        std::ofstream metadata_file(metadata_path);
        if (metadata_file.is_open()) {
            metadata_file << metadata.dump(2) << "\n";
            metadata_file.close();
            return true;
        }
        LOG_WARNING("[GAME_TAG] Failed to open metadata file for writing: " + paths::to_utf8(metadata_path.wstring()));
        return false;
    } catch (const std::exception& e) {
        LOG_WARNING("[GAME_TAG] Failed to apply clip tag and metadata: " + std::string(e.what()));
        return false;
    }
}

ReplayManager& ReplayManager::instance()
{
    static ReplayManager instance;
    return instance;
}

bool ReplayManager::is_active() const
{
    return lifecycle_state() == LifecycleState::Active;
}

ReplayManager::LifecycleState ReplayManager::lifecycle_state() const
{
    std::lock_guard<std::mutex> lock(lifecycle_mutex_);
    return lifecycle_state_;
}

void ReplayManager::set_lifecycle_state(LifecycleState state)
{
    {
        std::lock_guard<std::mutex> lock(lifecycle_mutex_);
        lifecycle_state_ = state;
    }
    lifecycle_cv_.notify_all();
}

const char* ReplayManager::lifecycle_state_name(LifecycleState state)
{
    switch (state) {
    case LifecycleState::Inactive:
        return "Inactive";
    case LifecycleState::Starting:
        return "Starting";
    case LifecycleState::Active:
        return "Active";
    case LifecycleState::Stopping:
        return "Stopping";
    default:
        return "Unknown";
    }
}

void ReplayManager::clear_save_pending(const char* context)
{
    const bool was_pending = save_pending_.exchange(false);
    if (!was_pending) {
        return;
    }

    if (context && *context) {
        LOG_INFO("[REPLAY] save_pending set to FALSE (" + std::string(context) + ")");
    } else {
        LOG_INFO("[REPLAY] save_pending set to FALSE");
    }
}

ReplayManager::~ReplayManager()
{
    shutdown();
}

bool ReplayManager::initialize()
{
    if (initialized_) {
        LOG_WARNING("[REPLAY] Already initialized");
        return true;
    }

    LOG_INFO("[REPLAY] ==========================================");
    LOG_INFO("[REPLAY] INITIALIZING REPLAY BUFFER");
    LOG_INFO("[REPLAY] ==========================================");

    const auto& config = ConfigManager::instance();
    std::string output_path = config.output_path();
    int buffer_seconds = config.buffer_seconds();

    LOG_INFO("[REPLAY] Configuration:");
    LOG_INFO("  Buffer Duration: " + std::to_string(buffer_seconds) + " seconds");
    LOG_INFO("  Output Directory: " + output_path);
    LOG_INFO("  Max Size: 4096 MB (4GB)");

    // Convert backslashes to forward slashes for OBS compatibility
    for (char& c : output_path) {
        if (c == '\\') c = '/';
    }

    // Create settings for replay buffer
    LOG_INFO("[REPLAY] Creating replay buffer output...");
    obs_data_t* settings = obs_api::data_create();
    obs_api::data_set_int(settings, "max_time_sec", buffer_seconds);
    obs_api::data_set_int(settings, "max_size_mb", 4096);
    obs_api::data_set_string(settings, "directory", output_path.c_str());
    obs_api::data_set_string(settings, "format", "%CCYY-%MM-%DD_%hh-%mm-%ss");
    obs_api::data_set_string(settings, "extension", "mp4");

    // Create replay buffer output
    replay_output_ = obs_api::output_create("replay_buffer", "replay_buffer", settings, nullptr);
    obs_api::data_release(settings);

    if (!replay_output_) {
        last_error_ = "Failed to create replay buffer output";
        LOG_ERROR("[REPLAY] " + last_error_);
        return false;
    }
    LOG_INFO("[REPLAY] Output object created successfully");

    // Connect encoders (contiguous 0..N-1 for obs-ffmpeg-mux)
    auto& encoder = EncoderManager::instance();
    obs_encoder_t* video_enc = encoder.get_video_encoder();
    const size_t audio_count = encoder.audio_encoder_count();

    LOG_INFO("[REPLAY] Connecting encoders...");
    LOG_INFO("  Video encoder: " + std::string(video_enc ? "VALID" : "NULL"));
    LOG_INFO("  Audio encoders: " + std::to_string(audio_count));

    if (!video_enc) {
        last_error_ = "Video encoder is NULL";
        LOG_ERROR("[REPLAY] CRITICAL: " + last_error_);
        obs_api::output_release(replay_output_);
        replay_output_ = nullptr;
        return false;
    }

    obs_api::output_set_video_encoder(replay_output_, video_enc);
    LOG_INFO("[REPLAY] Video encoder connected");

    // CaptureManager already connects this source to OBS's global video mix.
    // Replay outputs consume the encoder's video mix; OBS 31 has no
    // per-output video-source setter.
    auto& capture = CaptureManager::instance();
    obs_source_t* output_source = capture.get_output_source();
    if (output_source) {
        LOG_INFO("[REPLAY] Capture source is connected to the OBS video mix");
    } else {
        LOG_WARNING("[REPLAY] WARNING: Video output source is NULL - black video likely!");
        LOG_WARNING("[REPLAY]   Make sure capture sources were initialized before replay buffer");
    }

    uint32_t mixer_mask = 0;
    for (size_t i = 0; i < audio_count && i < 6; ++i) {
        obs_encoder_t* aenc = encoder.get_audio_encoder(i);
        if (!aenc) break;
        obs_api::output_set_audio_encoder(replay_output_, aenc, i);
        mixer_mask |= (1u << static_cast<uint32_t>(i));
        LOG_INFO("[REPLAY] Audio encoder " + std::to_string(i + 1) + " connected to track index " + std::to_string(i));
    }

    if (mixer_mask == 0) mixer_mask = 0x03;
    char mixer_hex[16];
    std::snprintf(mixer_hex, sizeof(mixer_hex), "0x%02X", mixer_mask);
    LOG_INFO("[REPLAY] Enabling audio mixer bitmask: " + std::string(mixer_hex));
    obs_api::output_set_mixers(replay_output_, mixer_mask);

    // Connect signals for save notification
    LOG_INFO("[REPLAY] Connecting signal handlers...");
    signal_handler_t* handler = obs_api::output_get_signal_handler(replay_output_);
    if (handler) {
        LOG_INFO("[REPLAY] Signal handler obtained");
        obs_api::signal_handler_connect(handler, "saved", on_replay_saved, this);
        obs_api::signal_handler_connect(handler, "stop", on_replay_stopped, this);
        LOG_INFO("[REPLAY] Signals connected: 'saved', 'stop'");
    } else {
        LOG_ERROR("[REPLAY] CRITICAL: Failed to get signal handler!");
    }

    {
        std::lock_guard<std::mutex> lock(lifecycle_mutex_);
        shutting_down_ = false;
        lifecycle_state_ = LifecycleState::Inactive;
    }
    initialized_ = true;
    LOG_INFO("[REPLAY] ==========================================");
    LOG_INFO("[REPLAY] REPLAY BUFFER INITIALIZED SUCCESSFULLY");
    LOG_INFO("[REPLAY] ==========================================");

    return true;
}

void ReplayManager::shutdown()
{
    if (!initialized_) {
        return;
    }

    LOG_INFO("[REPLAY] ==========================================");
    LOG_INFO("[REPLAY] SHUTTING DOWN REPLAY BUFFER");
    LOG_INFO("[REPLAY] ==========================================");

    {
        std::lock_guard<std::mutex> lock(lifecycle_mutex_);
        shutting_down_ = true;
    }

    while (true) {
        LifecycleState state = LifecycleState::Inactive;
        {
            std::unique_lock<std::mutex> lock(lifecycle_mutex_);
            const auto settled = [this]() {
                return lifecycle_state_ != LifecycleState::Starting &&
                       lifecycle_state_ != LifecycleState::Stopping;
            };
            if (!lifecycle_cv_.wait_for(lock, kStopTimeout, settled)) {
                LOG_WARNING("[REPLAY] The buffer did not stop in time; ending it now");
                lock.unlock();
                obs_api::output_force_stop(replay_output_);
                lock.lock();
                if (!lifecycle_cv_.wait_for(lock, kStopTimeout, settled)) break;
            }
            state = lifecycle_state_;
        }

        if (state != LifecycleState::Active) {
            break;
        }

        LOG_INFO("[REPLAY] Stopping active buffer...");
        stop();
    }

    clear_save_pending("shutdown");

    if (replay_output_) {
        LOG_INFO("[REPLAY] Releasing output object...");
        obs_api::output_release(replay_output_);
        replay_output_ = nullptr;
        LOG_INFO("[REPLAY] Output released");
    }

    set_lifecycle_state(LifecycleState::Inactive);
    initialized_ = false;
    capture_paused_ = false;
    LOG_INFO("[REPLAY] Shutdown complete");
}

bool ReplayManager::start()
{
    if (!initialized_) {
        last_error_ = "Replay buffer not initialized";
        LOG_ERROR("[REPLAY] " + last_error_);
        return false;
    }

    {
        std::lock_guard<std::mutex> lock(lifecycle_mutex_);
        if (lifecycle_state_ == LifecycleState::Active) {
            LOG_WARNING("[REPLAY] Already active, skipping start");
            return true;
        }
        if (shutting_down_) {
            last_error_ = "Replay buffer is shutting down";
            LOG_WARNING("[REPLAY] " + last_error_);
            return false;
        }
        if (lifecycle_state_ == LifecycleState::Starting ||
            lifecycle_state_ == LifecycleState::Stopping) {
            last_error_ =
                "Replay buffer lifecycle busy (" + std::string(lifecycle_state_name(lifecycle_state_)) + ")";
            LOG_WARNING("[REPLAY] " + last_error_);
            return false;
        }
        lifecycle_state_ = LifecycleState::Starting;
    }

    LOG_INFO("[REPLAY] ==========================================");
    LOG_INFO("[REPLAY] STARTING REPLAY BUFFER");
    LOG_INFO("[REPLAY] ==========================================");

    const std::string output_path = ConfigManager::instance().output_path();
    LOG_INFO("[REPLAY] Output directory: " + output_path);
    if (!paths::ensure_directory(output_path)) LOG_WARNING("[REPLAY] Clips folder is not available right now");

    // Log with forward slashes (what OBS uses)
    std::string output_path_fwd = output_path;
    for (char& c : output_path_fwd) {
        if (c == '\\') c = '/';
    }

    // Debug: Log complete output state before starting
    LOG_INFO("[REPLAY] Pre-start diagnostics:");
    obs_api::debug_log_output_state(replay_output_, "Before Start");

    capture_paused_ = false; // OBS clears its pause state when stopping output.
    auto& encoder = EncoderManager::instance();
    if (quick_failures_ >= kQuickFailuresPerEncoder) {
        quick_failures_ = 0;
        // OBS ignores a new encoder while it still winds down the old one.
        for (int i = 0; i < 50 && obs_api::output_active(replay_output_); ++i) Sleep(20);
        if (encoder.try_next_encoder()) obs_api::output_set_video_encoder(replay_output_, encoder.get_video_encoder());
    }
    LOG_INFO("[REPLAY] Calling obs_output_start()...");
    if (!obs_api::output_start(replay_output_)) {
        LOG_WARNING("[REPLAY] Initial start failed, attempting encoder fallback...");

        bool started = false;
        while (!started && encoder.try_next_encoder()) {
            obs_api::output_set_video_encoder(replay_output_, encoder.get_video_encoder());
            LOG_INFO("[REPLAY] Retrying start with " + encoder.encoder_name() + "...");
            started = obs_api::output_start(replay_output_);
        }

        if (!started) {
            const char* obs_error = obs_api::output_get_last_error(replay_output_);
            last_error_ = "Failed to start replay buffer";
            if (obs_error) {
                last_error_ += std::string(": ") + obs_error;
            }
            LOG_ERROR("[REPLAY] CRITICAL: " + last_error_);
            LOG_ERROR("[REPLAY] Output path: " + output_path_fwd);

            obs_api::debug_log_output_state(replay_output_, "After Start Failed");
            set_lifecycle_state(LifecycleState::Inactive);
            return false;
        }
    }

    started_at_ = GetTickCount64();
    set_lifecycle_state(LifecycleState::Active);

    restart_performance_log();

    LOG_INFO("[REPLAY] ==========================================");
    LOG_INFO("[REPLAY] STARTED SUCCESSFULLY");
    LOG_INFO("[REPLAY] Status: RECORDING TO MEMORY");
    LOG_INFO("[REPLAY] ==========================================");

    return true;
}

void ReplayManager::stop()
{
    {
        std::lock_guard<std::mutex> lock(lifecycle_mutex_);
        if (lifecycle_state_ != LifecycleState::Active) {
            LOG_WARNING("[REPLAY] Stop called while lifecycle state is " +
                        std::string(lifecycle_state_name(lifecycle_state_)));
            return;
        }
        lifecycle_state_ = LifecycleState::Stopping;
    }

    LOG_INFO("[REPLAY] Stopping replay buffer...");
    // OBS finishes stopping with the next packet, and a paused encoder sends none.
    if (capture_paused_) {
        const uint64_t paused_for = GetTickCount64() - paused_at_;
        if (paused_for < kShortestPauseMs) Sleep(static_cast<DWORD>(kShortestPauseMs - paused_for));
        obs_api::output_pause(replay_output_, false);
        capture_paused_ = false;
    }
    obs_api::output_stop(replay_output_);
    LOG_INFO("[REPLAY] Stop requested; waiting for callback...");
}

void ReplayManager::discard()
{
    {
        std::lock_guard<std::mutex> lock(lifecycle_mutex_);
        if (lifecycle_state_ != LifecycleState::Active) return;
        lifecycle_state_ = LifecycleState::Stopping;
    }
    obs_api::output_force_stop(replay_output_);
}

bool ReplayManager::set_capture_paused(bool paused)
{
    if (paused == capture_paused_) return true;
    if (paused && is_save_pending()) return false; // Finish an already requested save first.
    if (!paused && GetTickCount64() - paused_at_ < kShortestPauseMs) return false;
    if (!obs_api::output_pause(replay_output_, paused)) {
        LOG_WARNING("Could not change capture pause state");
        return false;
    }
    capture_paused_ = paused;
    if (paused) paused_at_ = GetTickCount64();
    LOG_INFO(paused ? "Replay paused" : "Replay resumed");
    return true;
}

bool ReplayManager::save_clip()
{
    const auto& config = ConfigManager::instance();
    if (!is_active() || capture_paused_ || !CaptureManager::instance().has_video()) {
        last_error_ = config.video().capture_target == "game"
            ? "Open or restore a supported game and wait for capture to start before saving a clip"
            : "Nothing is being recorded right now. Restore the selected window or display first";
        LOG_WARNING("[REPLAY] " + last_error_);
        return false;
    }

    // Atomically claim the right to start a save.
    bool expected_save_pending = false;
    if (!save_pending_.compare_exchange_strong(expected_save_pending, true)) {
        last_error_ = "The previous clip is still being saved";
        LOG_WARNING("[REPLAY] " + last_error_);
        return false;
    }

    // Keep the moment even if the clips folder is on a drive that is gone or full.
    std::string folder = config.output_path();
    const bool usable = is_usable_folder(folder);
    if (!usable || !has_room(folder)) {
        LOG_WARNING("[REPLAY] Clips folder is " + std::string(usable ? "almost full: " : "not available: ") + folder);
        const std::string other = default_clips_path();
        if (is_usable_folder(other) && (!usable || has_room(other))) {
            folder = other;
        } else if (!usable) {
            clear_save_pending("no usable folder");
            last_error_ = "The clips folder is not available: " + config.output_path();
            return false;
        }
    }
    std::replace(folder.begin(), folder.end(), '\\', '/');
    obs_api::replay_set_directory(replay_output_, folder);

    // Snapshot per-app track activity right at save trigger time so the activity window
    // reflects the clip buffer rather than whatever happens while OBS finishes writing.
    {
        std::string game_for_save = current_game();
        auto track_snapshot = AppAudioManager::instance().is_active()
            ? AppAudioManager::instance().snapshot_clip_tracks(config.buffer_seconds(), game_for_save)
            : std::vector<ClipAudioTrackSnapshot>{};
        std::lock_guard<std::mutex> lock(current_game_mutex_);
        pending_audio_tracks_ = std::move(track_snapshot);
    }

    save_start_tick_ = GetTickCount64();
    save_stalled_since_ = 0;
    if (!obs_api::replay_save(replay_output_)) {
        clear_save_pending("save request failed");
        last_error_ = "OBS did not accept the save request";
        LOG_ERROR("[REPLAY] " + last_error_);
        return false;
    }
    if (save_accepted_callback_) save_accepted_callback_();
    LOG_INFO("[REPLAY] Save started");
    return true;
}

void ReplayManager::maintain()
{
    const uint64_t now = GetTickCount64();
    if (is_active() && now >= next_stats_) {
        next_stats_ = now + kStatsIntervalMs;
        log_performance_stats();
    }

    // A graphics driver can get stuck without reporting any error.
    if (now >= next_encoder_check_) {
        next_encoder_check_ = now + kEncoderCheckMs;
        const uint32_t frames = obs_api::encoder_get_encoded_frames(EncoderManager::instance().get_video_encoder());
        const bool stuck = is_active() && !capture_paused_ && frames == encoded_frames_;
        encoder_checks_without_frames_ = stuck ? encoder_checks_without_frames_ + 1 : 0;
        encoded_frames_ = frames;
        if (encoder_checks_without_frames_ >= kEncoderChecksWithoutFrames) recover_from_hang("The video encoder");
    }

    // OBS reports only clips that were written. If nothing is being written and
    // no result arrived, the save failed; without this every later one would be
    // turned away as "still being saved".
    if (!save_pending_ || now - save_start_tick_ < kSaveStallMs) return;
    if (obs_api::replay_last_path(replay_output_).empty()) {
        save_stalled_since_ = 0;
        return;
    }
    if (!save_stalled_since_) save_stalled_since_ = now;
    if (now - save_stalled_since_ < 1000) return;
    LOG_ERROR("[REPLAY] The clip could not be written");
    clear_save_pending("save failed");
    if (save_callback_) save_callback_("", false);
}

void ReplayManager::wait_for_save(uint32_t timeout_ms)
{
    const uint64_t deadline = GetTickCount64() + timeout_ms;
    while (save_pending_ && GetTickCount64() < deadline) Sleep(20);
}

void ReplayManager::on_replay_saved(void* data, calldata_t*)
{
    auto* self = static_cast<ReplayManager*>(data);
    self->finish_save(obs_api::replay_last_path(self->replay_output_));
}

void ReplayManager::finish_save(const std::string& path)
{
    std::error_code error;
    const std::filesystem::path file = paths::to_wide(path);
    const auto size = path.empty() ? 0 : std::filesystem::file_size(file, error);
    if (path.empty() || error || size == 0) {
        LOG_ERROR("[REPLAY] The saved clip is missing or empty: " + path);
        clear_save_pending("save failed");
        if (save_callback_) save_callback_("", false);
        return;
    }
    LOG_INFO("[REPLAY] Saved " + path + " (" + std::to_string(size / 1024 / 1024) + " MB) in " +
        std::to_string(GetTickCount64() - save_start_tick_) + " ms");
    last_saved_file_ = path;

    std::string game;
    std::vector<ClipAudioTrackSnapshot> audio_tracks;
    {
        std::lock_guard<std::mutex> lock(current_game_mutex_);
        game = current_game_;
        audio_tracks = pending_audio_tracks_;
    }
    std::string final_path;
    apply_clip_tag_and_metadata(path, paths::to_utf8(file.parent_path().wstring()), game, audio_tracks, final_path);
    if (!final_path.empty()) last_saved_file_ = final_path;

    clear_save_pending("save completed");
    if (save_callback_) save_callback_(last_saved_file_, true);
}

void ReplayManager::on_replay_stopped(void* data, calldata_t*)
{
    auto* self = static_cast<ReplayManager*>(data);
    const bool expected = self->lifecycle_state() == LifecycleState::Stopping;
    const char* reason = obs_api::output_get_last_error(self->replay_output_);
    LOG_INFO("[REPLAY] Buffer stopped" + std::string(expected ? "" : " by itself") + (reason ? std::string(": ") + reason : ""));
    if (!expected) self->quick_failures_ = GetTickCount64() - self->started_at_ < kQuickFailureMs ? self->quick_failures_ + 1 : 0;
    const bool lost_save = self->save_pending_;
    self->set_lifecycle_state(LifecycleState::Inactive);
    self->clear_save_pending("replay stopped");
    if (lost_save && self->save_callback_) self->save_callback_("", false);
}

void ReplayManager::restart_performance_log()
{
    next_stats_ = GetTickCount64() + kStatsIntervalMs;
    previous_performance_snapshot_ = capture_performance_snapshot();
}

ReplayManager::PerformanceSnapshot ReplayManager::capture_performance_snapshot() const
{
    PerformanceSnapshot snapshot;
    snapshot.tick_ms = GetTickCount64();

    FILETIME creation_time{};
    FILETIME exit_time{};
    FILETIME kernel_time{};
    FILETIME user_time{};
    if (GetProcessTimes(
            GetCurrentProcess(),
            &creation_time,
            &exit_time,
            &kernel_time,
            &user_time)) {
        ULARGE_INTEGER kernel{};
        kernel.LowPart = kernel_time.dwLowDateTime;
        kernel.HighPart = kernel_time.dwHighDateTime;
        ULARGE_INTEGER user{};
        user.LowPart = user_time.dwLowDateTime;
        user.HighPart = user_time.dwHighDateTime;
        snapshot.process_cpu_100ns = kernel.QuadPart + user.QuadPart;
    }

    video_t* video = obs_api::get_video();
    snapshot.rendered_frames = obs_api::get_total_frames();
    snapshot.lagged_frames = obs_api::get_lagged_frames();
    snapshot.video_frames = obs_api::video_output_get_total_frames(video);
    snapshot.skipped_frames = obs_api::video_output_get_skipped_frames(video);
    snapshot.encoded_frames = obs_api::encoder_get_encoded_frames(
        EncoderManager::instance().get_video_encoder());
    snapshot.output_frames = obs_api::output_get_total_frames(replay_output_);
    return snapshot;
}

void ReplayManager::log_performance_stats()
{
    if (!is_active() || !replay_output_) {
        return;
    }

    const PerformanceSnapshot current = capture_performance_snapshot();
    const PerformanceSnapshot previous = previous_performance_snapshot_;
    previous_performance_snapshot_ = current;

    const double interval_seconds = current.tick_ms > previous.tick_ms
        ? static_cast<double>(current.tick_ms - previous.tick_ms) / 1000.0
        : 0.0;
    if (interval_seconds <= 0.0) {
        return;
    }

    const auto delta_u32 = [](uint32_t value, uint32_t baseline) {
        return value >= baseline ? value - baseline : 0U;
    };
    const auto delta_u64 = [](uint64_t value, uint64_t baseline) {
        return value >= baseline ? value - baseline : 0ULL;
    };

    const uint32_t rendered_delta = delta_u32(current.rendered_frames, previous.rendered_frames);
    const uint32_t lagged_delta = delta_u32(current.lagged_frames, previous.lagged_frames);
    const uint32_t video_delta = delta_u32(current.video_frames, previous.video_frames);
    const uint32_t skipped_delta = delta_u32(current.skipped_frames, previous.skipped_frames);
    const uint32_t encoded_delta = delta_u32(current.encoded_frames, previous.encoded_frames);
    const int output_delta = current.output_frames >= previous.output_frames
        ? current.output_frames - previous.output_frames
        : 0;
    const uint64_t cpu_delta = delta_u64(current.process_cpu_100ns, previous.process_cpu_100ns);

    const double render_lag_percent = rendered_delta
        ? static_cast<double>(lagged_delta) * 100.0 / static_cast<double>(rendered_delta)
        : 0.0;
    const double encode_skip_percent = video_delta
        ? static_cast<double>(skipped_delta) * 100.0 / static_cast<double>(video_delta)
        : 0.0;
    const double encoder_fps = static_cast<double>(encoded_delta) / interval_seconds;
    const double output_fps = static_cast<double>(output_delta) / interval_seconds;
    SYSTEM_INFO system_info{};
    GetSystemInfo(&system_info);
    const DWORD processor_count = system_info.dwNumberOfProcessors > 0
        ? system_info.dwNumberOfProcessors
        : 1;
    const double cpu_percent = static_cast<double>(cpu_delta) / 10000000.0 /
        interval_seconds / static_cast<double>(processor_count) * 100.0;

    uint64_t working_set_mb = 0;
    uint64_t private_mb = 0;
    PROCESS_MEMORY_COUNTERS_EX memory{};
    if (GetProcessMemoryInfo(
            GetCurrentProcess(),
            reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&memory),
            sizeof(memory))) {
        working_set_mb = memory.WorkingSetSize / (1024 * 1024);
        private_mb = memory.PrivateUsage / (1024 * 1024);
    }

    auto& capture = CaptureManager::instance();
    obs_source_t* source = capture.get_video_source();
    const uint32_t source_width = obs_api::source_get_width(source);
    const uint32_t source_height = obs_api::source_get_height(source);

    std::ostringstream sample;
    sample << std::fixed << std::setprecision(3)
           << "[PERF_SAMPLE] interval_s=" << interval_seconds
           << " active_fps=" << obs_api::get_active_fps()
           << " render_ms=" << static_cast<double>(obs_api::get_average_frame_time_ns()) / 1000000.0
           << " rendered=" << rendered_delta
           << " lagged=" << lagged_delta
           << " render_lag_pct=" << render_lag_percent
           << " video_frames=" << video_delta
           << " skipped=" << skipped_delta
           << " encode_skip_pct=" << encode_skip_percent
           << " encoded=" << encoded_delta
           << " encoder_fps=" << encoder_fps
           << " output_frames=" << output_delta
           << " output_fps=" << output_fps
           << " cpu_pct=" << cpu_percent
           << " working_set_mb=" << working_set_mb
           << " private_mb=" << private_mb
           << " source=" << source_width << "x" << source_height;
    LOG_INFO(sample.str());
}

} // namespace clipvault
