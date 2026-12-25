import test from 'node:test'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(root, rel), 'utf8')

test('root package.json, ui/package.json, and CHANGELOG.md versions stay aligned', () => {
  const rootPkg = JSON.parse(read('package.json'))
  const uiPkg = JSON.parse(read('ui/package.json'))
  const changelog = read('CHANGELOG.md')
  assert.equal(rootPkg.version, uiPkg.version, 'root and ui/package.json versions must match')
  assert.match(
    changelog,
    new RegExp(`^## \\[${rootPkg.version.replaceAll('.', '\\.')}\\]`, 'm'),
    `CHANGELOG.md must include a release section for [${rootPkg.version}]`
  )
})

test('C++ backend files in src/ use snake_case naming', () => {
  const files = readdirSync(join(root, 'src'))
  for (const name of files) {
    assert.match(name, /^[a-z0-9_]+\.(cpp|h|hpp|rc|manifest)$/, `Unexpected C++ filename in src/: ${name}`)
  }
})

test('UI components use PascalCase and hooks use useCamelCase', () => {
  // Components live in one folder per screen, so look below the top level too. A folder that
  // moved or is empty fails here instead of passing without a single name checked.
  const namesBelow = (rel, pattern) =>
    readdirSync(join(root, rel), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && pattern.test(entry.name))
      .map(entry => entry.name)

  const components = namesBelow('ui/src/renderer/components', /\.tsx$/)
  assert.ok(components.length > 0, 'no components found in ui/src/renderer/components')
  for (const name of components) {
    assert.match(name, /^[A-Z][A-Za-z0-9]*\.tsx$/, `Component must be PascalCase: ${name}`)
  }

  const hooks = namesBelow('ui/src/renderer/hooks', /\.tsx?$/)
  assert.ok(hooks.length > 0, 'no hooks found in ui/src/renderer/hooks')
  for (const name of hooks) {
    assert.match(name, /^use[A-Z][A-Za-z0-9]*\.tsx?$/, `Hook must be useCamelCase: ${name}`)
  }
})

test('OBS initialization preserves D3D11 graphics_module, %module% plugin data path, and strict startup order', () => {
  const obsCore = read('src/obs_core.cpp')
  assert.match(obsCore, /graphics_module\s*=\s*"libobs-d3d11"/, 'Windows video init must use libobs-d3d11')
  assert.match(obsCore, /%module%/, 'OBS plugin data path must use %module%')

  const startIdx = obsCore.indexOf('g_obs_startup(')
  const dataIdx = obsCore.indexOf('g_obs_add_data_path(', startIdx)
  const modPathIdx = obsCore.indexOf('g_obs_add_module_path(', dataIdx)
  const videoIdx = obsCore.indexOf('g_obs_reset_video(', modPathIdx)
  const audioIdx = obsCore.indexOf('g_obs_reset_audio(', videoIdx)
  const loadIdx = obsCore.indexOf('g_obs_load_all_modules(', audioIdx)
  const postLoadIdx = obsCore.indexOf('g_obs_post_load_modules(', loadIdx)

  const steps = [
    ['g_obs_startup', startIdx],
    ['g_obs_add_data_path', dataIdx],
    ['g_obs_add_module_path', modPathIdx],
    ['g_obs_reset_video', videoIdx],
    ['g_obs_reset_audio', audioIdx],
    ['g_obs_load_all_modules', loadIdx],
    ['g_obs_post_load_modules', postLoadIdx],
  ]
  for (const [label, idx] of steps) {
    assert.ok(idx >= 0, `OBS startup missing or out of order at ${label}`)
  }
})

