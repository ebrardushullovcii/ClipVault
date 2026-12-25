import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import React from 'react'
import { act, create } from 'react-test-renderer'
import ts from 'typescript'

const require = createRequire(import.meta.url)

// Transpile the renderer in memory. Each test gets a fresh set of module caches
// and an isolated preload bridge, without opening Electron or starting a recorder.
function renderer(electronAPI, globals = {}) {
  const modules = new Map()
  const window = { electronAPI, addEventListener() {}, removeEventListener() {} }
  const load = url => {
    if (modules.has(url.href)) return modules.get(url.href)
    const exports = {}
    modules.set(url.href, exports)
    const { outputText } = ts.transpileModule(readFileSync(url, 'utf8'), {
      fileName: url.pathname,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    })
    const localRequire = id => {
      if (!id.startsWith('.')) return require(id)
      const child = new URL(id + '.ts', url)
      return load(existsSync(child) ? child : new URL(id + '.tsx', url))
    }
    new Function('exports', 'require', 'window', ...Object.keys(globals), outputText)(
      exports,
      localRequire,
      window,
      ...Object.values(globals)
    )
    return exports
  }
  return file => load(new URL('../src/renderer/' + file, import.meta.url))
}

async function mount(t, component, props = {}, options) {
  let root
  await act(async () => {
    root = create(React.createElement(component, props), options)
  })
  t.after(() => act(() => root.unmount()))
  return root
}

test('a publish between render and the first subscription is visible immediately', async t => {
  const { createBatchedCache } = renderer({})('utils/batchedCache.ts')
  const cache = createBatchedCache({ picture: 'old' })
  const seen = []
  await mount(t, () => {
    seen.push(cache.useSnapshot().picture)
    React.useLayoutEffect(() => {
      cache.values.picture = 'fresh'
      cache.publish()
    }, [])
    return null
  })
  assert.deepEqual(seen, ['old', 'fresh'])
})

test('bursts publish one snapshot per cache, and the last unmount preserves pending changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const load = renderer({
    getExistingThumbnails: async () => ({}),
    generateThumbnail: async id => id + '.jpg',
    getVideoMetadata: async path => ({ duration: Number(path) }),
  })
  const { useThumbnails } = load('hooks/useThumbnails.ts')
  const { useVideoMetadata } = load('hooks/useVideoMetadata.ts')
  let state,
    renders = 0
  function Cards() {
    renders++
    state = { ...useThumbnails(), ...useVideoMetadata() }
    return null
  }
  const root = await mount(t, Cards)
  const before = renders
  for (let i = 0; i < 100; i++) {
    await state.generateThumbnail(String(i), String(i), 0)
    await state.fetchMetadata(String(i), String(i))
  }
  assert.equal(renders, before)
  const previous = state
  act(() => t.mock.timers.tick(32))
  assert.ok(renders <= before + 2)
  assert.equal(Object.keys(previous.thumbnails).length, 0)
  assert.equal(Object.keys(previous.metadata).length, 0)
  assert.equal(Object.keys(state.thumbnails).length, 100)
  assert.equal(state.metadata[99].duration, 99)
  await state.generateThumbnail('last', 'last', 0)
  await state.fetchMetadata('last', '101')
  act(() => root.unmount())
  await state.fetchMetadata('away', '102')
  await mount(t, Cards)
  assert.equal(state.thumbnails.last[0], 'last.jpg')
  assert.equal(state.metadata.last.duration, 101)
  assert.equal(state.metadata.away.duration, 102)
})

