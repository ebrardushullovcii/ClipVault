import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  link,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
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
async function setup(
  t,
  { ffmpeg = {}, fs = require('fs'), fsPromises = require('fs/promises') } = {}
) {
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
        isDestroyed: () => false,
        send: () => {},
        setWindowOpenHandler: handler => {
          this.open = handler
        },
      })
    }
    loadFile() {}
    loadURL() {}
    setMenu() {}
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
    clipboard: { writeText: t.mock.fn() },
    shell: { openPath: t.mock.fn(async () => '') },
    nativeImage: { createEmpty: () => ({}) },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: value => Buffer.from('encrypted:' + value),
      decryptString: buffer => buffer.toString().slice('encrypted:'.length),
    },
    protocol: { registerSchemesAsPrivileged() {} },
    Menu: { setApplicationMenu() {} },
  }
  const proc = Object.assign(new EventEmitter(), {
    env: { APPDATA: dir },
    argv: ['node', join(dir, 'main.js')],
    resourcesPath: dir,
    execPath: 'node',
    cwd: () => dir,
  })
  const restartRecorder = t.mock.fn(async () => true)
  const load = id => {
    if (id === 'electron') return electron
    if (id === './recorder')
      return { setStartWithWindows: async () => async () => {}, restartRecorder }
    if (id === 'fluent-ffmpeg') return ffmpeg
    if (id === 'fs') return fs
    if (id === 'fs/promises') return fsPromises
    return require(id)
  }
  const api = new Function(
    'require',
    'process',
    'console',
    '__dirname',
    code +
      '\nreturn { createWindow, cleanupOrphanedCache, cleanupExpiredExports, getClipsPath, repairSettings, migrateMetadata, migrateLegacyCredentials, persistNormalizedSettings, validateExportSharePath, stopClipsWatcher, preview: () => exportPreview?.window, window: () => mainWindow }'
  )(load, proc, { log() {}, warn() {}, error() {} }, dir)
  t.after(() => api.stopClipsWatcher())
  await api.createWindow()
  const win = api.window()
  const sender = win.webContents
  const invoke = (name, ...args) =>
    handlers.get(name)({ sender, senderFrame: sender.mainFrame }, ...args)
  return { ...api, app, proc, dir, root, win, invoke, handlers, electron, restartRecorder }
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
  win.webContents.mainFrame = null
  await assert.rejects(invoke('video:getFileUrl', name), /unexpected frame/)
  assert.ok(
    ![...handlers.keys()].some(key => key.startsWith('social:') || key === 'system:openExternal')
  )
})

