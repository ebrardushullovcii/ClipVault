# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.3.0] - 2026-12-26

### Added

- **Boost audio tracks up to 500%:** editor track volume sliders now put 100% in the middle and boost up to 500% at the end (three quarters of the bar is 300%). Boosted tracks play louder in the preview and in exports, with a limiter so loud moments don't clip harshly.

## [2.2.0] - 2026-12-25

### Added

- **Auto-delete exported clips:** optional setting under Settings → Export Defaults (off by default, 7 days when enabled) that automatically cleans up older shared clips in `exported-clips`, including ones exported previously, while never touching your full recordings.

### Changed

- **Faster library, editor and exports:** the library reads MP4 headers directly instead of spawning `ffprobe` for every clip, batches thumbnail and metadata updates smoothly during large imports and bulk deletes, scrubs the editor timeline without re-rendering on every mouse move, scales exports in a single pass with accurate trimmed progress, and defers window/app discovery in Settings until needed.
- **Hardened security and builds:** sandboxed Electron windows with main-frame-only IPC, stricter CSP and canonical Export Preview authorization, encrypted migration of legacy YouTube credentials, content-hash runtime staging, and single-pass zero-cache release builds with signed build provenance.
- Junctioned or symlinked `exported-clips` folders are now rejected for export and auto-delete safety.

### Fixed

- **Window capture hangs no longer interrupt recording or lose the replay buffer:** Windows Graphics Capture session startup and teardown now run off the OBS graphics thread on bounded background workers with timeout, cancellation and target PID verification.
- Render hangs are tracked separately from encoder crashes so they no longer force CPU `x264` fallback, and repeated failures now notify you instead of stopping silently.
- Hardened in-place trimming and clip identity handling (unique temp/backup paths with backup preservation on failed rollback, terminal `.mp4` parsing, waiting for active thumbnail jobs, resetting trim metadata even if `ffprobe` fails, and cleaning all cached tracks independently).
- Fixed games whose names end in a period (such as `R.E.P.O.`) producing rejected clip IDs, Windows deleted-folder watcher spin recovery for clips and recorder status, and upgrade error checking for `settings.secure.json` backups.

## [2.1.1] - 2026-12-22

### Changed

- **Library previews show your cut:** pictures and hover previews of a trimmed clip start where the cut starts, and the preview repeats the cut only. Clips without a cut look as before.

### Fixed

- Double-clicking the tray icon, or opening ClipVault again while it was starting, opened two windows.
- A clip that was tagged or marked as a favorite in the editor had no hover preview afterwards.

## [2.1.0] - 2026-12-22

### Added

- **AMD and Intel graphics cards:** record with their video encoder (AMF, Quick Sync) in H.264 and AV1 instead of falling back to the CPU. Exports use them too. AV1 exports work on every PC: graphics cards without AV1 encode it on the CPU, which takes longer. This has not been tried on real AMD or Intel cards yet; if an encoder cannot start, ClipVault records with the CPU as before.
- **Recording status:** the window shows what is being recorded, or that nothing is, with a button to start again.
- **Pause while you're away:** recording rests when the PC is locked, the display is off, or nothing was touched, played or heard for five minutes. The last minutes are kept and recording continues the moment you are back. Can be turned off in Settings.
- Any key or combination works as the save hotkey, including the numpad. Until now only F8, F9 and F10 did.
- Save Clip in the tray menu, for games that keep the hotkey from ClipVault. A notice says so when a game runs as administrator.
- Thumbnails are made when a clip is saved, also while the window is closed.
- A hardware acceleration setting for the window. It turns itself off when the graphics driver keeps crashing.
- Licence notices for every bundled component are installed in `resources/licenses`.

### Changed

