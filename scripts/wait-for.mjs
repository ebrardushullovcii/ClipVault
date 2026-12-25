// All requested conditions must hold. Times are seconds. Exit 0 ready,
// 1 failure pattern or I/O error, 2 usage error, 124 timeout.
//   node scripts/wait-for.mjs --file build.log --match "Build complete" --fail ERROR --tail 20
//   node scripts/wait-for.mjs --pid-exit 1234 --gone build.lock --timeout 30
//   node scripts/wait-for.mjs --stable clip.mp4          (non-empty and unchanged for 1.5 s)
//   node scripts/wait-for.mjs --recorder recording       (running | recording | stopped)
//   node scripts/wait-for.mjs --port 5173                (or --url http://localhost:5173)
import { readFileSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { isRunning, readEnd, statusFile } from './diagnostics.mjs'

const flags = [
  'file',
  'match',
  'fail',
  'tail',
  'exists',
  'gone',
  'stable',
  'recorder',
  'port',
  'url',
  'pid-exit',
  'pid',
  'timeout',
  'interval',
]
function parse() {
  const { values: opts } = parseArgs({
    options: Object.fromEntries(flags.map(name => [name, { type: 'string' }])),
  })
  if (Object.values(opts).some(value => !value.trim())) throw new Error('Empty argument')
  if ((opts.match || opts.fail || opts.tail) && !opts.file) throw new Error('Expected --file')
  if (opts.recorder && !['running', 'recording', 'stopped'].includes(opts.recorder)) {
    throw new Error('--recorder takes running, recording or stopped')
  }
  if (opts.url && !['http:', 'https:'].includes(new URL(opts.url).protocol)) {
    throw new Error('Expected an HTTP(S) URL')
  }
  if (opts.pid && opts['pid-exit']) throw new Error('Use only one PID')
  opts.pid ??= opts['pid-exit']
  for (const key of ['pid', 'port', 'tail']) {
    if (!opts[key]) continue
    const n = Number(opts[key])
    if (!Number.isInteger(n) || n < 1 || n > (key === 'port' ? 65535 : 0x7fffffff)) {
      throw new Error('Invalid --' + key)
    }
    opts[key] = n
  }
  for (const [key, fallback] of [
    ['timeout', 600],
    ['interval', 2],
  ]) {
    const ms = Number(opts[key] ?? fallback) * 1000
    if (!Number.isFinite(ms) || ms < 1 || ms > 0x7fffffff) throw new Error('Invalid --' + key)
    opts[key] = Math.ceil(ms)
  }
  if (opts.match) opts.match = new RegExp(opts.match, 'm')
  if (opts.fail) opts.fail = new RegExp(opts.fail, 'm')
  return opts
}

let opts
try {
  opts = parse()
} catch (error) {
  console.error(error.message)
  process.exit(2)
}

const conditions = []
const stat = path => statSync(path, { throwIfNoEntry: false })
if (opts.exists) conditions.push(() => Boolean(stat(opts.exists)))
if (opts.gone) conditions.push(() => !stat(opts.gone))
if (opts.pid) conditions.push(() => !isRunning(opts.pid))
if (opts.stable) {
  let previous
  let since
  conditions.push(() => {
    const current = stat(opts.stable)
    if (!current?.isFile() || !current.size) {
      previous = undefined
      return false
    }
    if (previous?.size !== current.size || previous?.mtimeMs !== current.mtimeMs) {
      previous = current
      since = performance.now()
    }
    return performance.now() - since >= 1500
  })
}
if (opts.recorder) {
  conditions.push(() => {
    try {
      const status = JSON.parse(readFileSync(statusFile, 'utf8'))
      if (!Number.isInteger(status?.pid) || status.pid < 1) return false
      const live = isRunning(status.pid)
      if (opts.recorder === 'stopped') return !live
      return live && (opts.recorder === 'running' || status.recording === true)
    } catch (error) {
      if (error.code === 'ENOENT') return opts.recorder === 'stopped'
      if (error instanceof SyntaxError) return false
      throw error
    }
  })
}
if (opts.port) {
  conditions.push(
    () =>
      new Promise(resolve => {
        const socket = connect({ host: '127.0.0.1', port: opts.port })
        const done = ok => {
          socket.destroy()
          resolve(ok)
        }
        socket.setTimeout(500, () => done(false))
        socket.once('connect', () => done(true))
        socket.once('error', () => done(false))
      })
  )
}
if (opts.url) {
  conditions.push(async () => {
    try {
      const response = await fetch(opts.url, { signal: AbortSignal.timeout(1500) })
      await response.body?.cancel()
      return response.ok
    } catch {
      return false
    }
  })
}

// Check the failure pattern first even if another condition is still pending.
// A failure-only log can accompany a positive condition such as PID exit.
if (opts.file && (!opts.fail || opts.match || conditions.length)) {
  let previous
  let matched = false
  conditions.unshift(() => {
    const current = stat(opts.file)
    if (!current) {
      previous = undefined
      return false
    }
    if (!opts.match && !opts.fail) return true
    if (previous?.size !== current.size || previous?.mtimeMs !== current.mtimeMs) {
      const text = readEnd(opts.file, 8 * 1024 * 1024)
      const failed = opts.fail?.exec(text)
      if (failed) throw new Error('--fail matched ' + failed[0].slice(0, 200))
      matched = !opts.match || opts.match.test(text)
      previous = current
    }
    return matched
  })
}
if (!conditions.length) {
  console.error('Expected a readiness condition. See scripts/wait-for.mjs for examples.')
  process.exit(2)
}

const start = performance.now()
function finish(code, message) {
  if (opts.tail) {
    try {
      console.log(readEnd(opts.file).trimEnd().split(/\r?\n/).slice(-opts.tail).join('\n'))
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(error.message)
    }
  }
  console.log(`wait-for: ${message} after ${((performance.now() - start) / 1000).toFixed(1)}s`)
  process.exit(code)
}

// The deadline also bounds slow network checks and the final backoff.
setTimeout(() => finish(124, 'timed out'), opts.timeout)
let delay = Math.min(100, opts.interval)
for (;;) {
  try {
    const results = await Promise.all(conditions.map(check => check()))
    if (results.every(Boolean)) finish(0, 'ready')
  } catch (error) {
    if (!['ENOENT', 'EBUSY'].includes(error.code)) finish(1, error.message)
  }
  await sleep(delay)
  delay = Math.min(delay * 1.5, opts.interval)
}
