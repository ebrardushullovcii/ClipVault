// The complete list of files shipped in resources/bin, where each one comes
// from, and why it is there. stageRuntime.cjs copies exactly this list and
// packageGuard.cjs fails the build when the packaged folder differs from it.
//
// Adding a file: put it in the right group below. Dropping one: delete the
// line, then prove the recorder still loads every plugin, captures the monitor
// and a game window, writes all six audio tracks and saves a clip.

// FFmpeg command-line tools: the editor uses them for thumbnails, metadata,
// trim, export and audio extraction, and the recorder starts ffmpeg.exe from
// its own folder for the thumbnail of a new clip.
//
// The shared form of the "full" build, so both tools use one set of DLLs
// instead of each carrying its own 211 MB copy. Its DLL names (avcodec-62 ...)
// differ from the FFmpeg 7.0.2 DLLs OBS loads (avcodec-61 ...), so the two
// generations sit side by side in one folder. A 7.x build would collide.
const ffmpeg = {
  version: '8.0.1',
  build: 'full_build-shared (gyan.dev)',
  license: 'GPL-3.0-or-later',
  url: 'https://github.com/GyanD/codexffmpeg/releases/download/8.0.1/ffmpeg-8.0.1-full_build-shared.zip',
  sha256: 'e4a40b46e3a3f3e5f2ed28352bd1fd6c733ae3808a8743682ef7f0d4e20c7d51',
  archiveRoot: 'ffmpeg-8.0.1-full_build-shared',
  // What export, thumbnails and audio extraction rely on. Staging fails if
  // the pinned build stops listing any of these.
  requiredEncoders: [
    'h264_nvenc', // NVIDIA
    'av1_nvenc',
    'h264_amf', // AMD
    'av1_amf',
    'h264_qsv', // Intel
    'av1_qsv',
    'libx264', // software H.264
    'libsvtav1', // software AV1
    'aac',
    'mjpeg', // thumbnails
  ],
  requiredDecoders: ['h264', 'hevc', 'libdav1d', 'aac'],
}

const obsVersion = '31.0.0'

const libobsEffects = [
  'area',
  'bicubic_scale',
  'bilinear_lowres_scale',
  'color',
  'default',
  'default_rect',
  'deinterlace_base',
  'deinterlace_blend',
  'deinterlace_blend_2x',
  'deinterlace_discard',
  'deinterlace_discard_2x',
  'deinterlace_linear',
  'deinterlace_linear_2x',
  'deinterlace_yadif',
  'deinterlace_yadif_2x',
  'format_conversion',
  'lanczos_scale',
  'opaque',
  'premultiplied_alpha',
  'repeat',
  'solid',
].map(name => `${name}.effect`)

// OBS plugins the recorder loads.
const obsPlugins = [
  'win-capture', // monitor_capture
  'win-wasapi', // wasapi_output_capture and wasapi_input_capture
  'obs-ffmpeg', // replay_buffer, ffmpeg_aac, AMF encoders, FFmpeg NVENC fallback
  'obs-nvenc', // obs_nvenc_h264_tex, obs_nvenc_av1_tex and their fallbacks
  'obs-x264', // obs_x264 software fallback
  'obs-qsv11', // Intel Quick Sync encoders
]

// Plugins whose en-US strings ship. The recorder starts libobs with the en-US
// locale, so no other locale file is ever opened. win-capture gets no data
// folder at all: without one it skips its update check against obsproject.com
// and has no game-capture hook to copy or start.
const obsPluginsWithData = obsPlugins.filter(name => name !== 'win-capture')