test('forced refresh invalidates pending cuts, old metadata and the initial disk snapshot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const disk = Promise.withResolvers()
  const old = Promise.withResolvers()
  const calls = []
  const load = renderer({
    getExistingThumbnails: () => disk.promise,
    generateThumbnail: async (_, path, cut, visible = true, force = false) => {
      calls.push([cut, visible, force])
      return path === 'old' ? old.promise : 'fresh.jpg'
    },
    getVideoMetadata: async path => (path === 'old' ? old.promise : { duration: 10 }),
  })
  const { useThumbnails } = load('hooks/useThumbnails.ts')
  const { useVideoMetadata } = load('hooks/useVideoMetadata.ts')
  let state
  await mount(t, () => {
    state = { ...useThumbnails(), ...useVideoMetadata() }
    return null
  })
  const picture = state.generateThumbnail('clip', 'old', 2000, false, false)
  const facts = state.fetchMetadata('clip', 'old')
  await state.generateThumbnail('clip', 'old', 2000)
  assert.deepEqual(calls, [
    [2000, false, false],
    [2000, true, false],
  ])
  await state.generateThumbnail('clip', 'new', 0, true)
  assert.deepEqual(calls.at(-1), [0, true, true])
  await state.fetchMetadata('clip', 'new', true)
  await act(async () => {
    old.resolve('stale')
    disk.resolve({ clip: { 0: 'old.jpg', 2000: 'old-cut.jpg' } })
    await Promise.all([picture, facts])
    t.mock.timers.tick(32)
  })
  assert.equal(state.isLoading, false)
  assert.equal(state.metadata.clip.duration, 10)
  assert.match(state.thumbnails.clip[0], /^fresh\.jpg\?v=/)
  assert.equal(state.thumbnails.clip[2000], undefined)
})

test('duplicate clips:new preserves a loaded clip until a real removal and re-add', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const listeners = new Map()
  const loaded = { ...clip, metadata: { game: 'Game' } }
  const { useClipEvents } = renderer({
    on: (name, listener) => {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
    getClip: async () => null,
  })('hooks/useClipEvents.ts')
  const noop = async () => {}
  let clips
  await mount(t, () => {
    const [list, setList] = React.useState([loaded])
    useClipEvents(setList, noop, noop)
    clips = list
    return null
  })
  await act(async () => listeners.get('clips:new')(loaded))
  assert.equal(clips[0], loaded)
  await act(async () => {
    listeners.get('clips:removed')(loaded)
    listeners.get('clips:new')(loaded)
    t.mock.timers.tick(100)
  })
  assert.equal(clips[0].size, 0)
  assert.equal(clips[0].metadata, null)
})

