import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildSync } from 'esbuild'

const require = createRequire(import.meta.url)
const source = file => fileURLToPath(new URL('../src/main/' + file + '.ts', import.meta.url))
const bundle = file =>
  buildSync({
    entryPoints: [source(file)],
    bundle: true,
    write: false,
    platform: 'node',
    external: ['electron', 'fluent-ffmpeg', './recorder'],
    format: 'cjs',
    treeShaking: false,
  }).outputFiles[0].text

// Register the actual IPC handlers without running app.whenReady, a recorder or any subprocess.
const code = bundle('main')
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'clipvault-ipc-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const root = join(dir, 'videos', 'ClipVault')
  await mkdir(root, { recursive: true })
  const app = Object.assign(new EventEmitter(), {
    getPath: key => (key === 'userData' ? dir : join(dir, key)),
    getAppPath: () => dir,
    getVersion: () => 'test',
    commandLine: { hasSwitch: () => false },
    requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => {}),
    exit: value => {
      app.exitCode = value
    },
  })
  const handlers = new Map()
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (name, listener) => handlers.set(name, listener),
  })
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.visible = options.show
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {},
        setWindowOpenHandler: handler => {
          this.open = handler
        },
      })
    }
    loadFile() {}
    isDestroyed() {
      return false
    }
    isMinimized() {
      return true
    }
    isVisible() {
      return this.visible
    }
    hide() {
      this.visible = false
    }
    show() {
      this.visible = true
    }
    focus() {}
  }
  const electron = {
    app,
    ipcMain,
    BrowserWindow,
    protocol: { registerSchemesAsPrivileged() {} },
    Menu: { setApplicationMenu() {} },
  }
  const proc = Object.assign(new EventEmitter(), {
    env: { APPDATA: dir },
    argv: ['node', join(dir, 'main.js')],
    resourcesPath: dir,
    execPath: 'node',
  })
  const load = id => {
    if (id === 'electron') return electron
    if (id === './recorder' || id === 'fluent-ffmpeg') return {}
    return require(id)
  }
  const api = new Function(
    'require',
    'process',
    'console',
    code +
      '\nreturn { createWindow, migrateMetadata, persistNormalizedSettings, window: () => mainWindow }'
  )(load, proc, { log() {}, warn() {}, error() {} })
  await api.createWindow()
  const win = api.window()
  const sender = win.webContents
  const invoke = (name, ...args) =>
    handlers.get(name)({ sender, senderFrame: sender.mainFrame }, ...args)
  return { ...api, app, proc, dir, root, win, invoke, handlers }
}

test('video, probe and export IPC reject traversal, devices, other folders and non-MP4s', async t => {
  const { root, dir, invoke, handlers, win } = await setup(t)
  const name = "game #1's 50%.mp4"
  const clipPath = join(root, name)
  await writeFile(clipPath, '')
  await writeFile(join(dir, 'outside.mp4'), '')
  const valid = await invoke('video:getFileUrl', name)
  assert.equal(valid.url, pathToFileURL(clipPath).href)
  const exportClip = (path, exportFilename) =>
    invoke('editor:exportClip', {
      clipPath: path,
      exportFilename,
      trimStart: 0,
      trimEnd: 1,
    })
  for (const bad of [
    '../outside.mp4',
    '..\\outside.mp4',
    'C:\\game.mp4',
    'con.mp4',
    'AUX.foo.mp4',
    'bad:ads.mp4',
    '.mp4',
    'bad..mp4',
    'bad .mp4',
    'file.exe',
    'game.mp4\0.mp4',
    clipPath,
    null,
  ]) {
    const result = await invoke('video:getFileUrl', bad)
    assert.match(result.error, /Invalid (MP4|clip)/)
    assert.match((await exportClip(clipPath, bad)).error, /Invalid (MP4|clip)/)
  }
  for (const path of [
    join(dir, 'outside.mp4'),
    root + sep + '..' + sep + 'videos' + sep + name,
    'https://example.org/video.mp4',
    join(root, 'child', name),
  ]) {
    await assert.rejects(invoke('clips:getVideoMetadata', path), /Invalid/)
    assert.match((await exportClip(path, 'result.mp4')).error, /Invalid/)
  }
  await symlink(dir, join(root, 'exported-clips'), 'junction')
  assert.match((await exportClip(clipPath, 'result.mp4')).error, /Invalid library folder/)
  await assert.rejects(
    handlers.get('video:getFileUrl')({ sender: win.webContents, senderFrame: {} }, name),
    /unexpected frame/
  )
  assert.ok(
    ![...handlers.keys()].some(key => key.startsWith('social:') || key === 'system:openExternal')
  )
})

