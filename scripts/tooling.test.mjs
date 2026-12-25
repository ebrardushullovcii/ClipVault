import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isRunning, readEnd } from './diagnostics.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const exec = promisify(execFile)
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'clipvault-tools-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { ...process.env, APPDATA: dir, LOCALAPPDATA: dir }
  const run = (script, ...args) =>
    exec(process.execPath, [join(root, 'scripts', script), ...args], {
      cwd: dir,
      env,
      windowsHide: true,
      timeout: 15000,
    })
  function put(path, data) {
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, data)
    return file
  }
  return { dir, put, run, wait: (...args) => run('wait-for.mjs', ...args) }
}

test('check runs both test folders and only enables caches on request', async t => {
  const { dir, put } = fixture(t)
  const check = put('scripts/check.mjs', readFileSync(join(root, 'scripts/check.mjs')))
  const tool = `require('node:fs').writeFileSync(__filename + '.args', process.argv.slice(2).join(' '))`
  const lint = put('ui/node_modules/eslint/bin/eslint.js', tool)
  const format = put('ui/node_modules/prettier/bin/prettier.cjs', tool)
  const types = put(
    'scripts/typecheck.mjs',
    `
    import { writeFileSync } from 'node:fs'
    writeFileSync(new URL('./typecheck.mjs.args', import.meta.url), process.argv.slice(2).join(' '))
  `
  )
  put('scripts/sample.test.mjs', "throw Error('script failure')")
  put('ui/tests/sample.test.mjs', "throw Error('ui failure')")
  put('ui/tests/streamingAudio.test.cjs', "throw Error('audio failure')")
  put('ui/tests/packagedRuntime.test.cjs', "throw Error('must not run Electron')")
  const args = file => readFileSync(file + '.args', 'utf8')
  const run = (...flags) =>
    exec(process.execPath, [check, ...flags], {
      cwd: dir,
      env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      timeout: 15000,
      windowsHide: true,
    })
  await assert.rejects(run(), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /script failure/)
    assert.match(error.stderr, /ui failure/)
    assert.match(error.stderr, /audio failure/)
    return true
  })
  assert.equal(args(types), '--clean')
  for (const file of [lint, format]) assert.doesNotMatch(args(file), /--cache/)
  put('scripts/sample.test.mjs', '')
  put('ui/tests/sample.test.mjs', '')
  put('ui/tests/streamingAudio.test.cjs', '')
  const result = await run('--quick')
  assert.match(result.stderr, /cross-file/)
  assert.equal(args(types), '')
  for (const file of [lint, format]) assert.match(args(file), /--cache --cache-strategy content/)
})

test('agent preflight reports shell overrides without changing the profile', async t => {
  const { dir, put } = fixture(t)
  const file = put('sentinel.exe', 'never executed')
  const { stdout } = await exec(
    process.execPath,
    [join(root, 'scripts/agent-preflight.mjs'), '--json'],
    {
      cwd: dir,
      env: {
        ...process.env,
        APPDATA: dir,
        LOCALAPPDATA: dir,
        ELECTRON_RUN_AS_NODE: '1',
        CLIPVAULT_FFMPEG: file,
        CLIPVAULT_ELECTRON: join(dir, 'absent.exe'),
      },
      windowsHide: true,
      timeout: 15000,
    }
  )
  const report = JSON.parse(stdout)
  assert.ok(report.electronRunAsNode)
  assert.deepEqual(report.CLIPVAULT_FFMPEG, { set: true, found: true })
  assert.deepEqual(report.CLIPVAULT_ELECTRON, { set: true, found: false })
  assert.deepEqual(report.configChecks, { ok: true, issues: [] })
  assert.ok(Array.isArray(report.processes))
  assert.deepEqual(readdirSync(dir), ['sentinel.exe'])
})

test('status reads only selected recorder and settings fields and limits the log tail', async t => {
  const { put, run } = fixture(t)
  put('ClipVault/settings.json', JSON.stringify({ output_path: 'clips', extra: 'private' }))
  put(
    'ClipVault/status.json',
    JSON.stringify({ pid: process.pid, recording: true, status: 'Recording' })
  )
  put('ClipVault/logs/recorder.log', 'one\r\ntwo\r\nthree\r\n')
  const { stdout } = await run('status.mjs', '--json', '--log', '2')
  const report = JSON.parse(stdout)
  assert.equal(report.paths.clips, 'clips')
  assert.equal(report.recorderStatusFile.recording, true)
  assert.deepEqual(report.recorderLogTail, ['two', 'three'])
  assert.doesNotMatch(stdout, /"extra":/)
  assert.equal(
    readFileSync(report.paths.recorderStatus, 'utf8'),
    JSON.stringify(report.recorderStatusFile)
  )
})

test('wait-for checks failure before success and reads PowerShell logs', async t => {
  const { put, wait } = fixture(t)
  const file = put('test.log', Buffer.from('\ufeffstart\r\nready\r\n', 'utf16le'))
  assert.equal(readEnd(file, 14), 'ready\r\n')
  const { stdout } = await wait('--file', file, '--match', '^ready', '--tail', '1')
  assert.match(stdout, /^ready/)
  assert.doesNotMatch(stdout, /start/)
  await assert.rejects(
    wait('--file', file, '--match', 'ready', '--fail', 'start', '--exists', 'pending'),
    {
      code: 1,
      stdout: /--fail matched start/,
    }
  )
})

test('wait-for accepts live recorder state and retries incomplete JSON', async t => {
  const { put, wait } = fixture(t)
  await wait('--recorder', 'stopped', '--timeout', '1')
  put('ClipVault/status.json', '{')
  await assert.rejects(wait('--recorder', 'stopped', '--timeout', '0.05'), { code: 124 })
  put('ClipVault/status.json', JSON.stringify({ pid: process.pid, recording: true }))
  await wait('--recorder', 'recording', '--timeout', '1')
})

test('wait-for observes PID exit without stopping the process', async t => {
  const { wait } = fixture(t)
  assert.ok(isRunning(process.pid))
  await assert.rejects(wait('--pid-exit', String(process.pid), '--timeout', '0.05'), { code: 124 })
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 350)'], { windowsHide: true })
  const [exit] = await Promise.all([
    once(child, 'exit'),
    wait('--pid-exit', String(child.pid), '--timeout', '5'),
  ])
  assert.deepEqual(exit, [0, null])
  assert.equal(isRunning(child.pid), false)
})

test('wait-for combines filesystem, TCP and HTTP conditions', async t => {
  const { wait, put } = fixture(t)
  const server = createServer((req, res) => res.end('ok'))
  server.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const port = String(server.address().port)
  const file = put('clip.mp4', 'data')
  await wait(
    '--port',
    port,
    '--url',
    'http://127.0.0.1:' + port,
    '--exists',
    file,
    '--gone',
    'missing',
    '--stable',
    file,
    '--timeout',
    '8',
    '--interval',
    '0.2'
  )
})

test('wait-for rejects invalid arguments instead of hanging or reporting ready', async t => {
  const { wait } = fixture(t)
  for (const args of [
    ['--pid-exit', '0'],
    ['--match', 'ok'],
    ['--port', '0'],
    ['--exists', '.', '--timeout', 'bad'],
  ]) {
    await assert.rejects(wait(...args), { code: 2 })
  }
})
