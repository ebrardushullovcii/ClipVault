#include "logger.h"
#include "config.h"
#include "tray.h"
#include "obs_core.h"
#include "capture.h"
#include "capture_windows.h"
#include "json.hpp"
#include "encoder.h"
#include "replay.h"
#include "hotkey.h"
#include "audio_devices.h"
#include "app_audio.h"
#include "game_catalog.h"
#include "game_detector.h"

#include <windows.h>
#include <mmsystem.h>
#include <shellapi.h>
#include <shlobj.h>
#include <string>
#include <atomic>
#include <cstring>
#include <iostream>

// Command line flags
static bool g_background_mode = false;
static bool g_no_tray = false;
static HANDLE g_shutdown_event = nullptr;
static HANDLE g_single_instance_mutex = nullptr;
static HWINEVENTHOOK g_game_visibility_events = nullptr;

static void CALLBACK on_game_window_event(HWINEVENTHOOK, DWORD event, HWND window,
    LONG object, LONG child, DWORD, DWORD)
{
    const bool unavailable = event == EVENT_SYSTEM_MINIMIZESTART ||
        ((event == EVENT_OBJECT_HIDE || event == EVENT_OBJECT_DESTROY) && object == OBJID_WINDOW && child == CHILDID_SELF);
    if (unavailable &&
        reinterpret_cast<uintptr_t>(window) == clipvault::CaptureManager::instance().game_window().handle) {
        // Pause before WGC loses its texture. Waiting for the availability timer
        // can otherwise encode a short black interval during minimization.
        clipvault::ReplayManager::instance().set_capture_paused(true);
    }
}

