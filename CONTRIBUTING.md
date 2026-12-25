# Contributing to ClipVault

Thanks for your interest in ClipVault! This is currently a small personal side project that I work on in my free time.

## Current Status

This project is primarily a personal tool that I'm sharing. While contributions are welcome, please understand that:
- I maintain this in my spare time
- Response times may vary
- Major architectural changes need discussion first

## How to Contribute

1. **Check existing issues** - Look for open issues or create one to discuss changes
2. **Fork and branch** - Create a feature branch from the default branch (`master`/`main`)
3. **Follow the style** - ESLint and Prettier check it (`npm run lint`, `npm run format:check`)
4. **Test your changes** - Always test the packaged version, not just dev mode
5. **Submit a PR** - Include a clear description of what changed and why

## Development Setup

Build and package scripts live in `package.json` and `ui/package.json`. Quick start:

```powershell
npm install

# Build backend
npm run backend:build

# Build UI
npm run build:react

# Build packaged app (backend + UI)
npm run package:portable
```

Platform notes:

The backend build runs on Windows with PowerShell 7 or Windows PowerShell 5.1. On macOS/Linux, you can work on the UI with:

```bash
npm --prefix ui install
npm --prefix ui run dev
npm --prefix ui run build:react
npm --prefix ui run lint
npm --prefix ui run test:ui
```

For named UI files, run `npm run lint:files -- ui/src/main/main.ts` or `npm run format:files -- ui/src/main/main.ts`. Both also accept paths relative to `ui/`. Formatting writes the named files. To check without writing, use `node scripts/ui-tool.mjs prettier --check ui/src/main/main.ts` from the root.

Use a Windows runner for backend builds and packaging. Run `npm run doctor:agent` for environment and process diagnostics.

### Testing the unpacked window

For an authorized test, `node scripts/run-app.mjs start` uses `.cache/app-profile`. Keep any custom `--profile DIR` separate from AppData, including redirected folders. The launcher refuses to start the window if it detects an installed copy, a recorder or an unidentified process, or if the process check fails. Use `status` or `stop` with the same profile. Stop targets only the launched window. The native recorder runs separately with a machine-wide lock.

**Recordings can still use your real clips folder.** Before starting, set `output_path` in the test profile's `appdata/ClipVault/settings.json` to a disposable directory. Otherwise the window and recorder default to `Videos/ClipVault` or `ClipVault` under your home folder when Videos is in OneDrive. The recorder uses `SHGetKnownFolderPath` for Videos and the fallback profile folder. Changing AppData does not redirect those folders.

The launcher clears `ELECTRON_RUN_AS_NODE` and sets `APPDATA` and `LOCALAPPDATA` to the profile's `appdata` and `local` directories. Both processes prefer `APPDATA` for settings. The window falls back to Electron's `app.getPath('appData')`. The recorder prefers `LOCALAPPDATA` for logs and status and falls back to Windows known folders for missing AppData variables. The launcher passes `--user-data-dir` for Electron state such as window geometry and thumbnails. The window reads `app.getPath('userData')`, so verify the resolved location before relying on isolation.

For agent-specific context, see [AGENTS.md](AGENTS.md).

## Questions?

Open an issue for questions or discussions. I'm happy to help when I can!
