#include "capture_windows.h"
#include "game_catalog.h"
#include "game_detector.h"
#include <windows.h>
#include <dwmapi.h>
#include <algorithm>
#include <unordered_map>

namespace clipvault {
namespace {

std::string utf8(const wchar_t* value)
{
    const int size = WideCharToMultiByte(CP_UTF8, 0, value, -1, nullptr, 0, nullptr, nullptr);
    if (size <= 1) return {};
    std::string result(static_cast<size_t>(size), '\0');
    WideCharToMultiByte(CP_UTF8, 0, value, -1, result.data(), size, nullptr, nullptr);
    result.pop_back();
    return result;
}

std::string encode_component(const std::string& value)
{
    std::string result;
    for (const char c : value) {
        if (c == '#') result += "#22";
        else if (c == ':') result += "#3A";
        else result += c;
    }
    return result;
}

BOOL CALLBACK collect_window(HWND window, LPARAM context)
{
    if (!IsWindowVisible(window)) return TRUE;
    const LONG_PTR style = GetWindowLongPtrW(window, GWL_EXSTYLE);
    if (style & WS_EX_TOOLWINDOW) return TRUE;
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) return TRUE;

    const int length = GetWindowTextLengthW(window);
    if (length <= 0) return TRUE;
    std::wstring title(static_cast<size_t>(length) + 1, L'\0');
    if (!GetWindowTextW(window, title.data(), static_cast<int>(title.size()))) return TRUE;
    wchar_t class_name[256]{};
    if (!GetClassNameW(window, class_name, 256)) return TRUE;
    DWORD process_id = 0;
    GetWindowThreadProcessId(window, &process_id);
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, process_id);
    if (!process) return TRUE;
    wchar_t path[32768]{};
    DWORD size = 32768;
    const bool found = QueryFullProcessImageNameW(process, 0, path, &size) != 0;
    CloseHandle(process);
    if (!found) return TRUE;
    const wchar_t* executable = wcsrchr(path, L'\\');
    executable = executable ? executable + 1 : path;
    if (_wcsicmp(executable, L"ClipVault.exe") == 0) return TRUE;
    // These are Windows shell surfaces, not useful capture targets.
    if (wcscmp(class_name, L"Progman") == 0 || wcscmp(class_name, L"WorkerW") == 0 ||
        wcscmp(class_name, L"Shell_TrayWnd") == 0) return TRUE;

    CaptureWindow item;
    item.title = utf8(title.c_str());
    item.executable = utf8(executable);
    item.full_path = utf8(path);
    item.minimized = IsIconic(window) != 0;
    item.handle = reinterpret_cast<uintptr_t>(window);
    item.process_id = process_id;
    item.window_class = utf8(class_name);
    RECT client{};
    if (GetClientRect(window, &client)) {
        item.width = static_cast<unsigned int>(std::max(0L, client.right - client.left));
        item.height = static_cast<unsigned int>(std::max(0L, client.bottom - client.top));
    }
    item.id = encode_component(item.title) + ":" + encode_component(utf8(class_name)) + ":" + encode_component(item.executable);
    reinterpret_cast<std::vector<CaptureWindow>*>(context)->push_back(std::move(item));
    return TRUE;
}

} // namespace

std::vector<CaptureWindow> list_capture_windows()
{
    std::vector<CaptureWindow> windows;
    EnumWindows(collect_window, reinterpret_cast<LPARAM>(&windows));
    std::sort(windows.begin(), windows.end(), [](const CaptureWindow& a, const CaptureWindow& b) {
        return a.title < b.title;
    });
    return windows;
}