static HWINEVENTHOOK watch_game_window_events()
{
    const auto& mode = clipvault::ConfigManager::instance().video().capture_target;
    if (mode != "game" && mode != "hybrid") return nullptr;
    if (mode == "hybrid") {
        g_game_visibility_events = SetWinEventHook(EVENT_OBJECT_DESTROY, EVENT_OBJECT_HIDE,
            nullptr, on_game_window_event, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
        if (!g_game_visibility_events) LOG_WARNING("Could not watch game closing; using periodic checks: " + std::to_string(GetLastError()));
    }
    // Out-of-context Windows notifications do not inject code into the game.
    const auto hook = SetWinEventHook(EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZESTART,
        nullptr, on_game_window_event, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
    if (!hook) LOG_WARNING("Could not watch game minimization; using periodic checks: " + std::to_string(GetLastError()));
    return hook;
}

static void stop_game_window_events(HWINEVENTHOOK minimize_hook)
{
    for (auto hook : {minimize_hook, g_game_visibility_events}) {
        if (hook && !UnhookWinEvent(hook)) LOG_WARNING("Could not stop game window notifications: " + std::to_string(GetLastError()));
    }
    g_game_visibility_events = nullptr;
}

static std::string detect_capture_game()
{
    const auto& cfg = clipvault::ConfigManager::instance();
    const auto& video = cfg.video();
    if (video.capture_target == "window") {
        const size_t separator = video.capture_window.rfind(':');
        if (separator == std::string::npos) return {};
        std::string executable = video.capture_window.substr(separator + 1);
        for (const auto& escape : {std::make_pair(std::string("#3A"), std::string(":")),
                                   std::make_pair(std::string("#22"), std::string("#"))}) {
            size_t position = 0;
            while ((position = executable.find(escape.first, position)) != std::string::npos) {
                executable.replace(position, escape.first.size(), escape.second);
                position += escape.second.size();
            }
        }
        const std::string identified = clipvault::GameCatalog::instance().identify_game(executable, "");
        if (!identified.empty()) return identified;
        const auto game = clipvault::GameDatabase::instance().find_game_by_process(executable);
        return game ? game->name : "";
    }

    // Use the rolling clip-window timeline across monitor, hybrid, and game modes
    // so Alt-Tabbing to Discord or closing the game right before F9 still tags the right game.
    std::string dominant = clipvault::GameDetector::instance().dominant_game_in_window(cfg.buffer_seconds());
    if (!dominant.empty()) return dominant;
    if (video.capture_target == "game" || video.capture_target == "hybrid") {
        const auto& active_game = clipvault::CaptureManager::instance().game_window().game;
        if (!active_game.empty()) return active_game;
    }
    return clipvault::GameDetector::instance().detect_game_from_foreground();
}

static void CALLBACK check_capture_state(HWND, UINT, UINT_PTR, DWORD)
{
    // Source warm-up pumps window messages. Do not reenter from the timer.
    static bool checking = false;
    if (checking) return;
    struct CheckGuard { bool& flag; CheckGuard(bool& f) : flag(f) { flag = true; } ~CheckGuard() { flag = false; } } guard(checking);
    auto& capture = clipvault::CaptureManager::instance();
    auto& replay = clipvault::ReplayManager::instance();
    const auto& mode = clipvault::ConfigManager::instance().video().capture_target;
    const ULONGLONG now = GetTickCount64();
    static ULONGLONG next_game_check = 0;
    static ULONGLONG next_timeline_poll = 0;
    static ULONGLONG next_start_attempt = 0;
    static bool changing_target = false;
    if ((mode == "game" || mode == "hybrid") && now >= next_game_check) {
        next_game_check = now + 1000;
        auto target = clipvault::find_game_capture_window(capture.game_window());
        if (mode == "hybrid" && target.minimized) target = clipvault::find_game_capture_window({});
        const auto& current = capture.game_window();
        const bool changed = target.handle != current.handle || target.process_id != current.process_id ||
            (!capture.has_video() && (target.id != current.id || mode == "hybrid"));
        changing_target = mode == "game" && changed;
        if (changed && mode == "hybrid" && !replay.is_save_pending()) {
            if (!replay.switch_hybrid_capture(target)) next_game_check = GetTickCount64() + 10000;
            std::cout << "[CAPTURE_GAME]" << capture.game_window().game << std::endl;
        } else if (changed && mode == "game" && !replay.is_save_pending()) {
            if (replay.is_active()) replay.stop();
            if (replay.is_stopped()) {
                if (!capture.set_game_window(target)) LOG_ERROR(capture.last_error());
                changing_target = false;
                next_start_attempt = 0;
                std::cout << "[CAPTURE_GAME]" << capture.game_window().game << std::endl;
            }
        }
    }

    // 1 Hz rolling game timeline + per-app audio route sync (also triggered immediately on new audio sessions).
    auto& app_audio = clipvault::AppAudioManager::instance();
    const bool audio_session_dirty = app_audio.consume_session_dirty();
    if (now >= next_timeline_poll) {
        next_timeline_poll = now + 1000;
        clipvault::GameDetector::instance().poll_active_game(
            capture.game_window(),
            clipvault::ConfigManager::instance().buffer_seconds());
        if (app_audio.is_active()) {
            app_audio.sync_routes();
        }
    } else if (audio_session_dirty && app_audio.is_active()) {
        app_audio.sync_routes();
    }
    bool ready = capture.has_video() && !changing_target;
    if ((mode == "game" || mode == "hybrid") && ready && replay.is_stopped() && now >= next_start_attempt) {
        next_start_attempt = now + 5000; // Avoid repeated encoder initialization on failure.
        if (!replay.start()) LOG_ERROR(replay.last_error());
    }
    if (mode == "window" || mode == "game" || mode == "hybrid") {
        if (replay.is_active() && !replay.set_capture_paused(!ready)) return;
        ready = ready && replay.is_active();
    }
    static int previous = -1;
    if (previous != static_cast<int>(ready)) {
        previous = ready;
        std::cout << "[CAPTURE_STATE]" << (ready ? "ready" : mode == "game" ? "waiting-game" : "waiting") << std::endl;
    }
}

// Check for single instance
bool check_single_instance()
{
    // Try to create a named mutex
    g_single_instance_mutex = CreateMutexA(nullptr, TRUE, "ClipVaultSingleInstance");
    
    if (g_single_instance_mutex == nullptr) {
        // Failed to create mutex
        return false;
    }
    
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        // Another instance is already running
        CloseHandle(g_single_instance_mutex);
        g_single_instance_mutex = nullptr;
        return false;
    }
    
    return true;
}

void release_single_instance()
{
    if (g_single_instance_mutex) {
        ReleaseMutex(g_single_instance_mutex);
        CloseHandle(g_single_instance_mutex);
        g_single_instance_mutex = nullptr;
    }
}

// Parse command line arguments
void parse_arguments(LPSTR lpCmdLine)
{
    std::string cmdLine(lpCmdLine);
    
    if (cmdLine.find("--background") != std::string::npos ||
        cmdLine.find("--service") != std::string::npos) {
        g_background_mode = true;
        g_no_tray = true;
        LOG_INFO("Running in background/service mode");
    }
    
    if (cmdLine.find("--no-tray") != std::string::npos) {
        g_no_tray = true;
        LOG_INFO("Tray icon disabled");
    }
}


// Get the directory where the exe is located
std::string get_exe_directory()
{
    char path[MAX_PATH];
    GetModuleFileNameA(nullptr, path, MAX_PATH);

    std::string exe_path(path);
    size_t last_slash = exe_path.find_last_of("\\/");
    if (last_slash != std::string::npos) {
        return exe_path.substr(0, last_slash);
    }
    return ".";
}

// Create directory and all parent directories
bool create_directory_recursive(const std::string& path)
{
    // Use SHCreateDirectoryExA which creates parent dirs automatically
    int result = SHCreateDirectoryExA(nullptr, path.c_str(), nullptr);
    return result == ERROR_SUCCESS || result == ERROR_ALREADY_EXISTS;
}

bool play_clip_sound(const std::string& sound_path)
{
    if (sound_path.empty()) {
        return false;
    }

    static std::atomic<bool> logged_missing{false};
    static std::atomic<bool> logged_failed{false};

    DWORD attrs = GetFileAttributesA(sound_path.c_str());
    if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & FILE_ATTRIBUTE_DIRECTORY)) {
        bool expected = false;
        if (logged_missing.compare_exchange_strong(expected, true)) {
            LOG_WARNING("Clip sound not found: " + sound_path);
        }
        return false;
    }

    if (!PlaySoundA(sound_path.c_str(), nullptr, SND_FILENAME | SND_ASYNC | SND_NODEFAULT)) {
        bool expected = false;
        if (logged_failed.compare_exchange_strong(expected, true)) {
            LOG_WARNING("Failed to play clip sound: " + sound_path);
        }
        return false;
    }

    return true;
}

