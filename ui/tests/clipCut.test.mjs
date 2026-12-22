/* global console */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const ts = require('../node_modules/typescript')
const source = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/main')

const load = (file, requireFrom = require) => {
  const { outputText } = ts.transpileModule(readFileSync(path.join(source, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  })
  const module = { exports: {} }
  const quiet = { ...console, log: () => {} }
  new Function('exports', 'require', 'console', outputText)(module.exports, requireFrom, quiet)
  return module.exports
}

const clipCut = load('clipCut.ts')
const { cleanupOrphanedCache } = load('cleanup.ts', id =>
  id === './clipCut' ? clipCut : require(id)
)

const trim = (start, end) => ({ trim: { start, end } })

test('a clip whose handles are at the ends has no cut', () => {
  assert.equal(clipCut.clipCut(null, 120), null)
  assert.equal(clipCut.clipCut({}, 120), null)
  assert.equal(clipCut.clipCut(trim(0, 120), 120), null)
  assert.equal(clipCut.clipCut(trim(0.05, 119.95), 120), null)
  assert.equal(clipCut.clipCut(trim('83', Number.NaN), 120), null)
})

test('a cut has the start and end that were chosen', () => {
  assert.deepEqual(clipCut.clipCut(trim(83.45, 101.2), 120), { start: 83.45, end: 101.2 })
  assert.deepEqual(clipCut.clipCut(trim(83.45, 120), 120), { start: 83.45, end: 0 })
  assert.deepEqual(clipCut.clipCut(trim(0, 20), 120), { start: 0, end: 20 })
})

test('a cut that cannot be right is ignored', () => {
  // Left over from a longer version of the file.
  assert.equal(clipCut.clipCut(trim(83.45, 101.2), 18), null)
  // Saved by early versions.
  assert.equal(clipCut.clipCut(trim(147.22, 118.46), 118.9), null)
  assert.equal(clipCut.clipCut(trim(118.82, 118.82), 118.82), null)
  assert.equal(clipCut.pictureCutMs(trim(147.22, 118.46)), 0)
})

test('only a cut that starts later needs its own picture', () => {
  assert.equal(clipCut.pictureCutMs(null), 0)
  assert.equal(clipCut.pictureCutMs(trim(0, 20)), 0)
  assert.equal(clipCut.pictureCutMs(trim(0.6, 20)), 0)
  assert.equal(clipCut.pictureCutMs(trim(166.4446782698413, 177.9)), 166445)
})

test('picture names lead back to their clip', () => {
  for (const [clipId, cutMs] of [
    ['2026-12-01_23-33-21_VALORANT', 0],
    ['2026-12-01_23-33-21_VALORANT', 83450],
    ['my best.cut', 1200],
  ]) {
    assert.deepEqual(clipCut.parsePictureFile(clipCut.pictureFile(clipId, cutMs)), {
      clipId,
      cutMs,
    })
  }
  assert.equal(clipCut.parsePictureFile('audio'), null)
  assert.equal(clipCut.parsePictureFile('clip.jpg.partial'), null)
})

test('cleaning up keeps the pictures of existing clips and removes the rest', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'clipvault-pictures-'))
  const clips = path.join(folder, 'clips')
  const pictures = path.join(folder, 'thumbnails')
  try {
    await mkdir(clips)
    await mkdir(pictures)
    await writeFile(path.join(clips, 'kept.mp4'), '')
    for (const name of ['kept.jpg', 'kept.cut-5000.jpg', 'gone.jpg', 'gone.cut-5000.jpg'])
      await writeFile(path.join(pictures, name), '')
    const { deletedCount, errors } = await cleanupOrphanedCache(clips, pictures)
    assert.deepEqual(errors, [])
    assert.equal(deletedCount, 2)
    assert.deepEqual((await readdir(pictures)).sort(), ['kept.cut-5000.jpg', 'kept.jpg'])
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})
