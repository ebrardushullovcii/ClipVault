import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { assertWindowLaunch, launchPlan, query } from './run-app.mjs'
import { processes } from './processes.mjs'
import { isRunning } from './diagnostics.mjs'

const script = fileURLToPath(new URL('./run-app.mjs', import.meta.url))
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'clipvault profile-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  // Windows TEMP is itself typically under the real LocalAppData.
  const env = {
    ...process.env,
    USERPROFILE: join(dir, 'user'),
    APPDATA: join(dir, 'roaming'),
    LOCALAPPDATA: join(dir, 'local'),
    ELECTRON_RUN_AS_NODE: '1',
  }
  const run = (profile, command, ...args) =>
    JSON.parse(
      execFileSync(process.execPath, [script, command, '--profile', profile, ...args], {
        env,
        stdio: 'pipe',
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
      })
    )
  return { dir, env, run, cleanup }
}

function fixture(t) {
  const box = sandbox()
  const profile = join(box.dir, 'profile')
  mkdirSync(profile)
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
  const run = (...args) => box.run(profile, ...args)
  t.after(() => {
    run('stop')
    box.cleanup()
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

test('start redirects AppData and scopes stop to its own Node child', async t => {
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
  for (const port of ['0', '70000']) {
    assert.throws(
      () => run('start', '--exe', process.execPath, '--debug-port', port),
      /Invalid debug port/
    )
  }
})

test('profiles cannot overlap AppData or redirect outputs into live data', t => {
  const { dir, env, run, cleanup } = sandbox()
  t.after(cleanup)
  const reject = profile =>
    assert.throws(
      () => run(profile, 'start', '--exe', process.execPath, '--', '-e', 'process.exit()', '--'),
      /overlaps live AppData/
    )
  const appData = join(env.USERPROFILE, 'AppData')
  const redirected = join(dir, 'redirected', 'roaming')
  mkdirSync(redirected, { recursive: true })
  symlinkSync(redirected, env.APPDATA, 'junction')
  mkdirSync(env.LOCALAPPDATA)
  mkdirSync(join(appData, 'Local'), { recursive: true })
  reject(env.USERPROFILE)
  reject(appData)
  reject(env.APPDATA)
  reject(join(env.LOCALAPPDATA, 'new'))
  reject(join(dir, 'redirected'))
  reject(join(redirected, 'new'))
  if (process.platform === 'win32') reject(env.LOCALAPPDATA.toUpperCase())
  const alias = join(dir, 'alias')
  symlinkSync(appData, alias, 'junction')
  reject(alias)
  reject(join(alias, 'new', 'nested'))
  assert.equal(existsSync(join(appData, 'new')), false)
  const sibling = join(dir, 'local-test')
  mkdirSync(sibling)
  assert.equal(run(sibling, 'status').running, false)
  symlinkSync(env.LOCALAPPDATA, join(sibling, 'local'), 'junction')
  reject(sibling)
  assert.throws(() => run(sibling, 'status'), /overlaps live AppData/)
  assert.equal(existsSync(join(sibling, 'appdata')), false)
  const nested = join(dir, 'nested')
  mkdirSync(join(nested, 'appdata'), { recursive: true })
  symlinkSync(redirected, join(nested, 'appdata', 'ClipVault'), 'junction')
  reject(nested)
})

test('installed windows, recorders and unknown processes block unpacked launches', () => {
  assertWindowLaunch([{ copy: 'win-unpacked', role: 'window' }])
  for (const p of [
    { copy: 'installed', role: 'window' },
    { copy: 'dev bin', role: 'recorder' },
    { copy: 'other', role: 'unknown' },
  ]) {
    assert.throws(() => assertWindowLaunch([p]), /may be active/)
  }
})

test(
  'process lookup must complete successfully even for zero matches',
  {
    skip: process.platform !== 'win32',
  },
  async () => {
    const list = stdout => processes(process.cwd(), async () => ({ stdout }))
    assert.deepEqual(await list('OK\r\n'), [])
    for (const result of [
      await list(''),
      await list('bad row\nOK\n'),
      await processes(process.cwd(), async () => {
        throw Error('access denied')
      }),
    ]) {
      assert.throws(() => assertWindowLaunch(result), /could not list processes/)
    }
  }
)

test('natural exit releases the profile for reuse', async t => {
  const { run, start } = fixture(t)
  run('start', '--exe', process.execPath, '--', '-e', 'process.exit(0)', '--')
  for (let i = 0; i < 40 && run('status').running; i++) await delay(25)
  assert.equal(run('status').running, false)
  assert.equal(run('stop').stopped, false)
  assert.equal(start().started, true)
})
