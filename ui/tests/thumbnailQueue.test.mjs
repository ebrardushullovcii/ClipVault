import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { ThumbnailQueue } from '../src/main/thumbnailQueue.ts'
import { audioDeviceReader } from '../src/main/audioDevices.ts'
import { pictureFile, parsePictureFile, pictureCutMs } from '../src/main/clipCut.ts'

test('one writer per picture, newest visible first, including promoted background work', async () => {
  const queue = new ThumbnailQueue()
  const order = []
  let running = 0
  const ask = (name, visible = true, cut = 0) =>
    queue.enqueue(name, pictureFile(name, cut), visible, async () => {
      assert.equal(++running, 1)
      order.push([name, cut])
      await Promise.resolve()
      running--
      return name
    })
  const first = ask('first')
  const background = ask('old', false)
  const cut = ask('old', true, 1500)
  const next = ask('next')
  assert.equal(ask('first'), first)
  assert.equal(ask('old'), background)
  assert.equal(queue.runningFor('first'), first)
  assert.equal(queue.runningFor('old'), undefined)
  await Promise.all([first, background, cut, next])
  assert.deepEqual(order, [
    ['first', 0],
    ['old', 0],
    ['next', 0],
    ['old', 1500],
  ])
  assert.equal(queue.runningFor('old'), undefined)
})

test('a forced refresh waits for the active writer and gives later requests its fresh result', async () => {
  const queue = new ThumbnailQueue()
  const old = Promise.withResolvers()
  const order = []
  const first = queue.enqueue('a', 'a.jpg', true, async () => {
    await old.promise
    order.push('old')
    return 'before trim'
  })
  await Promise.resolve()
  const fresh = queue.enqueue(
    'a',
    'a.jpg',
    false,
    async () => {
      order.push('fresh')
      return 'after trim'
    },
    true
  )
  assert.equal(queue.enqueue('a', 'a.jpg', true, assert.fail), fresh)
  old.resolve()
  assert.equal(await first, 'before trim')
  assert.equal(await fresh, 'after trim')
  assert.deepEqual(order, ['old', 'fresh'])
})

test('continuous visible requests cannot starve background or older cards', async () => {
  const queue = new ThumbnailQueue()
  const order = []
  const jobs = []
  function add(id, visible) {
    jobs.push(
      queue.enqueue(id, id, visible, async () => {
        order.push(id)
        if (order.length < 80) add(String(order.length), true)
        return id
      })
    )
  }
  add('running', true)
  add('background', false)
  add('old card', true)
  add('new card', true)
  await Promise.all(jobs)
  while (order.length < jobs.length) await Promise.all(jobs)
  assert.equal(order[1], '1')
  assert.ok(order.indexOf('background') > 0 && order.indexOf('background') <= 13)
  assert.ok(order.indexOf('old card') > 0 && order.indexOf('old card') <= 26)
  assert.equal(new Set(order).size, jobs.length)
})

test('failure releases the worker, continues the queue and permits a retry', async () => {
  const queue = new ThumbnailQueue()
  const bad = queue.enqueue('a', 'a', true, async () => {
    throw new Error('decode')
  })
  const good = queue.enqueue('b', 'b', false, async () => 'done')
  await assert.rejects(bad, /decode/)
  assert.equal(await good, 'done')
  assert.equal(await queue.enqueue('a', 'a', true, async () => 'retry'), 'retry')
})

// Load only these functions from the Electron entry point. The real worker
// checks paths and the disk again on its turn, before it would launch ffmpeg.
function loadWorker(dependencies) {
  const code = readFileSync(new URL('../src/main/main.ts', import.meta.url), 'utf8')
  const source = ts.createSourceFile('main.ts', code, ts.ScriptTarget.Latest)
  const names = ['mapLimited', 'preGenerateThumbnails', 'generateClipThumbnail']
  const functions = source.statements.filter(
    node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text)
  )
  assert.equal(functions.length, names.length)
  const { outputText } = ts.transpileModule(
    functions.map(node => node.getText(source)).join('\n'),
    {
      compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }
  )
  return new Function(
    ...Object.keys(dependencies),
    outputText + '\nreturn {preGenerateThumbnails, generateClipThumbnail}'
  )(...Object.values(dependencies))
}

function fakeEncoder(run) {
  let end
  const command = {
    inputOptions: () => command,
    outputOptions: () => command,
    output: () => command,
    on: (name, fn) => {
      if (name === 'end') end = fn
      return command
    },
    run: () => run(end),
  }
  return command
}

test('a forced worker replaces the picture written by the overlapping pre-trim job', async () => {
  const started = Promise.withResolvers()
  const writes = []
  let generations = 0
  const worker = loadWorker({
    thumbnailQueue: new ThumbnailQueue(),
    ensureSafeClipThumbnailPath: pictureFile,
    ensureSafeClipVideoPath: id => id + '.mp4',
    resolve: path => path,
    basename: path => path,
    getClipsPath: () => '.',
    recordingPath: (_root, path) => path,
    recordingStats: async () => ({ isFile: () => true }),
    deletingClips: new Set(),
    trimmingClips: new Set(),
    existsSync: path => path.endsWith('.mp4') || writes.length > 0,
    thumbnailsPath: 'thumbs',
    mkdir: async () => {},
    ffmpeg: () =>
      fakeEncoder(end => {
        if (++generations === 1) started.resolve(end)
        else end()
      }),
    rename: async () => writes.push(generations),
    pictureListing: null,
  })
  const first = worker.generateClipThumbnail('a', 'a.mp4')
  const finishFirst = await started.promise
  const fresh = worker.generateClipThumbnail('a', 'a.mp4', 0, true, true)
  finishFirst()
  await Promise.all([first, fresh])
  assert.deepEqual(writes, [1, 2])
})