test('save hotkey uses WH_KEYBOARD_LL rather than RegisterHotKey', () => {
  const hotkey = read('src/hotkey.cpp')
  assert.match(hotkey, /SetWindowsHookExW?\s*\(\s*WH_KEYBOARD_LL/, 'Hotkey must use WH_KEYBOARD_LL')
  assert.doesNotMatch(hotkey, /\bRegisterHotKey\s*\(/, 'Do not replace WH_KEYBOARD_LL with RegisterHotKey')
})

test('replay saving uses proc_handler_call("save") and handles the "saved" callback', () => {
  const replay = read('src/replay.cpp')
  const obsCore = read('src/obs_core.cpp')
  assert.match(obsCore, /bool replay_save[\s\S]{0,200}proc_handler_call\([^;]*"save"/, 'Replay save must invoke proc_handler_call(..., "save", ...)')
  assert.match(replay, /obs_api::replay_save\(/, 'Saving a clip must go through obs_api::replay_save')
  assert.match(replay, /signal_handler_connect\s*\([^)]*"saved"/, 'Replay must handle the "saved" signal callback')
})

test('clip ID and path containment helpers reject Windows reserved device names and keep inclusive root checks', () => {
  const mainTs = read('ui/src/main/main.ts')

  assert.match(
    mainTs,
    /WINDOWS_RESERVED_DEVICE_NAME_REGEX\s*=\s*\/\^\(con\|prn\|aux\|nul\|com\[1-9\]\|lpt\[1-9\]\)/i,
    'isSafeClipId must guard against Windows reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9)'
  )
  assert.match(
    mainTs,
    /const isPathWithinRoot[\s\S]{0,250}relativePath === ''/,
    'isPathWithinRoot in main.ts must remain inclusive of root equality (relativePath === "")'
  )

  // Exercise the shipped predicates without booting Electron or starting the recorder.
  const clipId = /const WINDOWS_RESERVED_FILENAME_CHARS_REGEX[\s\S]*?const isSafeClipId = \(clipId: string\): boolean => \{\r?\n[\s\S]*?\r?\n\}/.exec(mainTs)
  assert.ok(clipId, 'main.ts must define the clip ID helper and its reserved-name checks')
  const isSafeClipId = new Function(clipId[0].replace('(clipId: string): boolean', '(clipId)') + '\nreturn isSafeClipId')()
  for (const name of ['CON', 'con', 'PRN', 'aux', 'NUL', 'nul.mp4', 'COM1', 'com9.txt', 'LPT1', 'lpt9']) {
    assert.ok(!isSafeClipId(name), `isSafeClipId must reject the Windows device name ${name}`)
  }
  for (const name of ['console', 'nullable', 'auxiliary', 'com10', 'lpt0', '2026-12-01_23-33-21_VALORANT']) {
    assert.ok(isSafeClipId(name), `${name} is not a Windows device name and must stay a valid clip ID`)
  }

  // Run the helper the app ships on Windows paths: the root itself is inside, a way out is not.
  const helper = /const isPathWithinRoot = \(rootPath: string, candidatePath: string\): boolean => \{\r?\n([\s\S]*?)\r?\n\}/.exec(mainTs)
  assert.ok(helper, 'main.ts must keep isPathWithinRoot(rootPath, candidatePath) as a standalone helper')
  const checkPath = new Function('relative', 'resolve', 'isAbsolute', 'rootPath', 'candidatePath', helper[1])
  const isPathWithinRoot = checkPath.bind(null, win32.relative, win32.resolve, win32.isAbsolute)
  const clips = 'D:\\Clips\\ClipVault'
  assert.equal(
    isPathWithinRoot(clips, clips),
    true,
    'isPathWithinRoot in main.ts must remain inclusive of root equality (relativePath === "")'
  )
  assert.equal(isPathWithinRoot(clips, `${clips}\\exported-clips\\a.mp4`), true)
  for (const outside of [
    `${clips}\\..\\other\\a.mp4`,
    `${clips}-copy\\a.mp4`,
    'D:\\Clips',
    'C:\\Clips\\ClipVault\\a.mp4',
  ]) {
    assert.equal(isPathWithinRoot(clips, outside), false, `isPathWithinRoot must reject ${outside}`)
  }
})

test('build preflight blocks only this checkout and reports the locking PID', {
  skip: process.platform !== 'win32',
}, () => {
  // Parse build.ps1, then exercise only the preflight function against synthetic processes.
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile(
        (Join-Path $PWD 'build.ps1'), [ref]$null, [ref]$errors)
    if ($errors) { throw ($errors -join ' ') }
    $fn = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and
        $n.Name -eq 'Assert-BackendUnlocked' }, $false)
    . ([scriptblock]::Create($fn.Extent.Text))
    function Get-CimInstance {
        param($ClassName, $Filter, $ErrorAction)
        if ($ClassName -ne 'Win32_Process' -or $Filter -cne "ExecutablePath='C:\\work\\bin\\ClipVault.exe'") {
            throw "Unexpected process query $Filter"
        }
        [pscustomobject]@{ ProcessId = 100; ExecutablePath = 'C:\other\bin\ClipVault.exe' }
        [pscustomobject]@{ ProcessId = 101; ExecutablePath = 'C:\work\ui\release\win-unpacked\ClipVault.exe' }
        if ($locked) { [pscustomobject]@{ ProcessId = 123; ExecutablePath = 'C:\WORK\bin\ClipVault.exe' } }
    }
    $locked = $false
    Assert-BackendUnlocked 'C:\work'
    $locked = $true
    try {
        Assert-BackendUnlocked 'C:\work'
        throw 'Expected a lock error'
    } catch {
        if ($_.Exception.Message -notmatch '\(PID 123\)') { throw }
    }
    exit 0
  `
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    cwd: root,
    windowsHide: true,
    timeout: 10000,
  })
})
