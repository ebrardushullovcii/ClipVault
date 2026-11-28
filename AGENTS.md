# ClipVault Agent Guide

For product behavior, backend, packaging, persistent path, release-flow, tray/startup, or OBS changes, also read [docs/GOALS.md](docs/GOALS.md) and [docs/DECISIONS.md](docs/DECISIONS.md).

## Overview

ClipVault is a Windows game clipping tool keeping a rolling gameplay buffer and saving local MP4 clips on hotkey (`F9` default), with desktop/game audio and microphone on separate tracks.
- `src/`: C++ backend using libobs (capture, encoding, replay, hotkey, tray/service, game detection).
- `ui/`: Electron + React UI (clip browsing, editing, settings, exports, IPC, packaging).

## Commands

Run from repo root unless a script says otherwise:

```powershell
npm install
npm run backend:build
npm run build:react
npm run build:electron
npm run typecheck
npm run lint
npm run format
npm run package:portable
npm run package:win
```

For backend or packaging changes, smoke-test a packaged build (`npm run package:portable`, run `.\ui\release\win-unpacked\ClipVault.exe`, inspect `.\ui\release\win-unpacked\resources\bin\clipvault.log`). Use `npm run package:win` when installer, Windows registration, or release artifacts change.

## Git Workflow

Work on feature branches and merge via PR. Never commit or push directly to `master`, or tag/release without explicit user permission. If asked to "commit and PR", include only changes for the requested task (review the diff and stage explicitly; include unrelated changes only when asked). Preserve unrelated dirty worktree changes.

## Backend Guardrails

- Always release libobs objects on every success and failure path, and check OBS/Win32 return values with actionable error logs.
- Preserve OBS initialization order: startup, data/module paths, video/audio reset, then load/post-load modules (capture plugins inspect the graphics device on load).
- Keep `graphics_module = "libobs-d3d11"` on Windows video init.
- Prefer monitor capture for anti-cheat safety (check [docs/DECISIONS.md](docs/DECISIONS.md) before changing capture order).
- Activate audio sources, connect them to OBS output channels, and route them to separate mixer tracks.
- Feed a single full-monitor source to OBS output channel 0 directly; use a scene only when composition or fitting is needed.
- Save replays via the replay buffer procedure handler and handle the `saved` callback.
- Keep the hotkey on a low-level keyboard hook so fullscreen games don't swallow `F9`.

## UI & Packaging Guardrails

- Packaged Windows behavior matters more than dev mode — watch path differences between repo root, `bin/`, Electron `process.resourcesPath`, and `userData`.
- Persisted settings live in `%APPDATA%\ClipVault\settings.json`; handle migrations and defaults carefully.
- Keep backend launch, tray ownership, startup behavior, installer metadata, bundled icons, OBS runtime files, and FFmpeg paths aligned when packaging changes.
- Before committing UI changes, run the project's Prettier formatter only on the changed UI files; run whole-tree `npm run format` only when explicitly requested.

## Docs

Keep docs durable ([docs/GOALS.md](docs/GOALS.md), [docs/DECISIONS.md](docs/DECISIONS.md)); don't add command references or inventories that mirror source.