- **The recorder needs about a third of the CPU:** 5% of one core on the desktop instead of 18%, and 9% instead of 28% in a game (1080p60 AV1 on a Ryzen 5 5500). It starts in under a second instead of almost four.
- **Closing the window frees its memory.** Its processes end after a minute and the recorder, with its own tray icon, is all that keeps running.
- **Game clips hold 60 different pictures per second** on high refresh rate displays. Windows delivered only about 48 at 144 Hz.
- Starting, closing or switching away from a game no longer interrupts recording. Every switch used to lose up to 2 seconds.
- The window uses the graphics card again: scrolling the library and playing AV1 clips take a fraction of the CPU, hover previews work for AV1 clips, and clips open faster.
- CPU recording (x264) needs about one core for 1080p60 instead of up to six, and no longer drops frames. Files are larger.
- Encoder settings list the encoders this PC has. Choosing one now means "try this first", so an encoder that cannot start no longer stops recording.
- Exports decode on the graphics card, run below other programs, and use at most half of the CPU.
- The installer shrank from 251 MB to 190 MB and the installed app from 919 MB to 690 MB. FFmpeg is one shared build instead of two static programs, and OBS files the recorder never loaded are no longer shipped.
- The recorder no longer contacts obsproject.com when it starts, and none of OBS's game-capture hook files are shipped.
- Recorder logs and crash reports are in `%LOCALAPPDATA%\ClipVault\logs`.
- Library: clearer selection, result messages and empty states, a refresh that keeps your place, readable small text, and one look for switches and lists. The selection bar and the setup wizard fit small windows.
- Builds download a pinned FFmpeg release and check its SHA-256 instead of copying whichever `ffmpeg` is on PATH. The OBS download is checksum-pinned too.
- Packaging fails when a shipped program needs a DLL that is neither shipped nor part of Windows 10, or when the recorder folder differs from `ui/build/runtimeManifest.cjs`.

### Fixed

- **Keyboard delay:** key presses in every program could arrive up to 50 ms late, once a second.
- **The recorder starts again after a crash or hang**, with a report next to its log. If the graphics driver keeps failing it records with the CPU instead.
- The recorder starts on PCs that lack the Microsoft Visual C++ runtime or have an outdated copy, and when the Windows user name or a folder contains letters outside the English alphabet.
- Displays larger than the recording resolution are recorded whole. Only their top left corner was.
- A clip is kept when the clips drive is unavailable or full: it is saved to the Videos folder and a notice says so. One failed save no longer blocks all later ones.
- Pressing the save key while a game opens or closes saves the clip.
- Alt-tabbing out of games no longer uses up video memory each time.
- Putting the PC to sleep no longer leaves hours of frozen picture to encode after waking up.
- A rare crash of the NVIDIA encoder when recording stopped or restarted.
- Exporting a long clip to a small size, such as two minutes to 10 MB, no longer fails. When the encoder cannot compress it enough, the export steps down the resolution or frame rate and says so. A failed export now says why.
- H.264 was invisible in the bulk compression list, and 1440p and 4K clips were labelled 1080p.
- Settings survive a power cut while they are being saved, and new installations no longer save clips into OneDrive.
- Updating works while only the recorder is running.

## [2.0.1] - 2026-12-20

### Changed

- Updated the ClipVault icon and wordmark across the editor, setup wizard, Windows shortcuts, tray, installer and website.
- Reject invalid clip IDs, including reserved Windows device names and IDs ending in a period or space.

## [2.0.0] - 2026-12-01

### Added

- **Per-App Multi-Track Audio (up to 6 tracks):** Record isolated per-app tracks (`Game (Auto)`, `Voice Chat`, `Music`, `Browser`) alongside Microphone (Track 2) and an always-on System Audio safety backup (Track 1) using anti-cheat-safe Windows WASAPI Process Loopback.
- **Dynamic Per-Clip Editor Mixer:** Automatically hides silent tracks per clip, labels the Game track with the detected game name, keeps `System Audio (Backup)` muted by default (auto-enabled when no per-app tracks captured audio), and supports lazy backup-track extraction and dynamic N-track export mixing with limiter headroom.
- **PC App Scanner & Track Assignment Settings:** Scan running audio sessions, Microsoft Store apps, Windows Registry apps, and a 90+ premade popular-apps catalog to assign or move apps across tracks, rename or toggle track slots, or add any custom `.exe` via text input or file browser.
- **Smart 4-Layer Local Game Detection & Rolling Window Tagging:** Detects installed games locally from Steam, Epic, Riot, GOG, Battle.net, Xbox manifests, Windows `GameConfigStore`, bundled game definitions, and read-only engine heuristics (Unity/Unreal/graphics imports), with Alt-Tab game locking, rolling clip-window tagging, and custom "Add as Game" / "Not a Game" overrides.

## [1.8.4] - 2026-10-30

### Fixed

- Package the complete runtime dependency tree and verify that the packaged app can load it before building release installers. Version 1.8.3 was withdrawn because its installer omitted required dependencies and could not start.

## [1.8.3] - 2026-10-30 (withdrawn)

### Fixed

- Keep looping the selected trim range when its end handle remains at the end of the original video.
- Avoid redundant audio decoder seeks on pause/resume and ignore stale playback failures from an earlier playback attempt.

