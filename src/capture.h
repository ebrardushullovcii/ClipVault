#pragma once

#include <cstdint>
#include <string>
#include "capture_windows.h"

// Forward declarations for OBS types
struct obs_source;
typedef struct obs_source obs_source_t;
struct obs_scene;
typedef struct obs_scene obs_scene_t;
struct obs_scene_item;
typedef struct obs_scene_item obs_sceneitem_t;

namespace clipvault {

// The displays as the recorder numbers them, for the settings screen.
std::string list_capture_monitors_json();

class CaptureManager {
public:
    static CaptureManager& instance();

    // Initialize capture sources
    bool initialize();

    // Shutdown and release sources
    void shutdown();

    // Check if initialized
    bool is_initialized() const { return initialized_; }

    size_t total_audio_tracks() const;

    // The source connected to the OBS video mix, and the one being recorded.
    obs_source_t* get_output_source() const;
    obs_source_t* get_video_source() const { return recorded().source; }

    // True while what is being recorded has a picture.
    bool has_video() const;
    // The game being recorded, if any.
    const CaptureWindow& game_window() const { return game_window_; }

    // Hybrid mode: move recording to a game, or back to the display when
    // window.handle is 0. The current picture keeps recording until the new one
    // has frames, so call update_switch() until it stops returning Preparing.
    enum class Switch { Idle, Preparing, Done, Failed };
    bool begin_switch(const CaptureWindow& window);
    Switch update_switch();
    bool is_switching() const { return switching_; }

    // Game and window mode: record this window, or nothing when window.handle is 0.
    bool set_game_window(const CaptureWindow& window);

    // Call regularly: follows size changes and brings back a lost display.
    void maintain();

    // Stop capturing pictures altogether, for while recording is paused.
    void set_idle(bool idle);

    // Get last error
    const std::string& last_error() const { return last_error_; }

private:
    CaptureManager() = default;
    ~CaptureManager();

    CaptureManager(const CaptureManager&) = delete;
    CaptureManager& operator=(const CaptureManager&) = delete;

    // A capture source and its place in the scene.
    struct Layer {
        obs_source_t* source = nullptr;
        obs_sceneitem_t* item = nullptr;
        uint32_t width = 0;
        uint32_t height = 0;
    };

    bool create_video_source();
    bool create_window_layer(const CaptureWindow& window, Layer& layer);
    bool create_monitor_layer(int method);
    obs_source_t* create_display_source(const std::string& device_id, int method) const;
    bool wait_for_monitor(unsigned int timeout_ms) const;
    bool add_layer(Layer& layer);
    void release_layer(Layer& layer);
    void cancel_switch();
    static bool has_frames(const Layer& layer);
    const Layer& recorded() const { return window_.source ? window_ : monitor_; }
    bool create_audio_sources();

    // One scene for the whole session. The display sits below a recorded window.
    obs_scene_t* scene_ = nullptr;
    Layer monitor_;
    Layer window_;
    Layer next_window_;
    CaptureWindow game_window_;
    CaptureWindow next_game_window_;
    // A minimized game, kept ready for when it returns. Windows never frees all
    // memory of a capture session, so starting fewer of them matters.
    Layer parked_;
    CaptureWindow parked_window_;
    bool switching_ = false;
    unsigned long long switch_deadline_ = 0;
    unsigned long long display_ready_ = 0;
    int monitor_method_ = 1;
    int preferred_method_ = 1; // The one that worked at the start
    int monitor_attempts_ = 0;
    unsigned long long next_monitor_attempt_ = 0;
    uint64_t window_source_id_ = 0;

    obs_source_t* desktop_audio_ = nullptr;
    obs_source_t* microphone_ = nullptr;

    bool initialized_ = false;
    std::string last_error_;
};

} // namespace clipvault
