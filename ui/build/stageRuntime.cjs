// Assembles the recorder folder (resources/bin) and the licence notices from
// runtimeManifest.cjs, so a package holds exactly the listed files no matter
// what else sits in the developer's bin/ folder.
//
//   node ui/build/stageRuntime.cjs          stage into .cache/package-stage (used by electron-builder)
//   node ui/build/stageRuntime.cjs --dev    copy the third-party runtime files into bin/ for `npm run dev`
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { execFileSync } = require('child_process')
const { pipeline } = require('stream/promises')
const { Readable } = require('stream')
const manifest = require('./runtimeManifest.cjs')
const { assertRuntimeTree } = require('./packageGuard.cjs')

const repoRoot = path.resolve(__dirname, '..', '..')
const stageRoot = path.join(repoRoot, '.cache', 'package-stage')
const ffmpegCache = path.join(repoRoot, 'third_party', 'ffmpeg')
const systemRoot = process.env.SystemRoot || 'C:\\Windows'

async function sha256(file) {
  const hash = crypto.createHash('sha256')
  await pipeline(fs.createReadStream(file), hash)
  return hash.digest('hex')
}

// Downloads the pinned FFmpeg archive once, checks its SHA-256, and extracts it.
async function ensureFfmpeg(log = console.log) {
  const { url, sha256: expected, archiveRoot, version } = manifest.ffmpeg
  const extracted = path.join(ffmpegCache, archiveRoot)
  const stamp = path.join(extracted, '.clipvault-sha256')
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8').trim() === expected) return extracted

  fs.mkdirSync(ffmpegCache, { recursive: true })
  const archive = path.join(ffmpegCache, path.basename(new URL(url).pathname))
  if (!fs.existsSync(archive) || (await sha256(archive)) !== expected) {
    log(`  • downloading FFmpeg ${version} (${url})`)
    const response = await fetch(url, { redirect: 'follow' })
    if (!response.ok || !response.body) {
      throw new Error(`FFmpeg download failed: HTTP ${response.status} for ${url}`)
    }
    const partial = `${archive}.partial`
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(partial))
    const actual = await sha256(partial)
    if (actual !== expected) {
      fs.rmSync(partial, { force: true })
      throw new Error(
        `FFmpeg archive checksum mismatch.\n  expected ${expected}\n  received ${actual}\n  from ${url}`
      )
    }
    fs.renameSync(partial, archive)
  }

  fs.rmSync(extracted, { recursive: true, force: true })
  // bsdtar ships with Windows 10 1803 and later and reads zip archives.
  execFileSync(path.join(systemRoot, 'System32', 'tar.exe'), ['-xf', archive, '-C', ffmpegCache], {
    stdio: 'inherit',
    windowsHide: true,
  })
  if (!fs.existsSync(path.join(extracted, 'bin', 'ffmpeg.exe'))) {
    throw new Error(`FFmpeg archive did not contain ${archiveRoot}/bin/ffmpeg.exe`)
  }
  fs.writeFileSync(stamp, `${expected}\n`)
  return extracted
}

// The runtime must come from Microsoft: reject unsigned or re-signed copies.
function verifyVcRuntime(files) {
  // PowerShell 7 (build.ps1 prefers it) points PSModulePath at its own modules,
  // which Windows PowerShell cannot load. Without the variable it finds its own.
  const environment = { ...process.env }
  for (const name of Object.keys(environment)) {
    if (name.toLowerCase() === 'psmodulepath') delete environment[name]
  }
  // Paths travel in an environment variable so spaces need no quoting.
  const script = `$ErrorActionPreference = 'Stop'
foreach ($file in $env:CLIPVAULT_VERIFY_FILES.Split('|')) {
  $signature = Get-AuthenticodeSignature -LiteralPath $file
  '{0}|{1}|{2}|{3}' -f $signature.Status, (Get-Item -LiteralPath $file).VersionInfo.FileVersion, $file, $signature.SignerCertificate.Subject
}`
  let output
  try {
    output = execFileSync(
      path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...environment, CLIPVAULT_VERIFY_FILES: files.join('|') },
      }
    )
  } catch (error) {
    throw new Error(`Could not verify the Visual C++ runtime signature: ${error.message}`)
  }
  const results = output
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => {
      const [status, version, file, ...signer] = line.split('|')
      return { status, version, path: file, signer: signer.join('|') }
    })
  if (results.length !== files.length) {
    throw new Error(`Could not verify the Visual C++ runtime signature: ${output}`)
  }
  for (const result of results) {
    if (result.status !== 'Valid' || !/O=Microsoft Corporation/.test(result.signer)) {
      throw new Error(
        `${result.path} is not a valid Microsoft-signed file (status ${result.status}, signer ${result.signer || 'none'})`
      )
    }
  }
  return results
}

// Only the package stage belongs to us. Never prune the developer's bin/.
function pruneStage(root, files) {
  const expected = new Set(files.map(file => path.normalize(file)))
  const directories = new Set()
  for (const file of expected) {
    const parts = file.split(path.sep)
    while (parts.length > 1) {
      parts.pop()
      directories.add(parts.join(path.sep))
    }
  }
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const relative = path.relative(root, full)
      if (entry.isDirectory() && directories.has(relative)) {
        visit(full)
      } else if (!entry.isFile() || !expected.has(relative) || fs.lstatSync(full).nlink > 1) {
        // Remove obsolete entries and type conflicts, including links, without following them.
        fs.rmSync(full, { recursive: true, force: true })
      }
    }
  }
  const stat = fs.lstatSync(root, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isDirectory()) throw new Error(`Expected a package staging directory: ${root}`)
  visit(root)
}