## [1.8.2] - 2026-10-28

### Fixed

- Play the clip sound as soon as a save request is accepted, instead of waiting for OBS to finish writing the MP4. Rejected or already-pending requests stay silent, and the saved notification still waits for completion.

## [1.8.1] - 2026-10-23

### Security

- Updated Electron from 27 to 44.9.3, a supported release line with current Chromium and Node security fixes.
- Updated electron-builder, chokidar, Vite, sharp, and transitive packages to patched versions.

### Fixed

- The header's bottom border now runs under the Windows minimize, maximize, and close buttons.

## [1.8.0] - 2026-10-02

### Changed

- Replaced the placeholder branding with a refined ClipVault C and wordmark across the app, Windows executables, taskbar, system tray, shortcuts, installer, and website.
- Added crisp icons for Windows display scales, transparent and light-background logos, browser and touch icons, and a dedicated sharing card.
- Exported branding from shared outlined SVG masters so future builds keep the same shapes and colors.
- Portable executables include their version in the filename.

### Fixed

- Loaded the backend tray icon from a multi-resolution ICO instead of scaling a single PNG.
- Windows file properties report the ClipVault version instead of Electron's runtime version.

## [1.7.6] - 2026-09-26

### Fixed

- Kept live library updates connected to the selected clip folder after settings changes or restores, and refreshed the library when returning to it.
- Started clip notifications independently of background cache maintenance.

### Changed

- Integrated standard Windows minimize, maximize/restore, and close controls into the app headers, removing the extra system title bar.

## [1.7.5] - 2026-09-26

### Fixed

- Preserved Windows startup registration across upgrades and restored missing startup entries from the enabled preference when the installed app opens.

## [1.7.4] - 2026-09-26

### Added
- Optional Monitor + automatic games capture: records the selected monitor, switches to supported games automatically, and returns to the monitor when the game closes or is minimized. Keeps recent history and both audio tracks across switches, with a brief pause during source warm-up.

## [1.7.3] - 2026-09-26

### Added

- Automatically select supported game windows, follow game launches and changes, retain the game across alt-tab, and wait when no game is available. Manual app-window capture remains available.

## [1.7.2] - 2026-09-26

### Added

- Added experimental recording of a selected game or app window while keeping all PC audio and microphone audio on separate tracks.
- Added optional AV1 recording and an adaptive quantization setting, preserving H.264 and existing recording preferences by default.

### Changed

- Streamed editor audio instead of decoding entire clips into memory, preserving independent volume and mute controls.
- Paused recording while a selected window is unavailable and resumed when it returns, with a clear message if a clip cannot be saved.

### Fixed

- Initialized OBS graphics before loading capture modules so Windows Graphics Capture is available, and corrected window identifiers and module resource paths.
- Fell back to Windows Graphics Capture when monitor capture cannot produce frames.
- Improved audio timestamp preservation, export volume handling, and file cleanup after editing.
- Balanced OBS audio activation and shutdown cleanup.
- Stopped startup on invalid settings instead of overwriting them or recording an unintended target.

## [1.7.1] - 2026-09-26

### Fixed

- Prevented native fullscreen playback controls from enabling duplicate MP4 audio alongside the editor's separate audio tracks.
- Released video and audio resources before deleting an opened clip, waited for active file readers, and added retryable deletion errors.
- Prevented pending editor autosaves from recreating metadata after a clip is deleted.
- Included the full file path when a newly saved clip is opened immediately.
- Preserved recording settings when upgrading from installers that remove the shared settings folder.

### Changed

- Packaged the production React runtime instead of the development runtime.
- Paused editor playback and hover previews when the app is hidden, and stopped previews behind the editor or settings.
- Serialized and deduplicated thumbnail generation across all callers, with one FFmpeg worker thread.
- Refreshed individual new clips without repeatedly scanning the entire library.

## [1.7.0] - 2026-08-14

### Changed

- Made AV1 the default compressed export and added persistent export defaults for codec, size limit, frame rate, and resolution.
- Showed the exact CQP value beside each plain-language recording quality preset.
- Calibrated recording-size guidance to gameplay CQP/CRF output and show a typical range that includes both enabled audio tracks.
- Replaced vague Low/Medium/High/Ultra recording labels with five clearer levels and plain-language RAM, storage, CPU, and GPU descriptions.
- Made up-to-10-MB sharing the default export mode, preferring NVENC with a four-thread x264 fallback while retaining original-quality stream copy as an option.
- Added RTX 40-series AV1 compression for better-looking size-limited Discord exports while keeping H.264 as the maximum-compatibility option.
- Consolidated clip monitoring to one watcher, reduced full-library safety scans, and serialized background thumbnail generation.