test('legacy migration validates both names before reading, merging or unlinking', async t => {
  const { root, dir, migrateMetadata } = await setup(t)
  for (const id of ['', '..', '../x', '..\\x', 'COM1', 'name.', 'x:y', 'bad ']) {
    await assert.rejects(migrateMetadata(root, id + '.clipvault.json'), /Invalid clip ID/)
  }
  const folder = join(root, 'clips-metadata')
  const file = 'a.clipvault.json.b.clipvault.json'
  const sourcePath = join(root, file)
  const dest = join(folder, 'a.clipvault.json.b.json')
  await writeFile(sourcePath, '{"favorite":true}')
  await symlink(dir, folder, 'junction')
  await assert.rejects(migrateMetadata(root, file), /Invalid library folder/)
  await rm(folder, { recursive: true })
  await mkdir(folder)
  await writeFile(dest, '{"favorite":false,"game":"ok"}')
  await migrateMetadata(root, file)
  assert.deepEqual(JSON.parse(await readFile(dest)), { favorite: true, game: 'ok' })
  await assert.rejects(readFile(sourcePath), { code: 'ENOENT' })
})

test('settings use Videos by default, keep user paths and never bridge legacy secrets', async t => {
  const { root, dir, invoke, persistNormalizedSettings } = await setup(t)
  assert.equal((await invoke('settings:get')).output_path, root)
  const folder = join(dir, 'ClipVault')
  await mkdir(folder)
  const path = join(folder, 'settings.json')
  const social = { discord: { webhook_url: 'private' } }
  await writeFile(path, JSON.stringify({ output_path: dir, social }))
  const settings = await invoke('settings:get')
  assert.equal(settings.output_path, dir)
  assert.equal('social' in settings, false)
  await persistNormalizedSettings({ ...settings, social: { injected: true } })
  const saved = JSON.parse(await readFile(path))
  assert.equal(saved.output_path, dir)
  assert.deepEqual(saved.social, social)
})

test('close during startup stays hidden after readiness and the former two-second timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { win, proc, app, dir } = await setup(t)
  assert.equal(win.options.webPreferences.sandbox, true)
  assert.equal(win.open().action, 'deny')
  for (const name of ['will-navigate', 'will-redirect', 'will-attach-webview']) {
    let prevented = false
    win.webContents.emit(name, {
      preventDefault: () => {
        prevented = true
      },
    })
    assert.ok(prevented)
  }
  win.emit('close', { preventDefault() {} })
  win.emit('ready-to-show')
  t.mock.timers.tick(2500)
  assert.equal(win.visible, false)
  proc.emit('uncaughtException', new Error('fatal'))
  assert.equal(app.exitCode, 1)
  assert.match(await readFile(join(dir, 'fatal.log'), 'utf8'), /Error: fatal/)
})

test('recorder watch coalesces bursts and releases the watcher, debounce and poll', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  let signal,
    reads = 0,
    closed = 0
  const fs = {
    mkdirSync() {},
    watch: (_, notify) => {
      signal = notify
      return Object.assign(new EventEmitter(), { close: () => closed++ })
    },
    readFileSync: () => {
      reads++
      return '{}'
    },
  }
  const module = { exports: {} }
  new Function('module', 'require', 'process', bundle('recorder'))(
    module,
    id => (id === 'fs' ? fs : require(id)),
    { env: {}, kill() {} }
  )
  const stop = module.exports.watchRecorderStatus(() => {})
  signal()
  signal()
  t.mock.timers.tick(105)
  assert.equal(reads, 1)
  signal()
  stop()
  t.mock.timers.tick(10000)
  assert.equal(closed, 1)
  assert.equal(reads, 1)
})