test('preview revalidates a junction-backed export and only acts for its main frame', async t => {
  const { root, dir, invoke, handlers, electron, preview, validateExportSharePath } = await setup(t)
  const alias = join(dir, 'alias')
  await symlink(dirname(root), alias, 'junction')
  const library = join(alias, 'ClipVault')
  await mkdir(join(dir, 'ClipVault'))
  await writeFile(join(dir, 'ClipVault', 'settings.json'), JSON.stringify({ output_path: library }))
  const folder = join(library, 'exported-clips')
  await mkdir(folder)
  const file = join(folder, 'test #1.mp4')
  await writeFile(file, '')
  const first = await validateExportSharePath(file)
  assert.deepEqual(first, { valid: true, filePath: await realpath(file) })
  assert.deepEqual(await validateExportSharePath(first.filePath), first)
  assert.deepEqual(await invoke('export:showPreview', file), { success: true })
  const sender = preview().webContents
  sender.startDrag = t.mock.fn()
  const action = (channel, senderFrame = sender.mainFrame) =>
    handlers.get('export:' + channel)({ sender, senderFrame })
  for (const channel of ['copyPath', 'openFolder', 'startDrag']) {
    assert.equal(await invoke('export:' + channel), false)
    assert.equal(await action(channel, {}), false)
    assert.equal(await action(channel, null), false)
    assert.equal(await action(channel), true)
  }
  assert.equal(electron.clipboard.writeText.mock.calls[0].arguments[0], first.filePath)
  assert.equal(electron.shell.openPath.mock.calls[0].arguments[0], dirname(first.filePath))
  assert.equal(sender.startDrag.mock.calls[0].arguments[0].file, first.filePath)
  electron.shell.openPath.mock.mockImplementation(async () => 'Folder unavailable')
  assert.equal(await action('openFolder'), false)
  await link(file, join(dir, 'another.mp4'))
  assert.equal(await action('copyPath'), false)
  await rm(file)
  assert.equal(await action('copyPath'), false)
  assert.equal(electron.clipboard.writeText.mock.callCount(), 1)
  await writeFile(file, '')
  preview().emit('closed')
  assert.equal(await action('copyPath'), false)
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

test('legacy YouTube credentials are secured before either settings copy is sanitized', async t => {
  const { dir, invoke, electron, migrateLegacyCredentials, persistNormalizedSettings } =
    await setup(t)
  const folder = join(dir, 'ClipVault')
  await mkdir(folder)
  const path = join(folder, 'settings.json')
  const securePath = join(folder, 'settings.secure.json')
  const preferences = { client_id: 'public', default_privacy: 'private' }
  const youtube = {
    ...preferences,
    client_secret: 'secret',
    refresh_token: 'refresh',
    access_token: 'access',
  }
  const original = JSON.stringify({ social: { youtube } })
  await writeFile(path, original)
  await writeFile(path + '.backup', original)
  const settings = await invoke('settings:get')
  assert.equal('social' in settings, false)

  const storage = electron.safeStorage
  storage.isEncryptionAvailable = () => false
  await assert.rejects(migrateLegacyCredentials(), /storage unavailable/)
  storage.isEncryptionAvailable = () => true
  await mkdir(securePath + '.partial')
  await assert.rejects(migrateLegacyCredentials())
  for (const file of [path, path + '.backup']) assert.equal(await readFile(file, 'utf8'), original)
  // Secure storage failure must not block unrelated settings or duplicate secrets.
  assert.deepEqual(await invoke('settings:setStartup', true), { success: true })
  const updated = JSON.parse(await readFile(path))
  assert.equal(updated.ui.start_with_windows, true)
  assert.deepEqual(updated.social.youtube, youtube)
  assert.equal(await readFile(path + '.backup', 'utf8'), original)
  await rm(securePath + '.partial', { recursive: true })
  await migrateLegacyCredentials()
  for (const file of [path, path + '.backup']) {
    assert.deepEqual(JSON.parse(await readFile(file)).social.youtube, preferences)
  }
  const secure = JSON.parse(await readFile(securePath))
  assert.equal(secure.version, 1)
  assert.equal(secure.provider, 'youtube')
  assert.equal(storage.decryptString(Buffer.from(secure.clientSecret, 'base64')), 'secret')
  assert.equal(storage.decryptString(Buffer.from(secure.refreshToken, 'base64')), 'refresh')
  assert.equal(storage.decryptString(Buffer.from(secure.accessToken, 'base64')), 'access')

  // A stale backup alone must not replace the already secured token.
  await writeFile(path + '.backup', original.replace('refresh"', 'old"'))
  await persistNormalizedSettings(settings)
  assert.deepEqual(JSON.parse(await readFile(securePath)), secure)
  for (const file of [path, path + '.backup']) {
    assert.deepEqual(JSON.parse(await readFile(file)).social.youtube, preferences)
  }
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
  assert.equal(win.visible, true)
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
  // Deleting the watched folder on Windows fires its absolute path; close watcher, keep poll.
  signal('rename', process.platform === 'win32' ? 'C:\\clipvault-status' : '/clipvault-status')
  assert.equal(closed, 1)
  assert.equal(reads, 2)
  t.mock.timers.tick(5000)
  assert.equal(reads, 3)
  stop()
  t.mock.timers.tick(10000)
  assert.equal(closed, 1)
  assert.equal(reads, 3)
})

test('clips path follows file versions, retries bad JSON and invalidates even for identical stamps', async t => {
  const fs = require('fs')
  const read = t.mock.fn(fs.readFileSync)
  let stamp
  const { dir, root, getClipsPath, repairSettings, persistNormalizedSettings } = await setup(t, {
    fs: { ...fs, readFileSync: read, statSync: (...args) => stamp ?? fs.statSync(...args) },
  })
  const path = join(dir, 'ClipVault', 'settings.json')
  await mkdir(dirname(path))
  await writeFile(path, JSON.stringify({ output_path: ' first ' }))
  read.mock.resetCalls()
  assert.equal(getClipsPath(), 'first')
  assert.equal(getClipsPath(), 'first')
  assert.equal(read.mock.callCount(), 1)
  await writeFile(path, JSON.stringify({ output_path: 'longer path' }))
  assert.equal(getClipsPath(), 'longer path')
  stamp = { mtimeMs: 1, size: 50 }
  await writeFile(path, '{')
  assert.equal(getClipsPath(), root)
  await writeFile(path, JSON.stringify({ output_path: 'retry' }))
  assert.equal(getClipsPath(), 'retry')
  await persistNormalizedSettings({ output_path: 'saved' })
  assert.equal(getClipsPath(), 'saved')
  await writeFile(path, '{')
  await repairSettings()
  assert.equal(getClipsPath(), 'retry')
  await writeFile(path, JSON.stringify({ output_path: 'external' }))
  stamp.mtimeMs++
  assert.equal(getClipsPath(), 'external')
})

test('export reuses metadata, probes changed nonstandard files and preserves the six-track fallback', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const options = []
  const ffmpeg = () => {
    const command = new EventEmitter()
    for (const method of ['seekInput', 'inputOptions', 'duration', 'videoCodec', 'noAudio'])
      command[method] = () => command
    command.outputOptions = args => {
      options.push(...args)
      return command
    }
    command.save = () => {
      assert.equal(command.listenerCount('progress'), 0, 'fluent progress would spawn ffprobe')
      command.emit('stderr', 'out_time=00:00:00.5')
      command.emit('end')
    }
    return command
  }
  ffmpeg.ffprobe = t.mock.fn((_, done) =>
    done(null, {
      streams: [
        { codec_type: 'video', height: 720, r_frame_rate: '30000/1001' },
        { codec_type: 'audio', codec_name: 'opus' },
      ],
      format: { duration: 2 },
    })
  )
  const { root, invoke, win } = await setup(t, { ffmpeg })
  win.webContents.isDestroyed = () => false
  win.webContents.send = t.mock.fn()
  const clipPath = join(root, 'source.mp4')
  await writeFile(clipPath, 'unusual')
  await invoke('clips:getVideoMetadata', clipPath)
  const run = async () => {
    options.length = 0
    const result = await invoke('editor:exportClip', {
      clipPath,
      exportFilename: 'output.mp4',
      trimStart: 0,
      trimEnd: 1,
      audioTracks: [{ index: 6, enabled: true, volume: 1 }],
    })
    assert.equal(result.success, true, result.error)
  }
  await run()
  assert.equal(ffmpeg.ffprobe.mock.callCount(), 1)
  assert.ok(!options.includes('-map 0:a:5'))
  assert.deepEqual(win.webContents.send.mock.calls[0].arguments, [
    'export:progress',
    { exportFilename: 'output.mp4', percent: 50 },
  ])
  await writeFile(clipPath, 'changed content')
  ffmpeg.ffprobe.mock.mockImplementationOnce((_, done) => done(new Error('probe failed')))
  await run()
  assert.equal(ffmpeg.ffprobe.mock.callCount(), 2)
  assert.ok(options.includes('-map 0:a:5'))
  await run()
  assert.equal(ffmpeg.ffprobe.mock.callCount(), 3)
  assert.ok(!options.includes('-map 0:a:5'))
})

test('startup cleanup honors the shared listing and leaves remaining files alone at quit', async t => {
  const { dir, cleanupOrphanedCache } = await setup(t)
  const thumbs = join(dir, 'thumbs')
  await mkdir(join(thumbs, 'audio'), { recursive: true })
  const keep = join(thumbs, 'Keep.jpg')
  const orphan = join(thumbs, 'gone.jpg')
  const audio = join(thumbs, 'audio', 'gone_track1.m4a')
  for (const file of [keep, orphan, audio]) await writeFile(file, 'fixture')
  // Deliberately no clips directory. Cleanup must use the supplied list.
  const args = [join(dir, 'missing'), thumbs, ['keep.mp4']]
  assert.deepEqual(await cleanupOrphanedCache(...args, () => true), { deletedCount: 0, errors: [] })
  assert.deepEqual(await cleanupOrphanedCache(...args), { deletedCount: 2, errors: [] })
  assert.equal(await readFile(keep, 'utf8'), 'fixture')
  for (const file of [orphan, audio]) await assert.rejects(readFile(file), { code: 'ENOENT' })
})

test('export auto-delete removes only expired exported MP4s and never touches full clips', async t => {
  const { root, dir, invoke, cleanupExpiredExports, restartRecorder } = await setup(t)
  const exported = join(root, 'exported-clips')
  await mkdir(exported, { recursive: true })
  const now = Date.now()
  const tenDaysAgo = new Date(now - 10 * 86_400_000)
  const twoDaysAgo = new Date(now - 2 * 86_400_000)

  const fullClip = join(root, 'full_old_clip.mp4')
  const oldExport = join(exported, 'old_share_export.mp4')
  const activeExport = join(exported, 'protected_export.mp4')
  const recentExport = join(exported, 'recent_share_export.mp4')
  const nonMp4 = join(exported, 'notes.txt')
  const nestedDir = join(exported, 'nested')
  const nestedMp4 = join(nestedDir, 'nested_old.mp4')
  const linkedExport = join(exported, 'linked_old.mp4')
  await mkdir(nestedDir)
  for (const file of [fullClip, oldExport, activeExport, recentExport, nonMp4, nestedMp4]) {
    await writeFile(file, 'payload')
  }
  await link(fullClip, linkedExport)
  for (const file of [fullClip, oldExport, activeExport, nonMp4, nestedMp4, linkedExport]) {
    await utimes(file, tenDaysAgo, tenDaysAgo)
  }
  await utimes(recentExport, twoDaysAgo, twoDaysAgo)

  // Quitting skips cleanup completely.
  assert.deepEqual(await cleanupExpiredExports(root, 7, { now, isQuitting: () => true }), {
    deletedCount: 0,
    freedBytes: 0,
    errors: [],
  })

  // Normal sweep deletes only the unprotected old MP4 in exported-clips,
  // and honors live protection callbacks checked right before each unlink.
  const sweep = await cleanupExpiredExports(root, 7, {
    now,
    isProtected: candidates =>
      candidates.some(p => p.toLowerCase().endsWith('protected_export.mp4')),
  })
  assert.equal(sweep.deletedCount, 1)
  assert.equal(sweep.freedBytes, 7)
  assert.deepEqual(sweep.errors, [])
  await assert.rejects(readFile(oldExport), { code: 'ENOENT' })
  for (const kept of [fullClip, activeExport, recentExport, nonMp4, nestedMp4, linkedExport]) {
    assert.equal(await readFile(kept, 'utf8'), 'payload')
  }

  // Defaults are off / 7 days; oversized retention clamps to 365 instead of shrinking to 7.
  const current = await invoke('settings:get')
  assert.equal(current.export.auto_delete_enabled, false)
  assert.equal(current.export.auto_delete_days, 7)
  await invoke('settings:save', {
    ...current,
    export: { ...current.export, auto_delete_enabled: false, auto_delete_days: 400 },
  })
  assert.equal((await invoke('settings:get')).export.auto_delete_days, 365)
  await writeFile(oldExport, 'pre-existing-export')
  await utimes(oldExport, tenDaysAgo, tenDaysAgo)
  const saved = await invoke('settings:save', {
    ...current,
    export: { ...current.export, auto_delete_enabled: true, auto_delete_days: 7 },
  })
  assert.equal(saved.success, true)
  assert.equal(saved.restartRequired, false)
  assert.equal(saved.cleanedExports, 2) // oldExport + activeExport (no longer protected)
  assert.equal(restartRecorder.mock.callCount(), 0)
  assert.equal(await readFile(fullClip, 'utf8'), 'payload')
  assert.equal(await readFile(recentExport, 'utf8'), 'payload')

  // Reject a junctioned exported-clips folder safely without touching targets outside the library.
  const outside = join(dir, 'outside-exports')
  await mkdir(outside)
  const outsideOld = join(outside, 'victim.mp4')
  await writeFile(outsideOld, 'safe')
  await utimes(outsideOld, tenDaysAgo, tenDaysAgo)
  await rm(exported, { recursive: true, force: true })
  await symlink(outside, exported, 'junction')
  const blocked = await cleanupExpiredExports(root, 7, { now })
  assert.equal(blocked.deletedCount, 0)
  assert.match(blocked.errors[0], /not a regular directory/)
  assert.equal(await readFile(outsideOld, 'utf8'), 'safe')
})

test('trimInPlace validates paths, protects non-MP4 files, resets metadata on probe failure and cleans all caches', async t => {
  const ffmpeg = () => {
    const command = new EventEmitter()
    for (const method of ['seekInput', 'duration', 'outputOptions']) command[method] = () => command
    command.save = out => {
      void writeFile(out, 'trimmed-video').then(() => command.emit('end'))
    }
    return command
  }
  ffmpeg.ffprobe = t.mock.fn((_, done) => done(new Error('probe unavailable')))

  const { root, dir, invoke } = await setup(t, { ffmpeg })
  const nonMp4 = join(root, 'important.txt')
  await writeFile(nonMp4, 'do-not-delete')
  await assert.rejects(
    invoke('editor:trimInPlace', {
      clipId: 'important',
      clipPath: nonMp4,
      trimStart: 0,
      trimEnd: 5,
    }),
    /Invalid/
  )
  assert.equal(await readFile(nonMp4, 'utf8'), 'do-not-delete')

  const clipPath = join(root, 'clip_one.mp4')
  await writeFile(clipPath, 'original-video')
  await assert.rejects(
    invoke('editor:trimInPlace', {
      clipId: 'other_clip',
      clipPath,
      trimStart: 0,
      trimEnd: 5,
    }),
    /does not match/
  )
  await assert.rejects(
    invoke('editor:trimInPlace', {
      clipId: 'clip_one',
      clipPath,
      trimStart: Number.NaN,
      trimEnd: 5,
    }),
    /Invalid trim range/
  )

  const metadataDir = join(root, 'clips-metadata')
  const metadataPath = join(metadataDir, 'clip_one.json')
  await mkdir(metadataDir, { recursive: true })
  await writeFile(
    metadataPath,
    JSON.stringify({ trim: { start: 10, end: 25 }, playheadPosition: 18, favorite: true })
  )
  const audioDir = join(dir, 'thumbnails', 'audio')
  await mkdir(audioDir, { recursive: true })
  const track1 = join(audioDir, 'clip_one_track1.m4a')
  const track2 = join(audioDir, 'clip_one_track2.m4a')
  await writeFile(track1, 'a1')
  await writeFile(track2, 'a2')

  const result = await invoke('editor:trimInPlace', {
    clipId: 'clip_one',
    clipPath,
    trimStart: 2,
    trimEnd: 9,
  })
  assert.equal(result.success, true)
  assert.equal(result.newDuration, 7)
  assert.match(result.warning, /probe/i)
  assert.equal(await readFile(clipPath, 'utf8'), 'trimmed-video')
  const updatedMeta = JSON.parse(await readFile(metadataPath, 'utf8'))
  assert.deepEqual(updatedMeta.trim, { start: 0, end: 7 })
  assert.equal(updatedMeta.playheadPosition, 0)
  assert.equal(updatedMeta.favorite, true)
  await assert.rejects(readFile(track1), { code: 'ENOENT' })
  await assert.rejects(readFile(track2), { code: 'ENOENT' })
})

test('trimInPlace preserves the original backup when replacement and automatic rollback fail', async t => {
  const { readdir } = await import('node:fs/promises')
  const realFsPromises = require('node:fs/promises')
  let renames = 0
  let clipPath = ''
  const fsPromises = {
    ...realFsPromises,
    rename: async (from, to) => {
      renames += 1
      if (renames === 1) return await realFsPromises.rename(from, to)
      if (renames === 2) {
        await writeFile(clipPath, 'colliding-file')
        throw new Error('simulated swap failure')
      }
      return await realFsPromises.rename(from, to)
    },
  }
  const ffmpeg = () => {
    const command = new EventEmitter()
    for (const method of ['seekInput', 'duration', 'outputOptions']) command[method] = () => command
    command.save = out => {
      void writeFile(out, 'trimmed').then(() => command.emit('end'))
    }
    return command
  }
  const { root, invoke } = await setup(t, { ffmpeg, fsPromises })
  clipPath = join(root, 'rollback_clip.mp4')
  await writeFile(clipPath, 'original-precious-data')

  await assert.rejects(
    invoke('editor:trimInPlace', {
      clipId: 'rollback_clip',
      clipPath,
      trimStart: 0,
      trimEnd: 5,
    }),
    /original clip backup was preserved at:/
  )
  const files = await readdir(root)
  const backup = files.find(f => f.startsWith('rollback_clip.mp4.') && f.endsWith('.bak'))
  assert.ok(backup, 'Original backup file must remain preserved on disk')
  assert.equal(await readFile(join(root, backup), 'utf8'), 'original-precious-data')
})

test('clips:getList strips only the terminal .mp4 suffix and ignores unsafe IDs', async t => {
  const { root, invoke } = await setup(t)
  await writeFile(join(root, 'a.mp4.b.mp4'), 'v1')
  await writeFile(join(root, 'a.b.mp4.mp4'), 'v2')
  await writeFile(join(root, 'bad..mp4'), 'unsafe')
  const list = await invoke('clips:getList')
  assert.deepEqual(list.map(c => c.id).sort(), ['a.b.mp4', 'a.mp4.b'])
})