test('imports share background pictures while a trim forces a visible regeneration', async t => {
  const listeners = new Map()
  const calls = []
  const load = renderer({
    on: (name, listener) => {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
    getClip: async () => clip,
    getExistingThumbnails: async () => ({}),
    generateThumbnail: async (...args) => {
      calls.push(args)
      return 'game.jpg'
    },
  })
  const { useClipEvents } = load('hooks/useClipEvents.ts')
  const { useThumbnails } = load('hooks/useThumbnails.ts')
  const noop = async () => {}
  await mount(t, () => {
    const { generateThumbnail } = useThumbnails()
    useClipEvents(noop, generateThumbnail, noop)
    return null
  })
  await act(async () => listeners.get('clips:new')(clip))
  await act(async () => listeners.get('clip:trimmed')(clip))
  assert.deepEqual(calls, [
    [clip.id, clip.path, 0, false, false],
    [clip.id, clip.path, 0, true, true],
  ])
})

test('bulk arrivals, delete echoes and re-created files settle once per batch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const listeners = new Map()
  const stale = Promise.withResolvers()
  const clip = id => ({ id, filename: id + '.mp4', path: id, size: 10, metadata: null })
  const emit = (channel, id) => listeners.get('clips:' + channel)(clip(id))
  let first = true
  const load = renderer({
    on: (name, listener) => {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
    getClip: async id => {
      if (id === 'back' && first) {
        first = false
        return stale.promise
      }
      return clip(id)
    },
  })
  const { useClipEvents } = load('hooks/useClipEvents.ts')
  const noop = async () => {}
  let clips,
    controls,
    renders = 0
  const root = await mount(t, () => {
    const [list, setList] = React.useState([])
    controls = useClipEvents(setList, noop, noop)
    clips = list
    renders++
    return null
  })
  for (let i = 0; i < 100; i++) await act(async () => emit('new', String(i)))
  assert.equal(clips.length, 1)
  act(() => t.mock.timers.tick(100))
  assert.equal(clips.length, 100)
  assert.ok(clips.every(item => item.size === 10))
  assert.equal(renders, 3)
  controls.beginDelete()
  await act(async () => {
    for (let i = 0; i < 50; i++) emit('removed', String(i))
    emit('new', 'back')
    emit('removed', 'back')
    emit('new', 'back')
    emit('new', 'gone')
    emit('removed', 'gone')
    t.mock.timers.tick(500)
  })
  assert.equal(renders, 3)
  act(() => controls.finishDelete(['0.mp4', '50.mp4', 'back.mp4']))
  assert.equal(clips.length, 50)
  assert.equal(renders, 4)
  await act(async () => {
    stale.resolve({ ...clip('back'), size: 1 })
    await stale.promise
    t.mock.timers.tick(1000)
  })
  assert.equal(clips.find(c => c.id === 'back').size, 10)
  assert.ok(!clips.some(c => c.id === 'gone'))
  act(() => root.unmount())
  assert.equal(listeners.size, 0)
})

const defaults = {
  video: {
    capture_target: 'monitor',
    encoder: 'auto',
    width: 1920,
    height: 1080,
    fps: 60,
    quality: 20,
  },
  audio: { capture_mode: 'classic', bitrate: 160 },
  buffer_seconds: 120,
  hotkey: { save_clip: 'F8' },
}
const discovery = {
  loopbackSupported: true,
  installedGames: [],
  installedApps: [],
  runningApps: [],
  catalogApps: [],
}

test('Settings defers discovery until switching modes, shows progress and shares in-flight scans', async t => {
  const windows = Promise.withResolvers()
  const apps = Promise.withResolvers()
  const calls = []
  const load = renderer({
    getSettings: async () => defaults,
    getMonitors: async () => [],
    getGpuVendors: async () => [],
    getAudioDevices: async type => {
      calls.push(type)
      return []
    },
    getCaptureWindows: () => {
      calls.push('windows')
      return windows.promise
    },
    getAudioApps: () => {
      calls.push('apps')
      return apps.promise
    },
  })
  const { Settings } = load('components/Settings/Settings.tsx')
  const root = await mount(t, Settings)
  const button = label =>
    root.root.findAllByType('button').find(node => node.children.includes(label))
  const target = value =>
    act(() => root.root.findByProps({ id: 'capture-target' }).props.onChange({ target: { value } }))
  const mode = index =>
    act(() =>
      root.root
        .findByProps({ 'aria-label': 'Audio track mode' })
        .findAllByType('button')
        [index].props.onClick()
    )
  assert.deepEqual(calls, ['output', 'input'])
  target('window')
  assert.equal(button('Refreshing...').props.disabled, true)
  target('monitor')
  target('window')
  mode(1)
  assert.equal(button('Scanning…').props.disabled, true)
  mode(0)
  mode(1)
  await act(async () => {
    windows.resolve([])
    apps.resolve(discovery)
  })
  assert.equal(button('Refresh windows').props.disabled, false)
  assert.equal(button('Scan PC').props.disabled, false)
  assert.deepEqual(calls, ['output', 'input', 'windows', 'apps'])
  await act(async () => button('Refresh windows').props.onClick())
  await act(async () => button('Scan PC').props.onClick())
  assert.deepEqual(calls, ['output', 'input', 'windows', 'apps', 'windows', 'apps'])
})

const clip = { id: 'game', filename: 'game.mp4', path: 'game.mp4', size: 1000, metadata: null }
const metadata = { duration: 120, width: 1920, height: 1080, fps: 60, audioTracks: 0 }

test('visible cards request metadata immediately without re-queuing the picture when facts arrive', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const picture = Promise.withResolvers()
  let visibility
  const calls = []
  class IntersectionObserver {
    constructor(callback) {
      visibility = isIntersecting => callback([{ isIntersecting }])
    }
    observe() {
      visibility(true)
    }
    disconnect() {}
  }
  const { ClipCard } = renderer({}, { IntersectionObserver })('components/Library/ClipCard.tsx')
  const props = {
    clip,
    viewMode: 'grid',
    formatFileSize: () => '',
    formatDate: () => '',
    isThumbnailCurrent: false,
    onGenerateThumbnail: () => {
      calls.push('picture')
      return picture.promise
    },
    onFetchMetadata: async () => {
      calls.push('metadata')
      return metadata
    },
  }
  const root = await mount(t, ClipCard, props, { createNodeMock: () => ({}) })
  // Leaving before the stagger expires must not spend a retry.
  for (let i = 0; i < 4; i++) {
    act(() => visibility(false))
    act(() => t.mock.timers.tick(100))
    act(() => visibility(true))
  }
  assert.deepEqual(calls, [])
  act(() => t.mock.timers.tick(100))
  assert.deepEqual(calls, ['picture', 'metadata'])
  act(() => root.update(React.createElement(ClipCard, { ...props, metadata })))
  act(() => t.mock.timers.tick(100))
  assert.deepEqual(calls, ['picture', 'metadata'])
  await act(async () => picture.resolve('game.jpg'))
})

