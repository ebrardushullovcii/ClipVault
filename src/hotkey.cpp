#include "hotkey.h"
#include "logger.h"

#include <cstring>

namespace clipvault {

namespace {

constexpr wchar_t kWindowClass[] = L"ClipVaultHotkey";

// Presses heard through both routes carry the same event time, give or take.
constexpr DWORD kSamePressMs = 60;

struct NamedKey { const char* name; DWORD key; };

// Browser key names, plus the short forms the settings screen stores.
constexpr NamedKey kNamedKeys[] = {
    {"Esc", VK_ESCAPE}, {"Escape", VK_ESCAPE}, {"Del", VK_DELETE}, {"Delete", VK_DELETE},
    {"Ins", VK_INSERT}, {"Insert", VK_INSERT}, {"Home", VK_HOME}, {"End", VK_END},
    {"PgUp", VK_PRIOR}, {"PageUp", VK_PRIOR}, {"PgDown", VK_NEXT}, {"PageDown", VK_NEXT},
    {"Up", VK_UP}, {"ArrowUp", VK_UP}, {"Down", VK_DOWN}, {"ArrowDown", VK_DOWN},
    {"Left", VK_LEFT}, {"ArrowLeft", VK_LEFT}, {"Right", VK_RIGHT}, {"ArrowRight", VK_RIGHT},
    {"Backspace", VK_BACK}, {"Tab", VK_TAB}, {"Enter", VK_RETURN}, {"Space", VK_SPACE}, {" ", VK_SPACE},
    {"Pause", VK_PAUSE}, {"PrintScreen", VK_SNAPSHOT}, {"ScrollLock", VK_SCROLL},
    {"CapsLock", VK_CAPITAL}, {"NumLock", VK_NUMLOCK}, {"ContextMenu", VK_APPS},
    {"NumAdd", VK_ADD}, {"NumSubtract", VK_SUBTRACT}, {"NumMultiply", VK_MULTIPLY},
    {"NumDivide", VK_DIVIDE}, {"NumDecimal", VK_DECIMAL},
    {"MediaPlayPause", VK_MEDIA_PLAY_PAUSE}, {"MediaStop", VK_MEDIA_STOP},
    {"MediaTrackNext", VK_MEDIA_NEXT_TRACK}, {"MediaTrackPrevious", VK_MEDIA_PREV_TRACK},
};

DWORD parse_key(const std::string& name)
{
    for (const auto& named : kNamedKeys) {
        if (_stricmp(named.name, name.c_str()) == 0) return named.key;
    }
    const auto number_after = [&name](size_t prefix) {
        int number = 0;
        for (size_t i = prefix; i < name.size(); ++i) {
            if (name[i] < '0' || name[i] > '9' || number > 99) return -1;
            number = number * 10 + (name[i] - '0');
        }
        return name.size() > prefix ? number : -1;
    };
    if (name.size() > 1 && (name[0] == 'F' || name[0] == 'f')) {
        const int number = number_after(1);
        if (number >= 1 && number <= 24) return static_cast<DWORD>(VK_F1 + number - 1);
    }
    if (name.size() == 4 && _strnicmp(name.c_str(), "Num", 3) == 0) {
        const int number = number_after(3);
        if (number >= 0 && number <= 9) return static_cast<DWORD>(VK_NUMPAD0 + number);
    }

    // Any other single character: whichever key types it on this keyboard layout.
    wchar_t character[3]{};
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, name.c_str(), -1, character, 3) != 2) return 0;
    const SHORT scan = VkKeyScanW(character[0]);
    return scan == -1 ? 0 : LOBYTE(scan);
}

bool is_down(int key)
{
    return (GetAsyncKeyState(key) & 0x8000) != 0;
}

} // namespace

Hotkey parse_hotkey(const std::string& text)
{
    Hotkey hotkey;
    std::string rest = text;
    const struct { const char* name; bool Hotkey::*flag; } modifiers[] = {
        {"Ctrl+", &Hotkey::ctrl}, {"Control+", &Hotkey::ctrl}, {"Alt+", &Hotkey::alt},
        {"Shift+", &Hotkey::shift}, {"Win+", &Hotkey::win}, {"Meta+", &Hotkey::win},
    };
    for (bool found = true; found;) {
        found = false;
        for (const auto& modifier : modifiers) {
            const size_t length = strlen(modifier.name);
            // Something must follow, so "Ctrl++" still means Ctrl and the plus key.
            if (rest.size() > length && _strnicmp(rest.c_str(), modifier.name, length) == 0) {
                hotkey.*modifier.flag = true;
                rest.erase(0, length);
                found = true;
            }
        }
    }
    hotkey.key = rest.empty() ? 0 : parse_key(rest);
    return hotkey;
}

HotkeyManager& HotkeyManager::instance()
{
    static HotkeyManager instance;
    return instance;
}

HotkeyManager::~HotkeyManager()
{
    shutdown();
}

