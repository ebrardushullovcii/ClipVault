#include "app_audio.h"
#include "audio_devices.h"
#include "capture.h"
#include "capture_control.h"
#include "capture_windows.h"
#include "clip_thumbnail.h"
#include "config.h"
#include "crash_recovery.h"
#include "encoder.h"
#include "game_detector.h"
#include "hotkey.h"
#include "json.hpp"
#include "logger.h"
#include "obs_core.h"
#include "obs_tuning.h"
#include "paths.h"
#include "replay.h"
#include "tray.h"

#include <windows.h>
#include <mmsystem.h>
#include <shellapi.h>

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <string>
#include <vector>

using namespace clipvault;

namespace {

constexpr wchar_t kInstanceMutex[] = L"ClipVaultSingleInstance";
constexpr wchar_t kShutdownEvent[] = L"ClipVaultShutdown";
constexpr DWORD kShutdownTimeoutMs = 30000;
constexpr int kCrashesBeforeCpuEncoder = 2;
constexpr DWORD kFinishSaveMs = 10000;
constexpr DWORD kFinishSaveAtSignOutMs = 4000; // Windows waits five seconds.
// A save finished or failed; the details are in g_save_result.
constexpr UINT kSaveFinishedMessage = WM_APP + 2;

struct SaveResult {
    std::string path;
    bool success = false;
};
std::mutex g_save_result_mutex;
SaveResult g_save_result;

bool has_option(const std::string& command_line, const char* option)
{
    return command_line.find(option) != std::string::npos;
}

// The recorder of 2.0.1 and older ignores the event when it owns the tray icon.
void ask_old_tray_recorder_to_quit()
{
    constexpr WPARAM kOldExitCommand = 6;
    if (const HWND window = FindWindowExW(HWND_MESSAGE, nullptr, L"ClipVaultTrayClass", nullptr)) {
        PostMessageW(window, WM_COMMAND, kOldExitCommand, 0);
    }
}

// Takes the single-instance lock, or returns null while another recorder keeps
// it. With `replace`, asks that recorder to finish first.
HANDLE take_over(bool replace)
{
    const HANDLE mutex = CreateMutexW(nullptr, FALSE, kInstanceMutex);
    if (!mutex) return nullptr;
    DWORD wait = WaitForSingleObject(mutex, 0);
    if (wait == WAIT_TIMEOUT && replace) {
        if (const HANDLE running = OpenEventW(EVENT_MODIFY_STATE, FALSE, kShutdownEvent)) {
            SetEvent(running);
            CloseHandle(running);
        }
        ask_old_tray_recorder_to_quit();
        wait = WaitForSingleObject(mutex, kShutdownTimeoutMs);
    }
    if (wait == WAIT_OBJECT_0 || wait == WAIT_ABANDONED) return mutex;
    CloseHandle(mutex);
    return nullptr;
}

void open_window()
{
    std::string window = ConfigManager::instance().launcher().ui_path;
    if (window.empty()) window = paths::exe_dir() + "\\..\\..\\ClipVault.exe";
    AllowSetForegroundWindow(ASFW_ANY);
    const auto result = reinterpret_cast<INT_PTR>(ShellExecuteW(nullptr, L"open",
        paths::to_wide(window).c_str(), nullptr, nullptr, SW_SHOWNORMAL));
    if (result <= 32) LOG_ERROR("Could not open the window (" + std::to_string(result) + "): " + window);
}

// Asks an open ClipVault window to close along with the recorder.
void close_window()
{
    EnumWindows([](HWND window, LPARAM) -> BOOL {
        wchar_t title[64]{};
        DWORD process_id = 0;
        GetWindowThreadProcessId(window, &process_id);
        if (process_id != GetCurrentProcessId() && GetWindowTextW(window, title, 64) &&
            wcscmp(title, L"ClipVault Editor") == 0) PostMessageW(window, WM_CLOSE, 0, 0);
        return TRUE;
    }, 0);
}

int list_windows()
{
    auto result = nlohmann::json::array();
    for (const auto& window : list_capture_windows()) {
        result.push_back({{"id", window.id}, {"title", window.title},
            {"executable", window.executable}, {"minimized", window.minimized}});
    }
    std::cout << result.dump() << std::endl;
    return 0;
}

int list_audio_devices()
{
    auto result = nlohmann::json::array();
    const auto add = [&result](const auto& devices, const char* type) {
        for (const auto& device : devices) {
            result.push_back({{"id", device.id}, {"name", device.name}, {"type", type}, {"is_default", device.is_default}});
        }
    };
    add(get_output_devices(), "output");
    add(get_input_devices(), "input");
    std::cout << result.dump() << std::endl;
    return 0;
}

int list_monitors()
{
    std::cout << list_capture_monitors_json() << std::endl;
    return 0;
}

// What the window shows about the recorder. The file is gone when we are.
std::wstring status_path()
{
    return paths::to_wide(paths::local_dir() + "\\status.json");
}

void publish_status(const std::string& status, bool recording)
{
    const std::wstring path = status_path();
    const std::wstring partial = path + L".partial";
    {
        std::ofstream file(std::filesystem::path(partial), std::ios::trunc);
        file << nlohmann::json{{"pid", GetCurrentProcessId()}, {"status", status}, {"recording", recording}}.dump();
    }
    MoveFileExW(partial.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING);
}

bool load_settings()
{
    const std::string path = paths::config_dir() + "\\settings.json";
    paths::ensure_directory(paths::config_dir());
    if (ConfigManager::instance().load(path)) return true;
    if (ConfigManager::instance().load(path + ".backup")) {
        LOG_WARNING("The settings file is damaged; using the last good one");
        return true;
    }
    if (GetFileAttributesW(paths::to_wide(path).c_str()) != INVALID_FILE_ATTRIBUTES) {
        LOG_ERROR("Could not read the settings. Leaving them alone rather than recording something else.");
        return false;
    }
    LOG_INFO("No settings yet; using defaults");
    ConfigManager::instance().save(path);
    return true;
}

// Startup problems nobody would otherwise notice: there is no window here.
int fail(const std::string& message)
{
    LOG_ERROR(message);
    MessageBoxW(nullptr, paths::to_wide(message + "\n\nDetails are in " + paths::log_dir()).c_str(),
        L"ClipVault cannot record", MB_OK | MB_ICONERROR | MB_SETFOREGROUND);
    return 1;
}

bool start_recorder(std::string& error)
{
    if (!GameDetector::instance().initialize()) LOG_WARNING("Game detection will be limited");
    if (!OBSCore::instance().initialize(paths::exe_dir())) {
        error = "ClipVault could not start its recording engine. " + OBSCore::instance().last_error();
        return false;
    }
    if (!CaptureManager::instance().initialize()) {
        error = "ClipVault could not start capturing. " + CaptureManager::instance().last_error();
        return false;
    }
    if (!EncoderManager::instance().initialize()) {
        error = "ClipVault found no working video encoder. " + EncoderManager::instance().last_error();
        return false;
    }
    if (!ReplayManager::instance().initialize()) {
        error = "ClipVault could not set up its replay buffer. " + ReplayManager::instance().last_error();
        return false;
    }
    return true;
}

void stop_recorder()
{
    CaptureControl::instance().stop();
    ReplayManager::instance().shutdown();
    EncoderManager::instance().shutdown();
    CaptureManager::instance().shutdown();
    OBSCore::instance().shutdown();
}

void show_save_result()
{
    SaveResult result;
    {
        std::lock_guard<std::mutex> lock(g_save_result_mutex);
        result = g_save_result;
    }
    auto& tray = SystemTray::instance();
    const auto& config = ConfigManager::instance();
    if (!result.success) {
        tray.show_notification("Clip not saved", "Check that there is free space in " + config.output_path(), true);
        return;
    }
    make_clip_thumbnail(result.path);
    const size_t slash = result.path.find_last_of("\\/");
    const std::string folder = result.path.substr(0, slash);
    std::string expected = config.output_path();
    std::replace(expected.begin(), expected.end(), '/', '\\');
    while (expected.size() > 2 && expected.back() == '\\') expected.pop_back();
    std::string actual = folder;
    std::replace(actual.begin(), actual.end(), '/', '\\');
    while (actual.size() > 2 && actual.back() == '\\') actual.pop_back();
    if (_stricmp(actual.c_str(), expected.c_str()) != 0) {
        tray.show_notification("Clip saved somewhere else", expected + " is full or not available. The clip is in " + actual, true);
    } else if (config.ui().show_notifications) {
        tray.show_notification("Clip saved", result.path.substr(slash + 1));
    }
}

int run_message_loop(HANDLE shutdown)
{
    MSG message;
    while (true) {
        if (MsgWaitForMultipleObjects(1, &shutdown, FALSE, INFINITE, QS_ALLINPUT) == WAIT_OBJECT_0) {
            LOG_INFO("Asked to stop");
            return 0;
        }
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
            if (message.message == WM_QUIT) return static_cast<int>(message.wParam);
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
}

int run(HINSTANCE instance, const std::string& command_line)
{
    keep_recorder_timing_precise();
    CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    Logger::instance().set_console_output(has_option(command_line, "--log-to-console"));
    paths::ensure_directory(paths::log_dir());
    Logger::instance().initialize(paths::log_dir() + "\\recorder.log");
    LOG_INFO("ClipVault recorder starting from " + paths::exe_dir());
    install_crash_recovery(command_line);
    if (recent_crashes() || recent_hangs()) {
        const char* kind = (recent_crashes() && recent_hangs()) ? "hang or crash"
                         : (recent_hangs() ? "hang" : "crash");
        LOG_WARNING(std::string("Starting again after a ") + kind +
            "; see the crash report in " + paths::log_dir());
    }

    const HANDLE shutdown = CreateEventW(nullptr, TRUE, FALSE, kShutdownEvent);
    if (shutdown) ResetEvent(shutdown); // The recorder we replaced may have left it set.
    if (!load_settings()) return fail("ClipVault could not read its settings file. Open ClipVault to repair it.");
    const bool cpu_encoder = recent_crashes() >= kCrashesBeforeCpuEncoder;
    if (cpu_encoder) ConfigManager::instance().get().video.encoder = "x264"; // This run only.

    auto& tray = SystemTray::instance();
    auto& control = CaptureControl::instance();
    auto& replay = ReplayManager::instance();
    const bool show_icon = !has_option(command_line, "--background") && !has_option(command_line, "--no-tray");
    if (!tray.initialize(instance, show_icon)) return fail("ClipVault could not create its tray icon.");

    std::string error;
    if (!start_recorder(error)) {
        const int result = fail(error);
        stop_recorder();
        return result;
    }

    const std::string sound = paths::exe_dir() + "\\clip_saved.wav";
    replay.set_save_accepted_callback([sound] {
        if (ConfigManager::instance().ui().play_sound) {
            PlaySoundW(paths::to_wide(sound).c_str(), nullptr, SND_FILENAME | SND_ASYNC | SND_NODEFAULT);
        }
    });
    replay.set_save_callback([&tray](const std::string& path, bool success) {
        std::lock_guard<std::mutex> lock(g_save_result_mutex);
        g_save_result = {path, success};
        PostMessageW(tray.window(), kSaveFinishedMessage, 0, 0);
    });
    control.on_status = [&tray](const std::string& status, bool recording) {
        tray.set_status(status, recording);
        publish_status(status, recording);
    };
    control.on_problem = [&tray](const std::string& title, const std::string& text) { tray.show_notification(title, text, true); };
    tray.on_message = [&control](UINT message, WPARAM wparam, LPARAM lparam) {
        if (message == kSaveFinishedMessage) {
            show_save_result();
            return true;
        }
        if (message == WM_ENDSESSION && wparam) {
            // Signing out or shutting down. Windows may end us right after this.
            ReplayManager::instance().wait_for_save(kFinishSaveAtSignOutMs);
            DeleteFileW(status_path().c_str());
            PostQuitMessage(0);
            return true;
        }
        return control.handle_message(message, wparam, lparam);
    };
    tray.on_command = [](SystemTray::Command command) {
        switch (command) {
        case SystemTray::Command::SaveClip:
            CaptureControl::instance().request_save();
            break;
        case SystemTray::Command::OpenWindow:
            open_window();
            break;
        case SystemTray::Command::OpenClipsFolder:
            paths::ensure_directory(ConfigManager::instance().output_path());
            ShellExecuteW(nullptr, L"open", paths::to_wide(ConfigManager::instance().output_path()).c_str(),
                nullptr, nullptr, SW_SHOWNORMAL);
            break;
        case SystemTray::Command::Exit:
            close_window();
            PostQuitMessage(0);
            break;
        }
    };

    if (!control.start(tray.window())) return fail("ClipVault could not schedule its capture checks.");
    if (cpu_encoder) {
        tray.show_notification("Recording with the CPU for now", "ClipVault crashed twice in a row, so it leaves your "
            "graphics card's video encoder alone until you start it again.", true);
    }
    auto& hotkey = HotkeyManager::instance();
    hotkey.set_callback([&control] { control.request_save(); });
    const std::string& key = ConfigManager::instance().hotkey().save_clip;
    if (!hotkey.initialize(key)) {
        tray.show_notification("No save key", key.empty() ? "Choose a hotkey in ClipVault's settings to save clips."
            : "ClipVault cannot use \"" + key + "\". Choose another hotkey in its settings.", true);
    }

    watch_frames(obs_api::get_total_frames);
    const int result = run_message_loop(shutdown);

    LOG_INFO("Shutting down");
    replay.wait_for_save(kFinishSaveMs);
    expect_exit();
    DeleteFileW(status_path().c_str());
    hotkey.shutdown();
    stop_recorder();
    tray.shutdown();
    if (shutdown) CloseHandle(shutdown);
    LOG_INFO("Goodbye");
    return result;
}

} // namespace

int WINAPI WinMain(HINSTANCE instance, HINSTANCE, LPSTR arguments, int)
{
    // Questions from the window. These must not touch the running recorder.
    const std::string command_line = arguments;
    if (has_option(command_line, "--list-windows")) return list_windows();
    if (has_option(command_line, "--list-monitors")) return list_monitors();
    if (has_option(command_line, "--list-audio-devices")) return list_audio_devices();
    if (has_option(command_line, "--list-audio-apps")) {
        std::cout << build_list_audio_apps_json() << std::endl;
        return 0;
    }
    if (has_option(command_line, "--stopped-notice")) {
        MessageBoxW(nullptr,
            paths::to_wide("ClipVault stopped recording after repeated problems. Open ClipVault to start recording again.\n\nDetails are in " + paths::log_dir()).c_str(),
            L"ClipVault stopped recording", MB_OK | MB_ICONWARNING | MB_SETFOREGROUND);
        return 0;
    }

    const bool quit = has_option(command_line, "--quit");
    const HANDLE lock = take_over(quit || has_option(command_line, "--restart"));
    if (!lock) return quit ? 1 : 0; // Already recording.
    const int result = quit ? 0 : run(instance, command_line);
    Logger::instance().shutdown();
    ReleaseMutex(lock);
    CloseHandle(lock);
    return result;
}
