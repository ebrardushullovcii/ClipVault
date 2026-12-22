# Third-party notices

ClipVault is free software under the GNU General Public License, version 2 or (at your option)
any later version. Its source code is at <https://github.com/ebrardushullovcii/ClipVault>. The
licence text is in `ClipVault-LICENSE.txt` next to this file.

The installed app also contains the third-party software listed here. Both FFmpeg builds below
are configured as GPL version 3, so the app as distributed is used under GPL version 3; that
text is in `GPL-3.0.txt`. Every component under the GPL or LGPL names the exact source it was
built from. If one of those links stops working, please open an issue on the ClipVault
repository.

The exact file list is `ui/build/runtimeManifest.cjs` in the ClipVault source.

## Recorder (`resources/bin`)

| Component | Files | Licence | Source |
| --- | --- | --- | --- |
| OBS Studio 31.0.0 (libobs, plugins, helper programs, effect files) | `obs.dll`, `libobs-*.dll`, `obs-plugins/`, `obs-*.exe`, `data/` | GPL-2.0-or-later | <https://github.com/obsproject/obs-studio/tree/31.0.0> |
| FFmpeg 7.0.2, as built for OBS Studio | `avcodec-61.dll`, `avdevice-61.dll`, `avfilter-10.dll`, `avformat-61.dll`, `avutil-59.dll`, `swresample-5.dll`, `swscale-8.dll` | GPL-3.0-or-later (built with `--enable-gpl --enable-version3`) | <https://github.com/FFmpeg/FFmpeg/tree/n7.0.2>, build scripts at <https://github.com/obsproject/obs-deps> |
| Libraries linked into that FFmpeg build | inside the `av*.dll` files | libaom (BSD-2-Clause), SVT-AV1 (BSD-3-Clause-Clear), libvpx (BSD-3-Clause), Opus (BSD-3-Clause), Vorbis and Theora (BSD-3-Clause), LAME (LGPL-2.0-or-later) | linked from <https://github.com/obsproject/obs-deps> |
| x264 (core 164, r3106) | `libx264-164.dll` | GPL-2.0-or-later | <https://code.videolan.org/videolan/x264> |
| SRT | `srt.dll` | MPL-2.0 | <https://github.com/Haivision/srt> |
| librist | `librist.dll` | BSD-2-Clause | <https://code.videolan.org/rist/librist> |
| curl 8.9.1 | `libcurl.dll` | curl licence | <https://github.com/curl/curl/tree/curl-8_9_1> |
| zlib 1.3.1 | `zlib.dll` | zlib licence | <https://github.com/madler/zlib/tree/v1.3.1> |
| pthreads-win32 | `w32-pthreads.dll` | LGPL-2.1-or-later | <https://github.com/obsproject/obs-studio/tree/31.0.0/deps/w32-pthreads> |
| mingw-w64 winpthreads | `libwinpthread-1.dll` | MIT and BSD-3-Clause | <https://github.com/mingw-w64/mingw-w64/tree/master/mingw-w64-libraries/winpthreads> |
| JSON for Modern C++ 3.12.0 | compiled into `ClipVault.exe` | MIT | <https://github.com/nlohmann/json> |
| Microsoft Visual C++ runtime | `vcruntime140.dll`, `vcruntime140_1.dll`, `msvcp140.dll` | Microsoft Software License Terms; redistributed unmodified as the Visual C++ Redistributable | <https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist> |
| Clip saved sound | `clip_saved.wav` | CC0 1.0 | see `clip_saved.LICENSE.txt` |

## FFmpeg command-line tools (`resources/bin`)

FFmpeg 8.0.1, the "full shared" Windows build published by gyan.dev, under GPL-3.0-or-later.
Files: `ffmpeg.exe`, `ffprobe.exe`, `avcodec-62.dll`, `avdevice-62.dll`, `avfilter-11.dll`,
`avformat-62.dll`, `avutil-60.dll`, `swresample-6.dll`, `swscale-9.dll`.

- Source: <https://github.com/FFmpeg/FFmpeg/commit/894da5ca7d>
- Build: <https://github.com/GyanD/codexffmpeg/releases/tag/8.0.1>
- `FFmpeg-README.txt` next to this file is the build's own notice: its configuration and the
  version of every library compiled into it, including x264 and x265 (GPL), SVT-AV1, dav1d
  and libaom.

## Editor

Electron and Chromium ship their own notices as `LICENSE.electron.txt` and
`LICENSES.chromium.html` in the app folder. The JavaScript libraries used by the editor are
React and React DOM (MIT), Zustand (MIT), lucide-react (ISC) and fluent-ffmpeg (MIT).
