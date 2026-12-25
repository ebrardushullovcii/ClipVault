import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { changes, classify } from '../.github/scripts/changes.mjs'

const root = new URL('../', import.meta.url)
const require = createRequire(new URL('ui/package.json', root))
const { load } = require('js-yaml')
const read = path => readFileSync(new URL(path, root), 'utf8')
const workflows = readdirSync(new URL('.github/workflows/', root))
  .filter(name => /\.ya?ml$/.test(name))
  .map(name => '.github/workflows/' + name)
const ci = load(read('.github/workflows/ci.yml'))
const release = load(read('.github/workflows/release.yml'))
const runs = job => job.steps.map(step => step.run).join('\n')
const linux = { windows: false, package: false }
const windows = { windows: true, package: false }
const all = { windows: true, package: true }

test('only version changes in manifests and npm lockfiles qualify for the exemption', () => {
  const paths = ['package.json', 'ui/package.json', 'package-lock.json', 'ui/package-lock.json']
  const readVersion = (rev, path) => {
    const pkg = JSON.parse(read(path))
    if (rev === 'HEAD') {
      pkg.version = '9.9.9'
      if (pkg.packages) pkg.packages[''].version = pkg.version
    }
    return pkg
  }
  assert.deepEqual(classify([...paths, 'CHANGELOG.md'], readVersion), linux)
  assert.deepEqual(classify([...paths, 'src/encoder.cpp'], readVersion), windows)
  assert.deepEqual(
    classify(['package.json'], rev => ({ version: rev === 'HEAD' ? 'invalid' : '1.0.0' })),
    all
  )
  for (const path of paths) {
    const modified = rev => {
      const pkg = readVersion(rev, path)
      if (rev === 'HEAD') {
        if (pkg.packages) pkg.packages['node_modules/electron'].version = '0.0.0'
        else pkg.scripts.postinstall = 'changed'
      }
      return pkg
    }
    assert.deepEqual(classify([path], modified), all, path)
  }
})

test('the merge diff includes deleted paths, and missing history runs everything', () => {
  const git = (command, ...args) => {
    if (command === 'rev-list') return 'merge base head\n'
    assert.equal(command, 'diff')
    assert.ok(args.includes('--no-renames') && args.includes('-z'))
    assert.deepEqual(args.slice(-2), ['HEAD^1', 'HEAD'])
    return 'src/old.cpp\0docs/new\nname.md\0'
  }
  assert.deepEqual(changes('pull_request', git), windows)
  assert.deepEqual(
    changes('pull_request', () => 'head parent'),
    all
  )
  assert.deepEqual(
    changes('pull_request', () => {
      throw Error('no diff')
    }),
    all
  )
  for (const event of ['push', 'workflow_dispatch']) assert.deepEqual(changes(event, git), all)
})

test('runtime, distribution and unfamiliar files trigger packaging', () => {
  const { files, licenses } = require('./build/runtimeManifest.cjs')
  const inputs = [...files, ...licenses].filter(f => f.source === 'repo').map(f => f.from)
  for (const path of [
    ...inputs,
    'ui/build/runtimeManifest.cjs',
    'ui/build/installer.nsh',
    'ui/build/afterPack.cjs',
    'build.ps1',
    'CMakeLists.txt',
    '.github/workflows/ci.yml',
    'ui/public/icons/icon.ico',
    'new-file',
  ]) {
    assert.deepEqual(classify([path]), all, path)
  }
  for (const path of [
    'src/encoder.cpp',
    'ui/src/main/main.ts',
    'ui/tests/libraryServices.test.cjs',
    'ui/tests/exportEncoders.test.mjs',
  ])
    assert.deepEqual(classify([path]), windows, path)
  assert.deepEqual(classify(['README.md', 'ui/src/renderer/App.tsx']), linux)
})

test('CI runs every test file and each conditional job follows its own output', () => {
  const scripts = JSON.parse(read('package.json')).scripts
  const linuxRuns = runs(ci.jobs.tests)
  const jobs = ['guardrails', 'test:encoders', 'test:library', 'test:audio']
  for (const name of jobs) assert.ok(linuxRuns.includes('npm run ' + name), name)
  assert.match(linuxRuns, /g\+\+ --version/)
  assert.match(runs(ci.jobs.windows), /npm run test:electron/)
  assert.match(runs(ci.jobs.windows), /npm run test:library/)
  assert.match(runs(ci.jobs.windows), /npm run test:encoders/)
  const tests = [...jobs, 'test:electron'].flatMap(name => scripts[name].split(' '))
  for (const dir of ['scripts', 'ui/tests']) {
    for (const file of readdirSync(new URL(dir + '/', root))) {
      if (/\.test\.[cm]?js$/.test(file)) assert.ok(tests.includes(dir + '/' + file), file)
    }
  }
  for (const name of ['windows', 'package']) {
    assert.equal(ci.jobs[name].if, `needs.changes.outputs.${name} == 'true'`)
    assert.equal(ci.jobs.changes.outputs[name], '${{ steps.scope.outputs.' + name + ' }}')
  }
})