bool HotkeyManager::initialize(const std::string& hotkey)
{
    if (initialized_) return true;

    hotkey_ = parse_hotkey(hotkey);
    if (!hotkey_.key) {
        LOG_ERROR(hotkey.empty() ? "No save key is set" : "Unsupported hotkey: " + hotkey);
        return false;
    }

    const HANDLE ready = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!ready) return false;
    thread_ = std::thread(&HotkeyManager::listen, this, ready);
    WaitForSingleObject(ready, INFINITE);
    CloseHandle(ready);
    if (!listening_) {
        thread_.join();
        LOG_ERROR("Could not listen for the save key " + hotkey);
        return false;
    }

    initialized_ = true;
    LOG_INFO("Listening for the save key " + hotkey);
    return true;
}

void HotkeyManager::shutdown()
{
    if (!initialized_) return;
    PostThreadMessageW(thread_id_, WM_QUIT, 0, 0);
    thread_.join();
    listening_ = false;
    initialized_ = false;
}

void HotkeyManager::listen(HANDLE ready)
{
    thread_id_ = GetCurrentThreadId();
    // Windows waits for keyboard hooks before a key reaches the game.
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);

    // Two independent ways to hear the key. Windows silently drops a hook that
    // once answered too slowly, for example after sleep; raw input keeps working.
    WNDCLASSW window_class{};
    window_class.lpfnWndProc = window_proc;
    window_class.hInstance = GetModuleHandleW(nullptr);
    window_class.lpszClassName = kWindowClass;
    RegisterClassW(&window_class);
    const HWND window = CreateWindowExW(0, kWindowClass, L"", 0, 0, 0, 0, 0,
        HWND_MESSAGE, nullptr, window_class.hInstance, nullptr);
    RAWINPUTDEVICE keyboard{0x01, 0x06, RIDEV_INPUTSINK, window};
    const bool raw_input = window && RegisterRawInputDevices(&keyboard, 1, sizeof(keyboard));
    if (!raw_input) LOG_WARNING("Raw keyboard input is unavailable: " + std::to_string(GetLastError()));
    hook_ = SetWindowsHookExW(WH_KEYBOARD_LL, keyboard_hook, window_class.hInstance, 0);
    if (!hook_) LOG_WARNING("Keyboard hook is unavailable: " + std::to_string(GetLastError()));

    listening_ = raw_input || hook_;
    SetEvent(ready);

    MSG message;
    while (listening_ && GetMessageW(&message, nullptr, 0, 0) > 0) DispatchMessageW(&message);

    if (hook_) UnhookWindowsHookEx(hook_);
    hook_ = nullptr;
    if (window) DestroyWindow(window);
    UnregisterClassW(kWindowClass, window_class.hInstance);
}

void HotkeyManager::key_event(Route& route, bool down, DWORD time)
{
    const bool pressed = down && !route.held; // Held keys repeat.
    route.held = down;
    if (!pressed) return;

    // Extra modifiers are fine: people hold Shift or Ctrl while they play.
    if ((hotkey_.ctrl && !is_down(VK_CONTROL)) || (hotkey_.alt && !is_down(VK_MENU)) ||
        (hotkey_.shift && !is_down(VK_SHIFT)) ||
        (hotkey_.win && !is_down(VK_LWIN) && !is_down(VK_RWIN))) return;

    const DWORD since_last = time - last_press_;
    if (last_press_ && (since_last < kSamePressMs || 0 - since_last < kSamePressMs)) return;
    last_press_ = time;
    if (callback_) callback_();
}

LRESULT CALLBACK HotkeyManager::keyboard_hook(int code, WPARAM message, LPARAM data)
{
    if (code >= 0) {
        auto& self = instance();
        const auto& key = *reinterpret_cast<const KBDLLHOOKSTRUCT*>(data);
        if (key.vkCode == self.hotkey_.key) {
            self.key_event(self.hook_route_, message == WM_KEYDOWN || message == WM_SYSKEYDOWN, key.time);
        }
    }
    return CallNextHookEx(nullptr, code, message, data);
}

LRESULT CALLBACK HotkeyManager::window_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam)
{
    if (message == WM_INPUT) {
        auto& self = instance();
        RAWINPUT input;
        UINT size = sizeof(input);
        if (GetRawInputData(reinterpret_cast<HRAWINPUT>(lparam), RID_INPUT, &input, &size,
                sizeof(RAWINPUTHEADER)) != static_cast<UINT>(-1) &&
            input.header.dwType == RIM_TYPEKEYBOARD && input.data.keyboard.VKey == self.hotkey_.key) {
            self.key_event(self.raw_route_, !(input.data.keyboard.Flags & RI_KEY_BREAK),
                static_cast<DWORD>(GetMessageTime()));
        }
    }
    return DefWindowProcW(window, message, wparam, lparam);
}

} // namespace clipvault
