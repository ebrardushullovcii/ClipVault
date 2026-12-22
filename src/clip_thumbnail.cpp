#include "clip_thumbnail.h"
#include "logger.h"
#include "paths.h"

#include <windows.h>

#include <filesystem>
#include <thread>

namespace clipvault {
namespace {

void run(const std::string& clip_path)
{
    const std::filesystem::path clip = paths::to_wide(clip_path);
    const std::filesystem::path folder = paths::to_wide(paths::thumbnail_dir());
    const std::filesystem::path target = folder / (clip.stem().wstring() + L".jpg");
    const std::filesystem::path partial = folder / (clip.stem().wstring() + L".partial.jpg");
    std::error_code error;
    if (std::filesystem::exists(target, error) || !paths::ensure_directory(paths::thumbnail_dir())) return;

    // Same picture as generateClipThumbnail() in ui/src/main/main.ts.
    std::wstring command = L"\"" + paths::to_wide(paths::exe_dir() + "\\ffmpeg.exe") +
        L"\" -hide_banner -loglevel error -y -ss 0.5 -threads 1 -i \"" + clip.wstring() +
        L"\" -vframes 1 -q:v 5 -threads 1 -filter_threads 1 -vf "
        L"scale=480:270:force_original_aspect_ratio=decrease,pad=480:270:(ow-iw)/2:(oh-ih)/2 \"" + partial.wstring() + L"\"";
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION process{};
    // Idle priority: this can happen in the middle of a game.
    if (!CreateProcessW(nullptr, command.data(), nullptr, nullptr, FALSE,
            CREATE_NO_WINDOW | IDLE_PRIORITY_CLASS, nullptr, nullptr, &startup, &process)) {
        LOG_WARNING("Could not start ffmpeg for a thumbnail: " + std::to_string(GetLastError()));
        return;
    }
    if (WaitForSingleObject(process.hProcess, 60000) != WAIT_OBJECT_0) TerminateProcess(process.hProcess, 1);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    std::filesystem::rename(partial, target, error);
    if (error) LOG_WARNING("No thumbnail for " + clip_path);
}

} // namespace

void make_clip_thumbnail(const std::string& clip_path)
{
    std::thread(run, clip_path).detach();
}

} // namespace clipvault