async function copyIfChanged(from, to, dev = false) {
  const source = fs.statSync(from)
  const target = fs.existsSync(to) ? fs.statSync(to) : null
  if (target && target.size === source.size) {
    // Only reuse packaged bytes identical to the verified inputs. A timestamp
    // alone can miss a same-size rebuild or a damaged staged DLL.
    const unchanged = dev
      ? Math.abs(target.mtimeMs - source.mtimeMs) < 2000
      : (await sha256(from)) === (await sha256(to))
    if (unchanged) return false
  }
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(from, to)
  fs.utimesSync(to, source.atime, source.mtime)
  return true
}

async function stageRuntime({ dev = false, log = console.log } = {}) {
  if (process.platform !== 'win32')
    throw new Error('The ClipVault runtime can only be staged on Windows')

  const obsRoot = path.join(repoRoot, 'third_party', 'obs-download')
  if (!fs.existsSync(path.join(obsRoot, 'bin', '64bit', 'obs.dll'))) {
    throw new Error(
      `OBS Studio ${manifest.obsVersion} is not downloaded (${obsRoot}). Run setup-obs.ps1 first.`
    )
  }
  const vcRuntimeDir = process.env.CLIPVAULT_VCRUNTIME_DIR || path.join(systemRoot, 'System32')
  const roots = {
    backend: path.join(repoRoot, 'bin'),
    repo: repoRoot,
    obs: obsRoot,
    vcrt: vcRuntimeDir,
    ffmpeg: await ensureFfmpeg(log),
  }
  const sourceOf = file => path.join(roots[file.source], file.from)

  // setup-obs.ps1 syncs bin/ before the recorder has ever been built.
  const wanted = dev
    ? manifest.files.filter(file => file.source !== 'backend' || fs.existsSync(sourceOf(file)))
    : manifest.files
  const missing = [...wanted, ...manifest.licenses].filter(file => !fs.existsSync(sourceOf(file)))
  if (missing.length > 0) {
    const hints = {
      backend: 'build the recorder first (npm run backend:build)',
      vcrt: 'install the Microsoft Visual C++ Redistributable (x64) or set CLIPVAULT_VCRUNTIME_DIR',
    }
    throw new Error(
      `Cannot stage the recorder folder, missing source files:\n${missing
        .map(file => `  - ${sourceOf(file)}${hints[file.source] ? ` (${hints[file.source]})` : ''}`)
        .join('\n')}`
    )
  }

  const vcRuntime = verifyVcRuntime(
    manifest.files.filter(file => file.source === 'vcrt').map(sourceOf)
  )
  for (const file of vcRuntime) {
    log(`  • Visual C++ runtime ${path.basename(file.path)} ${file.version} (Microsoft-signed)`)
  }

  const binDir = dev ? roots.backend : path.join(stageRoot, 'bin')
  const licensesDir = path.join(stageRoot, 'licenses')
  if (!dev) {
    pruneStage(stageRoot, [
      ...wanted.map(file => path.join('bin', file.to)),
      ...manifest.licenses.map(file => path.join('licenses', file.to)),
    ])
  }

  let copied = 0
  for (const file of wanted) {
    const target = path.join(binDir, file.to)
    if (path.resolve(target) === path.resolve(sourceOf(file))) continue
    if (await copyIfChanged(sourceOf(file), target, dev)) copied += 1
  }
  if (!dev) {
    for (const file of manifest.licenses)
      await copyIfChanged(sourceOf(file), path.join(licensesDir, file.to))
  }

  // The pinned build must still offer every codec the app can pick. Running
  // the staged ffmpeg.exe also proves it starts from this folder.
  const listed = kind =>
    new Set(
      execFileSync(path.join(binDir, 'ffmpeg.exe'), ['-hide_banner', `-${kind}`], {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .split(/\r?\n/)
        .map(line => line.trim().split(/\s+/)[1])
    )
  const encoders = listed('encoders')
  const decoders = listed('decoders')
  const absent = [
    ...manifest.ffmpeg.requiredEncoders.filter(name => !encoders.has(name)),
    ...manifest.ffmpeg.requiredDecoders.filter(name => !decoders.has(name)),
  ]
  if (absent.length > 0) {
    throw new Error(`The pinned FFmpeg build lacks required codecs: ${absent.join(', ')}`)
  }

  const warnings = []
  assertRuntimeTree(binDir, { ...manifest, files: wanted }, { developerFolder: dev, warnings })
  for (const warning of warnings) log(`  ! ${warning}`)
  if (warnings.length > 0) {
    log(
      '  ! These files never ship. Delete them from bin/ so the recorder you run matches the package.'
    )
  }
  log(
    `  • ${wanted.length} recorder files in ${path.relative(repoRoot, binDir)} (${copied} copied); dependency guard passed`
  )
  return { binDir, licensesDir }
}

module.exports = { stageRuntime, ensureFfmpeg, verifyVcRuntime, stageRoot, pruneStage, copyIfChanged }

if (require.main === module) {
  stageRuntime({ dev: process.argv.includes('--dev') }).catch(error => {
    console.error(error.message)
    process.exit(1)
  })
}
