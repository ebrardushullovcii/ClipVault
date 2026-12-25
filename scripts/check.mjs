// Run the full set in parallel. Only --quick opts into reusable UI caches.
// An imported type can change lint results in an otherwise unchanged file.
import { execFile } from 'node:child_process'
import { mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const {
  values: { quick },
} = parseArgs({ options: { quick: { type: 'boolean' } } })
const root = fileURLToPath(new URL('../', import.meta.url))
const ui = join(root, 'ui')
const cache = join(root, '.cache', 'check')
if (quick) {
  mkdirSync(cache, { recursive: true })
  console.warn('Quick checks can miss cross-file lint errors. Run npm test before a PR.')
}

const cached = name =>
  quick ? ['--cache', '--cache-strategy', 'content', '--cache-location', join(cache, name)] : []
const tests = ['scripts', 'ui/tests'].flatMap(dir =>
  readdirSync(join(root, dir))
    // Electron fixtures run separately under npm test, including the real-time playback test.
    .filter(
      file =>
        file.endsWith('.test.mjs') ||
        (dir === 'ui/tests' && ['streamingAudio.test.cjs', 'libraryServices.test.cjs'].includes(file))
    )
    .map(file => join(dir, file))
)

const run = promisify(execFile)
async function check(name, cwd, args) {
  const start = performance.now()
  try {
    await run(process.execPath, args, { cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  } catch (error) {
    console.error(`--- ${name} failed ---\n${error.stdout || ''}${error.stderr || error.message}`)
    process.exitCode = 1
  }
  return `${name} ${((performance.now() - start) / 1000).toFixed(1)}s`
}

const start = performance.now()
const timings = await Promise.all([
  check('tests', root, ['--test', ...tests]),
  check('types', root, ['scripts/typecheck.mjs', ...(quick ? [] : ['--clean'])]),
  check('lint', ui, [
    'node_modules/eslint/bin/eslint.js',
    '.',
    '--ext',
    '.ts,.tsx,.js',
    ...cached('eslint'),
  ]),
  check('format', ui, [
    'node_modules/prettier/bin/prettier.cjs',
    '--check',
    'src/**/*.{ts,tsx,js,json,css,md}',
    ...cached('prettier'),
  ]),
])
console.log(
  `${process.exitCode ? 'Failed' : 'Passed'} in ${((performance.now() - start) / 1000).toFixed(1)}s (${timings.join(', ')})`
)
