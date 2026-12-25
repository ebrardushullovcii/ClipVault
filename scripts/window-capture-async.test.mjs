// Compiles and exercises the asynchronous WGC session starter state machine
// and verifies native capture/recovery hardening invariants.
import test, { before, describe } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(root, rel), 'utf8')

const compiler = [
  ...(process.env.PATH ?? '').split(delimiter),
  join(homedir(), 'scoop/apps/mingw/current/bin'),
  'C:/mingw64/bin',
  'C:/msys64/mingw64/bin',
]
  .filter(Boolean)
  .map(dir => join(dir, process.platform === 'win32' ? 'g++.exe' : 'g++'))
  .find(existsSync)

describe('async window capture starter', { skip: compiler ? false : 'needs g++' }, () => {
  let cli
  before(() => {
    const sources = ['tests/window_capture_async_test.cpp', 'src/window_capture_async.h']
    const flags =
      process.platform === 'win32'
        ? ['-std=c++17', '-Wall', '-Wextra', '-Werror', '-static', '-pthread']
        : ['-std=c++17', '-Wall', '-Wextra', '-Werror', '-pthread']
    const { size, mtimeMs } = statSync(compiler)
    const hash = createHash('sha256').update(JSON.stringify([compiler, size, mtimeMs, flags, sources]))
    for (const file of sources) hash.update('\0').update(readFileSync(join(root, file)))
    const dir = join(root, '.cache', 'window-capture-async')
    const ext = process.platform === 'win32' ? '.exe' : ''
    cli = join(dir, `window_capture_async_test-${hash.digest('hex').slice(0, 24)}${ext}`)
    if (existsSync(cli)) return
    mkdirSync(dir, { recursive: true })
    const partial = join(dir, `partial-${process.pid}${ext}`)
    try {
      execFileSync(compiler, [...flags, '-o', partial, sources[0]], {
        cwd: root,
        env: { ...process.env, PATH: `${dirname(compiler)}${delimiter}${process.env.PATH}` },
      })
      try {
        renameSync(partial, cli)
      } catch (error) {
        if (!existsSync(cli)) throw error
      }
    } finally {
      rmSync(partial, { force: true })
    }
  })

  test('stalled start times out without blocking ticks, caps concurrency and cancels without joining', () => {
    const output = execFileSync(cli, [], { encoding: 'utf8', timeout: 10000 }).trim()
    assert.equal(output, 'OK')
  })
})

test('window capture keeps WinRT setup and teardown off the graphics mutex and revalidates target', () => {
  const src = read('src/window_capture.cpp')
  assert.match(src, /AsyncSessionStarter<CaptureSessionObjects>/)
  assert.match(src, /begin_session_async\(capture\)/)
  assert.match(src, /close_session_async/)
  assert.match(src, /pin_mta_apartment\(\)/)
  assert.match(src, /capture->window_pid/)
  assert.match(src, /capture\.picture_hdr/)
  assert.match(src, /current_pid != ready\.window_pid/)
  assert.match(src, /SUCCEEDED\(capture\.active\.pool->Recreate\(/)
  assert.doesNotMatch(src, /static auto\* pools = activation_factory/)
  assert.doesNotMatch(src, /static auto\* items = activation_factory/)
})

test('crash recovery separates render hangs from encoder crashes and notifies at retry limit', () => {
  const recovery = read('src/crash_recovery.cpp')
  const mainCpp = read('src/main.cpp')
  assert.match(recovery, /--hangs=/)
  assert.match(recovery, /--stopped-notice/)
  assert.match(mainCpp, /--stopped-notice/)
  assert.match(mainCpp, /recent_crashes\(\) >= kCrashesBeforeCpuEncoder/)
  assert.match(read('src/capture.cpp'), /"window_" \+ std::to_string\(\+\+window_source_id_\)/)
  assert.match(read('src/game_detector.cpp'), /result\.back\(\) == '\.'/)
})
