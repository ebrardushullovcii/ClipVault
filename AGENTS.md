# ClipVault

C++ libobs backend in `src/`, Electron/React UI in `ui/`. Run `npm test` before handing work back (`npm run test:fast` and `npm run lint:changed` while iterating); verify backend/packaging changes in a packaged build (`npm run package:dir` makes `ui/release/win-unpacked` without the installers; build installers only for a release or when the installer itself changed). Never commit/push/release without explicit permission.

## Fast loop

- `npm run check` runs Node tests, lint, renderer/main/preload types and formatting in parallel. `npm.cmd run check -- --quick` reuses UI caches and can miss cross-file lint errors. Keep `npm test` as the PR gate.
- `npm run status` shows build ages, installed and running copies with full paths, recorder state and the last eight log lines. Use `node scripts/status.mjs --json --log 0` for a compact snapshot without logs.
- `node scripts/wait-for.mjs --file build.log --match "done" --fail "ERROR" --timeout 60` watches the last 8 MiB. Combine conditions like `--recorder recording`, `--pid-exit <pid>`, `--port 5173`, `--gone <lock>` or `--stable <file>`. Timeout is in seconds and exits 124.
- Run long-lived servers and authorized app launches detached with redirected output. Foreground servers and `Start-Process -Wait` block the shell.

## Windows paths

- Settings live in `%APPDATA%\ClipVault\settings.json`, window data in `%APPDATA%\clipvault-ui`. Since 2.1.0, read `%LOCALAPPDATA%\ClipVault\logs\recorder.log` and `%LOCALAPPDATA%\ClipVault\status.json` (PID and recording state, removed on exit).
- The installed app under `%LOCALAPPDATA%\Programs\ClipVault` may already be recording. The single-instance window and recorder share the name `ClipVault.exe`. Match full paths and PIDs before acting. The packaged recorder is under `resources\bin`, the dev recorder under `bin`. Never stop by name.
- Look up libobs in the optional `third_party/obs-studio-src` checkout. Packaging uses `ui/build/runtimeManifest.cjs`, `stageRuntime.cjs` and `packageGuard.cjs`. The after-pack dependency probe executes the packaged EXE in Node mode.
