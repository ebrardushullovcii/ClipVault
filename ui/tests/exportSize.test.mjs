// Checks how an export is fitted under a size limit.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  exportPercent,
  exportVideoFilters,
  isAtFloor,
  longestDuration,
  planBitrate,
  stepDown,
} from '../src/main/exportSize.ts'

const MB = 1024 * 1024

test('the plan fills the limit without going over, counting audio and the MP4 index', () => {
  for (const megabytes of [10, 50, 100]) {
    for (const seconds of [5, 30, 120, 300]) {
      const plan = planBitrate(megabytes * MB, seconds, 60, true)
      const bytes =
        ((plan.videoKbps + plan.audioKbps) * 1000 * seconds) / 8 + seconds * (60 * 16 + 47 * 8)
      const used = bytes / (megabytes * MB)
      assert.ok(used < 0.96 && used > 0.94, `${seconds}s in ${megabytes}MB uses ${used}`)
    }
  }
})

test('audio gets less when there is little room, and nothing when it is off', () => {
  assert.equal(planBitrate(10 * MB, 30, 60, true).audioKbps, 128)
  assert.equal(planBitrate(10 * MB, 120, 60, true).audioKbps, 96)
  assert.equal(planBitrate(10 * MB, 300, 60, true).audioKbps, 64)
  assert.equal(planBitrate(10 * MB, 30, 60, false).audioKbps, 0)
})

test('a clip that cannot fit is refused, and the suggested length does fit', () => {
  assert.equal(planBitrate(10 * MB, 3600, 30, true), null)
  const limit = longestDuration(10 * MB, true)
  assert.ok(limit > 300, 'the longest replay buffer must fit 10 MB')
  assert.ok(planBitrate(10 * MB, limit, 30, true))
  assert.equal(planBitrate(10 * MB, limit + 1, 30, true), null)
})

test('an encoder far over its bitrate is at its floor; a few percent is only drift', () => {
  assert.equal(isAtFloor(520, 690), true) // NVENC AV1 on fast 1080p60
  assert.equal(isAtFloor(2300, 2434), false) // SVT-AV1
})

const ladder = shape => {
  const steps = []
  for (let next = stepDown(shape); next; next = stepDown(next))
    steps.push(`${next.height}p${next.fps}`)
  return steps
}

test('the picture steps down gradually and never up', () => {
  assert.deepEqual(ladder({ height: 1080, fps: 60 }), ['720p60', '720p30', '480p30', '360p30'])
  assert.deepEqual(ladder({ height: 2160, fps: 60 }), [
    '1080p60',
    '720p60',
    '720p30',
    '480p30',
    '360p30',
  ])
  assert.deepEqual(ladder({ height: 1080, fps: 144 }), [
    '1080p60',
    '720p60',
    '720p30',
    '480p30',
    '360p30',
  ])
  assert.deepEqual(ladder({ height: 1080, fps: 30 }), ['720p30', '480p30', '360p30'])
  assert.deepEqual(ladder({ height: 720, fps: 30 }), ['480p30', '360p30'])
  assert.deepEqual(ladder({ height: 360, fps: 24 }), [])
})

test('size retries scale once, retaining the chosen canvas and aspect ratio', () => {
  const requested = { height: 1080, fps: 60 }
  const smaller = stepDown(requested)
  const filters = exportVideoFilters(requested, smaller, '1920x1080').join(',')
  assert.equal(
    filters,
    'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2'
  )
  assert.deepEqual(exportVideoFilters(requested, smaller), ['scale=-2:720'])
  assert.deepEqual(exportVideoFilters(requested, requested), [])
  assert.throws(
    () => exportVideoFilters(requested, requested, '1920x1080x1'),
    /Invalid export resolution/
  )
  assert.deepEqual(exportVideoFilters(requested, { height: 1080, fps: 30 }), ['fps=30'])
})

test('export progress uses trimmed duration, clamps and falls back for missing time', () => {
  assert.equal(exportPercent('00:00:02.50', 5, 1), 50)
  assert.equal(exportPercent('00:00:06.50', 5), 100)
  assert.equal(exportPercent('N/A', 5, 35), 35)
  assert.equal(exportPercent('   ', 5, 35), 35)
  assert.equal(exportPercent(undefined, 5, 35), 35)
})
