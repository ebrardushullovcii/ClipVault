#pragma once

#include "away.h"
#include "capture_windows.h"

#include <windows.h>
#include <functional>
#include <string>

namespace clipvault {

// Decides what is recorded from moment to moment. Everything here runs on the
// main thread, driven by messages to the recorder's hidden window.
class CaptureControl {
public:
    static CaptureControl& instance();

    bool start(HWND window);
    void stop();
    // Returns true when the message was for us.
    bool handle_message(UINT message, WPARAM wparam, LPARAM lparam);

    // Safe to call from any thread.
    void request_save();

    // For the tray, e.g. "Recording League of Legends".
    std::function<void(const std::string& status, bool recording)> on_status;
    std::function<void(const std::string& title, const std::string& text)> on_problem;

private:
    CaptureControl() = default;
    CaptureControl(const CaptureControl&) = delete;
    CaptureControl& operator=(const CaptureControl&) = delete;

    static void CALLBACK on_window_event(HWINEVENTHOOK hook, DWORD event, HWND window,
        LONG object, LONG child, DWORD thread, DWORD time);

    void tick();
    void look_around(ULONGLONG now);
    void follow_game(const CaptureWindow& running, ULONGLONG now);
    void follow_window();
    void record_only(const CaptureWindow& window);
    void game_window_lost();
    void finish_switch(ULONGLONG now);
    void watch_game_window();
    void unwatch_game_window();
    void set_away(bool away);
    void save();
    void warn_about_administrator_game();
    void report(const std::string& title, const std::string& text);
    std::string game_for_clip() const;
    void update_status(bool recording);
    void set_tick_interval(UINT milliseconds);

    HWND window_ = nullptr;
    bool follows_games_ = false;
    bool hybrid_ = false;
    UINT tick_interval_ = 0;
    ULONGLONG next_look_ = 0;
    ULONGLONG next_start_ = 0;
    ULONGLONG next_audio_sync_ = 0;
    unsigned long audio_game_ = 0;
    // A save asked for while the picture was changing over, until this time.
    ULONGLONG save_wanted_until_ = 0;
    uintptr_t checked_window_ = 0;
    bool changing_target_ = false;
    bool start_failure_reported_ = false;
    bool away_ = false;
    bool asleep_ = false;
    ULONGLONG last_tick_ = 0;
    AwayMonitor away_monitor_;
    std::string status_;

    HWINEVENTHOOK foreground_hook_ = nullptr;
    HWINEVENTHOOK window_hook_ = nullptr;
    HWINEVENTHOOK minimize_hook_ = nullptr;
    uintptr_t watched_window_ = 0;
};

} // namespace clipvault