// Handle menu selections from tray
void on_menu_action(int menu_id)
{
    switch (menu_id) {
        case clipvault::SystemTray::MENU_OPEN_FOLDER: {
            const std::string& clips_path = clipvault::ConfigManager::instance().output_path();

            // Create clips folder if it doesn't exist
            create_directory_recursive(clips_path);

            LOG_INFO("Opening clips folder: " + clips_path);
            ShellExecuteA(nullptr, "open", clips_path.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
            break;
        }

        case clipvault::SystemTray::MENU_EXIT_SERVICE:
            LOG_INFO("Exit service requested from menu");
            clipvault::SystemTray::instance().quit();
            break;
    }
}

// Background mode message loop
int run_background_mode()
{
    LOG_INFO("Running in background mode - no tray, hotkey active");
    
    // Create event for shutdown signaling
    g_shutdown_event = CreateEventA(nullptr, TRUE, FALSE, "ClipVaultShutdown");
    if (!g_shutdown_event) {
        LOG_ERROR("Failed to create shutdown event");
        return 1;
    }
    
    MSG msg;
    bool running = true;
    HANDLE wait_handles[] = { g_shutdown_event };
    
    while (running) {
        DWORD wait_result = MsgWaitForMultipleObjects(
            1,
            wait_handles,
            FALSE,
            INFINITE,
            QS_ALLINPUT
        );

        if (wait_result == WAIT_OBJECT_0) {
            LOG_INFO("Shutdown event received");
            running = false;
            break;
        }

        if (wait_result == WAIT_OBJECT_0 + 1) {
            while (PeekMessageA(&msg, nullptr, 0, 0, PM_REMOVE)) {
                if (msg.message == WM_QUIT) {
                    running = false;
                    break;
                }
                TranslateMessage(&msg);
                DispatchMessageA(&msg);
            }
            continue;
        }

        if (wait_result == WAIT_FAILED) {
            LOG_ERROR("Background wait failed: " + std::to_string(GetLastError()));
            running = false;
            break;
        }

        // Unexpected wakeup - drain any pending messages before waiting again.
        while (PeekMessageA(&msg, nullptr, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) {
                running = false;
                break;
            }
            TranslateMessage(&msg);
            DispatchMessageA(&msg);
        }
    }
    
    if (g_shutdown_event) {
        CloseHandle(g_shutdown_event);
        g_shutdown_event = nullptr;
    }
    
    return 0;
}

int WINAPI WinMain(HINSTANCE hInstance, HINSTANCE hPrevInstance, LPSTR lpCmdLine, int nCmdShow)
{
    (void)hPrevInstance;
    (void)nCmdShow;

    // Enumeration must not initialize OBS, take the recorder mutex, or truncate its log.
    if (std::string(lpCmdLine) == "--list-windows") {
        auto result = nlohmann::json::array();
        for (const auto& window : clipvault::list_capture_windows()) {
            result.push_back({{"id", window.id}, {"title", window.title},
                {"executable", window.executable}, {"minimized", window.minimized}});
        }
        std::cout << result.dump() << std::endl;
        return 0;
    }

    std::string cmdLineStr(lpCmdLine);

    // Handle --list-audio-apps flag (used by UI Settings app picker)
    if (cmdLineStr.find("--list-audio-apps") != std::string::npos) {
        std::cout << clipvault::build_list_audio_apps_json() << std::endl;
        return 0;
    }

    // Handle --list-audio-devices flag (used by UI to enumerate devices)
    if (cmdLineStr.find("--list-audio-devices") != std::string::npos) {
        auto output_devices = clipvault::get_output_devices();
        auto input_devices = clipvault::get_input_devices();

        std::cout << "[";

        bool first = true;
        for (const auto& dev : output_devices) {
            if (!first) std::cout << ",";
            first = false;
            std::cout << "{\"id\":\"" << clipvault::escape_json_string(dev.id) << "\",\"name\":\"" << clipvault::escape_json_string(dev.name) << "\",\"type\":\"output\",\"is_default\":" << (dev.is_default ? "true" : "false") << "}";
        }

        for (const auto& dev : input_devices) {
            if (!first) std::cout << ",";
            first = false;
            std::cout << "{\"id\":\"" << clipvault::escape_json_string(dev.id) << "\",\"name\":\"" << clipvault::escape_json_string(dev.name) << "\",\"type\":\"input\",\"is_default\":" << (dev.is_default ? "true" : "false") << "}";
        }

        std::cout << "]";
        return 0;
    }

    // Get exe directory for relative paths
    std::string exe_dir = get_exe_directory();
    const std::string clip_sound_path = exe_dir + "\\clip_saved.wav";

    // Initialize logger
    std::string log_path = exe_dir + "\\clipvault.log";
    if (!clipvault::Logger::instance().initialize(log_path)) {
        MessageBoxA(nullptr, "Failed to initialize logger", "ClipVault Error", MB_OK | MB_ICONERROR);
        return 1;
    }

    // Parse command line arguments
    parse_arguments(lpCmdLine);

    // Check single instance (prevent multiple backends)
    if (!check_single_instance()) {
        LOG_INFO("Another instance of ClipVault is already running. Exiting.");
        clipvault::Logger::instance().shutdown();
        return 0;
    }
    LOG_INFO("Single instance lock acquired");

    LOG_INFO("===========================================");
    LOG_INFO("ClipVault v0.1.0 Starting");
    LOG_INFO("===========================================");
    LOG_INFO("Executable directory: " + exe_dir);
    LOG_INFO("Log file: " + log_path);
    LOG_INFO("Background mode: " + std::string(g_background_mode ? "yes" : "no"));
    LOG_INFO("No tray: " + std::string(g_no_tray ? "yes" : "no"));

    // Load configuration from standard AppData location
    // This ensures both backend and UI use the same config file
    char appdata_path[MAX_PATH];
    if (SUCCEEDED(SHGetFolderPathA(nullptr, CSIDL_APPDATA, nullptr, 0, appdata_path))) {
        std::string config_dir = std::string(appdata_path) + "\\ClipVault";
        std::string config_path = config_dir + "\\settings.json";
        
        // Create config directory if it doesn't exist
        CreateDirectoryA(config_dir.c_str(), nullptr);
        
        bool config_loaded = clipvault::ConfigManager::instance().load(config_path);
        
        if (config_loaded) {
            LOG_INFO("Configuration loaded from: " + config_path);
        } else {
            if (GetFileAttributesA(config_path.c_str()) != INVALID_FILE_ATTRIBUTES) {
                LOG_ERROR("Could not read existing settings. Leave them intact and stop instead of recording a different target.");
                clipvault::Logger::instance().shutdown();
                return 1;
            }
            LOG_WARNING("No config found at: " + config_path + ", using defaults");
            // Save default config for next time
            clipvault::ConfigManager::instance().save(config_path);
            LOG_INFO("Default config saved to: " + config_path);
        }
    } else {
        LOG_ERROR("Failed to get AppData path, using default configuration");
    }

    // Create output directory
    create_directory_recursive(clipvault::ConfigManager::instance().output_path());

    // Initialize game detector (loads game database + local launcher manifests + GameConfigStore)
    // before capture so per-app audio routing and game window selection have the full catalog ready.
    auto& game_detector = clipvault::GameDetector::instance();
    if (!game_detector.initialize()) {
        LOG_WARNING("Failed to initialize game detector - game detection will be limited");
    } else {
        LOG_INFO("Game detector initialized successfully");
    }

    // Initialize OBS
    auto& obs = clipvault::OBSCore::instance();
    if (!obs.initialize(exe_dir)) {
        LOG_ERROR("Failed to initialize OBS: " + obs.last_error());
        if (!g_background_mode) {
            MessageBoxA(nullptr, ("Failed to initialize OBS:\n" + obs.last_error()).c_str(),
                        "ClipVault Error", MB_OK | MB_ICONERROR);
        }
        clipvault::Logger::instance().shutdown();
        return 1;
    }

    // Initialize capture sources
    auto& capture = clipvault::CaptureManager::instance();
    if (!capture.initialize()) {
        LOG_ERROR("Failed to initialize capture: " + capture.last_error());
        if (!g_background_mode) {
            MessageBoxA(nullptr, ("Failed to initialize capture:\n" + capture.last_error()).c_str(),
                        "ClipVault Error", MB_OK | MB_ICONERROR);
        }
        obs.shutdown();
        clipvault::Logger::instance().shutdown();
        return 1;
    }

    // Initialize encoders
    auto& encoder = clipvault::EncoderManager::instance();
    if (!encoder.initialize()) {
        LOG_ERROR("Failed to initialize encoders: " + encoder.last_error());
        if (!g_background_mode) {
            MessageBoxA(nullptr, ("Failed to initialize encoders:\n" + encoder.last_error()).c_str(),
                        "ClipVault Error", MB_OK | MB_ICONERROR);
        }
        capture.shutdown();
        obs.shutdown();
        clipvault::Logger::instance().shutdown();
        return 1;
    }

    // Initialize and start replay buffer
    auto& replay = clipvault::ReplayManager::instance();
    if (!replay.initialize()) {
        LOG_ERROR("Failed to initialize replay buffer: " + replay.last_error());
        if (!g_background_mode) {
            MessageBoxA(nullptr, ("Failed to initialize replay buffer:\n" + replay.last_error()).c_str(),
                        "ClipVault Error", MB_OK | MB_ICONERROR);
        }
        encoder.shutdown();
        capture.shutdown();
        obs.shutdown();
        clipvault::Logger::instance().shutdown();
        return 1;
    }

    // Start the replay buffer
    if (clipvault::ConfigManager::instance().video().capture_target != "game" && !replay.start()) {
        LOG_ERROR("Failed to start replay buffer: " + replay.last_error());
        if (!g_background_mode) {
            MessageBoxA(nullptr, ("Failed to start replay buffer:\n" + replay.last_error()).c_str(),
                        "ClipVault Error", MB_OK | MB_ICONERROR);
        }
        replay.shutdown();
        encoder.shutdown();
        capture.shutdown();
        obs.shutdown();
        clipvault::Logger::instance().shutdown();
        return 1;
    }

    replay.set_save_accepted_callback([clip_sound_path]() {
        if (clipvault::ConfigManager::instance().ui().play_sound) {
            play_clip_sound(clip_sound_path);
        }
    });

    const HWINEVENTHOOK game_window_events = watch_game_window_events();
    check_capture_state(nullptr, 0, 0, 0);
    const UINT_PTR capture_timer = SetTimer(nullptr, 0, 250, check_capture_state);
    if (!capture_timer) {
        stop_game_window_events(game_window_events);
        LOG_ERROR("Failed to start capture availability checks: " + std::to_string(GetLastError()));
        replay.shutdown();
        encoder.shutdown();
        capture.shutdown();
        obs.shutdown();
        return 1;
    }
    int result = 0;

    if (!g_no_tray && !g_background_mode) {
        // Initialize system tray (also initializes hotkey manager with tray window handle)
        auto& tray = clipvault::SystemTray::instance();
        if (!tray.initialize(hInstance)) {
            LOG_ERROR("Failed to initialize system tray");
            if (!g_background_mode) {
                MessageBoxA(nullptr, "Failed to initialize system tray", "ClipVault Error", MB_OK | MB_ICONERROR);
            }
            clipvault::Logger::instance().shutdown();
            return 1;
        }

        // Set menu callback
        tray.set_menu_callback(on_menu_action);

        // Set callback to open UI when "Open" is clicked or tray icon is clicked
        const auto& launcher_config = clipvault::ConfigManager::instance().launcher();
        if (!launcher_config.ui_path.empty()) {
            tray.set_open_ui_callback([ui_path = launcher_config.ui_path]() {
                LOG_INFO("Opening UI: " + ui_path);
                HINSTANCE result = ShellExecuteA(nullptr, "open", ui_path.c_str(), "--from-backend-tray", nullptr, SW_SHOW);
                if (reinterpret_cast<INT_PTR>(result) > 32) {
                    clipvault::SystemTray::instance().set_app_running(true);
                    clipvault::SystemTray::instance().quit();
                    return;
                }

                LOG_ERROR("Failed to launch UI: " + ui_path + " (ShellExecuteA=" + std::to_string(reinterpret_cast<INT_PTR>(result)) + ")");
            });
        } else {
            // Try to find UI relative to backend
            // Backend is at: resources/bin/ClipVault.exe
            // UI is at: ClipVault.exe (same level as resources/)
            std::string ui_exe = exe_dir + "\\..\\..\\ClipVault.exe";
            LOG_INFO("Looking for UI at: " + ui_exe);
            tray.set_open_ui_callback([ui_exe]() {
                LOG_INFO("Opening UI: " + ui_exe);
                HINSTANCE result = ShellExecuteA(nullptr, "open", ui_exe.c_str(), "--from-backend-tray", nullptr, SW_SHOW);
                if (reinterpret_cast<INT_PTR>(result) > 32) {
                    clipvault::SystemTray::instance().set_app_running(true);
                    clipvault::SystemTray::instance().quit();
                    return;
                }

                LOG_ERROR("Failed to launch UI: " + ui_exe + " (ShellExecuteA=" + std::to_string(reinterpret_cast<INT_PTR>(result)) + ")");
            });
        }
        tray.set_tray_click_callback([ui_path = launcher_config.ui_path, ui_exe = std::string(exe_dir + "\\..\\..\\ClipVault.exe")]() {
            if (!ui_path.empty()) {
                LOG_INFO("Opening UI from tray click: " + ui_path);
                HINSTANCE result = ShellExecuteA(nullptr, "open", ui_path.c_str(), "--from-backend-tray", nullptr, SW_SHOW);
                if (reinterpret_cast<INT_PTR>(result) > 32) {
                    clipvault::SystemTray::instance().set_app_running(true);
                    clipvault::SystemTray::instance().quit();
                    return;
                }

                LOG_ERROR("Failed to launch UI from tray click: " + ui_path + " (ShellExecuteA=" + std::to_string(reinterpret_cast<INT_PTR>(result)) + ")");
            } else {
                LOG_INFO("Opening UI from tray click: " + ui_exe);
                HINSTANCE result = ShellExecuteA(nullptr, "open", ui_exe.c_str(), "--from-backend-tray", nullptr, SW_SHOW);
                if (reinterpret_cast<INT_PTR>(result) > 32) {
                    clipvault::SystemTray::instance().set_app_running(true);
                    clipvault::SystemTray::instance().quit();
                    return;
                }

                LOG_ERROR("Failed to launch UI from tray click: " + ui_exe + " (ShellExecuteA=" + std::to_string(reinterpret_cast<INT_PTR>(result)) + ")");
            }
        });

        // Setup hotkey callback to trigger save
        auto& hotkey = clipvault::HotkeyManager::instance();
        hotkey.set_callback([&replay]() {
            LOG_INFO("Hotkey callback executing - triggering save...");
            
            // Use the selected capture target when naming a clip.
            std::string detected_game = detect_capture_game();
            if (!detected_game.empty()) {
                LOG_INFO("Game detected: " + detected_game);
            } else {
                LOG_INFO("No game detected in foreground window");
            }
            
            // Set game for this save operation
            replay.set_current_game(detected_game);
            
            if (!replay.save_clip()) {
                LOG_ERROR("Failed to save clip: " + replay.last_error());
            }
        });
        LOG_INFO("Hotkey registered - ready to save clips");

        // Set callback for when clip is saved
        const auto& ui_config = clipvault::ConfigManager::instance().ui();
        replay.set_save_callback([&ui_config](const std::string& path, bool success) {
            if (success) {
                if (ui_config.show_notifications) {
                    clipvault::SystemTray::instance().show_notification("Clip Saved", "Saved to: " + path);
                }
            } else {
                clipvault::SystemTray::instance().show_notification("Save Failed", "Could not save clip");
            }
        });

        // Show startup notification
        tray.show_notification("ClipVault", "Running in system tray. Right-click for options.");

        LOG_INFO("ClipVault is now running in the system tray");
        LOG_INFO("Right-click the tray icon for options");

        // Run message loop (blocks until quit)
        result = tray.run();

        // Cleanup tray
        tray.shutdown();
    } else {
        // No-tray mode (background/service) - still need hotkeys
        auto& hotkey = clipvault::HotkeyManager::instance();
        const auto& hotkey_config = clipvault::ConfigManager::instance().hotkey();
        if (!hotkey.initialize(hotkey_config.save_clip, nullptr)) {
            LOG_ERROR("Failed to initialize hotkey manager in background mode");
        } else {
            hotkey.set_callback([&replay]() {
                LOG_INFO("Hotkey callback executing - triggering save...");
                
                // Detect game from foreground window
                std::string detected_game = detect_capture_game();
                if (!detected_game.empty()) {
                    LOG_INFO("Game detected: " + detected_game);
                } else {
                    LOG_INFO("No game detected in foreground window");
                }
                
                // Set game for this save operation
                replay.set_current_game(detected_game);
                
                if (!replay.save_clip()) {
                    LOG_ERROR("Failed to save clip: " + replay.last_error());
                }
            });
            LOG_INFO("Hotkey registered in background mode");
        }

        // Set callback for when clip is saved (log only, no UI)
        replay.set_save_callback([](const std::string& path, bool success) {
            if (success) {
                LOG_INFO("Clip saved to: " + path);
            } else {
                LOG_ERROR("Failed to save clip");
            }
        });

        LOG_INFO("ClipVault backend running in background mode");
        
        // Run background message loop
        result = run_background_mode();
        
        // Cleanup hotkey
        hotkey.shutdown();
    }

    // Cleanup
    KillTimer(nullptr, capture_timer);
    stop_game_window_events(game_window_events);
    LOG_INFO("Shutting down...");
    replay.shutdown();
    encoder.shutdown();
    capture.shutdown();
    obs.shutdown();

    LOG_INFO("===========================================");
    LOG_INFO("ClipVault shutdown complete");
    LOG_INFO("===========================================");

    // Release single instance lock
    release_single_instance();

    clipvault::Logger::instance().shutdown();

    return result;
}
