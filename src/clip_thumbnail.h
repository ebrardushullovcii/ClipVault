#pragma once

#include <string>

namespace clipvault {

// Creates the library picture for a new clip in the background, so it is
// already there when the window is opened later.
void make_clip_thumbnail(const std::string& clip_path);

} // namespace clipvault