### Fixed

- Prevented size-limited exports from silently exceeding the selected limit by verifying the result and retrying once with a corrected bitrate when needed.

## [1.6.0] - 2026-07-11

### Added

- Added independent NVENC performance preset controls so encoder speed can be tuned without changing recording resolution, frame rate, or CQP quality.
- Added selectable DXGI, Windows Graphics Capture, and automatic full-monitor capture methods, plus an optional captured-cursor toggle.
- Added local OBS render, encode, output, CPU, memory, and source telemetry for evidence-based performance comparisons.

### Changed

- Switched OBS 31 NVENC recording to the native texture encoder path and kept high-quality CQP settings independent from the selected performance preset.
- Connected the single full-monitor source directly to the OBS video mix to remove an unnecessary composition layer.
- Kept the OBS graphics device at the driver-default GPU priority after testing showed that lowering it starved capture rendering and duplicated frames.
- Made the OBS runtime setup deterministic at version 31.0.0 and hardened the build against missing optional FFmpeg runtime files.

### Fixed

- Fixed OBS 31 monitor selection by resolving and writing the required string `monitor_id` instead of the obsolete numeric `monitor` setting.
- Corrected capture method values to OBS 31 semantics: Auto `0`, DXGI `1`, and WGC `2`.
- Fixed the legacy NVENC compatibility path silently replacing the requested fast preset with a slower preset.

## [1.5.9] - 2026-04-23

### Fixed

- Restored the Electron tray icon during Windows startup launches so enabling `Start with Windows` brings ClipVault up in the tray after a reboot instead of starting silently without any tray access.

## [1.5.8] - 2026-04-22

### Fixed

- Reworked tray ownership handoff between the Electron app and the fallback service tray so reopening ClipVault restores the main tray menu and keeps app and service controls in sync.
- Updated tray status labels and controls to use `Service` terminology, support starting and stopping the service from the Electron tray, and keep service state visible without showing backend PIDs.
- Hardened fallback tray launch behavior so failed UI launches no longer shut down the service tray, double-clicks do not trigger duplicate launches, and detached service handoff no longer keeps Electron alive through piped stdio.

## [1.5.7] - 2026-04-14

### Changed

- Consolidated ClipVault down to a single Electron tray icon by launching the bundled backend in background mode instead of giving the backend its own tray entry.
- Updated the tray menu to show whether the backend is running so you can confirm clipping is active from the remaining tray icon.
- Bumped the app version metadata to 1.5.7 for the root project and Electron UI package.

## [1.5.5] - 2026-04-14

### Changed

- Refreshed the Windows app branding by replacing the existing icon assets across the packaged app, backend executable, tray icon, and installer resources.
- Updated the Windows packaging flow to stamp both the Electron app and bundled backend executable with the shared application icon.
- Bumped the app version metadata to 1.5.5 for the root project and Electron UI package.

## [1.5.2] - 2026-03-15

### Fixed

- Startup registry changes now roll back cleanly if saving `start_with_windows` fails, so Windows autostart and persisted settings stay in sync.
- The Settings startup switch now blocks overlapping toggle requests while a change is in flight.
- The first-run setup flow now shows startup/save failures inline instead of trapping users with silent errors.

## [1.5.1] - 2026-03-15

### Fixed

- Windows startup registration now writes a valid `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` entry for installed builds, so ClipVault can launch correctly at login.
- The `Start with Windows` setting now persists immediately and rolls back in the UI if startup registration fails.

## [1.5.0] - 2026-03-09

### Added

- First-run setup wizard for new installs.
- Bulk clip operations for selecting and managing multiple clips.
- Game detection and tagging for saved clips.
- Audio source selection and clip save sound feedback.

### Fixed

- Library/editor navigation regressions, including stale history state and settings-overlay back/forward behavior.
- Thumbnail generation and audio extraction validation for existing clips and clip IDs.
- Replay buffer lifecycle and save-state races during stop, shutdown, and repeated save requests.
- Export dropdown, first-run folder picker, and window-state persistence issues.

### Changed

- Packaging guidance now clearly distinguishes installer, portable, and unpacked smoke-test builds.
- Repo tooling, release templates, GPL/license packaging, and troubleshooting docs were cleaned up and aligned.
