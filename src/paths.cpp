#include "paths.h"

#include <windows.h>
#include <shlobj.h>

namespace clipvault::paths {
namespace {

// Prefer the environment, like the window does, so both always agree.
std::string known_folder(const wchar_t* variable, REFKNOWNFOLDERID id)
{
    wchar_t value[32768];
    const DWORD length = GetEnvironmentVariableW(variable, value, 32768);
    if (length > 0 && length < 32768) return to_utf8(value);

    std::string result;
    PWSTR path = nullptr;
    if (SUCCEEDED(SHGetKnownFolderPath(id, 0, nullptr, &path)) && path) result = to_utf8(path);
    CoTaskMemFree(path);
    return result;
}

} // namespace

std::wstring to_wide(const std::string& utf8)
{
    if (utf8.empty()) return {};
    const int size = MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0);
    std::wstring result(static_cast<size_t>(size), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), result.data(), size);
    return result;
}

std::string to_utf8(const std::wstring& wide)
{
    if (wide.empty()) return {};
    const int size = WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), nullptr, 0, nullptr, nullptr);
    std::string result(static_cast<size_t>(size), '\0');
    WideCharToMultiByte(CP_UTF8, 0, wide.data(), static_cast<int>(wide.size()), result.data(), size, nullptr, nullptr);
    return result;
}

const std::string& exe_dir()
{
    static const std::string directory = [] {
        std::wstring path(32768, L'\0');
        path.resize(GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size())));
        const size_t slash = path.find_last_of(L"\\/");
        return slash == std::wstring::npos ? std::string(".") : to_utf8(path.substr(0, slash));
    }();
    return directory;
}

std::string config_dir()
{
    return known_folder(L"APPDATA", FOLDERID_RoamingAppData) + "\\ClipVault";
}

std::string local_dir()
{
    return known_folder(L"LOCALAPPDATA", FOLDERID_LocalAppData) + "\\ClipVault";
}

std::string log_dir()
{
    return local_dir() + "\\logs";
}

std::string thumbnail_dir()
{
    return known_folder(L"APPDATA", FOLDERID_RoamingAppData) + "\\clipvault-ui\\thumbnails";
}

bool ensure_directory(const std::string& path)
{
    const int result = SHCreateDirectoryExW(nullptr, to_wide(path).c_str(), nullptr);
    return result == ERROR_SUCCESS || result == ERROR_ALREADY_EXISTS || result == ERROR_FILE_EXISTS;
}

} // namespace clipvault::paths
