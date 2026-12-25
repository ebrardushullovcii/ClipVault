import { execFile, spawn } from 'child_process'
import { existsSync, mkdirSync, readFileSync, watch } from 'fs'
import { tmpdir } from 'os'
import { dirname, isAbsolute, join, resolve } from 'path'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

// The recorder is its own program with its own tray icon. It keeps recording
// while this window is closed, and starting a second one does nothing.
let startedFromHere = 0

function launch(recorderPath: string, option: '--tray' | '--restart'): Promise<boolean> {
  return new Promise(done => {
    if (!existsSync(recorderPath)) {
      console.error('Recorder not found:', recorderPath)
      done(false)
      return
    }
    const child = spawn(recorderPath, [option], {
      cwd: dirname(recorderPath),
      detached: true,
      stdio: 'ignore',
    })
    child.once('spawn', () => {
      startedFromHere += 1
      child.unref()
      done(true)
    })
    child.once('error', error => {
      console.error('Could not start the recorder:', error)
      done(false)
    })
    child.once('exit', () => {
      startedFromHere -= 1
    })
  })
}

export const startRecorder = (recorderPath: string) => launch(recorderPath, '--tray')

// The new recorder asks the old one to finish and takes over from it.
export const restartRecorder = (recorderPath: string) => launch(recorderPath, '--restart')

// Counts one that has not reported yet, and one that restarted itself.
export const isRecorderRunning = () => startedFromHere > 0 || readRecorderStatus().running

// ---- What the recorder is doing

export type RecorderStatus = { running: boolean; recording: boolean; text: string }

const NOT_RUNNING: RecorderStatus = { running: false, recording: false, text: 'Not recording' }
const statusDir = join(process.env.LOCALAPPDATA ?? tmpdir(), 'ClipVault')

// The recorder keeps this file up to date and removes it when it exits.
export function readRecorderStatus(): RecorderStatus {
  try {
    const status = JSON.parse(readFileSync(join(statusDir, 'status.json'), 'utf-8'))
    process.kill(status.pid, 0) // Throws if it is gone, for example after a crash.
    return { running: true, recording: status.recording === true, text: String(status.status) }
  } catch {
    return NOT_RUNNING
  }
}

export function watchRecorderStatus(onChange: (status: RecorderStatus) => void): () => void {
  let shown = ''
  const check = () => {
    const status = readRecorderStatus()
    const text = JSON.stringify(status)
    if (text === shown) return
    shown = text
    onChange(status)
  }
  let pending: NodeJS.Timeout | undefined
  let watcher: ReturnType<typeof watch> | undefined
  const warn = (error: unknown) => console.warn('Cannot follow the recorder status:', error)
  const closeWatcher = (error?: unknown) => {
    if (error) warn(error)
    watcher?.close()
    watcher = undefined
  }
  try {
    mkdirSync(statusDir, { recursive: true })
    watcher = watch(statusDir, (_event, filename) => {
      // On Windows, deleting a watched folder fires its absolute path in a tight loop.
      if (typeof filename === 'string' && isAbsolute(filename)) {
        closeWatcher()
        check()
        return
      }
      clearTimeout(pending)
      pending = setTimeout(check, 100)
    }).on('error', closeWatcher)
  } catch (error) {
    warn(error)
  }
  // Retain polling if watching fails or the recorder dies without updating the file.
  const poll = setInterval(check, 5000).unref()
  return () => {
    closeWatcher()
    clearTimeout(pending)
    clearInterval(poll)
  }
}

// ---- Start with Windows

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
const RUN_VALUE = 'ClipVault'

async function readRunEntry(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('reg', ['query', RUN_KEY, '/v', RUN_VALUE], {
      windowsHide: true,
    })
    const line = stdout.split(/\r?\n/).find(l => l.trim().startsWith(RUN_VALUE))
    return line?.match(/\bREG_\w+\b\s+(.*)$/)?.[1].trim() ?? null
  } catch {
    return null
  }
}

// Another ClipVault on this PC, such as an installed one next to a portable copy.
function belongsToAnother(command: string | null, recorderPath: string): boolean {
  const program = command?.match(/^"([^"]+)"/)?.[1]
  const ourFolder = resolve(dirname(recorderPath), '../..') + '\\'
  return (
    !!program && !program.toLowerCase().startsWith(ourFolder.toLowerCase()) && existsSync(program)
  )
}

export async function setStartWithWindows(
  recorderPath: string,
  enabled: boolean
): Promise<() => Promise<void>> {
  const previous = await readRunEntry()
  const write = async (value: string | null) => {
    if (value !== null) {
      const args = ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', value, '/f']
      await execFileAsync('reg', args, { windowsHide: true })
    } else if ((await readRunEntry()) !== null) {
      await execFileAsync('reg', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f'], { windowsHide: true })
    }
  }
  if (!enabled && belongsToAnother(previous, recorderPath)) return async () => {}
  await write(enabled ? `"${recorderPath}" --tray` : null)
  return () => write(previous)
}

// Upgrades can lose the entry, and versions up to 2.0.1 started this window
// instead of the recorder.
export async function repairStartWithWindows(recorderPath: string) {
  const current = await readRunEntry()
  if (current === `"${recorderPath}" --tray` || belongsToAnother(current, recorderPath)) return
  await setStartWithWindows(recorderPath, true)
  console.info('[Startup] Updated the Windows startup entry')
}
