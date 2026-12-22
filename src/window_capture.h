#pragma once

#include <windows.h>

namespace clipvault {

// OBS source that records one window through Windows Graphics Capture, without
// touching the program that owns it. Settings: "window" (HWND), "cursor" (bool).
//
// OBS has such a source as well, but since Windows 11 24H2 it receives at most
// one frame every 16 ms. On a 144 Hz display that means 48 different frames a
// second, so a fifth of every 60 fps clip were repeats. This one asks for every
// refresh and draws straight from the captured buffer instead of a copy of it.
constexpr char kWindowCaptureId[] = "clipvault_window_capture";

void register_window_capture(HMODULE obs);

// Windows 10 draws a yellow border around everything captured this way.
bool window_capture_shows_border();

} // namespace clipvault
