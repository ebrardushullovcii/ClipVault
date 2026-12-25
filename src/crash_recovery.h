#pragma once

#include <windows.h>
#include <cstdint>
#include <string>

namespace clipvault {

// Keeps recording through failures. When the recorder crashes or hangs, it
// leaves a report next to its log and starts again, more careful each time,
// unless it keeps failing right after starting.
//
// Call install_crash_recovery() first thing, and cover_obs_crashes() once
// obs.dll is loaded: libobs has its own handler, which would end the process
// without a trace.
void install_crash_recovery(const std::string& command_line);
void cover_obs_crashes(HMODULE obs);

// Treats it as a hang when `count_frames` stops going up for ten seconds.
void watch_frames(uint32_t (*count_frames)());
// The same for a hang noticed elsewhere.
void recover_from_hang(const std::string& what);

// We are closing: from here on a crash or hang simply ends the process.
void expect_exit();

// How many runs in a row crashed right before this one (excludes render hangs).
int recent_crashes();
// How many runs in a row restarted due to a hang right before this one.
int recent_hangs();

} // namespace clipvault
