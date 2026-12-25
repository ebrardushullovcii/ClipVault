// Compiles the recorder's encoder selection and checks it for GPUs this PC may not have.
import test, { before, describe } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

// The same places build.ps1 looks.
const compiler = [
  ...(process.env.PATH ?? '').split(delimiter),
  join(homedir(), 'scoop/apps/mingw/current/bin'),
  'C:/mingw64/bin',
  'C:/msys64/mingw64/bin',
]
  .filter(Boolean)
  .map(dir => join(dir, process.platform === 'win32' ? 'g++.exe' : 'g++'))
  .find(existsSync)

const NVIDIA = '10de'
const AMD = '1002'
const INTEL = '8086'

// What OBS 31 registers per GPU, including ids the recorder must ignore.
const always = ['ffmpeg_aac', 'ffmpeg_svt_av1', 'obs_x264']
const nvidiaH264 = ['obs_nvenc_h264_tex', 'obs_nvenc_h264_soft', 'jim_nvenc', 'ffmpeg_nvenc', 'obs_nvenc_hevc_tex']
const rtx40 = [...nvidiaH264, 'obs_nvenc_av1_tex', 'obs_nvenc_av1_soft', 'jim_av1_nvenc']
const amdH264 = ['h264_texture_amf', 'h264_fallback_amf', 'h265_texture_amf']
const rx7000 = [...amdH264, 'av1_texture_amf', 'av1_fallback_amf']
const intelH264 = ['obs_qsv11_v2', 'obs_qsv11', 'obs_qsv11_soft_v2', 'obs_qsv11_soft', 'obs_qsv11_hevc']
const arc = [...intelH264, 'obs_qsv11_av1', 'obs_qsv11_av1_soft']

const nvencH264Order = ['obs_nvenc_h264_tex', 'jim_nvenc', 'obs_nvenc_h264_soft', 'ffmpeg_nvenc']
const intelH264Order = ['obs_qsv11_v2', 'obs_qsv11_soft_v2']
const intelAv1Order = ['obs_qsv11_av1', 'obs_qsv11_av1_soft']

