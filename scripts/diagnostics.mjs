import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'

export const statusFile = join(process.env.LOCALAPPDATA ?? '', 'ClipVault', 'status.json')

// Signal zero only queries whether the PID exists. Access denied still means live.
export function isRunning(pid) {
  if (!Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff) throw new Error('Invalid PID')
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    if (error.code === 'EPERM') return true
    throw error
  }
}

// Bound log reads, including Windows PowerShell's UTF-16LE redirections.
export function readEnd(file, limit = 64 * 1024) {
  const fd = openSync(file, 'r')
  try {
    const { size } = fstatSync(fd)
    const start = Math.max(0, size - limit)
    const buffer = Buffer.alloc(size - start)
    const bytes = readSync(fd, buffer, 0, buffer.length, start)
    const utf16 = buffer[1] === 0 || (buffer[0] === 0xff && buffer[1] === 0xfe)
    return buffer.toString(utf16 ? 'utf16le' : 'utf8', 0, bytes).replace(/^\uFEFF/, '')
  } finally {
    closeSync(fd)
  }
}
