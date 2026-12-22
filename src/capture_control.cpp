#include "capture_control.h"
#include "app_audio.h"
#include "capture.h"
#include "config.h"
#include "game_catalog.h"
#include "game_detector.h"
#include "logger.h"
#include "replay.h"

namespace clipvault {
namespace {

constexpr UINT_PTR kTickTimer = 1;
constexpr UINT kSaveMessage = WM_APP + 1;

constexpr UINT kIdleTickMs = 250;
constexpr UINT kSwitchTickMs = 15;
constexpr ULONGLONG kLookIntervalMs = 1000;
constexpr ULONGLONG kRetryStartMs = 5000;
constexpr ULONGLONG kRetrySwitchMs = 10000;
// New apps announce themselves through their first sound. This catches the rest.
constexpr ULONGLONG kAudioSyncMs = 5000;
constexpr ULONGLONG kKeepSaveRequestMs = 3000;
constexpr ULONGLONG kSleptMs = 30000;

// The executable in an OBS "title:class:executable" window selector.
std::string selected_executable(const std::string& selector)
{
    const size_t separator = selector.rfind(':');
    if (separator == std::string::npos) return {};
    std::string executable = selector.substr(separator + 1);
    const std::pair<const char*, const char*> escapes[] = {{"#3A", ":"}, {"#22", "#"}};
    for (const auto& [escaped, plain] : escapes) {
        for (size_t at = 0; (at = executable.find(escaped, at)) != std::string::npos; ++at) {
            executable.replace(at, 3, plain);
        }
    }
    return executable;
}

struct TickEnd {
    ULONGLONG& time;
    ~TickEnd() { time = GetTickCount64(); }
};

} // namespace

CaptureControl& CaptureControl::instance()
{
    static CaptureControl instance;
    return instance;
}

bool CaptureControl::start(HWND window)
{
    window_ = window;
    const auto& config = ConfigManager::instance();
    const auto& mode = config.video().capture_target;
    hybrid_ = mode == "hybrid";
    follows_games_ = hybrid_ || mode == "game";
    if (config.video().pause_when_away) away_monitor_.start(window);

    // Out-of-context notifications never load code into other programs.
    foreground_hook_ = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND,
        nullptr, on_window_event, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
    set_tick_interval(kIdleTickMs);
    tick();
    return tick_interval_ != 0;
}

void CaptureControl::stop()
{
    if (!window_) return;
    KillTimer(window_, kTickTimer);
    tick_interval_ = 0;
    unwatch_game_window();
    if (foreground_hook_) UnhookWinEvent(foreground_hook_);
    foreground_hook_ = nullptr;
    if (ConfigManager::instance().video().pause_when_away) away_monitor_.stop(window_);
    window_ = nullptr;
}

bool CaptureControl::handle_message(UINT message, WPARAM wparam, LPARAM lparam)
{
    if (!window_) return false;
    switch (message) {
    case WM_TIMER:
        if (wparam != kTickTimer) return false;
        tick();
        return true;
    case kSaveMessage:
        save();
        return true;
    case WM_POWERBROADCAST:
        // OBS makes up for every frame it missed, so waking up would mean hours
        // of encoding. Rest before Windows does.
        if (wparam == PBT_APMSUSPEND) {
            asleep_ = true;
            set_away(true);
        } else if (wparam == PBT_APMRESUMEAUTOMATIC || wparam == PBT_APMRESUMESUSPEND) {
            asleep_ = false;
        }
        [[fallthrough]];
    case WM_WTSSESSION_CHANGE:
        away_monitor_.handle_message(message, wparam, lparam);
        return false;
    }
    return false;
}

void CaptureControl::request_save()
{
    PostMessageW(window_, kSaveMessage, 0, 0);
}

void CaptureControl::set_tick_interval(UINT milliseconds)
{
    if (tick_interval_ == milliseconds) return;
    if (SetTimer(window_, kTickTimer, milliseconds, nullptr)) tick_interval_ = milliseconds;
    else LOG_ERROR("Could not schedule capture checks: " + std::to_string(GetLastError()));
}

void CaptureControl::tick()
{
    auto& capture = CaptureManager::instance();
    auto& replay = ReplayManager::instance();
    auto& audio = AppAudioManager::instance();
    const ULONGLONG now = GetTickCount64();

    // Asleep without a word, or frozen. See WM_POWERBROADCAST.
    if (last_tick_ && now - last_tick_ > kSleptMs && replay.is_active() && !replay.is_paused()) {
        LOG_WARNING("Nothing ran for " + std::to_string((now - last_tick_) / 1000) + " s; starting a fresh buffer");
        replay.discard();
        next_start_ = 0;
    }
    const TickEnd end{last_tick_};

    replay.maintain();
    // A controller does not count as input for Windows, so an open game does.
    const bool playing = capture.game_window().handle || GameDetector::instance().locked_game().foreground;
    set_away(asleep_ || (ConfigManager::instance().video().pause_when_away && away_monitor_.update(playing)));
    if (away_) return;

    capture.maintain();
    if (capture.is_switching()) finish_switch(now);
    if (now >= next_look_) {
        next_look_ = now + kLookIntervalMs;
        look_around(now);
    }

    const unsigned long game = GameDetector::instance().locked_game().pid;
    if (audio.is_active() && (audio.needs_sync() || game != audio_game_ || now >= next_audio_sync_)) {
        next_audio_sync_ = now + kAudioSyncMs;
        audio_game_ = game;
        audio.sync_routes();
    }

    const bool ready = capture.has_video() && !changing_target_;
    if (ready && replay.is_stopped() && now >= next_start_) {
        next_start_ = now + kRetryStartMs; // Starting an encoder is expensive.
        if (replay.start()) {
            start_failure_reported_ = false;
        } else {
            LOG_ERROR(replay.last_error());
            if (!start_failure_reported_) report("ClipVault is not recording", replay.last_error());
            start_failure_reported_ = true;
        }
    }
    if (replay.is_active()) replay.set_capture_paused(!ready);
    update_status(ready && replay.is_active());
    if (save_wanted_until_ && ((ready && replay.is_active()) || now >= save_wanted_until_)) save();
}

void CaptureControl::look_around(ULONGLONG now)
{
    auto& capture = CaptureManager::instance();
    // Hybrid leaves a minimized game for the display. Game mode waits for it.
    const CaptureWindow running = find_game_capture_window(capture.game_window(), !hybrid_);
    if (follows_games_) follow_game(running, now);
    else if (ConfigManager::instance().video().capture_target == "window") follow_window();
    GameDetector::instance().poll_active_game(capture.game_window(), running,
        ConfigManager::instance().buffer_seconds());
}

void CaptureControl::follow_game(const CaptureWindow& running, ULONGLONG now)
{
    auto& capture = CaptureManager::instance();
    const auto& current = capture.game_window();
    const bool same = running.handle == current.handle && running.process_id == current.process_id;

    if (hybrid_) {
        // The same window needs a fresh start if its picture is gone.
        if (capture.is_switching() || (same && (capture.has_video() || !current.handle))) return;
        if (!capture.begin_switch(running)) {
            LOG_ERROR(capture.last_error());
            next_look_ = now + kRetrySwitchMs;
            return;
        }
        set_tick_interval(kSwitchTickMs);
        return;
    }

    if (!same) {
        record_only(running);
    } else if (changing_target_) {
        // It was gone for a moment only, so there is nothing to change after all.
        changing_target_ = false;
        next_start_ = 0;
    }
}

// Window mode: wait for the chosen window and stay with it until it closes.
void CaptureControl::follow_window()
{
    const auto& current = CaptureManager::instance().game_window();
    if (current.handle && IsWindow(reinterpret_cast<HWND>(current.handle))) return;
    const CaptureWindow selected = find_selected_window(ConfigManager::instance().video().capture_window);
    if (selected.handle != current.handle) record_only(selected);
}

// Game and window mode start a fresh buffer for every window.
void CaptureControl::record_only(const CaptureWindow& window)
{
    auto& capture = CaptureManager::instance();
    auto& replay = ReplayManager::instance();
    changing_target_ = true; // Until the buffer has stopped, which takes a moment.
    if (replay.is_save_pending()) return;
    if (replay.is_active()) replay.stop();
    if (!replay.is_stopped()) return;
    unwatch_game_window();
    if (!capture.set_game_window(window)) LOG_ERROR(capture.last_error());
    watch_game_window();
    warn_about_administrator_game();
    changing_target_ = false;
    next_start_ = 0;
}

void CaptureControl::finish_switch(ULONGLONG now)
{
    auto& capture = CaptureManager::instance();
    const auto result = capture.update_switch();
    if (result == CaptureManager::Switch::Preparing) return;
    set_tick_interval(kIdleTickMs);
    if (result == CaptureManager::Switch::Done) {
        watch_game_window();
        warn_about_administrator_game();
        return;
    }
    next_look_ = now + kRetrySwitchMs;
    // The game never showed a picture and what we had is gone too.
    if (hybrid_ && !capture.has_video() && capture.begin_switch({})) set_tick_interval(kSwitchTickMs);
}

void CaptureControl::watch_game_window()
{
    const auto& game = CaptureManager::instance().game_window();
    if (game.handle == watched_window_) return;
    unwatch_game_window();
    if (!game.handle) return;
    watched_window_ = game.handle;
    const DWORD thread = GetWindowThreadProcessId(reinterpret_cast<HWND>(game.handle), nullptr);
    // Only this window's thread, so other programs cost nothing.
    window_hook_ = SetWinEventHook(EVENT_OBJECT_DESTROY, EVENT_OBJECT_HIDE,
        nullptr, on_window_event, game.process_id, thread, WINEVENT_OUTOFCONTEXT);
    minimize_hook_ = SetWinEventHook(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZESTART,
        nullptr, on_window_event, game.process_id, thread, WINEVENT_OUTOFCONTEXT);
}

void CaptureControl::unwatch_game_window()
{
    if (window_hook_) UnhookWinEvent(window_hook_);
    if (minimize_hook_) UnhookWinEvent(minimize_hook_);
    window_hook_ = nullptr;
    minimize_hook_ = nullptr;
    watched_window_ = 0;
}

void CALLBACK CaptureControl::on_window_event(HWINEVENTHOOK, DWORD event, HWND window,
    LONG object, LONG child, DWORD, DWORD)
{
    auto& self = instance();
    if (!self.window_) return;
    if (event == EVENT_SYSTEM_FOREGROUND) {
        self.next_look_ = 0; // Notice a new game on the next tick.
        return;
    }
    const bool gone = event == EVENT_SYSTEM_MINIMIZESTART ||
        ((event == EVENT_OBJECT_HIDE || event == EVENT_OBJECT_DESTROY) && object == OBJID_WINDOW && child == CHILDID_SELF);
    if (gone && reinterpret_cast<uintptr_t>(window) == self.watched_window_) self.game_window_lost();
}

void CaptureControl::game_window_lost()
{
    auto& capture = CaptureManager::instance();
    unwatch_game_window();
    if (away_) return; // look_around() finds out on return.
    if (!hybrid_) {
        ReplayManager::instance().set_capture_paused(true);
        return;
    }
    if (capture.is_switching()) return;
    if (capture.begin_switch({})) set_tick_interval(kSwitchTickMs);
    next_look_ = GetTickCount64() + kLookIntervalMs; // Let the window finish closing.
}

void CaptureControl::set_away(bool away)
{
    if (away == away_) return;
    auto& replay = ReplayManager::instance();
    // The last minutes before leaving stay available until recording resumes.
    if (away && replay.is_active() && !replay.set_capture_paused(true)) return;
    away_ = away;
    CaptureManager::instance().set_idle(away);
    if (away) {
        LOG_INFO("Nobody is here; recording is paused");
        update_status(false);
    } else {
        LOG_INFO("Welcome back; recording continues");
        next_look_ = 0;
    }
}

std::string CaptureControl::game_for_clip() const
{
    const auto& config = ConfigManager::instance();
    if (config.video().capture_target == "window") {
        const std::string executable = selected_executable(config.video().capture_window);
        const std::string name = GameCatalog::instance().identify_game(executable, "");
        if (!name.empty()) return name;
        const auto game = GameDatabase::instance().find_game_by_process(executable);
        return game ? game->name : "";
    }
    // The game that filled most of the clip, so switching to Discord or closing
    // the game right before saving still names the right one.
    const std::string dominant = GameDetector::instance().dominant_game_in_window(config.buffer_seconds());
    if (!dominant.empty()) return dominant;
    const auto& recorded = CaptureManager::instance().game_window().game;
    return !recorded.empty() ? recorded : GameDetector::instance().detect_game_from_foreground();
}

void CaptureControl::save()
{
    auto& replay = ReplayManager::instance();
    // Pressed while a game was opening, closing or being minimized, or as the
    // first thing after being away: the clip is still in the buffer, so save it
    // as soon as recording continues.
    const ULONGLONG now = GetTickCount64();
    const auto& capture = CaptureManager::instance();
    if (!save_wanted_until_ && replay.is_active() && (away_ || !capture.has_video())) {
        save_wanted_until_ = now + kKeepSaveRequestMs;
        return;
    }
    save_wanted_until_ = 0;

    const std::string game = game_for_clip();
    LOG_INFO("Saving a clip" + (game.empty() ? std::string() : " of " + game));
    replay.set_current_game(game);
    if (!replay.save_clip()) report("Clip not saved", replay.last_error());
}

void CaptureControl::report(const std::string& title, const std::string& text)
{
    if (on_problem) on_problem(title, text);
}

// Windows hides key presses from normal programs while a program running as
// administrator has focus. Nothing here can change that, so at least say it.
void CaptureControl::warn_about_administrator_game()
{
    const auto& game = CaptureManager::instance().game_window();
    if (!game.handle || game.handle == checked_window_) return;
    checked_window_ = game.handle;

    const HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, game.process_id);
    HANDLE token = nullptr;
    const bool readable = process && OpenProcessToken(process, TOKEN_QUERY, &token);
    if (token) CloseHandle(token);
    if (process) CloseHandle(process);
    if (readable) return;
    // The token is off limits for protected games too. Only an elevated window
    // also refuses messages, and it ignores this one if it does get it.
    static const UINT probe = RegisterWindowMessageW(L"ClipVaultProbe");
    if (PostMessageW(reinterpret_cast<HWND>(game.handle), probe, 0, 0) || GetLastError() != ERROR_ACCESS_DENIED) return;
    LOG_WARNING(game.game + " runs as administrator; the save key will not reach ClipVault");
    report("The save key will not work in " + game.game, "It runs as administrator, so Windows hides the keyboard from "
        "ClipVault. Start ClipVault as administrator too, or use Save Clip in its tray menu.");
}

void CaptureControl::update_status(bool recording)
{
    const auto& game = CaptureManager::instance().game_window().game;
    std::string status;
    if (away_) status = "Paused while you are away";
    else if (recording) status = game.empty() ? "Recording" : "Recording " + game;
    else if (follows_games_ && !hybrid_ && game.empty()) status = "Waiting for a game";
    else status = "Waiting for a picture";
    if (status == status_) return;
    status_ = status;
    LOG_INFO("Status: " + status);
    if (on_status) on_status(status, recording);
}

} // namespace clipvault