test('Required checks every job and accepts only explicitly permitted skips', () => {
  const { required, ...jobs } = ci.jobs
  assert.equal(required.name, 'Required')
  assert.equal(required.if, 'always()')
  assert.deepEqual(required.needs.toSorted(), Object.keys(jobs).sort())
  const [step] = required.steps
  assert.equal(step.env.RESULTS, '${{ toJSON(needs) }}')
  assert.equal(step.shell, 'node {0}')
  const gate = compileFunction(step.run, ['process', 'console'])
  const states = ['success', 'failure', 'cancelled', 'skipped']
  for (const scope of [linux, windows, all, {}]) {
    for (let n = 0; n < states.length ** required.needs.length; n++) {
      const needs = {}
      let expected = true
      for (const [i, name] of required.needs.entries()) {
        const result = states[Math.floor(n / states.length ** i) % states.length]
        needs[name] = { result }
        if (result !== 'success' && !(result === 'skipped' && scope[name] === false))
          expected = false
      }
      needs.changes.outputs = Object.fromEntries(
        Object.entries(scope).map(([k, v]) => [k, String(v)])
      )
      const process = { env: { RESULTS: JSON.stringify(needs) }, exitCode: 0 }
      gate(process, { log() {} })
      assert.equal(process.exitCode === 0, expected, process.env.RESULTS)
    }
  }
})

test('only SHA-pinned GitHub actions, hosted runners and credential-free checkouts', () => {
  for (const file of workflows) {
    const source = read(file)
    assert.doesNotMatch(source, /pull_request_target|secrets\s*(?:\.|\[)/i)
    for (const job of Object.values(load(source).jobs)) {
      assert.ok(['ubuntu-latest', 'windows-latest'].includes(job['runs-on']))
      for (const step of job.steps) {
        if (step.run) assert.doesNotMatch(step.run, /\$\{\{/)
        if (!step.uses) continue
        assert.match(step.uses, /^actions\/[\w-]+(?:\/[\w-]+)?@[0-9a-f]{40}$/)
        if (step.uses.startsWith('actions/checkout@'))
          assert.equal(step.with['persist-credentials'], false)
        if (step.uses.startsWith('actions/setup-node@')) {
          assert.equal(step.with['node-version'], '24')
          assert.equal(step.with['package-manager-cache'], false)
          assert.ok(!step.with.cache)
        }
      }
    }
  }
  assert.deepEqual(ci.permissions, { contents: 'read' })
  for (const job of Object.values(ci.jobs)) assert.deepEqual(job.permissions ?? {}, {})
})

test('CI rechecks the archive before extraction and only master pushes save it', () => {
  const steps = Object.values(ci.jobs).flatMap(job => job.steps)
  const caches = steps.filter(step => step.uses?.startsWith('actions/cache'))
  assert.deepEqual(
    caches.map(s => s.uses.split('@')[0]),
    ['actions/cache/restore', 'actions/cache/save']
  )
  assert.deepEqual(caches[0].with, caches[1].with)
  assert.equal(caches[0].with.path, '${{ runner.temp }}/mingw.7z')
  assert.equal(
    caches[1].if,
    "github.event_name == 'push' && github.ref == 'refs/heads/master' && steps.gcc.outputs.cache-hit != 'true'"
  )
  const script = read('.github/scripts/build-recorder.ps1')
  assert.match(script, /26788998d615856a915e1eeacb0854fce87bc608fa9a0c16f96bcbfdcf3415c0/)
  assert.match(
    script,
    /\}\r?\nif \(\(Get-FileHash .+SHA256.+-ne \$sha256\) \{\s+throw [^}]+\}\s+7z x/
  )
  assert.match(script, /g\+\+ -dumpfullversion\) -ne '16\.2\.0'/)
  for (const job of [ci.jobs.windows, release.jobs.build])
    assert.match(runs(job), /build-recorder\.ps1/)
})

test('release is cache-free, single pass and dispatch cannot publish', () => {
  const { build, publish } = release.jobs
  assert.deepEqual(release.permissions, {})
  assert.deepEqual(build.permissions, { contents: 'read' })
  assert.doesNotMatch(
    read('.github/workflows/release.yml'),
    /actions\/cache|^\s*cache:|restore-keys:/im
  )
  assert.ok('workflow_dispatch' in release.on)
  assert.match(runs(build), /electron-builder --win nsis portable --x64 --publish never/)
  assert.match(runs(build), /package-guard\.test\.mjs/)
  assert.equal(publish.needs, 'build')
  assert.equal(publish.if, "github.event_name == 'push' && github.ref_type == 'tag'")
  assert.deepEqual(
    publish.steps.filter(s => s.uses).map(s => s.uses.split('@')[0]),
    ['actions/download-artifact', 'actions/attest-build-provenance']
  )
  assert.doesNotMatch(runs(publish), /\b(?:node|npm|npx|git)\b/)
  assert.match(
    runs(publish),
    /sha256sum --check --strict SHA256SUMS.txt[\s\S]*gh release create[\s\S]*--draft/
  )
})

test('actionlint accepts the workflows when installed', () => {
  const result = spawnSync('actionlint', workflows, {
    cwd: fileURLToPath(root),
    encoding: 'utf8',
    windowsHide: true,
  })
  if (result.error?.code === 'ENOENT') return
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})
