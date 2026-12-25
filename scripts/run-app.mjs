// node scripts/run-app.mjs start|status|stop [--profile DIR] [--debug-port PORT]
// A detached Node parent owns the child handle. A stale PID or a forged file
// can never redirect stop to a different process. No taskkill or tree kills.
import { fork, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, existsSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { readEnd } from './diagnostics.mjs'
import { processes } from './processes.mjs'

const script = fileURLToPath(import.meta.url)
const root = join(dirname(script), '..')
const packaged = join(root, 'ui/release/win-unpacked/ClipVault.exe')

export function launchPlan({ exe, profile, debugPort, appArgs = [], env = process.env }) {
  const childEnv = { ...env }
  for (const key of Object.keys(childEnv)) {
    if (/^(ELECTRON_RUN_AS_NODE|APPDATA|LOCALAPPDATA)$/i.test(key)) delete childEnv[key]
  }
  childEnv.APPDATA = join(profile, 'appdata')
  childEnv.LOCALAPPDATA = join(profile, 'local')
  const args = [...appArgs, `--user-data-dir=${join(profile, 'userdata')}`]
  if (debugPort) args.push(`--remote-debugging-port=${debugPort}`)
  return { command: exe, args, env: childEnv, cwd: dirname(exe) }
}

function endpoint(profile) {
  const key = process.platform === 'win32' ? profile.toLowerCase() : profile
  const name = 'clipvault-test-' + createHash('sha256').update(key).digest('hex').slice(0, 32)
  return process.platform === 'win32' ? '\\\\.\\pipe\\' + name : join(tmpdir(), name)
}

// Bind before launch so two starts cannot own the same profile.
async function supervise(options) {
  const { exe, profile, debugPort, appArgs } = options
  if (
    debugPort !== undefined &&
    (!Number.isInteger(debugPort) || debugPort < 1 || debugPort > 65535)
  ) {
    throw Error('Invalid debug port')
  }
  // The only override is Node for stand-in tests. Never launch an installed
  // window, a recorder binary or an unpacked directory redirected by a junction.
  if (exe !== process.execPath) {
    if (exe !== packaged || appArgs.length || !existsSync(exe) || realpathSync(exe) !== packaged) {
      throw Error('Use the repo win-unpacked window or a Node stand-in')
    }
    // Electron starts a separate machine-wide recorder on startup.
    if ((await processes(root)).some(p => p.role !== 'window')) {
      throw Error('A recorder may be active. Leave it running and use a Node stand-in.')
    }
  }

  const server = createServer()
  server.listen(endpoint(profile))
  await once(server, 'listening')
  try {
    const plan = launchPlan({ exe, profile, debugPort, appArgs })
    for (const dir of [plan.env.APPDATA, plan.env.LOCALAPPDATA, join(profile, 'userdata')]) {
      mkdirSync(dir, { recursive: true })
    }
    const out = openSync(join(profile, 'app.out.log'), 'w')
    const err = openSync(join(profile, 'app.err.log'), 'w')
    const child = spawn(exe, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      stdio: ['ignore', out, err],
    })
    closeSync(out)
    closeSync(err)
    await once(child, 'spawn')
    const state = { pid: child.pid, exe, profile, debugPort, instance: randomUUID() }
    const exited = once(child, 'exit')
    server.on('connection', socket => {
      socket.on('error', () => {})
      socket.setTimeout(5000, () => socket.destroy())
      socket.setEncoding('utf8')
      let request = ''
      socket.on('data', part => {
        request += part
        if (request.length > 128) return socket.destroy()
        if (!request.endsWith('\n')) return
        socket.pause()
        if (request === 'status\n') return socket.end(JSON.stringify(state))
        if (request !== `stop ${child.pid} ${state.instance}\n` || !child.kill()) {
          return socket.end(JSON.stringify({ stopped: false }))
        }
        exited.then(() => socket.end(JSON.stringify({ stopped: true, pid: child.pid })))
      })
    })
    process.send({ started: true, ...state })
    process.disconnect()
    await exited
  } finally {
    server.close()
  }
}

async function start(options) {
  const owner = fork(script, ['supervise', JSON.stringify(options)], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const result = new Promise((resolve, reject) => {
    owner.once('message', message =>
      message.error ? reject(Error(message.error)) : resolve(message)
    )
    owner.once('error', reject)
    owner.once('exit', () => reject(Error('Test launcher exited before startup')))
  })
  const state = await result
  owner.unref()
  return state
}

export async function query(profile, request) {
  const socket = connect(endpoint(profile))
  socket.setTimeout(5000, () => socket.destroy(Error('Launcher timed out')))
  try {
    await once(socket, 'connect')
    socket.write(request + '\n')
    let reply = ''
    for await (const chunk of socket.setEncoding('utf8')) reply += chunk
    return JSON.parse(reply)
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) return null
    throw error
  } finally {
    socket.destroy()
  }
}

async function main([command, ...args]) {
  const separator = args.indexOf('--')
  const appArgs = separator < 0 ? [] : args.splice(separator).slice(1)
  const { values } = parseArgs({
    args,
    options: {
      profile: { type: 'string' },
      exe: { type: 'string' },
      'debug-port': { type: 'string' },
    },
  })
  const profile = resolve(values.profile ?? join(root, '.cache/app-profile'))
  if (command === 'start') {
    const exe = resolve(values.exe ?? packaged)
    const debugPort = values['debug-port'] === undefined ? undefined : Number(values['debug-port'])
    return start({ profile, exe, debugPort, appArgs })
  }
  if (
    !['status', 'stop'].includes(command) ||
    appArgs.length ||
    values.exe ||
    values['debug-port']
  ) {
    throw Error('Usage: run-app.mjs start|status|stop [--profile DIR]')
  }
  const state = await query(profile, 'status')
  if (command === 'stop') {
    if (!state) return { stopped: false }
    return (await query(profile, `stop ${state.pid} ${state.instance}`)) ?? { stopped: false }
  }
  const tail = path => (existsSync(path) ? readEnd(path).trimEnd().split(/\r?\n/).slice(-15) : [])
  return {
    ...state,
    running: Boolean(state),
    stdout: tail(join(profile, 'app.out.log')),
    stderr: tail(join(profile, 'app.err.log')),
  }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  try {
    if (process.argv[2] === 'supervise' && process.send) {
      await supervise(JSON.parse(process.argv[3]))
    } else {
      console.log(JSON.stringify(await main(process.argv.slice(2))))
    }
  } catch (error) {
    const message = error.code === 'EADDRINUSE' ? 'Profile already running' : error.message
    if (process.connected) {
      process.send({ error: message })
      process.disconnect()
    } else console.error(message)
    process.exitCode = 1
  }
}
