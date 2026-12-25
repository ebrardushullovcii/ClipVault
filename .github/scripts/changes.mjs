import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

// npm version also updates the root package entry in lockfile v3. Never
// ignore versions of dependencies or changes to scripts or build settings.
function versionOnly(path, before, after) {
  if (typeof before.version !== 'string' || typeof after.version !== 'string') return false
  if (before.version === after.version || !/^\d+\.\d+\.\d+$/.test(after.version)) return false
  if (path.endsWith('package-lock.json')) {
    if (
      before.packages?.['']?.version !== before.version ||
      after.packages?.['']?.version !== after.version
    ) {
      return false
    }
    before.packages[''].version = after.version
  }
  before.version = after.version
  return isDeepStrictEqual(before, after)
}

export function classify(paths, read) {
  let windows = false
  for (const path of paths) {
    if (/^(ui\/)?package(-lock)?\.json$/.test(path)) {
      if (versionOnly(path, read('HEAD^1', path), read('HEAD', path))) continue
    }
    if (/^(marketing\/|docs\/|(?:README|CONTRIBUTING|AGENTS|CHANGELOG)\.md$)/.test(path)) continue
    if (/^(scripts\/(ci-workflows|package-guard)\.test|ui\/tests\/packagedRuntime)/.test(path)) {
      return { windows: true, package: true }
    }
    if (
      /^(src\/|tests\/|ui\/src\/main\/|scripts\/.*\.test\.mjs$)/.test(path) ||
      (/ffmpeg|encoder|libraryServices|mp4Info|editorTrimLoop/i.test(path) &&
        /^ui\/(tests|src\/renderer)\//.test(path))
    ) {
      windows = true
      continue
    }
    if (/^ui\/(tests|src\/renderer)\//.test(path)) continue
    // Packaging needs the compiled recorder. Unknown inputs run both jobs.
    return { windows: true, package: true }
  }
  return { windows, package: false }
}

export function changes(event, git = (...args) => execFileSync('git', args, { encoding: 'utf8' })) {
  const all = { windows: true, package: true }
  if (event !== 'pull_request') return all
  try {
    // GitHub checks out the synthetic merge. Diff against its first parent
    // and include both sides of renames, even for paths containing newlines.
    if (git('rev-list', '--parents', '-1', 'HEAD').trim().split(' ').length !== 3) return all
    const paths = git('diff', '--no-renames', '--name-only', '-z', 'HEAD^1', 'HEAD').split('\0')
    return classify(paths.filter(Boolean), (rev, path) => JSON.parse(git('show', rev + ':' + path)))
  } catch {
    console.warn('Cannot classify the PR diff. Running all jobs.')
    return all
  }
}

if (import.meta.main) {
  const result = changes(process.env.GITHUB_EVENT_NAME)
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `windows=${result.windows}\npackage=${result.package}\n`
  )
}
