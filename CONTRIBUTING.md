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

Backend build and packaging scripts require Windows PowerShell. On macOS/Linux, you can work on the UI with:

```bash
npm --prefix ui install
npm --prefix ui run dev
npm --prefix ui run build:react
npm --prefix ui run lint
npm --prefix ui run test:ui
```

For named UI files, run `npm run lint:files -- ui/src/main/main.ts` or `npm run format:files -- ui/src/main/main.ts`. Both also accept paths relative to `ui/`. Formatting writes the named files. To check without writing, use `node scripts/ui-tool.mjs prettier --check ui/src/main/main.ts` from the root.

Use a Windows runner for backend builds and packaging. Run `npm run doctor:agent` for environment and process diagnostics. For an authorized unpacked UI test, `node scripts/run-app.mjs start` uses a separate profile under `.cache/` and refuses to launch while a recorder is active. Use `status` or `stop` with the same profile. Stop targets only the launched window. The native recorder is a separate process with a machine-wide lock.

For agent-specific context, see [AGENTS.md](AGENTS.md).

## Questions?

Open an issue for questions or discussions. I'm happy to help when I can!
