// Checks which encoders an export tries on GPUs this PC may not have.
/* global process, URL */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  createExportRunner,
  exportEncoderChain,
  exportEncoderOptions,
  exportThreads,
  gpuVendorsFromInfo,
} from '../src/main/exportEncoders.ts'

const chain = (codec, vendors, recorder = 'auto') =>
  exportEncoderChain(codec, vendors, recorder).map(encoder => encoder.name)

test('GPU makers are read from Electron, ignoring software adapters', () => {
  const info = ids => ({ gpuDevice: ids.map(vendorId => ({ vendorId })) })
  assert.deepEqual(gpuVendorsFromInfo(info([0x10de, 0x1414])), ['nvidia'])
  assert.deepEqual(gpuVendorsFromInfo(info([0x8086, 0x1002])), ['amd', 'intel'])
  assert.deepEqual(gpuVendorsFromInfo(info([0x1414])), [])
  assert.deepEqual(gpuVendorsFromInfo(null), [])
})

test('H.264 uses the GPU in the PC, then the CPU', () => {
  assert.deepEqual(chain('h264', ['nvidia']), ['h264_nvenc', 'libx264'])
  assert.deepEqual(chain('h264', ['amd']), ['h264_amf', 'libx264'])
  assert.deepEqual(chain('h264', ['intel']), ['h264_qsv', 'libx264'])
})

test('AV1 stays AV1 on the CPU before giving up on the codec', () => {
  assert.deepEqual(chain('av1', ['nvidia']), ['av1_nvenc', 'libsvtav1', 'h264_nvenc', 'libx264'])
  assert.deepEqual(chain('av1', ['amd']), ['av1_amf', 'libsvtav1', 'h264_amf', 'libx264'])
  assert.deepEqual(chain('av1', ['intel']), ['av1_qsv', 'libsvtav1', 'h264_qsv', 'libx264'])
})

test('two GPUs are both tried, starting with the one chosen for recording', () => {
  assert.deepEqual(chain('h264', ['nvidia', 'intel']), ['h264_nvenc', 'h264_qsv', 'libx264'])
  assert.deepEqual(chain('h264', ['nvidia', 'intel'], 'qsv'), ['h264_qsv', 'h264_nvenc', 'libx264'])
  assert.deepEqual(chain('h264', ['amd'], 'nvenc'), ['h264_amf', 'libx264'])
})

test('unknown GPUs mean every vendor is tried', () => {
  assert.deepEqual(chain('h264', []), ['h264_nvenc', 'h264_amf', 'h264_qsv', 'libx264'])
})

test('recording with x264 keeps H.264 exports on the CPU, as before', () => {
  assert.deepEqual(chain('h264', ['nvidia'], 'x264'), ['libx264'])
  assert.deepEqual(chain('av1', ['nvidia'], 'x264'), ['av1_nvenc', 'libsvtav1', 'libx264'])
})

test('NVENC and x264 exports keep the settings ClipVault 2.0.1 shipped', () => {
  const options = (name, codec, vendor, bitrate) =>
    exportEncoderOptions({ name, codec, vendor }, bitrate, 4).join(' ')
  const nvencTarget =
    '-preset p3 -tune hq -rc vbr -b:v 2000k -maxrate 2000k -bufsize 4000k -pix_fmt yuv420p'
  assert.equal(options('h264_nvenc', 'h264', 'nvidia', 2000), nvencTarget)
  assert.equal(options('av1_nvenc', 'av1', 'nvidia', 2000), `${nvencTarget} -tag:v av01`)
  assert.equal(
    options('h264_nvenc', 'h264', 'nvidia', null),
    '-preset p3 -tune hq -rc constqp -qp 23 -pix_fmt yuv420p'
  )
  assert.equal(
    options('libx264', 'h264', 'cpu', 2000),
    '-b:v 2000k -maxrate 2300k -bufsize 4000k -preset veryfast -threads 4 -pix_fmt yuv420p'
  )
  assert.equal(
    options('libx264', 'h264', 'cpu', null),
    '-crf 18 -preset veryfast -threads 4 -pix_fmt yuv420p'
  )
})

test('software encoding leaves at least half of the PC alone', () => {
  assert.deepEqual([2, 4, 6, 8, 12, 32].map(exportThreads), [1, 2, 3, 4, 4, 4])
  const svt = threads =>
    exportEncoderOptions({ name: 'libsvtav1', codec: 'av1', vendor: 'cpu' }, 2000, threads).join(
      ' '
    )
  assert.match(svt(4), /lp=3/)
  assert.match(svt(1), /lp=1/)
})

const ffmpeg =
  process.env.CLIPVAULT_FFMPEG || fileURLToPath(new URL('../../bin/ffmpeg.exe', import.meta.url))

const run = args =>
  new Promise(resolve =>
    execFile(ffmpeg, args, { windowsHide: true }, (error, _stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stderr })
    )
  )
const WRONG_SETTINGS =
  /Unknown encoder|Unrecognized option|Option not found|Error setting option|Unable to parse|Undefined constant|out of range|has not been used for any stream/i

// Without the GPU an encoder still parses its options before it looks for the hardware,
// so a wrong name or value shows up here even on a PC that cannot run it.
test(
  'the bundled FFmpeg has every encoder and accepts its settings',
  { skip: existsSync(ffmpeg) ? false : 'needs bin/ffmpeg.exe' },
  async () => {
    // The AV1 chain for unknown GPUs holds every encoder exactly once
    const encoders = exportEncoderChain('av1', [], 'auto')
    await Promise.all(
      encoders.map(async encoder => {
        for (const bitrate of [2000, null]) {
          const { code, stderr } = await run([
            ...['-hide_banner', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=0.2'],
            ...['-c:v', encoder.name, ...exportEncoderOptions(encoder, bitrate, 4)],
            ...['-f', 'mp4', '-movflags', 'frag_keyframe', '-y', 'NUL'],
          ])
          const label = `${encoder.name} at ${bitrate ?? 'constant quality'}: ${stderr.slice(-600)}`
          assert.doesNotMatch(stderr, WRONG_SETTINGS, label)
          if (encoder.vendor === 'cpu') assert.equal(code, 0, label)
        }
      })
    )
  }
)

test('CPU decode fallback sticks to one encoder, including across sample passes', async () => {
  const [av1, software] = exportEncoderChain('av1', ['nvidia'])
  const calls = []
  const run = createExportRunner(
    async ({ encoder }, gpu) => {
      calls.push([encoder?.name, gpu])
      if (encoder === av1 && gpu) throw new Error('GPU failed')
    },
    async () => calls.push('clean')
  )
  await run({ encoder: av1 })
  await run({ encoder: av1 })
  await run({ encoder: software })
  await run({ encoder: null })
  assert.deepEqual(calls, [
    [av1.name, true],
    'clean',
    [av1.name, false],
    [av1.name, false],
    [software.name, true],
    [undefined, false],
  ])
})

test('a failed encoder does not poison the next one and disk errors stop retries', async () => {
  const [first, next] = exportEncoderChain('av1', ['nvidia'])
  const calls = []
  const run = createExportRunner(
    async ({ encoder }, gpu) => {
      calls.push(gpu)
      throw new Error(encoder === first ? 'unsupported' : 'no space left')
    },
    async error => {
      if (/no space left/.test(error.message)) throw error
    }
  )
  await assert.rejects(run({ encoder: first }), /unsupported/)
  await assert.rejects(run({ encoder: next }), /no space left/)
  assert.deepEqual(calls, [true, false, true])
})