namespace {

// What a window belongs to. This does not change while the window lives, so it
// is looked up once and only refreshed now and then.
struct WindowIdentity {
    DWORD process_id = 0;
    std::string executable;
    std::string full_path;
    std::string window_class;
    std::string game;
    bool game_when_fullscreen_with_sound = false;
    ULONGLONG refresh_at = 0;
    ULONGLONG next_sound_check = 0;
};

constexpr ULONGLONG kIdentityLifetimeMs = 60000;
constexpr ULONGLONG kUnreadableRetryMs = 5000;
constexpr ULONGLONG kSoundCheckIntervalMs = 2000;

std::string window_title(HWND window)
{
    const int length = GetWindowTextLengthW(window);
    if (length <= 0) return {};
    std::wstring title(static_cast<size_t>(length) + 1, L'\0');
    if (!GetWindowTextW(window, title.data(), static_cast<int>(title.size()))) return {};
    return utf8(title.c_str());
}

WindowIdentity identify_window(HWND window, DWORD process_id, ULONGLONG now)
{
    WindowIdentity identity;
    identity.process_id = process_id;
    identity.refresh_at = now + kUnreadableRetryMs;
    identity.full_path = get_process_full_path_utf8(process_id);
    if (identity.full_path.empty()) return identity;
    identity.executable = extract_exe_name(identity.full_path);

    wchar_t class_name[256]{};
    if (!GetClassNameW(window, class_name, 256)) return identity;
    identity.window_class = utf8(class_name);

    const auto& catalog = GameCatalog::instance();
    identity.game = catalog.identify_game(identity.executable, identity.full_path,
        window_title(window), identity.window_class, false, false);
    identity.game_when_fullscreen_with_sound = identity.game.empty() &&
        catalog.is_game_when_fullscreen_with_sound(identity.executable, identity.full_path);
    // Java is only a game while its title says so, and that can appear late.
    identity.refresh_at = now + (to_lower_ascii(identity.executable) == "javaw.exe" ? 1000 : kIdentityLifetimeMs);
    return identity;
}

bool process_has_sound(DWORD process_id)
{
    for (const auto& session : enumerate_audio_sessions()) {
        if (session.pid == process_id && session.active) return true;
    }
    return false;
}

BOOL CALLBACK collect_visible_window(HWND window, LPARAM context)
{
    if (IsWindowVisible(window) && !(GetWindowLongPtrW(window, GWL_EXSTYLE) & WS_EX_TOOLWINDOW)) {
        reinterpret_cast<std::vector<HWND>*>(context)->push_back(window);
    }
    return TRUE;
}

bool describe_game_window(HWND window, const WindowIdentity& identity, CaptureWindow& item)
{
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) return false;
    item.title = window_title(window);
    if (item.title.empty()) return false;
    item.executable = identity.executable;
    item.full_path = identity.full_path;
    item.window_class = identity.window_class;
    item.game = identity.game;
    item.minimized = IsIconic(window) != 0;
    item.handle = reinterpret_cast<uintptr_t>(window);
    item.process_id = identity.process_id;
    RECT client{};
    if (GetClientRect(window, &client)) {
        item.width = static_cast<unsigned int>(std::max(0L, client.right - client.left));
        item.height = static_cast<unsigned int>(std::max(0L, client.bottom - client.top));
    }
    item.id = encode_component(item.title) + ":" + encode_component(item.window_class) + ":" + encode_component(item.executable);
    return true;
}

} // namespace

CaptureWindow find_game_capture_window(const CaptureWindow& current, bool keep_minimized)
{
    static std::unordered_map<HWND, WindowIdentity> known;
    std::vector<HWND> windows;
    windows.reserve(64);
    EnumWindows(collect_visible_window, reinterpret_cast<LPARAM>(&windows));

    const ULONGLONG now = GetTickCount64();
    const HWND foreground = GetForegroundWindow();
    std::unordered_map<HWND, WindowIdentity> still_open;
    still_open.reserve(windows.size());
    CaptureWindow retained;
    CaptureWindow candidate;
    CaptureWindow focused;

    for (const HWND window : windows) {
        DWORD process_id = 0;
        GetWindowThreadProcessId(window, &process_id);
        if (process_id == 0 || process_id == GetCurrentProcessId()) continue;

        const auto remembered = known.find(window);
        WindowIdentity identity;
        if (remembered != known.end() && remembered->second.process_id == process_id && now < remembered->second.refresh_at) {
            identity = std::move(remembered->second);
        } else {
            identity = identify_window(window, process_id, now);
            // A game recognised by its sound stays one through quiet moments.
            if (identity.game.empty() && identity.game_when_fullscreen_with_sound &&
                remembered != known.end() && remembered->second.process_id == process_id) {
                identity.game = remembered->second.game;
            }
        }
        if (identity.game.empty() && identity.game_when_fullscreen_with_sound && now >= identity.next_sound_check &&
            GameDetector::is_window_fullscreen(window)) {
            identity.next_sound_check = now + kSoundCheckIntervalMs;
            if (process_has_sound(process_id)) {
                identity.game = GameCatalog::instance().identify_game(identity.executable, identity.full_path,
                    window_title(window), identity.window_class, true, true);
            }
        }

        CaptureWindow item;
        if (!identity.game.empty() && describe_game_window(window, identity, item)) {
            if (item.handle == current.handle && item.process_id == current.process_id &&
                (keep_minimized || !item.minimized)) retained = item;
            // Ignore splash screens and tiny auxiliary windows; retain a minimized game.
            if (!item.minimized && item.width >= 320 && item.height >= 180) {
                if (window == foreground) focused = item;
                if (static_cast<uint64_t>(item.width) * item.height >
                    static_cast<uint64_t>(candidate.width) * candidate.height) candidate = std::move(item);
            }
        }
        still_open.emplace(window, std::move(identity));
    }
    known = std::move(still_open);

    if (focused.handle) return focused;
    return retained.handle ? retained : candidate;
}

CaptureWindow find_selected_window(const std::string& id)
{
    const size_t title_end = id.find(':');
    if (title_end == std::string::npos) return {};
    const std::string kind = id.substr(title_end); // ":class:executable"
    CaptureWindow same_kind;
    int matches = 0;
    for (auto& window : list_capture_windows()) {
        if (window.id == id) return window;
        if (window.id.substr(window.id.find(':')) == kind) {
            same_kind = std::move(window);
            ++matches;
        }
    }
    return matches == 1 ? same_kind : CaptureWindow{};
}

} // namespace clipvault
