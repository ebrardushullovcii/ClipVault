# ClipVault

C++ libobs in `src/`, Electron/React in `ui/`. Require explicit owner approval to commit, push, release or use `--admin` to merge (honor prior approval).

- Run `npm test` before handoff. Iterate with `npm run test:fast`, `npm run lint:changed` or `node scripts/ui-tool.mjs prettier --write <files>`.
- `npm run check` parallelizes Node tests, lint, renderer/main/preload types and formatting. `npm.cmd run check -- --quick` caches UI checks and can miss cross-file lint errors.
- Verify backend/packaging changes via `npm run package:dir` (ui/release/win-unpacked). Build installers only for release or installer changes.
- `npm run doctor:agent` checks shell, processes and configs. Set `CLIPVAULT_FFMPEG` and `CLIPVAULT_ELECTRON` for missing worktree binaries.
- `npm run status` shows build ages, installed/running paths, recorder state and eight log lines. Skip logs via `node scripts/status.mjs --json --log 0`.
- `node scripts/wait-for.mjs --file build.log --match done --fail ERROR --timeout 60` scans the last 8 MiB (seconds, exit 124). Combine --recorder, --pid-exit, --port, --gone or --stable.
- Detach servers and authorized launches with redirected output. `node scripts/run-app.mjs start|status|stop` redirects AppData and passes `--user-data-dir`. Clips may use real Windows folders. Clear `ELECTRON_RUN_AS_NODE` for manual launches. Use CDP or foreground input for Chrome_WidgetWin_1.
- The installed ClipVault.exe under %LOCALAPPDATA%\Programs\ClipVault may be recording. UI and recorder share names. Match full path and PID. Never stop by name (resources\bin packaged, bin dev).
- Preserve %APPDATA%\ClipVault\settings.json and clips. Window data is in %APPDATA%\clipvault-ui. Since 2.1.0, %LOCALAPPDATA%\ClipVault holds logs\recorder.log and status.json (PID/state until exit).
- Optional libobs source in third_party/obs-studio-src. Packaging uses ui/build/{runtimeManifest,stageRuntime,packageGuard}.cjs. After-pack probes the packaged EXE in Node mode.
