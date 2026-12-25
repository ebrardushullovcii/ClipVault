import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { configIssues, docs } from './repo-checks.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const ui = join(root, 'ui')
const read = path => readFileSync(join(root, path), 'utf8')
const run = (...args) =>
  execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8', stdio: 'pipe' })

test('Prettier settings agree, deprecated keys stay out and local doc links resolve', () => {
  assert.deepEqual(configIssues(root), [])
})

test('AGENTS.md stays within 25 lines and 2000 characters and documented scripts exist', () => {
  const guide = read('AGENTS.md')
  assert.ok(guide.trimEnd().split('\n').length <= 25)
  assert.ok(guide.length <= 2000)
  const packages = [read('package.json'), read('ui/package.json')].map(s => JSON.parse(s).scripts)
  for (const doc of docs) {
    const text = read(doc)
    for (const [, prefix, name] of text.matchAll(
      /npm(?:\.cmd)? (?:--prefix (ui) )?run ([\w:-]+)/g
    )) {
      assert.ok(
        Object.hasOwn(packages[prefix ? 1 : 0], name),
        `${doc} references missing script ${name}`
      )
    }
    for (const [path] of text.matchAll(/\bscripts\/[\w./-]+\.(?:[cm]?js|ps1|cmd)\b/g)) {
      assert.ok(existsSync(join(root, path)), `${doc} references missing ${path}`)
    }
  }
})

test('Git applies the required checkout endings even for extensions with no tracked examples', () => {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' })
  const types = 'js cjs mjs jsx ts tsx json css html md yml yaml cmd bat'.split(' ')
  const files = git('ls-files', '-z')
    .split('\0')
    .filter(file => types.includes(file.split('.').pop()) || file.endsWith('.prettierrc'))
  files.push('.prettierrc', ...types.map(ext => 'nested/example.' + ext))
  const attrs = execFileSync('git', ['check-attr', '-z', '--stdin', 'eol'], {
    cwd: root,
    encoding: 'utf8',
    input: files.join('\0') + '\0',
  }).split('\0')
  files.forEach((file, i) =>
    assert.equal(attrs[3 * i + 2], /\.(cmd|bat)$/.test(file) ? 'crlf' : 'lf', file)
  )
})

test('ESLint resolves identical rules, type projects and Node globals from both packages', async () => {
  const { ESLint } = createRequire(join(ui, 'package.json'))('eslint')
  const tools = [root, ui].map(cwd => new ESLint({ cwd }))
  assert.ok(existsSync(join(ui, 'eslint.config.mjs')))
  assert.ok(!existsSync(join(ui, 'eslint.config.js')))
  for (const file of [
    'src/main/main.ts',
    'src/preload/index.ts',
    'src/renderer/App.tsx',
    'tests/streamingAudio.test.cjs',
    'tests/clipCut.test.mjs',
  ]) {
    const [a, b] = await Promise.all(tools.map(tool => tool.calculateConfigForFile(join(ui, file))))
    assert.deepEqual(a.rules, b.rules, file)
    assert.deepEqual(a.languageOptions.globals, b.languageOptions.globals, file)
    assert.deepEqual(a.languageOptions.parserOptions, b.languageOptions.parserOptions, file)
    if (file.startsWith('tests/')) {
      for (const name of ['process', 'console', 'setTimeout']) {
        assert.ok(name in a.languageOptions.globals, name)
      }
      for (const name of ['require', '__dirname', '__filename']) {
        assert.equal(name in a.languageOptions.globals, file.endsWith('.cjs'), name)
      }
    } else {
      assert.equal(a.languageOptions.parserOptions.tsconfigRootDir, ui)
      assert.equal(a.rules['prettier/prettier'][0], 2)
    }
  }
})

test('ui-tool normalizes named files and rejects empty or out-of-scope runs', () => {
  const plan = (...args) => JSON.parse(run('scripts/ui-tool.mjs', '--dry-run', ...args))
  const file = 'src/main/main.ts'
  const paths = [file, './ui/' + file, join(ui, file)]
  if (process.platform === 'win32') paths.push('ui\\src\\main\\main.ts')
  for (const tool of ['eslint', 'prettier']) assert.ok(existsSync(plan(tool, file).bin))
  for (const path of paths) {
    assert.deepEqual(plan('prettier', '--check', path).args, ['--check', './' + file])
  }
  assert.throws(() => plan('eslint', '--fix'))
  assert.throws(() => plan('prettier', '--write', '../README.md'))
})