describe('recorder encoder selection', { skip: compiler ? false : 'needs MinGW g++' }, () => {
  let cli
  before(() => {
    // Invalidate on toolchain upgrades, flag changes and edits to either source or the header.
    const sources = ['tests/encoder_select_cli.cpp', 'src/encoder_select.cpp', 'src/encoder_select.h']
    const flags = ['-std=c++17', '-Wall', '-Wextra', '-Werror', '-static']
    const { size, mtimeMs } = statSync(compiler)
    const hash = createHash('sha256').update(JSON.stringify([compiler, size, mtimeMs, flags, sources]))
    for (const file of sources) hash.update('\0').update(readFileSync(join(root, file)))
    const dir = join(root, '.cache', 'encoder-select')
    cli = join(dir, `encoder_select_cli-${hash.digest('hex').slice(0, 24)}.exe`)
    if (existsSync(cli)) return
    mkdirSync(dir, { recursive: true })
    const partial = join(dir, `partial-${process.pid}.exe`)
    try {
      execFileSync(compiler, [...flags, '-o', partial, sources[0], sources[1]], {
        cwd: root,
        env: { ...process.env, PATH: `${dirname(compiler)}${delimiter}${process.env.PATH}` },
      })
      try {
        renameSync(partial, cli)
      } catch (error) {
        // Another test process may already be running the same binary on Windows.
        if (!existsSync(cli)) throw error
      }
    } finally {
      rmSync(partial, { force: true })
    }
  })

  const run = (...args) => execFileSync(cli, args, { encoding: 'utf8' }).trim().split(/\r?\n/)
  const order = (encoder, codec, renderGpu, registered) =>
    run('order', encoder, codec, renderGpu, ...always, ...registered)
  const options = (id, quality, effort = 'p3', aq = 'on') =>
    Object.fromEntries(
      run('options', id, String(quality), effort, aq)[0]
        .split(', ')
        .map(pair => pair.split('='))
    )

  test('one GPU: its own encoders, then x264', () => {
    assert.deepEqual(order('auto', 'av1', NVIDIA, rtx40), ['obs_nvenc_av1_tex', ...nvencH264Order, 'obs_x264'])
    assert.deepEqual(order('auto', 'h264', NVIDIA, rtx40), [...nvencH264Order, 'obs_x264'])
    assert.deepEqual(order('auto', 'av1', AMD, rx7000), ['av1_texture_amf', 'h264_texture_amf', 'obs_x264'])
    assert.deepEqual(order('auto', 'h264', AMD, rx7000), ['h264_texture_amf', 'obs_x264'])
    assert.deepEqual(order('auto', 'av1', INTEL, arc), [...intelAv1Order, ...intelH264Order, 'obs_x264'])
    assert.deepEqual(order('auto', 'h264', INTEL, arc), [...intelH264Order, 'obs_x264'])
  })

  test('AV1 on a GPU without it records H.264 on the same GPU', () => {
    assert.deepEqual(order('auto', 'av1', NVIDIA, nvidiaH264), [...nvencH264Order, 'obs_x264'])
    assert.deepEqual(order('auto', 'av1', AMD, amdH264), ['h264_texture_amf', 'obs_x264'])
    assert.deepEqual(order('auto', 'av1', INTEL, intelH264), [...intelH264Order, 'obs_x264'])
  })

  test('no hardware encoder goes straight to x264', () => {
    for (const encoder of ['auto', 'nvenc', 'amf', 'qsv', 'x264']) {
      assert.deepEqual(order(encoder, 'av1', '1414', []), ['obs_x264'])
    }
  })

  test('two GPUs: the one that renders goes first, so frames are not copied', () => {
    assert.deepEqual(order('auto', 'h264', INTEL, [...nvidiaH264, ...intelH264]), [
      ...intelH264Order,
      ...nvencH264Order,
      'obs_x264',
    ])
    assert.deepEqual(order('auto', 'h264', NVIDIA, [...nvidiaH264, ...amdH264]), [
      ...nvencH264Order,
      'h264_texture_amf',
      'obs_x264',
    ])
    assert.deepEqual(order('auto', 'h264', AMD, [...amdH264, ...intelH264]), [
      'h264_texture_amf',
      ...intelH264Order,
      'obs_x264',
    ])
  })

  test('two GPUs: a requested AV1 is honoured on whichever GPU has it', () => {
    assert.deepEqual(order('auto', 'av1', INTEL, [...rtx40, ...intelH264]), [
      'obs_nvenc_av1_tex',
      ...intelH264Order,
      ...nvencH264Order,
      'obs_x264',
    ])
  })

  test('a chosen vendor is exhausted first, but never leaves the PC without a recorder', () => {
    const both = [...rtx40, ...intelH264]
    assert.deepEqual(order('nvenc', 'h264', INTEL, both), [...nvencH264Order, ...intelH264Order, 'obs_x264'])
    assert.deepEqual(order('qsv', 'av1', NVIDIA, both), [
      ...intelH264Order,
      'obs_nvenc_av1_tex',
      ...nvencH264Order,
      'obs_x264',
    ])
    // Settings saved on an NVIDIA PC, now running on AMD.
    assert.deepEqual(order('nvenc', 'h264', AMD, amdH264), ['h264_texture_amf', 'obs_x264'])
  })

  test('x264 stays x264, and an unknown saved value behaves like auto', () => {
    assert.deepEqual(order('x264', 'av1', NVIDIA, rtx40), ['obs_x264'])
    assert.deepEqual(order('something', 'av1', NVIDIA, rtx40), order('auto', 'av1', NVIDIA, rtx40))
  })

  test('without a list from OBS every known encoder is tried', () => {
    assert.deepEqual(run('order', 'auto', 'av1', AMD), [
      'av1_texture_amf',
      'obs_nvenc_av1_tex',
      ...intelAv1Order,
      'h264_texture_amf',
      ...nvencH264Order,
      ...intelH264Order,
      'obs_x264',
    ])
  })

  test('NVIDIA settings are the ones ClipVault 2.0.1 shipped', () => {
    const shared = { rate_control: 'CQP', tune: 'hq', multipass: 'disabled', bf: '2' }
    assert.deepEqual(options('obs_nvenc_av1_tex', 27, 'p2'), {
      ...shared, cqp: '31', profile: 'main', preset: 'p2', adaptive_quantization: 'on', lookahead: 'off',
    })
    assert.deepEqual(options('obs_nvenc_h264_tex', 23, 'p3', 'off'), {
      ...shared, cqp: '23', profile: 'high', preset: 'p3', adaptive_quantization: 'off', lookahead: 'off',
    })
    assert.deepEqual(options('obs_nvenc_h264_soft', 23), options('obs_nvenc_h264_tex', 23))
    assert.deepEqual(options('jim_nvenc', 23), {
      ...shared, cqp: '23', profile: 'high', preset2: 'p3', psycho_aq: 'on', lookahead: 'off',
    })
    assert.deepEqual(options('ffmpeg_nvenc', 23), {
      ...shared, cqp: '23', profile: 'high', preset2: 'p3', psycho_aq: 'on',
    })
    assert.equal(options('obs_nvenc_h264_tex', 23, 'nonsense').preset, 'p3')
  })

  test('every tier uses the same quantizer on NVIDIA, AMD and Intel', () => {
    for (const [quality, h264, av1] of [[15, 15, 19], [18, 18, 22], [23, 23, 27], [27, 27, 31], [30, 30, 34]]) {
      for (const id of ['obs_nvenc_h264_tex', 'h264_texture_amf', 'obs_qsv11_v2']) {
        assert.equal(options(id, quality).cqp, String(h264), `${id} at ${quality}`)
      }
      for (const id of ['obs_nvenc_av1_tex', 'av1_texture_amf', 'obs_qsv11_av1']) {
        assert.equal(options(id, quality).cqp, String(av1), `${id} at ${quality}`)
      }
    }
  })

  test('AMD and Intel get only settings their plugins read', () => {
    assert.deepEqual(options('h264_texture_amf', 23), {
      rate_control: 'CQP', cqp: '23', profile: 'high', preset: 'balanced', bf: '2',
    })
    assert.deepEqual(options('av1_texture_amf', 23, 'p1'), {
      rate_control: 'CQP', cqp: '27', profile: 'main', preset: 'speed',
    })
    assert.deepEqual(options('obs_qsv11_v2', 23), {
      rate_control: 'CQP', cqp: '23', profile: 'high', target_usage: 'TU5', bframes: '2',
    })
    assert.equal(options('obs_qsv11_av1', 23, 'p1').target_usage, 'TU7')
    assert.equal(options('obs_qsv11_av1', 23, 'p7').target_usage, 'TU1')
  })
})
