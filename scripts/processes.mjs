import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
export function age(ms) {
  if (!ms) return 'missing'
  const minutes = (Date.now() - ms) / 60000
  if (minutes < 90) return `${Math.round(minutes)} min ago`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)} h ago`
  return `${Math.round(minutes / 1440)} d ago`
}

// Window and recorder are both ClipVault.exe; the path tells them and their copies apart.
export async function processes(root, execute = run) {
  if (process.platform !== 'win32') return []
  const installed = join(process.env.LOCALAPPDATA ?? tmpdir(), 'Programs', 'ClipVault')
  const packaged = join(root, 'ui', 'release', 'win-unpacked')
  const environment = { ...process.env }
  // PowerShell 7 points PSModulePath at modules Windows PowerShell cannot load.
  for (const name of Object.keys(environment)) {
    if (name.toLowerCase() === 'psmodulepath') delete environment[name]
  }
  // Get-Process -Name also errors for zero matches. Filter a successful query
  // instead and require the completion line even when no ClipVault is running.
  const script = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    Get-Process -ErrorAction Stop | Where-Object { $_.ProcessName -eq 'ClipVault' } | ForEach-Object {
      '{0}|{1}|{2:o}' -f $_.Id, $_.Path, $_.StartTime
    }
    'OK'
  `
  try {
    const { stdout } = await execute(
      join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      ),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { env: environment, windowsHide: true, timeout: 5000, encoding: 'utf8' }
    )
    const lines = stdout.trimEnd().split(/\r?\n/)
    if (lines.pop() !== 'OK') throw Error('incomplete process list')
    return lines.map(line => {
      const [pid, path, started, extra] = line.split('|')
      if (!/^\d+$/.test(pid) || started === undefined || extra !== undefined) {
        throw Error('invalid process entry')
      }
      const lower = path.toLowerCase()
      const copy = lower.startsWith(installed.toLowerCase() + '\\')
        ? 'installed'
        : lower.startsWith(packaged.toLowerCase() + '\\')
          ? 'win-unpacked'
          : lower.startsWith(join(root, 'bin').toLowerCase() + '\\')
            ? 'dev bin'
            : 'other'
      const role = !lower.endsWith('\\clipvault.exe')
        ? 'unknown'
        : /\\(resources\\)?bin\\clipvault\.exe$/.test(lower)
          ? 'recorder'
          : 'window'
      return { pid: Number(pid), role, copy, path, started: age(Date.parse(started)) }
    })
  } catch (error) {
    return [{ error: `could not list processes: ${error.message.split('\n')[0]}` }]
  }
}
