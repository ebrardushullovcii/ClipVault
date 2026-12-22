#pragma once

#include <windows.h>
#include <shellapi.h>
#include <functional>
#include <string>

namespace clipvault {

// The recorder's hidden window and its tray icon. Everything that has to happen
// on the main thread arrives here as a window message.
class SystemTray {
public:
    static SystemTray& instance();

    // Creates the hidden window. show_icon is false when another process owns the tray.
    bool initialize(HINSTANCE instance, bool show_icon);
    void shutdown();

    HWND window() const { return window_; }

    // First line of the tooltip and menu, e.g. "Recording League of Legends".
    void set_status(const std::string& status, bool can_save);
    void show_notification(const std::string& title, const std::string& message, bool warning = false);

    enum class Command { SaveClip, OpenWindow, OpenClipsFolder, Exit };
    std::function<void(Command)> on_command;
    // Other messages for the hidden window. Return true when handled.
    std::function<bool(UINT, WPARAM, LPARAM)> on_message;

private:
    SystemTray() = default;
    ~SystemTray();

    SystemTray(const SystemTray&) = delete;
    SystemTray& operator=(const SystemTray&) = delete;

    static LRESULT CALLBACK window_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam);
    LRESULT handle(UINT message, WPARAM wparam, LPARAM lparam);
    void add_icon();
    void show_menu();
    NOTIFYICONDATAW icon_data(UINT flags) const;

    HWND window_ = nullptr;
    HICON icon_ = nullptr;
    UINT taskbar_created_ = 0;
    bool wants_icon_ = false;
    bool icon_visible_ = false;
    bool can_save_ = false;
    bool second_click_ = false;
    std::wstring status_ = L"Starting...";
};

} // namespace clipvault
