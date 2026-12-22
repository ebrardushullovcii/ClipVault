#include "tray.h"
#include "logger.h"
#include "paths.h"

#include <cwchar>

namespace clipvault {
namespace {

constexpr wchar_t kWindowClass[] = L"ClipVaultRecorder";
constexpr UINT kTrayMessage = WM_APP + 100;
constexpr UINT kIconId = 1;
constexpr UINT_PTR kRetryIconTimer = 0x1C0;

enum MenuItem : UINT { kMenuSave = 1, kMenuOpen, kMenuFolder, kMenuHide, kMenuExit };

// Let the tray menu follow the Windows dark theme, like other modern apps.
void allow_dark_menus()
{
    const HMODULE theme = LoadLibraryExW(L"uxtheme.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!theme) return;
    using SetPreferredAppMode = int(WINAPI*)(int);
    using FlushMenuThemes = void(WINAPI*)();
    // Exported by ordinal only since Windows 10 1903, which is when dark menus appeared.
    const auto set_mode = reinterpret_cast<SetPreferredAppMode>(reinterpret_cast<void*>(GetProcAddress(theme, MAKEINTRESOURCEA(135))));
    const auto flush = reinterpret_cast<FlushMenuThemes>(reinterpret_cast<void*>(GetProcAddress(theme, MAKEINTRESOURCEA(136))));
    OSVERSIONINFOEXW version{};
    version.dwOSVersionInfoSize = sizeof(version);
    version.dwBuildNumber = 18362;
    const bool supported = VerifyVersionInfoW(&version, VER_BUILDNUMBER,
        VerSetConditionMask(0, VER_BUILDNUMBER, VER_GREATER_EQUAL)) != 0;
    if (supported && set_mode && flush) {
        set_mode(1); // AllowDark
        flush();
    }
}

template <size_t N>
void copy_text(wchar_t (&target)[N], const std::wstring& text)
{
    wcsncpy_s(target, text.c_str(), _TRUNCATE);
}

} // namespace

SystemTray& SystemTray::instance()
{
    static SystemTray instance;
    return instance;
}

SystemTray::~SystemTray()
{
    shutdown();
}

bool SystemTray::initialize(HINSTANCE instance, bool show_icon)
{
    if (window_) return true;

    // Explorer announces a new taskbar to top-level windows only, so this one is
    // hidden rather than message-only.
    taskbar_created_ = RegisterWindowMessageW(L"TaskbarCreated");
    WNDCLASSW window_class{};
    window_class.lpfnWndProc = window_proc;
    window_class.hInstance = instance;
    window_class.lpszClassName = kWindowClass;
    RegisterClassW(&window_class);
    window_ = CreateWindowExW(WS_EX_TOOLWINDOW, kWindowClass, L"ClipVault", WS_POPUP,
        0, 0, 0, 0, nullptr, nullptr, instance, nullptr);
    if (!window_) {
        LOG_ERROR("Could not create the recorder window: " + std::to_string(GetLastError()));
        return false;
    }

    wants_icon_ = show_icon;
    if (show_icon) {
        allow_dark_menus();
        const UINT dpi = GetDpiForWindow(window_);
        icon_ = static_cast<HICON>(LoadImageW(nullptr, paths::to_wide(paths::exe_dir() + "\\tray.ico").c_str(), IMAGE_ICON,
            GetSystemMetricsForDpi(SM_CXSMICON, dpi), GetSystemMetricsForDpi(SM_CYSMICON, dpi), LR_LOADFROMFILE));
        if (!icon_) LOG_WARNING("Could not load tray.ico: " + std::to_string(GetLastError()));
        add_icon();
    }
    return true;
}

void SystemTray::shutdown()
{
    if (!window_) return;
    if (icon_visible_) {
        auto data = icon_data(0);
        Shell_NotifyIconW(NIM_DELETE, &data);
        icon_visible_ = false;
    }
    DestroyWindow(window_);
    window_ = nullptr;
    if (icon_) DestroyIcon(icon_);
    icon_ = nullptr;
}

NOTIFYICONDATAW SystemTray::icon_data(UINT flags) const
{
    NOTIFYICONDATAW data{};
    data.cbSize = sizeof(data);
    data.hWnd = window_;
    data.uID = kIconId;
    data.uFlags = flags;
    data.uCallbackMessage = kTrayMessage;
    data.hIcon = icon_ ? icon_ : LoadIconW(nullptr, reinterpret_cast<LPCWSTR>(IDI_APPLICATION));
    copy_text(data.szTip, L"ClipVault\n" + status_);
    return data;
}

void SystemTray::add_icon()
{
    if (!wants_icon_) return;
    auto data = icon_data(NIF_ICON | NIF_MESSAGE | NIF_TIP | NIF_SHOWTIP);
    icon_visible_ = Shell_NotifyIconW(NIM_ADD, &data) || Shell_NotifyIconW(NIM_MODIFY, &data);
    // The taskbar may not be there yet right after signing in.
    if (icon_visible_) KillTimer(window_, kRetryIconTimer);
    else SetTimer(window_, kRetryIconTimer, 2000, nullptr);
}

void SystemTray::set_status(const std::string& status, bool can_save)
{
    status_ = paths::to_wide(status);
    can_save_ = can_save;
    if (!icon_visible_) return;
    auto data = icon_data(NIF_TIP | NIF_SHOWTIP);
    Shell_NotifyIconW(NIM_MODIFY, &data);
}

void SystemTray::show_notification(const std::string& title, const std::string& message, bool warning)
{
    if (!icon_visible_) return;
    auto data = icon_data(NIF_INFO | NIF_REALTIME);
    copy_text(data.szInfoTitle, paths::to_wide(title));
    copy_text(data.szInfo, paths::to_wide(message));
    // ClipVault plays its own sound, and quiet hours apply while playing.
    data.dwInfoFlags = (warning ? NIIF_WARNING : NIIF_USER) | NIIF_NOSOUND | NIIF_RESPECT_QUIET_TIME;
    data.hBalloonIcon = nullptr;
    Shell_NotifyIconW(NIM_MODIFY, &data);
}

void SystemTray::show_menu()
{
    const HMENU menu = CreatePopupMenu();
    if (!menu) return;
    AppendMenuW(menu, MF_STRING | MF_GRAYED, 0, status_.c_str());
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING | (can_save_ ? 0 : MF_GRAYED), kMenuSave, L"Save Clip");
    AppendMenuW(menu, MF_STRING, kMenuOpen, L"Open ClipVault");
    AppendMenuW(menu, MF_STRING, kMenuFolder, L"Open Clips Folder");
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING, kMenuHide, L"Hide Tray Icon");
    AppendMenuW(menu, MF_STRING, kMenuExit, L"Exit ClipVault");
    SetMenuDefaultItem(menu, kMenuOpen, FALSE);