// Sources:
//   backend  bin/ in the repo (ClipVault.exe from CMake, MinGW runtime from build.ps1)
//   repo     a tracked file, path relative to the repository root
//   obs      third_party/obs-download, the official OBS Studio release zip
//   vcrt     Microsoft Visual C++ runtime, copied from a Microsoft-signed install
//   ffmpeg   the pinned FFmpeg archive above
const groups = [
  {
    source: 'backend',
    files: [
      'ClipVault.exe', // the recorder
      'libwinpthread-1.dll', // the only MinGW DLL the recorder imports
    ],
  },
  {
    source: 'repo',
    files: {
      'config/games_database.json': 'config/games_database.json', // game detection
      'config/settings.json': 'config/settings.json', // default settings template
      'tray.ico': 'ui/public/icons/tray.ico', // recorder tray icon
      'clip_saved.wav': 'ui/resources/bin/clip_saved.wav', // clip saved sound
    },
  },
  {
    source: 'obs',
    from: 'bin/64bit',
    to: '.',
    files: [
      'obs.dll',
      'libobs-d3d11.dll', // graphics_module set in obs_core.cpp
      'libobs-winrt.dll', // loaded by name for Windows Graphics Capture
      'w32-pthreads.dll',
      // FFmpeg 7.0.2 as built for OBS: imported by obs.dll, obs-ffmpeg.dll and
      // obs-ffmpeg-mux.exe. avdevice needs avfilter; avformat needs librist and srt.
      'avcodec-61.dll',
      'avdevice-61.dll',
      'avfilter-10.dll',
      'avformat-61.dll',
      'avutil-59.dll',
      'swresample-5.dll',
      'swscale-8.dll',
      'libx264-164.dll',
      'librist.dll',
      'srt.dll',
      'zlib.dll',
      'libcurl.dll', // imported by win-capture.dll
      // Helper processes. OBS starts them from the recorder's own folder
      // (os_get_executable_path_ptr), never from obs-plugins/64bit.
      'obs-ffmpeg-mux.exe', // writes every saved clip
      'obs-nvenc-test.exe', // NVENC capability probe
      'obs-amf-test.exe', // AMD AMF capability probe
      'obs-qsv-test.exe', // Intel Quick Sync capability probe
    ],
  },
  {
    source: 'obs',
    from: 'obs-plugins/64bit',
    to: 'obs-plugins/64bit',
    files: obsPlugins.map(name => `${name}.dll`),
  },
  {
    source: 'obs',
    from: 'data/libobs',
    to: 'data/libobs',
    files: libobsEffects,
  },
  ...obsPluginsWithData.map(name => ({
    source: 'obs',
    from: `data/obs-plugins/${name}/locale`,
    to: `data/obs-plugins/${name}/locale`,
    files: ['en-US.ini'],
  })),
  {
    source: 'vcrt',
    // Every OBS binary imports these. Windows does not include them, and an
    // older installed copy breaks binaries built with a newer compiler, so
    // they ship next to the recorder where the loader looks first.
    files: ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll'],
  },
  {
    source: 'ffmpeg',
    from: 'bin',
    to: '.',
    files: [
      'ffmpeg.exe',
      'ffprobe.exe',
      'avcodec-62.dll',
      'avdevice-62.dll',
      'avfilter-11.dll',
      'avformat-62.dll',
      'avutil-60.dll',
      'swresample-6.dll',
      'swscale-9.dll',
    ],
  },
]

const files = []
for (const group of groups) {
  const entries = Array.isArray(group.files)
    ? group.files.map(name => [name, name])
    : Object.entries(group.files)
  for (const [target, origin] of entries) {
    const join = (dir, name) => (!dir || dir === '.' ? name : `${dir}/${name}`)
    files.push({
      to: join(group.to, target),
      source: group.source,
      from: join(group.from, origin),
    })
  }
}

// Notices shipped in resources/licenses.
const licenses = [
  { to: 'ClipVault-LICENSE.txt', source: 'repo', from: 'LICENSE' },
  { to: 'THIRD-PARTY-NOTICES.md', source: 'repo', from: 'THIRD-PARTY-NOTICES.md' },
  { to: 'GPL-3.0.txt', source: 'ffmpeg', from: 'LICENSE' },
  // The build's own notice: its configuration and every library compiled in.
  { to: 'FFmpeg-README.txt', source: 'ffmpeg', from: 'README.txt' },
  { to: 'clip_saved.LICENSE.txt', source: 'repo', from: 'ui/resources/bin/clip_saved.LICENSE.txt' },
]

// ClipVault promises "no injection". These are OBS's game-capture hook, its
// injector and their helpers; antivirus and anti-cheat software look for them,
// and win-capture starts the offset helpers at every launch when they exist.
// They must never ship, listed above or not.
const forbidden = [
  /^graphics-hook(32|64)\.dll$/i,
  /^inject-helper(32|64)\.exe$/i,
  /^get-graphics-offsets(32|64)\.exe$/i,
  /^obs-vulkan(32|64)\.json$/i,
  /\.pdb$/i,
]

// A DLL is looked up in the folder of the process that loads it. Plugins are
// loaded by the recorder, so their imports also resolve from its folder.
const hostDirs = { 'obs-plugins/64bit': ['.'] }

// Visual C++ runtime file names. These are never part of Windows.
const vcRuntimePattern = /^(vcruntime140|msvcp140|concrt140|vccorlib140|vcomp140)[a-z0-9_]*\.dll$/

