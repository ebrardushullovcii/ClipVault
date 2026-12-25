// Run: node --test ui/tests/libraryServices.test.cjs
// Requires bin/ffmpeg.exe (or CLIPVAULT_FFMPEG) for the MP4 reader's fixtures.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { existsSync, readFileSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const { test } = require('node:test')
const { performance } = require('node:perf_hooks')
const { setTimeout: sleep } = require('node:timers/promises')
const ts = require('../node_modules/typescript')

// `globals` replaces what the module sees under those names.
const load = (file, globals = {}) => {
  const source = readFileSync(path.join(__dirname, '../src', file), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  })
  const module = { exports: {} }
  new Function('exports', 'require', 'process', ...Object.keys(globals), outputText)(
    module.exports,
    require,
    process,
    ...Object.values(globals)
  )
  return module.exports
}

const { GpuMode } = load('main/gpuMode.ts')
// The cache saves itself 1.5 s after a change. The tests take that timer and fire it themselves,
// so a save happens when they ask for it and never after their folder is gone.
const waitingSaves = []
const { VideoMetadataCache } = load('main/videoMetadata.ts', {
  setTimeout: (callback, delay) => {
    assert.equal(delay, 1500)
    return waitingSaves.push(callback)
  },
})
const { ClipsWatcher } = load('main/clipsWatcher.ts')
const { readMp4Info } = load('main/mp4Info.ts')
const { clipVideoUrl } = load('renderer/utils/media.ts')

// Use real time for I/O deadlines even when the watcher clock is mocked.
const waitFor = async (predicate, message, timeout = 6000) => {
  const deadline = performance.now() + timeout
  while (!predicate()) {
    assert.ok(performance.now() < deadline, message)
    await sleep(20)
  }
}
// However many clips changed, they are written together, once.
const saveNow = () => {
  assert.equal(waitingSaves.length, 1, `${waitingSaves.length} saves are waiting`)
  waitingSaves.pop()()
}
const savedClips = file => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')).clips
  } catch {
    return null
  }
}
const scratch = async (t, beforeRemove) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clipvault-services-'))
  if (beforeRemove) t.after(beforeRemove)
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return dir
}

const metadataFile = async t => {
  const dir = await scratch(t, () => {
    waitingSaves.length = 0
  })
  return path.join(dir, 'video.json')
}

test('graphics: a healthy PC stays in hardware mode, also after a normal quick quit', async t => {
  const record = path.join(await scratch(t), 'gpu.json')
  for (let start = 0; start < 5; start += 1) {
    const mode = new GpuMode(record, '1', true)
    assert.equal(mode.hardware, true)
    mode.begin()
    mode.settle(start % 2 === 0)
  }
})

test('graphics: two starts in a row that die turn it off, one does not', async t => {
  const record = path.join(await scratch(t), 'gpu.json')
  new GpuMode(record, '1', true).begin()
  const second = new GpuMode(record, '1', true)
  assert.equal(second.hardware, true)
  second.begin()
  const third = new GpuMode(record, '1', true)
  assert.equal(third.hardware, false)
  assert.equal(third.disabledByCrashes, true)
  // Stays off, until an update brings a new Chromium or the user turns it back on.
  assert.equal(new GpuMode(record, '1', true).hardware, false)
  assert.equal(new GpuMode(record, '2', true).hardware, true)
  third.retry()
  assert.equal(new GpuMode(record, '1', true).hardware, true)
})

test('graphics: a dead start followed by a stable one is forgiven', async t => {
  const record = path.join(await scratch(t), 'gpu.json')
  new GpuMode(record, '1', true).begin()
  const stable = new GpuMode(record, '1', true)
  stable.begin()
  stable.settle(true)
  new GpuMode(record, '1', true).begin()
  assert.equal(new GpuMode(record, '1', true).hardware, true)
})

test('graphics: repeated crashes turn it off, occasional driver resets do not', async t => {
  const dir = await scratch(t)
  const occasional = new GpuMode(path.join(dir, 'a.json'), '1', true)
  occasional.begin()
  occasional.settle(true)
  for (let hour = 0; hour < 10; hour += 1) occasional.crashed(hour * 3_600_000)
  assert.equal(new GpuMode(path.join(dir, 'a.json'), '1', true).hardware, true)

  const broken = new GpuMode(path.join(dir, 'b.json'), '1', true)
  broken.begin()
  for (let crash = 0; crash < 3; crash += 1) broken.crashed(crash * 1000)
  assert.equal(new GpuMode(path.join(dir, 'b.json'), '1', true).hardware, false)
})