    POINT cursor{};
    GetCursorPos(&cursor);
    SetForegroundWindow(window_); // Otherwise the menu stays open when clicking elsewhere.
    const UINT choice = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
        cursor.x, cursor.y, 0, window_, nullptr);
    PostMessageW(window_, WM_NULL, 0, 0);
    DestroyMenu(menu);

    if (choice == kMenuHide) {
        auto data = icon_data(0);
        Shell_NotifyIconW(NIM_DELETE, &data);
        icon_visible_ = false;
        wants_icon_ = false; // Until ClipVault is started again.
    } else if (on_command) {
        if (choice == kMenuSave) on_command(Command::SaveClip);
        else if (choice == kMenuOpen) on_command(Command::OpenWindow);
        else if (choice == kMenuFolder) on_command(Command::OpenClipsFolder);
        else if (choice == kMenuExit) on_command(Command::Exit);
    }
}

LRESULT SystemTray::handle(UINT message, WPARAM wparam, LPARAM lparam)
{
    if (message == kTrayMessage) {
        switch (LOWORD(lparam)) {
        case WM_LBUTTONDOWN:
        case WM_LBUTTONDBLCLK:
            second_click_ = LOWORD(lparam) == WM_LBUTTONDBLCLK;
            break;
        case WM_LBUTTONUP:
            // The first click of a double-click is opening the window already.
            if (second_click_) break;
            [[fallthrough]];
        case NIN_BALLOONUSERCLICK:
            if (on_command) on_command(Command::OpenWindow);
            break;
        case WM_RBUTTONUP:
            show_menu();
            break;
        }
        return 0;
    }
    if (message == taskbar_created_ && taskbar_created_) {
        add_icon(); // Explorer restarted and forgot every icon.
        return 0;
    }
    if (message == WM_TIMER && wparam == kRetryIconTimer) {
        add_icon();
        return 0;
    }
    if (on_message && on_message(message, wparam, lparam)) return 0;
    if (message == WM_CLOSE) {
        PostQuitMessage(0); // Without its window the recorder would live on, deaf.
        return 0;
    }
    return DefWindowProcW(window_, message, wparam, lparam);
}

LRESULT CALLBACK SystemTray::window_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam)
{
    auto& self = instance();
    // Messages can arrive before CreateWindowEx returns.
    if (window != self.window_) return DefWindowProcW(window, message, wparam, lparam);
    return self.handle(message, wparam, lparam);
}

} // namespace clipvault
