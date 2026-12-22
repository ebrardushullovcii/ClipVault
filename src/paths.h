#pragma once

#include <string>

// Where ClipVault keeps things. All paths are UTF-8.
namespace clipvault::paths {

// Folder of the running executable (resources\bin when installed).
const std::string& exe_dir();

// %APPDATA%\ClipVault: settings shared with the window.
std::string config_dir();

// %LOCALAPPDATA%\ClipVault: files only this PC needs.
std::string local_dir();

// %LOCALAPPDATA%\ClipVault\logs. Never the install folder: that is read-only
// when ClipVault is installed for all users.
std::string log_dir();

// Thumbnails the library shows (the window's Electron profile).
std::string thumbnail_dir();

// Creates a folder and its parents.
bool ensure_directory(const std::string& path);

std::wstring to_wide(const std::string& utf8);
std::string to_utf8(const std::wstring& wide);

} // namespace clipvault::paths