// DLLs present in every Windows 10 x64 install (1809 and later). An import of
// anything else must ship in the package. Add a name here only after checking
// it exists in a clean Windows 10 System32.
const windowsDlls = [
  'advapi32.dll',
  'avicap32.dll',
  'avrt.dll',
  'bcrypt.dll',
  'cfgmgr32.dll',
  'coremessaging.dll',
  'crypt32.dll',
  'd2d1.dll',
  'd3d11.dll',
  'd3d9.dll',
  'd3dcompiler_47.dll',
  'dwmapi.dll',
  'dwrite.dll',
  'dxgi.dll',
  'gdi32.dll',
  'gdiplus.dll',
  'imm32.dll',
  'iphlpapi.dll',
  'kernel32.dll',
  'msvcrt.dll',
  'ncrypt.dll',
  'ntdll.dll',
  'ole32.dll',
  'oleaut32.dll',
  'rpcrt4.dll',
  'secur32.dll',
  'setupapi.dll',
  'shell32.dll',
  'shlwapi.dll',
  'user32.dll',
  'version.dll',
  'winmm.dll',
  'wldap32.dll',
  'ws2_32.dll',
  'wtsapi32.dll',
  // Universal CRT and core API sets, part of Windows 10 itself.
  'api-ms-win-core-com-l1-1-0.dll',
  'api-ms-win-core-debug-l1-1-0.dll',
  'api-ms-win-core-errorhandling-l1-1-0.dll',
  'api-ms-win-core-handle-l1-1-0.dll',
  'api-ms-win-core-heap-l1-1-0.dll',
  'api-ms-win-core-interlocked-l1-1-0.dll',
  'api-ms-win-core-libraryloader-l1-2-0.dll',
  'api-ms-win-core-libraryloader-l1-2-1.dll',
  'api-ms-win-core-localization-l1-2-0.dll',
  'api-ms-win-core-processthreads-l1-1-0.dll',
  'api-ms-win-core-processthreads-l1-1-1.dll',
  'api-ms-win-core-profile-l1-1-0.dll',
  'api-ms-win-core-rtlsupport-l1-1-0.dll',
  'api-ms-win-core-string-l1-1-0.dll',
  'api-ms-win-core-synch-l1-1-0.dll',
  'api-ms-win-core-synch-l1-2-0.dll',
  'api-ms-win-core-sysinfo-l1-1-0.dll',
  'api-ms-win-core-winrt-l1-1-0.dll',
  'api-ms-win-core-winrt-string-l1-1-0.dll',
  'api-ms-win-shcore-scaling-l1-1-1.dll',
  'api-ms-win-crt-convert-l1-1-0.dll',
  'api-ms-win-crt-environment-l1-1-0.dll',
  'api-ms-win-crt-filesystem-l1-1-0.dll',
  'api-ms-win-crt-heap-l1-1-0.dll',
  'api-ms-win-crt-locale-l1-1-0.dll',
  'api-ms-win-crt-math-l1-1-0.dll',
  'api-ms-win-crt-multibyte-l1-1-0.dll',
  'api-ms-win-crt-private-l1-1-0.dll',
  'api-ms-win-crt-runtime-l1-1-0.dll',
  'api-ms-win-crt-stdio-l1-1-0.dll',
  'api-ms-win-crt-string-l1-1-0.dll',
  'api-ms-win-crt-time-l1-1-0.dll',
  'api-ms-win-crt-utility-l1-1-0.dll',
]

// What Electron itself and electron-builder's elevate.exe import beyond the
// list above. Electron links its C runtime statically.
const electronWindowsDlls = [
  'bcryptprimitives.dll',
  'bthprops.cpl',
  'comctl32.dll',
  'comdlg32.dll',
  'cryptui.dll',
  'd3d12.dll',
  'dbghelp.dll',
  'dcomp.dll',
  'dhcpcsvc.dll',
  'hid.dll',
  'mf.dll',
  'mfplat.dll',
  'mfreadwrite.dll',
  'mmdevapi.dll',
  'oleacc.dll',
  'pdh.dll',
  'propsys.dll',
  'tbs.dll',
  'uiautomationcore.dll',
  'urlmon.dll',
  'userenv.dll',
  'uxtheme.dll',
  'wevtapi.dll',
  'winhttp.dll',
  'winspool.drv',
  'wintrust.dll',
  'winusb.dll',
  'api-ms-win-core-realtime-l1-1-1.dll',
  'api-ms-win-power-base-l1-1-0.dll',
]

module.exports = {
  ffmpeg,
  obsVersion,
  obsPlugins,
  files,
  licenses,
  forbidden,
  hostDirs,
  windowsDlls,
  electronWindowsDlls,
  vcRuntimePattern,
}
