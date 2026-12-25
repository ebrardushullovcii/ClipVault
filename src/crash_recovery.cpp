#include "crash_recovery.h"
#include "logger.h"
#include "paths.h"

#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <exception>
#include <thread>

namespace clipvault {
namespace {

constexpr char kCrashOption[] = "--crashes=";
constexpr char kHangOption[] = "--hangs=";
constexpr int kMaxQuickCrashes = 3;
constexpr ULONGLONG kQuickCrashMs = 2 * 60 * 1000;
constexpr DWORD kHang = 0xE0564348; // Our own exception code
constexpr DWORD kFrameCheckMs = 2000;
constexpr int kChecksWithoutFrames = 5;
constexpr DWORD kReportTimeoutMs = 20000;
constexpr DWORD kExitTimeoutMs = 12000;

int g_previous_crashes = 0;
int g_previous_hangs = 0;
LONG g_was_hang = 0;
ULONGLONG g_started = 0;
HANDLE g_exiting = nullptr;
HANDLE g_crashing = nullptr;
LPTOP_LEVEL_EXCEPTION_FILTER g_obs_filter = nullptr;
// Prepared up front: a crashing process should do as little as possible.
wchar_t g_program[32768];
wchar_t g_options[256];
std::wstring g_report_folder;

void write_report(const char* text)
{
    SYSTEMTIME now{};
    GetLocalTime(&now);
    wchar_t name[64];
    swprintf(name, 64, L"\\crash-%04d-%02d-%02d-%02d%02d%02d.txt",
        now.wYear, now.wMonth, now.wDay, now.wHour, now.wMinute, now.wSecond);
    const HANDLE file = CreateFileW((g_report_folder + name).c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
        CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return;
    DWORD written = 0;
    WriteFile(file, text, static_cast<DWORD>(strlen(text)), &written, nullptr);
    CloseHandle(file);
}

[[noreturn]] void start_over()
{
    static LONG entered = 0;
    if (InterlockedExchange(&entered, 1)) Sleep(INFINITE); // Another thread is on it.

    const bool exiting = WaitForSingleObject(g_exiting, 0) == WAIT_OBJECT_0;
    const bool quick = GetTickCount64() - g_started < kQuickCrashMs;
    const bool is_hang = InterlockedCompareExchange(&g_was_hang, 0, 0) != 0;
    const int crashes = is_hang ? (quick ? g_previous_crashes : 0) : (quick ? g_previous_crashes + 1 : 1);
    const int hangs = is_hang ? (quick ? g_previous_hangs + 1 : 1) : (quick ? g_previous_hangs : 0);
    if (!exiting) {
        wchar_t command[33000];
        if (crashes < kMaxQuickCrashes && hangs < kMaxQuickCrashes) {
            // --restart waits for this process to be gone.
            swprintf(command, 33000, L"\"%ls\" %ls --restart --crashes=%d --hangs=%d",
                g_program, g_options, crashes, hangs);
        } else {
            // Never silently leave the user with a dead recorder after repeated failures.
            swprintf(command, 33000, L"\"%ls\" --stopped-notice", g_program);
        }
        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        PROCESS_INFORMATION process{};
        if (CreateProcessW(nullptr, command, nullptr, nullptr, FALSE, 0, nullptr, nullptr, &startup, &process)) {
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
        }
    }
    TerminateProcess(GetCurrentProcess(), 1);
    std::abort();
}

[[noreturn]] void recover(const char* report)
{
    static LONG entered = 0;
    if (InterlockedExchange(&entered, 1)) TerminateProcess(GetCurrentProcess(), 1); // Crashed in here.
    write_report(report);
    start_over();
}

// libobs calls this with a full report including every thread's stack.
void obs_crashed(const char* format, va_list arguments, void*)
{
    static char report[256 * 1024];
    std::vsnprintf(report, sizeof(report), format, arguments);
    recover(report);
}

LONG WINAPI crashed(EXCEPTION_POINTERS* exception)
{
    char report[256];
    std::snprintf(report, sizeof(report), "Exception 0x%08lX at %p\r\n",
        exception->ExceptionRecord->ExceptionCode, exception->ExceptionRecord->ExceptionAddress);
    recover(report);
}

LONG WINAPI crashed_in_obs(EXCEPTION_POINTERS* exception)
{
    // A second one would end the process before the first is reported. watch()
    // steps in if the report never comes.
    static LONG entered = 0;
    if (InterlockedExchange(&entered, 1)) Sleep(INFINITE);
    SetEvent(g_crashing);
    return g_obs_filter(exception);
}

// Steps in where the other threads cannot help themselves.
void watch(uint32_t (*count_frames)())
{
    uint32_t frames = count_frames();
    int checks_without_frames = 0;
    const HANDLE events[] = {g_exiting, g_crashing};
    while (true) {
        switch (WaitForMultipleObjects(2, events, FALSE, kFrameCheckMs)) {
        case WAIT_OBJECT_0:
            // Normally the process is gone long before this ends.
            Sleep(kExitTimeoutMs);
            LOG_ERROR("Closing took too long; ending the recorder");
            TerminateProcess(GetCurrentProcess(), 0);
            return;
        case WAIT_OBJECT_0 + 1:
            Sleep(kReportTimeoutMs);
            start_over();
        }
        // Counting checks instead of time keeps a computer waking up from sleep
        // from looking like a hang.
        const uint32_t now = count_frames();
        checks_without_frames = now == frames ? checks_without_frames + 1 : 0;
        frames = now;
        if (checks_without_frames >= kChecksWithoutFrames) recover_from_hang("Rendering");
    }
}

void terminated()
{
    const char* reason = "unknown error";
    try {
        if (const auto current = std::current_exception()) std::rethrow_exception(current);
    } catch (const std::exception& error) {
        reason = error.what();
    } catch (...) {
    }
    char report[1024];
    std::snprintf(report, sizeof(report), "Unhandled C++ exception: %s\r\n", reason);
    recover(report);
}

} // namespace

void install_crash_recovery(const std::string& command_line)
{
    g_started = GetTickCount64();
    g_exiting = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    g_crashing = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    const size_t option = command_line.find(kCrashOption);
    if (option != std::string::npos) g_previous_crashes = std::atoi(command_line.c_str() + option + strlen(kCrashOption));
    const size_t hang_option = command_line.find(kHangOption);
    if (hang_option != std::string::npos) g_previous_hangs = std::atoi(command_line.c_str() + hang_option + strlen(kHangOption));
    GetModuleFileNameW(nullptr, g_program, 32768);
    wcscpy_s(g_options, command_line.find("--background") != std::string::npos ? L"--background" : L"--tray");
    g_report_folder = paths::to_wide(paths::log_dir());
    SetUnhandledExceptionFilter(crashed);
    std::set_terminate(terminated);
}

void cover_obs_crashes(HMODULE obs)
{
    using SetCrashHandler = void (*)(void (*)(const char*, va_list, void*), void*);
    using InstallHandler = void (*)();
    const auto set_handler = reinterpret_cast<SetCrashHandler>(reinterpret_cast<void*>(GetProcAddress(obs, "base_set_crash_handler")));
    const auto install = reinterpret_cast<InstallHandler>(reinterpret_cast<void*>(GetProcAddress(obs, "obs_init_win32_crash_handler")));
    if (!set_handler || !install) return;
    set_handler(obs_crashed, nullptr);
    install(); // Writes better reports than ours: every thread's stack and all loaded modules.
    g_obs_filter = SetUnhandledExceptionFilter(crashed_in_obs);
}

void watch_frames(uint32_t (*count_frames)())
{
    std::thread(watch, count_frames).detach();
}

void recover_from_hang(const std::string& what)
{
    static LONG entered = 0;
    if (InterlockedExchange(&entered, 1)) return;
    InterlockedExchange(&g_was_hang, 1);
    LOG_ERROR(what + " hangs; starting over");
    // Crashing on purpose reports what every thread is stuck on. On a thread of
    // its own, so the caller can still step in if that hangs too.
    std::thread([] { RaiseException(kHang, EXCEPTION_NONCONTINUABLE, 0, nullptr); }).detach();
}

void expect_exit()
{
    SetEvent(g_exiting);
}

int recent_crashes()
{
    return g_previous_crashes;
}

int recent_hangs()
{
    return g_previous_hangs;
}

} // namespace clipvault
