# <img src="assets/brand/windows/app-64.png" width="36" height="36" alt=""> ClipVault

A lightweight game clipping tool for Windows. Press F9 to save the last two minutes of gameplay (configurable) as a high-quality MP4 with separate desktop/game audio and microphone tracks.

**[Download for Windows](https://github.com/ebrardushullovcii/ClipVault/releases/latest)** · [Website](https://getclipvault.netlify.app) · [Changelog](CHANGELOG.md)

![ClipVault library with recent clips, each tagged with its game](marketing/sites/assets/shots/01-library-1600.webp)

_The clip library groups recordings by game and opens them in the editor._

## Features

- Always-on replay buffer while the app is running.
- Separate desktop and microphone audio tracks.
- Anti-cheat-friendly monitor capture by default.
- Hardware encoding on NVIDIA (NVENC), AMD (AMF) and Intel (Quick Sync), with a light x264 fallback.
- Clip library, trimming, audio controls, tagging, favorites, and export tools.
- Portable and installer builds for Windows.

## Requirements

- Windows 10/11.
- An NVIDIA, AMD or Intel graphics card with a video encoder, or CPU encoding through the x264 fallback. AMD and Intel support is new in 2.1.0 and has not been tried on real cards yet.
- Enough free disk space for local MP4 clips.

## Quick start

Run ClipVault, leave it running in the tray, play normally, then press F9 to save a clip. Saved clips appear in the library where they can be edited and exported.

Settings are stored at `%APPDATA%\ClipVault\settings.json` and can be changed in the Settings UI.

The Windows installer and portable downloads are not code-signed, so Windows may show a SmartScreen warning. Release assets include `SHA256SUMS.txt` for verifying downloads.

## How it is built

A C++ backend uses libobs for capture, encoding and replay-buffer saves. Electron runs the desktop shell and React renders the library and editor. The rules the capture pipeline must keep are checked by `scripts/guardrails.test.mjs`. The [changelog](CHANGELOG.md) records the audio-track and packaging choices.

### Project structure

```text
ClipVault/
|-- src/           # C++ backend using libobs
|-- ui/            # Electron + React frontend
|-- bin/           # Backend build output and bundled runtime source
|-- config/        # Default settings and game database assets
\-- scripts/       # Build helpers and guardrail tests
```

## Building from source

Use Windows with Node.js/npm, Git, CMake 3.20+ and a MinGW C++ compiler available. The OBS setup script downloads the runtime and source headers needed by the native build.

```powershell
npm install
.\setup-obs.ps1
npm run package:portable
```

Useful scripts are defined in `package.json` and `ui/package.json`.

`ui/build/runtimeManifest.cjs` lists every file that ships in the recorder folder. The build downloads the pinned FFmpeg release named there, copies the Microsoft Visual C++ runtime from the build PC after checking its signature, and fails if the packaged folder needs a DLL that a clean Windows 10 PC would not have. Notices for bundled software are in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Checks

`npm test` runs `guardrails`, `test:encoders`, `test:library` (including the library services), `test:audio`, `test:electron` and `ui:test` (ESLint, clean TypeScript checks and Prettier). Run `npm run test:services` for the library services alone. The MP4 reader fixture skips when FFmpeg is unavailable. The full Electron tests require Electron and FFmpeg. Set `CLIPVAULT_ELECTRON` and `CLIPVAULT_FFMPEG` to their executable paths in a worktree. See [Contributing](CONTRIBUTING.md).

## Documentation

- [Changelog](CHANGELOG.md): release history.
- [Contributing](CONTRIBUTING.md): contributor guidance.

## Contributing

See [Contributing](CONTRIBUTING.md) for focused changes, validation and the pull-request workflow. Repository working rules are in [AGENTS.md](AGENTS.md).

## License

GPL-2.0-or-later.

This project uses libobs from OBS Studio, which is licensed under GPL-2.0-or-later. As required by the GPL, this project is also licensed under GPL-2.0-or-later.
