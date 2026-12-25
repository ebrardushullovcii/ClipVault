# ClipVault

C++ libobs backend in `src/`, Electron/React UI in `ui/`. Run `npm test` before handing work back (`npm run test:fast` and `npm run lint:changed` while iterating); verify backend/packaging changes in a packaged build (`npm run package:dir` makes `ui/release/win-unpacked` without the installers; build installers only for a release or when the installer itself changed). Never commit/push/release without explicit permission.