test('graphics: a cut-off record counts as one strike; the user setting always wins', async t => {
  const record = path.join(await scratch(t), 'gpu.json')
  await fs.writeFile(record, '\0\0\0\0')
  const mode = new GpuMode(record, '1', true)
  assert.equal(mode.hardware, true)
  mode.begin()
  assert.equal(new GpuMode(record, '1', true).hardware, false)

  const off = path.join(path.dirname(record), 'off.json')
  const software = new GpuMode(off, '1', false)
  software.begin()
  assert.equal(software.hardware, false)
  assert.equal(software.disabledByCrashes, false)
  await assert.rejects(fs.access(off))
})

test('metadata: probes a clip once, again when it changed, and never too many at a time', async t => {
  const file = await metadataFile(t)
  let running = 0
  let peak = 0
  const probed = []
  const probe = async name => {
    probed.push(name)
    peak = Math.max(peak, ++running)
    await sleep(10)
    running -= 1
    if (name === 'broken') throw new Error('not a video')
    return { duration: name === 'unfinished' ? 0 : 12, width: 1920, audioCodecs: [] }
  }
  const at = mtimeMs => async () => ({ size: 1, mtimeMs })
  const cache = new VideoMetadataCache(file, probe)
  const names = Array.from({ length: 12 }, (_, index) => `clip${index}`)
  await Promise.all([...names, 'clip0', 'unfinished'].map(name => cache.get(name, at(1))))
  await assert.rejects(cache.get('broken', at(1)), /not a video/)
  assert.ok(peak <= 3, `${peak} probes ran at once`)
  assert.equal(probed.length, 14)
  saveNow()
  await waitFor(() => existsSync(file), 'cache was not saved')

  probed.length = 0
  const reopened = new VideoMetadataCache(file, probe)
  assert.equal((await reopened.get('clip3', at(1))).duration, 12)
  assert.deepEqual(probed, [])
  assert.equal(reopened.peek('clip3', { size: 1, mtimeMs: 2 }), undefined)
  await Promise.all(
    ['clip3', 'unfinished', 'broken'].map(n => reopened.get(n, at(2)).catch(() => {}))
  )
  assert.deepEqual(probed.sort(), ['broken', 'clip3', 'unfinished'])
  reopened.prune(name => name === 'clip4')
  assert.equal(reopened.peek('clip4', { size: 1, mtimeMs: 1 }), undefined)
  assert.ok(reopened.peek('clip5', { size: 1, mtimeMs: 1 }))
  saveNow()
  await waitFor(() => {
    const clips = savedClips(file)
    return clips?.clip3?.mtimeMs === 2 && !clips.clip4 && clips.clip5
  }, 'the changed and the forgotten clip were not saved')
})

test('metadata: a damaged cache file is ignored', async t => {
  const file = await metadataFile(t)
  await fs.writeFile(file, '{"version":1,"clips":{"a":{"size":1},"b":nu')
  const cache = new VideoMetadataCache(file, async () => ({ duration: 5 }))
  assert.equal((await cache.get('a', async () => ({ size: 1, mtimeMs: 1 }))).duration, 5)
  saveNow()
  await waitFor(
    () => savedClips(file)?.a?.video.duration === 5,
    'the damaged cache was not replaced by a good one'
  )
})

const ffmpeg = process.env.CLIPVAULT_FFMPEG || path.resolve(__dirname, '../../bin/ffmpeg.exe')
const withFfmpeg = { skip: existsSync(ffmpeg) ? false : 'needs bin/ffmpeg.exe' }

