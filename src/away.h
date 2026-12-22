#pragma once

#include <windows.h>
#include <unknwn.h>
#include <vector>

namespace clipvault {

// IAudioMeterInformation up to the one method used here; MinGW does not declare it.
struct AudioMeter : IUnknown {
    virtual HRESULT STDMETHODCALLTYPE GetPeakValue(float* peak) = 0;
};

// Knows when nobody could be making a clip: the PC is locked, its display is
// off, or there has been no input and no sound for a while.
class AwayMonitor {
public:
    ~AwayMonitor();

    void start(HWND window);
    void stop(HWND window);
    // Session and power messages sent to `window`.
    void handle_message(UINT message, WPARAM wparam, LPARAM lparam);

    // Call a few times a second. `playing` is true while a game is in use, which
    // always counts as being there.
    bool update(bool playing);

private:
    bool is_making_sound();
    void release_meters();

    bool locked_ = false;
    bool display_off_ = false;
    bool away_ = false;
    ULONGLONG unavailable_since_ = 0;
    ULONGLONG last_active_ = 0;
    ULONGLONG next_sound_check_ = 0;
    ULONGLONG meters_expire_ = 0;
    HPOWERNOTIFY display_notification_ = nullptr;
    std::vector<AudioMeter*> meters_; // One for every output
};

} // namespace clipvault
