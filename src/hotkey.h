#pragma once

#include <windows.h>
#include <atomic>
#include <functional>
#include <string>
#include <thread>

namespace clipvault {

struct Hotkey {
    DWORD key = 0; // Virtual key code, 0 when unset
    bool ctrl = false;
    bool alt = false;
    bool shift = false;
    bool win = false;
};

// Reads what the settings screens store, such as "F9", "Ctrl+Shift+S" or "PgUp".
// The key is 0 if there is nothing usable in it.
Hotkey parse_hotkey(const std::string& text);

// Listens for the save key on its own thread, so nothing the recorder does can
// hold up the keyboard of the game being played.
class HotkeyManager {
public:
    static HotkeyManager& instance();

    // Returns false if the hotkey is empty or unknown, or Windows offers no way to listen.
    bool initialize(const std::string& hotkey);
    void shutdown();

    bool is_initialized() const { return initialized_; }

    // Runs on the listener thread and must return immediately.
    using HotkeyCallback = std::function<void()>;
    void set_callback(HotkeyCallback callback) { callback_ = std::move(callback); }

private:
    HotkeyManager() = default;
    ~HotkeyManager();

    // One way of hearing the keyboard, and whether it last saw the key held down.
    struct Route { bool held = false; };

    void listen(HANDLE ready);
    void key_event(Route& route, bool down, DWORD time);

    static LRESULT CALLBACK keyboard_hook(int code, WPARAM message, LPARAM data);
    static LRESULT CALLBACK window_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam);

    bool initialized_ = false;
    Hotkey hotkey_;
    std::thread thread_;
    DWORD thread_id_ = 0;
    std::atomic<bool> listening_{false};
    HotkeyCallback callback_;

    // Listener thread only.
    HHOOK hook_ = nullptr;
    Route hook_route_;
    Route raw_route_;
    DWORD last_press_ = 0;
};

} // namespace clipvault
