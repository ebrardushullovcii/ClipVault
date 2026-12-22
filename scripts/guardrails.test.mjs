import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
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
  const compDir = join(root, 'ui/src/renderer/components')
  if (existsSync(compDir)) {
    for (const name of readdirSync(compDir)) {
      if (name.endsWith('.tsx')) {
        assert.match(name, /^[A-Z][A-Za-z0-9]*\.tsx$/, `Component must be PascalCase: ${name}`)
      }
    }
  }
  const hookDir = join(root, 'ui/src/renderer/hooks')
  if (existsSync(hookDir)) {
    for (const name of readdirSync(hookDir)) {
      if (name.endsWith('.ts') || name.endsWith('.tsx')) {
        assert.match(name, /^use[A-Z][A-Za-z0-9]*\.tsx?$/, `Hook must be useCamelCase: ${name}`)
      }
    }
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
})
