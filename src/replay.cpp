#include "replay.h"
#include "app_audio.h"
#include "logger.h"
#include "config.h"
#include "encoder.h"
#include "capture.h"
#include "json.hpp"
#include <iostream>
#include "game_detector.h"

#include <windows.h>
#include <psapi.h>
#include <chrono>
#include <iomanip>
#include <sstream>
#include <filesystem>
#include <fstream>

namespace clipvault {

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
        std::filesystem::path fspath(original_path);
        std::filesystem::path final_path = fspath;

        if (!current_game.empty()) {
            std::string sanitized_game = GameDetector::sanitize_for_filename(current_game);
            std::filesystem::path new_path = fspath.parent_path() /
                (fspath.stem().string() + "_" + sanitized_game + fspath.extension().string());

            std::filesystem::rename(fspath, new_path);
            final_path = new_path;
        }
        out_final_path = final_path.string();

        std::string metadata_dir = output_dir + "\\clips-metadata";
        std::filesystem::create_directories(metadata_dir);
        std::filesystem::path metadata_path = std::filesystem::path(metadata_dir) /
            (final_path.stem().string() + ".json");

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
        LOG_WARNING("[GAME_TAG] Failed to open metadata file for writing: " + metadata_path.string());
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
            lifecycle_cv_.wait(lock, [this]() {
                return lifecycle_state_ != LifecycleState::Starting &&
                       lifecycle_state_ != LifecycleState::Stopping;
            });
            state = lifecycle_state_;
        }

        if (state != LifecycleState::Active) {
            break;
        }

        LOG_INFO("[REPLAY] Stopping active buffer...");
        stop();
    }

    // Ensure render thread is stopped (safety check)
    if (render_thread_running_.load()) {
        LOG_WARNING("[REPLAY] Render thread still running, stopping...");
        stop_render_thread();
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

    // Create output directory if it doesn't exist
    std::string output_path = ConfigManager::instance().output_path();
    LOG_INFO("[REPLAY] Output directory: " + output_path);
    
    // Ensure directory exists with full path creation
    std::string::size_type pos = 0;
    while ((pos = output_path.find('\\', pos + 1)) != std::string::npos) {
        std::string subdir = output_path.substr(0, pos);
        if (!subdir.empty()) {
            CreateDirectoryA(subdir.c_str(), nullptr);
        }
    }
    // Create the final directory
    BOOL dir_created = CreateDirectoryA(output_path.c_str(), nullptr);
    DWORD dir_error = GetLastError();
    if (dir_created) {
        LOG_INFO("[REPLAY] Output directory created");
    } else if (dir_error == ERROR_ALREADY_EXISTS) {
        LOG_INFO("[REPLAY] Output directory already exists");
    } else {
        LOG_WARNING("[REPLAY] Failed to create directory (error: " + std::to_string(dir_error) + ")");
    }

    // Log with forward slashes (what OBS uses)
    std::string output_path_fwd = output_path;
    for (char& c : output_path_fwd) {
        if (c == '\\') c = '/';
    }

    // Debug: Log complete output state before starting
    LOG_INFO("[REPLAY] Pre-start diagnostics:");
    obs_api::debug_log_output_state(replay_output_, "Before Start");

    capture_paused_ = false; // OBS clears its pause state when stopping output.
    LOG_INFO("[REPLAY] Calling obs_output_start()...");
    if (!obs_api::output_start(replay_output_)) {
        LOG_WARNING("[REPLAY] Initial start failed, attempting encoder fallback...");

        // Try other NVENC encoders first before falling back to x264
        auto& encoder = EncoderManager::instance();
        bool nvenc_success = false;

        if (encoder.is_using_nvenc()) {
            LOG_INFO("[REPLAY] Current encoder is NVENC, trying other NVENC variants first...");
            while (encoder.try_next_nvenc_encoder()) {
                LOG_INFO("[REPLAY] Reconnecting new NVENC encoder...");
                obs_api::output_set_video_encoder(replay_output_, encoder.get_video_encoder());

                LOG_INFO("[REPLAY] Retrying start with " + encoder.encoder_name() + "...");
                if (obs_api::output_start(replay_output_)) {
                    set_lifecycle_state(LifecycleState::Active);
                    start_render_thread();
                    LOG_INFO("[REPLAY] ==========================================");
                    LOG_INFO("[REPLAY] STARTED WITH " + encoder.encoder_name() + " (NVENC)");
                    LOG_INFO("[REPLAY] Status: RECORDING TO MEMORY");
                    LOG_INFO("[REPLAY] ==========================================");
                    nvenc_success = true;
                    break;
                } else {
                    LOG_WARNING("[REPLAY] " + encoder.encoder_name() + " also failed, trying next...");
                }
            }
        }

        // If all NVENC encoders failed, fall back to x264
        if (!nvenc_success) {
            LOG_INFO("[REPLAY] All NVENC variants failed, falling back to x264...");
            if (encoder.fallback_to_x264()) {
                LOG_INFO("[REPLAY] Reconnecting x264 encoder...");
                obs_api::output_set_video_encoder(replay_output_, encoder.get_video_encoder());

                LOG_INFO("[REPLAY] Retrying start with x264...");
                if (obs_api::output_start(replay_output_)) {
                    set_lifecycle_state(LifecycleState::Active);
                    
                    // Start the render thread (CRITICAL for video frame production)
                    start_render_thread();
                    
                    LOG_INFO("[REPLAY] ==========================================");
                    LOG_INFO("[REPLAY] STARTED WITH X264 FALLBACK");
                    LOG_INFO("[REPLAY] Status: RECORDING TO MEMORY");
                    LOG_INFO("[REPLAY] ==========================================");
                    return true;
                }
            }
        } else {
            return true;
        }

        // Still failed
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

    set_lifecycle_state(LifecycleState::Active);

    // Start the render thread (CRITICAL for video frame production)
    start_render_thread();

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
    
    // Stop the render thread first (CRITICAL: must stop before output)
    stop_render_thread();
    
    obs_api::output_stop(replay_output_);
    LOG_INFO("[REPLAY] Stop requested; waiting for callback...");
}

bool ReplayManager::set_capture_paused(bool paused)
{
    if (paused == capture_paused_) return true;
    if (paused && is_save_pending()) return false; // Finish an already requested save first.
    if (!obs_api::output_pause(replay_output_, paused)) {
        LOG_WARNING("Could not change capture pause state");
        return false;
    }
    capture_paused_ = paused;
    LOG_INFO(paused ? "Replay paused: selected window unavailable" : "Replay resumed: selected window available");
    return true;
}

bool ReplayManager::save_clip()
{
    if (capture_paused_ || !CaptureManager::instance().has_video()) {
        last_error_ = ConfigManager::instance().video().capture_target == "game"
            ? "Open or restore a supported game and wait for capture to start before saving a clip"
            : "Restore the selected capture window or display before saving a clip";
        LOG_WARNING(last_error_);
        std::cout << "[CAPTURE_SAVE_FAILED]" << last_error_ << std::endl;
        return false;
    }
    LOG_INFO("[REPLAY] ==========================================");
    LOG_INFO("[REPLAY] SAVE CLIP REQUESTED");
    LOG_INFO("[REPLAY] ==========================================");

    // Check if active
    LOG_INFO("[REPLAY] Checking status...");
    if (!is_active()) {
        last_error_ = "Replay buffer not active";
        LOG_ERROR("[REPLAY] " + last_error_);
        LOG_ERROR("[REPLAY] Cannot save - buffer is not recording!");
        return false;
    }
    LOG_INFO("[REPLAY] Status: Active = YES");

    // Atomically claim the right to start a save.
    bool expected_save_pending = false;
    if (!save_pending_.compare_exchange_strong(expected_save_pending, true)) {
        last_error_ = "Save already in progress";
        LOG_WARNING("[REPLAY] " + last_error_);
        return false;
    }
    LOG_INFO("[REPLAY] Status: Save pending = NO (proceeding)");

    // Get current settings for logging
    const auto& config = ConfigManager::instance();
    const auto& video = config.video();
    const auto& audio = config.audio();
    
    LOG_INFO("[REPLAY] Configuration Details:");
    LOG_INFO("  Buffer Duration: " + std::to_string(config.buffer_seconds()) + " seconds");
    LOG_INFO("  Output Path: " + config.output_path());
    LOG_INFO("  Video Settings:");
    LOG_INFO("    Resolution: " + std::to_string(video.width) + "x" + std::to_string(video.height));
    LOG_INFO("    FPS: " + std::to_string(video.fps));
    LOG_INFO("    Quality (CQP): " + std::to_string(video.quality));
    LOG_INFO("  Audio Settings:");
    LOG_INFO("    Sample Rate: " + std::to_string(audio.sample_rate) + " Hz");
    LOG_INFO("    Bitrate: " + std::to_string(audio.bitrate) + " kbps");
    LOG_INFO("    Desktop Audio: " + std::string(audio.system_audio_enabled ? "enabled" : "disabled"));
    LOG_INFO("    Microphone: " + std::string(audio.microphone_enabled ? "enabled" : "disabled"));
    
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

    FILETIME save_start_ft;
    GetSystemTimeAsFileTime(&save_start_ft);
    ULARGE_INTEGER save_start_uli;
    save_start_uli.LowPart = save_start_ft.dwLowDateTime;
    save_start_uli.HighPart = save_start_ft.dwHighDateTime;
    save_start_time_.store(save_start_uli.QuadPart);
    save_start_tick_.store(GetTickCount64());
    LOG_INFO("[REPLAY] Save pending flag set to TRUE");
    LOG_INFO("[PERF] Save operation started at FILETIME: " + std::to_string(save_start_time_.load()) + ", tick: " + std::to_string(save_start_tick_.load()));

    // Use procedure handler to trigger save (NOT output_signal!)
    LOG_INFO("[REPLAY] Getting procedure handler from replay buffer...");
    proc_handler_t* ph = obs_api::output_get_proc_handler(replay_output_);
    if (!ph) {
        LOG_ERROR("[REPLAY] CRITICAL: Failed to get procedure handler!");
        clear_save_pending("missing procedure handler");
        last_error_ = "Failed to get procedure handler";
        return false;
    }
    LOG_INFO("[REPLAY] Procedure handler obtained successfully");
    
    // For replay buffer save, we can pass nullptr for calldata
    LOG_INFO("[REPLAY] Calling 'save' procedure...");
    bool result = obs_api::proc_handler_call(ph, "save", nullptr);
    LOG_INFO("[REPLAY] Procedure call returned: " + std::string(result ? "SUCCESS" : "FAILED"));
    
    if (!result) {
        LOG_ERROR("[REPLAY] Save procedure call failed!");
        clear_save_pending("save procedure call failed");
        last_error_ = "Save procedure call failed";
        return false;
    }
    
    LOG_INFO("[REPLAY] Save procedure called successfully!");
    if (save_accepted_callback_) {
        save_accepted_callback_();
        LOG_INFO("[PERF] Save acknowledged in " +
            std::to_string(GetTickCount64() - save_start_tick_.load()) + " ms");
    }
    LOG_INFO("[REPLAY] Waiting for 'saved' callback...");
    LOG_INFO("[REPLAY] ==========================================");

    return true;
}

bool ReplayManager::switch_hybrid_capture(const CaptureWindow& window)
{
    if (save_pending_.load() || !set_capture_paused(true)) return false;
    // The encoder and audio sources stay alive. Only suspend our diagnostic
    // reader while releasing sources; OBS owns its rendering references.
    stop_render_thread();
    // OBS schedules its pause boundary two video frames ahead. Keep the old
    // source alive until that boundary has passed, or those frames turn black.
    const unsigned int fps = std::max(1, ConfigManager::instance().video().fps);
    std::this_thread::sleep_for(std::chrono::milliseconds((3000 + fps - 1) / fps));
    auto& capture = CaptureManager::instance();
    bool selected = capture.set_game_window(window);
    if (selected && window.handle) selected = capture.wait_for_video(3000);
    if (!selected && window.handle) {
        LOG_WARNING("[AUTO_GAME] Game has no video; returning to monitor capture");
        capture.set_game_window({});
    }
    if (is_active()) {
        start_render_thread();
        set_capture_paused(!capture.has_video());
    }
    return selected;
}

void ReplayManager::log_pipeline_stats()
{
    if (!replay_output_ || !is_active()) {
        return;
    }
    
    LOG_INFO("[REPLAY] ==========================================");
    LOG_INFO("[REPLAY] PIPELINE STATS");
    LOG_INFO("[REPLAY] ==========================================");
    
    // Check video output status
    video_t* video = obs_api::get_video();
    if (video) {
        LOG_INFO("[REPLAY] Video output: ACTIVE");
    } else {
        LOG_INFO("[REPLAY] Video output: NULL");
    }
    
    // Check encoder status
    auto& encoder = EncoderManager::instance();
    auto& capture = CaptureManager::instance();
    obs_encoder_t* video_enc = encoder.get_video_encoder();
    obs_source_t* video_src = capture.get_video_source();
    obs_source_t* output_src = capture.get_output_source();
    
    if (video_enc) {
        const char* enc_id = obs_api::encoder_get_id(video_enc);
        bool enc_active = obs_api::encoder_active(video_enc);
        LOG_INFO("[REPLAY] Video encoder: " + std::string(enc_id ? enc_id : "NULL"));
        LOG_INFO("[REPLAY] Encoder active: " + std::string(enc_active ? "YES" : "NO"));
    } else {
        LOG_INFO("[REPLAY] Video encoder: NULL");
    }
    
    // Check source status
    if (video_src) {
        bool src_active = obs_api::source_active(video_src);
        LOG_INFO("[REPLAY] Video source: VALID (active: " + std::string(src_active ? "YES" : "NO") + ")");
    } else {
        LOG_INFO("[REPLAY] Video source: NULL");
    }
    
    // Check replay video source status
    if (output_src) {
        bool output_active = obs_api::source_active(output_src);
        LOG_INFO("[REPLAY] Output source: VALID (active: " + std::string(output_active ? "YES" : "NO") + ")");
    } else {
        LOG_INFO("[REPLAY] Output source: NULL");
    }
    
    LOG_INFO("[REPLAY] ==========================================");
}

void ReplayManager::on_replay_saved(void* data, calldata_t* calldata)
{
    // Log pipeline stats on every save (for debugging)
    static_cast<ReplayManager*>(data)->log_pipeline_stats();
    
    LOG_INFO("[REPLAY] ==========================================");
    LOG_INFO("[REPLAY] SIGNAL CALLBACK: on_replay_saved");
    LOG_INFO("[REPLAY] ==========================================");
    
    ReplayManager* self = static_cast<ReplayManager*>(data);
    if (!self) {
        LOG_ERROR("[REPLAY] CRITICAL: Self pointer is NULL!");
        return;
    }

    LOG_INFO("[REPLAY] Callback data pointer valid");
    LOG_INFO("[REPLAY] save_pending was: " + std::string(self->save_pending_.load() ? "TRUE" : "FALSE"));

    const char* path = obs_api::calldata_string(calldata, "path");

    LOG_INFO("[REPLAY] Processing save result...");
    LOG_INFO("[REPLAY] Path from calldata: " + std::string(path ? path : "(NULL)"));

    // Calculate save duration using consistent boot-tick units
    uint64_t save_start_tick = self->save_start_tick_.load();
    uint64_t save_end_tick = GetTickCount64();
    uint64_t save_duration_ms = save_end_tick - save_start_tick;
    LOG_INFO("[PERF] Save completed in " + std::to_string(save_duration_ms) + " ms");
    if (save_duration_ms > 1000) {
        LOG_WARNING("[PERF] Save took longer than 1 second - may cause CPU spike");
    }

    if (path) {
        self->last_saved_file_ = path;
        LOG_INFO("[REPLAY] SAVE SUCCESSFUL!");
        LOG_INFO("  File Path: " + self->last_saved_file_);

        // Log completion timestamp (UTC)
        auto now_local = std::chrono::system_clock::now();
        auto time_local = std::chrono::system_clock::to_time_t(now_local);
        std::stringstream ss;
        ss << std::put_time(std::gmtime(&time_local), "%Y-%m-%d %H:%M:%S");
        LOG_INFO("  Timestamp: " + ss.str());

        // Log file info
        std::string dir = ConfigManager::instance().output_path();
        LOG_INFO("  Output Directory: " + dir);

        // Check if file exists
        std::filesystem::path fspath(path);
        if (std::filesystem::exists(fspath)) {
            auto file_size = std::filesystem::file_size(fspath);
            LOG_INFO("  File Size: " + std::to_string(file_size / 1024 / 1024) + " MB");
            LOG_INFO("  File EXISTS: YES");

            std::string current_game;
            std::vector<ClipAudioTrackSnapshot> audio_tracks;
            {
                std::lock_guard<std::mutex> lock(self->current_game_mutex_);
                current_game = self->current_game_;
                audio_tracks = self->pending_audio_tracks_;
            }
            if (!current_game.empty() || audio_tracks.size() > 2) {
                if (!current_game.empty()) {
                    LOG_INFO("[GAME_TAG] Game detected for this clip: " + current_game);
                }
                std::string final_path;
                const bool meta_ok = apply_clip_tag_and_metadata(path, dir, current_game, audio_tracks, final_path);
                if (!final_path.empty()) {
                    self->last_saved_file_ = final_path;
                }
                if (meta_ok) {
                    LOG_INFO("[GAME_TAG] Saved clip metadata for: " + final_path);
                }
            } else {
                LOG_INFO("[GAME_TAG] No game detected for this clip");
            }
        } else {
            LOG_WARNING("  File EXISTS: NO (path may be incorrect)");
        }

        if (self->save_callback_) {
            LOG_INFO("[REPLAY] Executing user callback...");
            self->save_callback_(self->last_saved_file_, true);
            LOG_INFO("[REPLAY] User callback completed");
        } else {
            LOG_WARNING("[REPLAY] No user callback registered");
        }
    } else {
        LOG_WARNING("[REPLAY] Path from OBS is NULL - checking output directory for files...");

        // Simply find the most recently created MP4 file with OBS naming pattern
        std::string dir = ConfigManager::instance().output_path();
        std::string latest_file;
        uint64_t latest_creation_time = 0;

        // Use the save start time captured at save_clip() time (FILETIME format)
        uint64_t save_start = self->save_start_time_.load();

        LOG_INFO("[REPLAY] Looking for most recently created OBS file...");

        try {
            WIN32_FIND_DATAA find_data;
            std::string search_path = dir + "\\*.mp4";
            HANDLE hFind = FindFirstFileA(search_path.c_str(), &find_data);

            if (hFind != INVALID_HANDLE_VALUE) {
                do {
                    std::string filename = find_data.cFileName;
                    std::string fullpath = dir + "\\" + filename;

                    // Only accept files that START with date pattern YYYY-MM-DD_
                    if (filename.length() < 19 || filename[4] != '-' || filename[7] != '-' || filename[10] != '_') {
                        continue;
                    }

                    // Get file creation time
                    FILETIME ft = find_data.ftCreationTime;
                    ULARGE_INTEGER uli;
                    uli.LowPart = ft.dwLowDateTime;
                    uli.HighPart = ft.dwHighDateTime;
                    uint64_t creation_time = uli.QuadPart;

                    // Must be created after save started (both in FILETIME format)
                    if (creation_time <= save_start) {
                        continue;
                    }

                    LOG_INFO("  Found: " + filename);

                    // Get the most recently created file
                    if (creation_time > latest_creation_time) {
                        latest_creation_time = creation_time;
                        latest_file = fullpath;
                    }
                } while (FindNextFileA(hFind, &find_data));

                FindClose(hFind);
            }
        } catch (...) {
            LOG_ERROR("  Directory scan error");
        }
        
        if (!latest_file.empty()) {
            LOG_INFO("[REPLAY] File found despite NULL path - considering save SUCCESS");
            LOG_INFO("  Actual File: " + latest_file);
            self->last_saved_file_ = latest_file;

            std::filesystem::path fspath(latest_file);
            std::string current_game;
            std::vector<ClipAudioTrackSnapshot> audio_tracks;
            {
                std::lock_guard<std::mutex> lock(self->current_game_mutex_);
                current_game = self->current_game_;
                audio_tracks = self->pending_audio_tracks_;
            }
            if (!current_game.empty() || audio_tracks.size() > 2) {
                if (!current_game.empty()) {
                    LOG_INFO("[GAME_TAG] Game detected for this clip (fallback path): " + current_game);
                }
                std::string final_path;
                const bool meta_ok = apply_clip_tag_and_metadata(latest_file, dir, current_game, audio_tracks, final_path);
                if (!final_path.empty()) {
                    self->last_saved_file_ = final_path;
                }
                if (meta_ok) {
                    LOG_INFO("[GAME_TAG] Saved clip metadata (fallback path) for: " + final_path);
                }
            } else {
                LOG_INFO("[GAME_TAG] No game detected for this clip (fallback path)");
            }

            if (self->save_callback_) {
                LOG_INFO("[REPLAY] Executing user callback with found file...");
                self->save_callback_(self->last_saved_file_, true);
            }
        } else {
            LOG_ERROR("[REPLAY] SAVE FAILED - No recent files found!");
            LOG_ERROR("  Path is NULL - file may not have been written");
            
            if (self->save_callback_) {
                LOG_INFO("[REPLAY] Executing user callback with failure...");
                self->save_callback_("", false);
            }
        }
    }
    
    self->clear_save_pending("save completed");
    LOG_INFO("[REPLAY] ==========================================");
}

void ReplayManager::on_replay_stopped(void* data, calldata_t* calldata)
{
    (void)calldata;
    
    LOG_INFO("[REPLAY] ==========================================");
    LOG_INFO("[REPLAY] SIGNAL CALLBACK: on_replay_stopped");
    LOG_INFO("[REPLAY] ==========================================");
    
    ReplayManager* self = static_cast<ReplayManager*>(data);
    if (!self) {
        LOG_ERROR("[REPLAY] Self pointer is NULL in stop callback");
        return;
    }

    const LifecycleState previous_state = self->lifecycle_state();
    LOG_INFO("[REPLAY] Lifecycle state was: " + std::string(lifecycle_state_name(previous_state)));
    self->set_lifecycle_state(LifecycleState::Inactive);
    LOG_INFO("[REPLAY] Lifecycle state set to Inactive");
    self->clear_save_pending("replay stopped");
    LOG_INFO("[REPLAY] Buffer stopped recording");
}

void ReplayManager::start_render_thread()
{
    LOG_INFO("[REPLAY] Starting render thread...");
    LOG_INFO("[PERF] NOTE: Render thread optimized - runs at 0.2 Hz (not 60 Hz)");
    LOG_INFO("[PERF] OBS handles frame production internally, thread is for health checks only");

    if (render_thread_running_.load()) {
        LOG_WARNING("[REPLAY] Render thread already running");
        return;
    }

    render_thread_running_.store(true);
    render_thread_ = std::thread(&ReplayManager::render_thread_loop, this);

    LOG_INFO("[REPLAY] Render thread started successfully");
}

void ReplayManager::stop_render_thread()
{
    LOG_INFO("[REPLAY] Stopping render thread...");
    
    if (!render_thread_running_.load()) {
        LOG_WARNING("[REPLAY] Render thread not running");
        return;
    }
    
    render_thread_running_.store(false);
    health_check_cv_.notify_all();
    
    if (render_thread_.joinable()) {
        render_thread_.join();
    }
    
    LOG_INFO("[REPLAY] Render thread stopped successfully");
}

void ReplayManager::render_thread_loop()
{
    LOG_INFO("[REPLAY] Render thread loop started (health check every 5 seconds)");

    // OPTIMIZATION: OBS handles frame production internally from active sources.
    // This thread only needs to do periodic health checks, not run at 60 FPS.
    // Changed from 16ms (60 FPS) to 5000ms (0.2 Hz) - massive CPU savings!
    const auto check_interval = std::chrono::milliseconds(5000);

    last_stats_time_.store(GetTickCount64());
    previous_performance_snapshot_ = capture_performance_snapshot();

    while (render_thread_running_.load()) {
        auto start_time = std::chrono::steady_clock::now();

        // Periodic health check and stats logging
        health_check_count_.fetch_add(1);

        // Log performance stats every 30 seconds
        uint64_t now = GetTickCount64();
        uint64_t last_stats = last_stats_time_.load();
        if (now - last_stats >= 30000) {
            log_performance_stats();
            last_stats_time_.store(now);
        }

        // Sleep for check interval
        auto end_time = std::chrono::steady_clock::now();
        auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(end_time - start_time);

        if (elapsed < check_interval) {
            std::unique_lock<std::mutex> lock(health_check_mutex_);
            health_check_cv_.wait_for(lock, check_interval - elapsed,
                [this]() { return !render_thread_running_.load(); });
        }
    }

    LOG_INFO("[REPLAY] Render thread loop exited");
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
           << " source=" << source_width << "x" << source_height
           << " health_checks=" << health_check_count_.load();
    LOG_INFO(sample.str());
}

} // namespace clipvault
