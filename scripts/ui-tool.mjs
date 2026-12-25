// Run the UI tool directly so nested npm invocations cannot swallow its flags.
// node scripts/ui-tool.mjs [--dry-run] eslint --quiet ui/src/main/main.ts
// node scripts/ui-tool.mjs prettier --write src/main/main.ts
import { spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ui = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui')
const bins = { eslint: 'eslint/bin/eslint.js', prettier: 'prettier/bin/prettier.cjs' }
const args = process.argv.slice(2)
const dryRun = args[0] === '--dry-run'
if (dryRun) args.shift()
const tool = args.shift()
if (!Object.hasOwn(bins, tool) || !args.some(arg => !arg.startsWith('-'))) {
  console.error('Usage: ui-tool.mjs [--dry-run] eslint|prettier [--flags] <files...>')
  process.exit(2)
}
const bin = join(ui, 'node_modules', bins[tool])
const files = args.map(arg => {
  if (arg.startsWith('-')) return arg
  const path = resolve(ui, arg.replace(/^(?:\.[\\/])?ui[\\/]/, ''))
  const name =
    statSync(path, { throwIfNoEntry: false })?.isFile() && relative(ui, realpathSync(path))
  if (!name || isAbsolute(name) || name.startsWith('..' + sep)) {
    console.error('Expected a file under ui/:', arg)
    process.exit(2)
  }
  return './' + name.split(sep).join('/')
})
if (dryRun) {
  console.log(JSON.stringify({ tool, bin, cwd: ui, args: files }))
} else {
  const result = spawnSync(process.execPath, [bin, ...files], { cwd: ui, stdio: 'inherit' })
  process.exitCode = result.status ?? 1
}