test('startup reuses the clip listing, bounds metadata reads and shares the visible worker', async () => {
  const ids = Array.from({ length: 130 }, (_, i) => 'clip' + i)
  const metadataDir = join('clips', 'clips-metadata')
  const folders = {
    clips: [...ids.map(id => id + '.mp4'), 'no-metadata.mp4', 'gone.mp4', 'con.mp4', 'notes.txt'],
    [metadataDir]: ids.map(id => id + '.JSON'),
    thumbs: ['clip2.cut-1000.jpg', 'CLIP3.jpg', 'clip4.cut-2000.jpg'],
  }
  const listings = []
  const removed = []
  const made = []
  let active = 0
  let peak = 0
  let reads = 0
  const queue = new ThumbnailQueue()
  const block = Promise.withResolvers()
  const queued = Promise.withResolvers()
  const worker = loadWorker({
    thumbnailQueue: queue,
    isSafeClipId: id => id !== 'con',
    isQuitting: false,
    thumbnailsPath: 'thumbs',
    join,
    pictureFile,
    parsePictureFile,
    pictureCutMs,
    deletingClips: new Set(['gone']),
    trimmingClips: new Set(),
    getClipsPath: () => 'clips',
    recordingPath: (_root, path) => path,
    recordingStats: async () => ({ isFile: () => true }),
    readdir: async dir => {
      listings.push(dir)
      return folders[dir]
    },
    ensureSafeClipScopedPath: (dir, id, suffix) => join(dir, id + suffix),
    ensureSafeClipThumbnailPath: pictureFile,
    ensureSafeClipVideoPath: id => join('clips', id + '.mp4'),
    resolve: path => path,
    basename: path => path,
    readFile: async file => {
      reads++
      peak = Math.max(peak, ++active)
      await Promise.resolve()
      active--
      if (file.endsWith('clip3.json')) return 'broken'
      return '{"trim":{"start":2}}'
    },
    removeFileWithRetry: async path => {
      removed.push(path)
    },
    existsSync: path => path.endsWith('.mp4') || made.includes(path),
    mkdir: async () => {},
    ffmpeg: () =>
      fakeEncoder(end => {
        queued.resolve()
        void block.promise.then(end)
      }),
    rename: async (_, file) => {
      made.push(file)
    },
    pictureListing: null,
    setTimeout: resolve => resolve(),
    logThumbnail: assert.fail,
  })
  const startup = worker.preGenerateThumbnails('clips', folders.clips)
  await queued.promise
  const request = id => worker.generateClipThumbnail(id, join('clips', id + '.mp4'), 2000, true)
  const visible = request('clip7')
  const other = request('clip8')
  assert.equal(request('clip7'), visible)
  block.resolve()
  await Promise.all([startup, visible, other])
  assert.deepEqual(listings, ['thumbs', metadataDir])
  assert.equal(peak, 64)
  assert.equal(reads, 130)
  assert.deepEqual(removed, [join('thumbs', 'clip2.cut-1000.jpg')])
  assert.deepEqual(made.slice(0, 3), [
    'no-metadata.jpg',
    'clip7.cut-2000.jpg',
    'clip8.cut-2000.jpg',
  ])
  assert.equal(new Set(made).size, 129)
  assert.equal(made.length, 129)
  assert.ok(!made.includes('clip4.cut-2000.jpg'))
  await assert.rejects(request('gone'), /being deleted/)
  await assert.rejects(worker.generateClipThumbnail('bad', 'wrong.mp4'), /does not match/)
})

test('startup skips cached pictures without any per-clip sync checks and stops on quit', async () => {
  const worker = loadWorker({
    isQuitting: false,
    thumbnailsPath: 'thumbs',
    join,
    isSafeClipId: () => true,
    readdir: async dir => (dir === 'thumbs' ? ['CLIP.jpg'] : []),
    pictureFile,
    parsePictureFile,
    existsSync: assert.fail,
    logThumbnail: assert.fail,
  })
  await worker.preGenerateThumbnails('clips', ['clip.mp4'])
  await loadWorker({
    isQuitting: true,
    readdir: assert.fail,
    logThumbnail: assert.fail,
  }).preGenerateThumbnails('clips', ['clip.mp4'])
})

test('audio discovery shares only an in-flight listing and retries failures immediately', async () => {
  let calls = 0
  const read = audioDeviceReader(async () => {
    calls++
    if (calls === 2) throw new Error('failed')
    if (calls === 3) return 'broken'
    if (calls === 4) return '[{"type":"input","id":"new mic"}]'
    return '[{"type":"output","id":"speaker"},{"type":"input","id":"mic"}]'
  })
  const [out, mic] = await Promise.all([read('output'), read('input')])
  assert.deepEqual(
    out.map(d => d.id),
    ['speaker']
  )
  assert.deepEqual(
    mic.map(d => d.id),
    ['mic']
  )
  assert.equal(calls, 1)
  await assert.rejects(read('output'), /failed/)
  await assert.rejects(read('input'), SyntaxError)
  assert.deepEqual(await read('input'), [{ type: 'input', id: 'new mic' }])
  assert.equal(calls, 4)
})
