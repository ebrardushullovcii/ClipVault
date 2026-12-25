// Environment only. status.mjs handles build ages, Git, settings and recorder logs.
import { existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { processes } from './processes.mjs'
import { configIssues } from './repo-checks.mjs'

const { values } = parseArgs({ options: { json: { type: 'boolean' } } })
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const binary = (name, fallback) => ({
  set: Boolean(process.env[name]),
  found:
    statSync(process.env[name] || join(root, fallback), { throwIfNoEntry: false })?.isFile() ??
    false,
})
let issues
try {
  issues = configIssues(root)
} catch (error) {
  issues = [error.message]
}
const report = {
  electronRunAsNode: Boolean(process.env.ELECTRON_RUN_AS_NODE),
  hasUiNodeModules: existsSync(join(root, 'ui/node_modules/eslint/package.json')),
  CLIPVAULT_FFMPEG: binary('CLIPVAULT_FFMPEG', 'bin/ffmpeg.exe'),
  CLIPVAULT_ELECTRON: binary('CLIPVAULT_ELECTRON', 'ui/node_modules/electron/dist/electron.exe'),
  processes: await processes(root),
  configChecks: { ok: issues.length === 0, issues },
}

if (values.json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(
    'ELECTRON_RUN_AS_NODE:',
    report.electronRunAsNode ? 'SET (clear before launch)' : 'clear'
  )
  console.log('UI dependencies:', report.hasUiNodeModules ? 'present' : 'missing')
  for (const key of ['CLIPVAULT_FFMPEG', 'CLIPVAULT_ELECTRON']) {
    const { set, found } = report[key]
    console.log(key, set ? 'override' : 'default', found ? 'found' : 'missing')
  }
  console.log('ClipVault processes:', report.processes.length)
  for (const p of report.processes) console.log(p.error ?? `${p.pid} ${p.copy} ${p.role} ${p.path}`)
  console.log('Configs and links:', issues.length ? issues.join('\n') : 'OK')
}
if (issues.length || report.processes.some(p => p.error)) process.exitCode = 1