test('mp4 reader: reads recordings, leaves everything unusual to ffprobe', withFfmpeg, async t => {
  const dir = await scratch(t)
  const make = (name, ...options) => {
    const file = path.join(dir, name)
    const input = ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=60:duration=2']
    const sound = ['-f', 'lavfi', '-i', 'sine=duration=2']
    execFileSync(ffmpeg, ['-v', 'error', ...input, ...sound, '-shortest', ...options, file], {
      windowsHide: true,
      timeout: 20000,
    })
    return file
  }
  const x264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p']
  const tracks = ['-map', '0:v', '-map', '1:a', '-map', '1:a']
  const clip = make('clip.mp4', ...tracks, ...x264, '-c:a', 'aac')
  const { bitrate, duration, size, ...info } = await readMp4Info(clip)
  assert.deepEqual(info, {
    videoCodec: 'h264',
    width: 320,
    height: 180,
    fps: 60,
    format: 'mov,mp4,m4a,3gp,3g2,mj2',
    audioTracks: 2,
    audioCodecs: ['aac', 'aac'],
  })
  assert.ok(Math.abs(duration - 2) < 0.05, `duration ${duration}`)
  assert.equal(size, (await fs.stat(clip)).size)
  assert.equal(bitrate, Math.floor((size * 8) / duration))
  const front = make('front.mp4', ...tracks, ...x264, '-c:a', 'aac', '-movflags', '+faststart')
  assert.equal((await readMp4Info(front)).audioTracks, 2)

  const fragmented = ['-movflags', 'frag_keyframe+empty_moov']
  assert.equal(await readMp4Info(make('live.mp4', ...x264, '-c:a', 'aac', ...fragmented)), null)
  assert.equal(await readMp4Info(make('mp3.mp4', ...x264, '-c:a', 'libmp3lame')), null)
  const whole = await fs.readFile(clip)
  for (const [name, content] of [
    ['cut.mp4', whole.subarray(0, whole.length - 400)],
    ['empty.mp4', Buffer.alloc(0)],
    ['noise.mp4', Buffer.alloc(5000, 0xff)],
  ]) {
    await fs.writeFile(path.join(dir, name), content)
    assert.equal(await readMp4Info(path.join(dir, name)), null, name)
  }
  await assert.rejects(readMp4Info(path.join(dir, 'missing.mp4')), { code: 'ENOENT' })
})

test('watcher: reports finished clips and removals, stays silent for trims and other files', async t => {
  let watcher
  const dir = await scratch(t, () => watcher?.close())
  const file = name => path.join(dir, name)
  await fs.writeFile(file('old.mp4'), 'x')
  await fs.mkdir(file('exported-clips'))
  const seen = []
  watcher = new ClipsWatcher(dir, {
    onAdd: name => seen.push(`+${name}`),
    onRemove: name => seen.push(`-${name}`),
    onError: error => seen.push(`!${error}`),
  })
  await sleep(150)

  // The recorder writes for a while, then renames the finished file to include the game.
  await fs.writeFile(file('new.mp4'), 'a')
  for (let part = 0; part < 6; part += 1) {
    await sleep(250)
    await fs.appendFile(file('new.mp4'), 'more')
  }
  assert.deepEqual(seen, [], 'reported a clip that was still being written')
  await fs.rename(file('new.mp4'), file('new_Game.mp4'))
  // Things that are not new clips.
  await fs.writeFile(file('notes.txt'), 'x')
  await fs.writeFile(file('exported-clips/export.mp4'), 'x')
  // Trim in place: temporary file, then swap over the original.
  await fs.writeFile(file('old.trimming.mp4'), 'y')
  await fs.rename(file('old.mp4'), file('old.mp4.bak'))
  await fs.rename(file('old.trimming.mp4'), file('old.mp4'))
  await fs.unlink(file('old.mp4.bak'))
  await waitFor(() => seen.length > 0, 'new clip was not reported')
  await sleep(300)
  assert.deepEqual(seen, ['+new_Game.mp4'])

  await fs.unlink(file('old.mp4'))
  await waitFor(() => seen.length > 1, 'removal was not reported')
  assert.deepEqual(seen, ['+new_Game.mp4', '-old.mp4'])
})

test('watcher: a folder that is not there is an error, not a crash', async t => {
  let watcher
  const dir = await scratch(t, () => watcher?.close())
  const errors = []
  watcher = new ClipsWatcher(path.join(dir, 'gone'), {
    onAdd: () => {},
    onRemove: () => {},
    onError: error => errors.push(error.code),
  })
  await waitFor(() => errors.length > 0, 'no error reported')
  await sleep(50)
  assert.deepEqual(errors, ['ENOENT'])
})

