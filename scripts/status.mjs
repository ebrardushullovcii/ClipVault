// One call for the facts agents otherwise collect with a dozen: what is built,
// what is older than its sources, what is installed, what is running, and the
// recorder log tail.
//
//   node scripts/status.mjs            (npm run status)
//   node scripts/status.mjs --log 40   more of the recorder log (default 8 lines, 0 for none)
//   node scripts/status.mjs --json
//
// Reads only. Never starts, stops or changes anything.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { freemem, tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readEnd, statusFile } from './diagnostics.mjs'
import { parseArgs, promisify } from 'node:util'

const run = promisify(execFile)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { values } = parseArgs({ options: { json: { type: 'boolean' }, log: { type: 'string' } } })
const logLines = Number(values.log ?? 8)
if (!Number.isSafeInteger(logLines) || logLines < 0) {
  console.error('Expected --log followed by a nonnegative line count')
  process.exit(2)
}

const appData = process.env.APPDATA ?? ''
const localAppData = process.env.LOCALAPPDATA ?? tmpdir()
const paths = {
  settings: join(appData, 'ClipVault', 'settings.json'),
  recorderLog: join(localAppData, 'ClipVault', 'logs', 'recorder.log'),
  recorderStatus: statusFile,
  windowData: join(appData, 'clipvault-ui'),
  installed: join(localAppData, 'Programs', 'ClipVault'),
  devRecorder: join(root, 'bin', 'ClipVault.exe'),
  uiBuild: join(root, 'ui', 'dist', 'main', 'main.js'),
  packaged: join(root, 'ui', 'release', 'win-unpacked'),
}

const mtime = file => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0
const json = file => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
function newest(dir) {
  let latest = 0
  if (!existsSync(dir)) return latest
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    latest = Math.max(latest, entry.isDirectory() ? newest(path) : mtime(path))
  }
  return latest
}
function age(ms) {
  if (!ms) return 'missing'
  const minutes = (Date.now() - ms) / 60000
  if (minutes < 90) return `${Math.round(minutes)} min ago`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`
  return `${Math.round(minutes / 1440)} d ago`
}
// By file time, as make sees it: a checkout or pull also makes sources newer.
function built(output, ...sources) {
  const at = mtime(output)
  if (!at) return 'missing'
  return `${Math.max(...sources) > at ? 'OLDER THAN SOURCES' : 'up to date'} (built ${age(at)})`
}
function tail(file, lines) {
  if (!lines) return []
  try {
    return readEnd(file).trimEnd().split(/\r?\n/).filter(Boolean).slice(-lines)
  } catch (error) {
    return error.code === 'ENOENT' ? [] : ['Unable to read log (' + error.code + ')']
  }
}

async function git(...parameters) {
  try {
    const { stdout } = await run('git', parameters, {
      cwd: root,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      windowsHide: true,
    })
    return stdout.trim()
  } catch {
    return ''
  }
}

// Window and recorder are both ClipVault.exe; the path tells them and their copies apart.
async function processes() {
  if (process.platform !== 'win32') return []
  const environment = { ...process.env }
  // PowerShell 7 points PSModulePath at modules Windows PowerShell cannot load.
  for (const name of Object.keys(environment)) {
    if (name.toLowerCase() === 'psmodulepath') delete environment[name]
  }
  const script =
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-Process ClipVault -ErrorAction SilentlyContinue | ForEach-Object { '{0}|{1}|{2:o}' -f $_.Id, $_.Path, $_.StartTime }; exit 0"
  try {
    const { stdout } = await run(
      join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      ),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { env: environment, windowsHide: true, timeout: 5000, encoding: 'utf8' }
    )
    return stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => {
        const [pid, path, started] = line.split('|')
        const lower = (path ?? '').toLowerCase()
        const copy = lower.startsWith(paths.installed.toLowerCase() + '\\')
          ? 'installed'
          : lower.startsWith(paths.packaged.toLowerCase() + '\\')
            ? 'win-unpacked'
            : lower.startsWith(join(root, 'bin').toLowerCase() + '\\')
              ? 'dev bin'
              : 'other'
        const role = !path
          ? 'unknown'
          : /\\(resources\\)?bin\\clipvault\.exe$/.test(lower)
            ? 'recorder'
            : 'window'
        return { pid: Number(pid), role, copy, path, started: age(Date.parse(started)) }
      })
  } catch (error) {
    return [{ error: `could not list processes: ${error.message.split('\n')[0]}` }]
  }
}

const [branch, head, changes, running] = await Promise.all([
  git('branch', '--show-current'),
  git('log', '-1', '--format=%h %s'),
  git('status', '--porcelain'),
  processes(),
])

const rootPackage = json(join(root, 'package.json'))
const uiPackage = json(join(root, 'ui', 'package.json'))
const settings = json(paths.settings)
const recorder = json(paths.recorderStatus)
const packagedWindow = join(paths.packaged, 'ClipVault.exe')
const sourcesBackend = Math.max(newest(join(root, 'src')), mtime(join(root, 'CMakeLists.txt')))
const sourcesUi = newest(join(root, 'ui', 'src'))

const report = {
  repo: {
    root,
    branch: branch || '(detached)',
    head,
    changedFiles: changes ? changes.split('\n').length : 0,
    version:
      rootPackage?.version === uiPackage?.version
        ? rootPackage?.version
        : `MISMATCH root ${rootPackage?.version} / ui ${uiPackage?.version}`,
  },
  builds: {
    'recorder  bin/ClipVault.exe': built(paths.devRecorder, sourcesBackend),
    'ui        ui/dist': built(paths.uiBuild, sourcesUi),
    'packaged  ui/release/win-unpacked': built(
      packagedWindow,
      sourcesBackend,
      sourcesUi,
      newest(join(root, 'ui', 'build')),
      mtime(paths.devRecorder)
    ),
    'installed %LOCALAPPDATA%/Programs/ClipVault': existsSync(
      join(paths.installed, 'ClipVault.exe')
    )
      ? `present (installed ${age(mtime(join(paths.installed, 'ClipVault.exe')))})`
      : 'not installed',
  },
  recorderStatusFile: recorder
    ? { pid: recorder.pid, recording: recorder.recording === true, status: recorder.status }
    : 'no readable status.json',
  processes: running,
  paths: {
    settings: paths.settings,
    clips: settings?.output_path || '(default clips folder)',
    recorderLog: `${paths.recorderLog} (written ${age(mtime(paths.recorderLog))})`,
    recorderStatus: paths.recorderStatus,
    windowData: paths.windowData,
  },
  memory: `${(freemem() / 2 ** 30).toFixed(1)} GB free of ${(totalmem() / 2 ** 30).toFixed(1)} GB`,
  recorderLogTail: tail(paths.recorderLog, logLines),
}

if (values.json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  for (const [section, value] of Object.entries(report)) {
    if (typeof value === 'string') {
      console.log(`${section}: ${value}`)
    } else if (Array.isArray(value)) {
      console.log(`${section}:${value.length ? '' : ' none'}`)
      for (const item of value) {
        console.log(`  ${typeof item === 'string' ? item : Object.values(item).join('  ')}`)
      }
    } else {
      console.log(`${section}:`)
      for (const [key, item] of Object.entries(value)) console.log(`  ${key}: ${item}`)
    }
  }
}
