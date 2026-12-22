#pragma once

#include <windows.h>
#include <string>

namespace clipvault {

// ClipVault ships the signed OBS binaries unmodified. These adjust how they
// behave inside our own process instead of carrying a patched OBS build.

// Keep Windows from throttling a recorder that has no visible window.
void keep_recorder_timing_precise();

// Replace libobs' busy-wait before every frame with a high-resolution timer.
// Call after loading obs.dll and before obs_startup().
void use_timer_for_frame_pacing(HMODULE obs);

// Stop the graphics driver from running worker threads of its own for OBS's
// small rendering job. They mostly spin. Call before OBS creates its device.
void use_single_threaded_drivers(const std::string& exe_dir);

// OBS 31 destroys an NVENC encoder first and then hands it back its textures.
// That touches freed memory and now and then crashes the recorder when it stops
// or restarts. OBS 32 reversed the order; this does so for older versions.
void fix_nvenc_teardown(const std::string& exe_dir);

// Use FFmpeg's fast AAC search. Call after the OBS modules are loaded and
// before any audio encoder starts.
void use_fast_aac_encoder();

} // namespace clipvault
