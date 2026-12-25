// Keep no-emit state separate from the main process build, which must emit
// every file even if the preceding check was incremental.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ui = fileURLToPath(new URL('../ui/', import.meta.url))
const projects = {
  renderer: 'tsconfig.json',
  main: 'src/main/tsconfig.json',
  preload: 'src/preload/tsconfig.json',
}

for (const [name, project] of Object.entries(projects)) {
  const args = ['node_modules/typescript/bin/tsc', '-p', project, '--noEmit']
  if (!process.argv.includes('--clean')) {
    args.push('--incremental', '--tsBuildInfoFile', `../.cache/tsc/${name}.tsbuildinfo`)
  }
  const result = spawnSync(process.execPath, args, { cwd: ui, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