async function mountEditor(t, bridge = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events = () => ({
    addEventListener(name, fn) {
      this['on' + name] = fn
    },
    removeEventListener(name, fn) {
      if (this['on' + name] === fn) delete this['on' + name]
    },
  })
  const document = events()
  const video = {
    ...events(),
    paused: true,
    currentTime: 0,
    duration: 120,
    hasAttribute: () => true,
    pause() {},
    removeAttribute() {},
    load() {},
  }
  const clock = {}
  const saves = []
  const { Editor } = renderer(
    {
      on: () => () => {},
      getSettings: async () => ({}),
      editor: { loadState: async () => null },
      saveClipMetadata: async (_, data) => {
        saves.push(data.playheadPosition)
        return true
      },
      cancelAudioExtraction: async () => {},
      getVideoMetadata: async () => metadata,
      ...bridge,
    },
    { document }
  )('components/Editor/Editor.tsx')
  let renders = 0
  function Counted(props) {
    renders++
    return Editor(props)
  }
  const root = await mount(
    t,
    Counted,
    { clip, metadata, onClose() {} },
    {
      createNodeMock: ({ type, props }) => {
        if (type === 'video') return video
        if (props.className === 'font-mono text-text-primary') return clock
        return { getBoundingClientRect: () => ({ left: 0, width: 800 }) }
      },
    }
  )
  act(() => video.onloadedmetadata())
  await act(async () => t.mock.timers.tick(650))
  saves.length = 0
  return { root, saves, clock, document, video, renderCount: () => renders }
}

test('Editor follows saved skip preferences without rereading settings', async t => {
  const getSettings = t.mock.fn(async () => ({}))
  const { root } = await mountEditor(t, { getSettings })
  assert.ok(root.root.findByProps({ title: 'Forward 5 Seconds' }))
  const { type, props } = root.root
  act(() => root.update(React.createElement(type, { ...props, skipSeconds: 9 })))
  assert.ok(root.root.findByProps({ title: 'Forward 9 Seconds' }))
  assert.ok(root.root.findByProps({ title: 'Back 9 Seconds' }))
  assert.equal(getSettings.mock.callCount(), 0)
})

test('600 playhead moves update the clock without rendering Editor and save the final queued seek', async t => {
  const { root, saves, clock, document, video, renderCount } = await mountEditor(t)
  const head = root.root.findByProps({
    className: 'absolute inset-y-0 w-0.5 cursor-ew-resize bg-white',
  })
  act(() => head.props.onMouseDown({ stopPropagation() {} }))
  const before = renderCount()
  for (let i = 1; i <= 600; i++) {
    video.seeking = i % 5 !== 1
    act(() => document.onmousemove({ clientX: 100 + i }))
    if (i % 5 === 0 && i !== 600) act(() => video.onseeked())
  }
  assert.equal(renderCount(), before)
  assert.equal(clock.textContent, '1:45.00')
  act(() => document.onmouseup())
  video.seeking = false
  act(() => video.onseeked())
  act(() => video.onseeked())
  await act(async () => t.mock.timers.tick(600))
  assert.equal(video.currentTime, 105)
  assert.deepEqual(saves, [105])
})

