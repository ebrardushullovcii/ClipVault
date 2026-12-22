#pragma once

#include <string>
#include <vector>
#include <cstdint>

namespace clipvault {

struct CaptureWindow {
    std::string id;
    std::string title;
    std::string executable;
    std::string full_path;
    bool minimized = false;
    uintptr_t handle = 0;
    unsigned long process_id = 0;
    std::string window_class;
    std::string game;
    unsigned int width = 0;
    unsigned int height = 0;
};

std::vector<CaptureWindow> list_capture_windows();
// Prefer the foreground game, retain the current game across alt-tab, then
// choose an open game. Fullscreen alone never makes a browser/app a game.
// Called every second, so it remembers what each window belongs to instead of
// opening every process again. Call from one thread.
// keep_minimized: stay with the current game while it is minimized.
CaptureWindow find_game_capture_window(const CaptureWindow& current, bool keep_minimized = true);

// The open window matching an id from list_capture_windows(). Titles change, so
// the only window of that program and kind matches as well.
CaptureWindow find_selected_window(const std::string& id);

} // namespace clipvault
