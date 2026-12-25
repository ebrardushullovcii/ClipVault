import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { launchPlan, query } from './run-app.mjs'
import { isRunning } from './diagnostics.mjs'

const script = fileURLToPath(new URL('./run-app.mjs', import.meta.url))
function fixture(t) {
  const profile = mkdtempSync(join(tmpdir(), 'clipvault profile-'))
  const report = join(profile, 'seen.json')
  const standIn = join(profile, 'stand-in.mjs')
  writeFileSync(
    standIn,
    `
    import { writeFileSync } from 'node:fs'
    console.log('stand-in ready')
    console.error('stand-in stderr')
    writeFileSync(${JSON.stringify(report)}, JSON.stringify({
      pid: process.pid, args: process.argv.slice(2), node: process.env.ELECTRON_RUN_AS_NODE,
      roaming: process.env.APPDATA, local: process.env.LOCALAPPDATA,
    }))
    setTimeout(() => {}, 30000)
  `
  )
  const run = (command, ...args) =>
    JSON.parse(
      execFileSync(process.execPath, [script, command, '--profile', profile, ...args], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: 'pipe',
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
      })
    )
  t.after(() => {
    run('stop')
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
  })
  return {
    profile,
    run,
    report,
    start: () => run('start', '--exe', process.execPath, '--debug-port', '9300', '--', standIn),
  }
}

test('launch removes case variants of inherited Electron and Windows profile variables', () => {
  const env = { electron_run_as_node: '1', AppData: 'old', LocalAppData: 'old', PATH: 'keep' }
  const plan = launchPlan({ exe: process.execPath, profile: 'test', env })
  assert.deepEqual(plan.env, {
    PATH: 'keep',
    APPDATA: join('test', 'appdata'),
    LOCALAPPDATA: join('test', 'local'),
  })
  assert.equal(env.AppData, 'old')
})

test('start detaches, isolates data and scopes stop to its own Node child', async t => {
  const a = fixture(t)
  const b = fixture(t)
  const { pid } = a.start()
  const other = b.start()
  assert.throws(a.start, /already running/i)
  for (let i = 0; i < 100 && !a.run('status').stdout.includes('stand-in ready'); i++)
    await delay(25)
  assert.deepEqual(JSON.parse(readFileSync(a.report, 'utf8')), {
    pid,
    roaming: join(a.profile, 'appdata'),
    local: join(a.profile, 'local'),
    args: ['--user-data-dir=' + join(a.profile, 'userdata'), '--remote-debugging-port=9300'],
  })
  const status = a.run('status')
  assert.equal(status.running, true)
  assert.equal(status.pid, pid)
  assert.deepEqual(status.stderr, ['stand-in stderr'])
  for (const request of [`stop ${other.pid} ${status.instance}`, `stop ${pid} stale`]) {
    assert.equal((await query(a.profile, request)).stopped, false)
    assert.ok(isRunning(pid))
  }
  // A forged PID, even one belonging to another live test, has no authority.
  writeFileSync(join(a.profile, 'app.json'), JSON.stringify(other))
  assert.deepEqual(a.run('stop'), { stopped: true, pid })
  assert.equal(isRunning(pid), false)
  assert.equal(a.run('status').running, false)
  assert.equal(a.run('stop').stopped, false)
  assert.equal(b.run('status').pid, other.pid)
  assert.equal(isRunning(other.pid), true)
  assert.equal(b.run('stop').pid, other.pid)
})

test('invalid target, bad port and stale metadata never authorize a launch or stop', t => {
  const { profile, run } = fixture(t)
  writeFileSync(join(profile, 'app.json'), JSON.stringify({ pid: process.pid }))
  assert.equal(run('status').running, false)
  assert.equal(run('stop').stopped, false)
  assert.throws(() => run('start', '--exe', join(profile, 'untrusted.exe')), /Node stand-in/)
  assert.throws(
    () => run('start', '--exe', process.execPath, '--debug-port', '-1'),
    /port|argument/i
  )
})

test('natural exit releases the profile for reuse', async t => {
  const { run, start } = fixture(t)
  run('start', '--exe', process.execPath, '--', '-e', 'process.exit(0)', '--')
  for (let i = 0; i < 40 && run('status').running; i++) await delay(25)
  assert.equal(run('status').running, false)
  assert.equal(run('stop').stopped, false)
  assert.equal(start().started, true)
})
