// Lints and format-checks only the UI source files that differ from HEAD, or from
// the ref given as the first argument:  npm run lint:changed -- origin/master
// `npm test` still checks everything; this is for the loop while editing.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ui = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui')
const git = (...args) =>
  execFileSync('git', args, { cwd: ui, encoding: 'utf8' }).split('\0').filter(Boolean)

const base = process.argv[2] ?? 'HEAD'
const changed = [
  ...new Set([
    ...git('diff', '-z', '--name-only', '--relative', '--diff-filter=d', '--end-of-options', base, '--', 'src/'),
    ...git('ls-files', '-z', '--others', '--exclude-standard', '--', 'src/'),
  ]),
].filter(file => file.startsWith('src/') && existsSync(join(ui, file)))

const linted = changed.filter(file => /\.(ts|tsx|js)$/.test(file))
const formatted = changed.filter(file => /\.(ts|tsx|js|json|css|md)$/.test(file))
if (formatted.length === 0) {
  console.log(`No UI source files differ from ${base}.`)
  process.exit(0)
}

const run = (script, args) =>
  spawnSync(process.execPath, [join(ui, 'node_modules', script), ...args], {
    cwd: ui,
    stdio: 'inherit',
  }).status ?? 1

let failed = false
if (linted.length > 0) failed = run('eslint/bin/eslint.js', linted) !== 0 || failed
failed = run('prettier/bin/prettier.cjs', ['--check', ...formatted]) !== 0 || failed
process.exit(failed ? 1 : 0)