test('classic mode loads the game catalog when Manage opens and reuses it in per-app mode', async t => {
  let scans = 0
  const { Settings } = renderer({
    getSettings: async () => defaults,
    getAudioDevices: async () => [],
    getGpuVendors: async () => [],
    getMonitors: async () => [],
    getAudioApps: async () => {
      scans++
      return discovery
    },
  })('components/Settings/Settings.tsx')
  const root = await mount(t, Settings)
  const manage = root.root
    .findAllByType('button')
    .find(node => node.props['aria-expanded'] === false)
  assert.equal(scans, 0)
  await act(async () => manage.props.onClick())
  assert.equal(scans, 1)
  const mode = root.root
    .findByProps({ 'aria-label': 'Audio track mode' })
    .findAllByType('button')[1]
  await act(async () => mode.props.onClick())
  assert.equal(scans, 1)
})

test('saved window and per-app preferences start discovery on open', async t => {
  const calls = []
  const { Settings } = renderer({
    getSettings: async () => ({
      ...defaults,
      video: { ...defaults.video, capture_target: 'window' },
      audio: { ...defaults.audio, capture_mode: 'per_app' },
    }),
    getAudioDevices: async () => [],
    getGpuVendors: async () => [],
    getMonitors: async () => [],
    getAudioApps: async () => {
      calls.push('apps')
      return discovery
    },
    getCaptureWindows: async () => {
      calls.push('windows')
      return []
    },
  })('components/Settings/Settings.tsx')
  await mount(t, Settings)
  assert.deepEqual(calls, ['windows', 'apps'])
})

test('Editor displays only its own export progress and releases the listener', async t => {
  const listeners = new Map()
  const job = Promise.withResolvers()
  let filename
  const { root } = await mountEditor(t, {
    on(name, fn) {
      listeners.set(name, fn)
      return () => listeners.delete(name)
    },
    editor: {
      loadState: async () => null,
      exportClip(params) {
        filename = params.exportFilename
        return job.promise
      },
    },
  })
  const button = root.root.findAllByType('button').find(node => node.children.includes('Export'))
  let pending
  act(() => {
    pending = button.props.onClick()
  })
  assert.match(filename, /\.mp4$/)
  const report = listeners.get('export:progress')
  act(() => report({ exportFilename: filename, percent: 44 }))
  act(() => report({ exportFilename: 'other.mp4', percent: 12 }))
  assert.ok(button.children.includes('Exporting... 44%'))
  assert.ok(root.root.findAll(node => node.props.style?.width === '44%').length)
  await act(async () => {
    job.resolve({ success: true })
    await pending
  })
  act(() => root.unmount())
  assert.equal(listeners.size, 0)
})

test('startup commits independently, preserving pending edits, Reset and failed toggles', async t => {
  const saved = Promise.withResolvers()
  const { Settings } = renderer({
    getSettings: async () => ({ ...defaults, ui: { start_with_windows: false } }),
    getMonitors: async () => [],
    getGpuVendors: async () => [],
    getAudioDevices: async () => [],
    setStartup: enabled => (enabled ? saved.promise : Promise.resolve({ success: false })),
  })('components/Settings/Settings.tsx')
  const root = await mount(t, Settings)
  const toggle = () => root.root.findByProps({ 'aria-label': 'Start with Windows' })
  const button = label =>
    root.root.findAllByType('button').find(node => node.children.includes(label))
  const dirty = () =>
    root.root.findAllByType('span').some(node => node.children.includes('Unsaved changes'))
  let pending
  act(() => {
    pending = toggle().props.onClick()
  })
  act(() =>
    root.root.findByProps({ id: 'capture-target' }).props.onChange({ target: { value: 'game' } })
  )
  assert.equal(button('Save Changes').props.disabled, true)
  await act(async () => {
    saved.resolve({ success: true })
    await pending
  })
  assert.equal(dirty(), true)
  act(() => button('Reset').props.onClick())
  assert.equal(toggle().props['aria-checked'], true)
  assert.equal(dirty(), false)
  await act(async () => toggle().props.onClick())
  assert.equal(toggle().props['aria-checked'], true)
  assert.equal(dirty(), false)
})