test('watcher: retries back off, report one outage and stop on close', async t => {
  const pending = new Map()
  const { ClipsWatcher } = load('main/clipsWatcher.ts', {
    setTimeout: (callback, delay) => {
      pending.set(callback, delay)
      return callback
    },
    clearTimeout: callback => pending.delete(callback),
  })
  let watcher
  const dir = await scratch(t, () => watcher?.close())
  const errors = []
  watcher = new ClipsWatcher(path.join(dir, 'offline'), {
    onAdd: assert.fail,
    onRemove: assert.fail,
    onError: error => errors.push(error.code),
  })
  for (const delay of [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    await watcher.listed
    assert.deepEqual([...pending.values()], [delay])
    const [retry] = pending.keys()
    pending.delete(retry)
    retry()
  }
  await watcher.listed
  assert.deepEqual(errors, ['ENOENT'])
  assert.equal(pending.size, 1)
  watcher.close()
  assert.equal(pending.size, 0)
})

test('watcher: deleting the folder closes the watch and recovery reconciles changes', async t => {
  let watcher
  const dir = await scratch(t, () => {
    watcher?.close()
    t.mock.timers.reset()
  })
  await fs.writeFile(path.join(dir, 'old.mp4'), 'old')
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  // Let real filesystem requests finish between ticks without waiting for the
  // retry delay or a full second of stable file size.
  const advanceUntil = (predicate, message) =>
    waitFor(() => {
      t.mock.timers.tick(200)
      return predicate()
    }, message)
  const errors = []
  const seen = []
  watcher = new ClipsWatcher(dir, {
    onAdd: name => seen.push('+' + name),
    onRemove: name => seen.push('-' + name),
    onError: error => errors.push(error),
  })
  await watcher.listed
  const original = watcher.watcher
  let closed = false
  original.once('close', () => {
    closed = true
  })
  await fs.rm(dir, { recursive: true })
  // Windows repeatedly reports the absolute directory name. Replay that signal on
  // platforms that do not emit it, and when the native notification is still queued.
  if (!closed) original.emit('change', 'rename', dir)
  await waitFor(() => closed && errors.length, 'deleted folder left a live watch', 1000)
  assert.deepEqual(seen, [])
  await fs.mkdir(dir)
  await fs.writeFile(path.join(dir, 'new.mp4'), 'new')
  await advanceUntil(() => seen.includes('+new.mp4'), 'missed a clip saved while disconnected')
  assert.deepEqual(seen, ['-old.mp4', '+new.mp4'])
  await fs.unlink(path.join(dir, 'new.mp4'))
  await advanceUntil(() => seen.length > 2, 'watch did not resume')
  assert.deepEqual(seen, ['-old.mp4', '+new.mp4', '-new.mp4'])
  assert.equal(errors.length, 1)
})

test('clip URLs survive the characters Windows allows in folder names', () => {
  const { fileURLToPath } = require('node:url')
  for (const clip of [
    'D:\\Clips\\ClipVault\\2026-12-18_20-59-55_League_of_Legends.mp4',
    'C:\\Users\\Zoë\\100% wins #1\\a+b & c;d=e@f.mp4',
    '\\\\nas\\share\\my clips\\a.mp4',
  ]) {
    assert.equal(
      fileURLToPath(clipVideoUrl(clip, '2026-12-18T19:59:55.000Z'), { windows: true }),
      clip
    )
  }
})

test('watcher rescan checks only missing and newly listed clips', async t => {
  let watcher
  const dir = await scratch(t, () => watcher?.close())
  watcher = new ClipsWatcher(dir, {
    onAdd: assert.fail,
    onRemove: assert.fail,
    onError: assert.fail,
  })
  await watcher.listed
  const known = Array.from({ length: 315 }, (_, i) => 'clip' + i + '.mp4')
  for (const filename of known) watcher.known.set(filename, filename)
  watcher.settling.add('writing.mp4')
  watcher.list = async () => [...known.slice(1), 'new.mp4', 'writing.mp4']
  const checked = []
  watcher.check = async name => checked.push(name)
  await watcher.rescan()
  assert.deepEqual(checked.sort(), ['clip0.mp4', 'new.mp4'])
})