test('shift selection follows both clip IDs when a new recording arrives first', async t => {
  const listeners = new Map()
  const library = [3, 2, 1].map(day => ({
    ...clip,
    id: String(day),
    filename: day + '.mp4',
    path: day + '.mp4',
    createdAt: new Date(day * 86400000).toISOString(),
    modifiedAt: new Date(day * 86400000).toISOString(),
  }))
  const load = renderer(
    {
      getClipsList: async () => library,
      getExistingThumbnails: async () => ({}),
      getClip: () => new Promise(() => {}),
      on(name, fn) {
        listeners.set(name, fn)
        return () => listeners.delete(name)
      },
    },
    {
      localStorage: { getItem: () => null, setItem() {} },
      document: { addEventListener() {}, removeEventListener() {} },
    }
  )
  const { Library } = load('components/Library/Library.tsx')
  const root = await mount(t, Library)
  const cards = () => root.root.findAll(node => node.props.className?.startsWith?.('card group'))
  const click = (i, shiftKey) =>
    act(() =>
      cards()
        [i].findByProps({ title: 'Select clip' })
        .props.onClick({ stopPropagation() {}, shiftKey })
    )
  click(0, false)
  act(() => listeners.get('clips:new')({ filename: 'new.mp4', path: 'new.mp4' }))
  click(2, true)
  assert.deepEqual(
    cards().map(card => card.findAllByProps({ title: 'Deselect clip' }).length),
    [0, 1, 1, 0]
  )
})

test('game picker retries failed and empty reads and shares a successful list across opens', async t => {
  let calls = 0
  const { GameTagEditor } = renderer({
    getGamesDatabase: async () => {
      calls++
      if (calls === 1) throw new Error('unavailable')
      if (calls === 2) return { success: false, data: null }
      return { success: true, data: { games: calls === 3 ? [] : [{ name: 'Fixture' }] } }
    },
  })('components/GameTagEditor.tsx')
  const picker = isOpen => React.createElement(GameTagEditor, { clip, isOpen, currentGame: null })
  const root = await mount(t, GameTagEditor, { clip, isOpen: false, currentGame: null })
  for (let i = 0; i < 5; i++) {
    await act(async () => root.update(picker(true)))
    assert.ok(
      root.root
        .findAllByType('span')
        .some(node => node.children.includes(i < 3 ? 'Valorant' : 'Fixture'))
    )
    await act(async () => root.update(picker(false)))
  }
  assert.equal(calls, 4)
})

test('Settings auto-delete exported clips defaults off, reveals 7-day retention and reports cleaned count', async t => {
  const savedPayloads = []
  const { Settings } = renderer({
    getSettings: async () => ({
      ...defaults,
      export: { codec: 'av1', target_size_mb: 10, fps: 'original', resolution: 'original' },
    }),
    getMonitors: async () => [],
    getGpuVendors: async () => [],
    getAudioDevices: async () => [],
    saveSettings: async next => {
      savedPayloads.push(next)
      return { success: true, restartRequired: false, restarted: false, cleanedExports: 12 }
    },
  })('components/Settings/Settings.tsx')
  const root = await mount(t, Settings)
  const toggle = () => root.root.findByProps({ 'aria-label': 'Auto-delete exported clips' })
  const saveButton = () =>
    root.root.findAllByType('button').find(node => node.children.includes('Save Changes'))

  assert.equal(toggle().props['aria-checked'], false)
  assert.equal(root.root.findAllByProps({ id: 'export-auto-delete-days' }).length, 0)

  act(() => toggle().props.onClick())
  assert.equal(toggle().props['aria-checked'], true)
  const retention = root.root.findByProps({ id: 'export-auto-delete-days' })
  assert.equal(retention.props.value, '7')

  act(() => retention.props.onChange({ target: { value: '14' } }))
  await act(async () => saveButton().props.onClick())
  assert.equal(savedPayloads.length, 1)
  assert.equal(savedPayloads[0].export.auto_delete_enabled, true)
  assert.equal(savedPayloads[0].export.auto_delete_days, 14)
  const status = root.root.findByProps({ role: 'status' })
  assert.ok(status.children.some(child => String(child).includes('Removed 12 expired exports')))
})
