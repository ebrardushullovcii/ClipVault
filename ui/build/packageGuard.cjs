// Packaging guard. Fails the build when the app could not run on a clean
// Windows 10 or 11 PC, or carries a file nobody decided to ship:
//   - in the recorder folder, a required file is missing or an unlisted file
//     is present
//   - a game-capture hook, injector, offset helper or .pdb is present at all
//   - any shipped binary (.exe, .dll, .node) imports a DLL that is neither
//     shipped where the loader will find it nor part of Windows 10
//   - an import resolves to a shipped DLL that lacks the imported symbol or has
//     the wrong architecture
//   - the shipped Visual C++ runtime is older than a binary that needs it
const fs = require('fs')
const path = require('path')
const { parsePe } = require('./peFile.cjs')

function listFiles(root, dir = '') {
  const found = []
  for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const relative = dir ? `${dir}/${entry.name}` : entry.name
    if (entry.isDirectory()) found.push(...listFiles(root, relative))
    else found.push(relative)
  }
  return found
}

const dirOf = relative =>
  relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '.'
const isBinary = relative => /\.(exe|dll|node)$/i.test(relative)
const versionText = version => version.join('.')

// Returns a list of problems; empty means the folder is good to ship.
function checkRuntimeTree(root, manifest, options = {}) {
  const problems = []
  const present = listFiles(root).filter(relative => !options.skip?.(relative))
  const presentByKey = new Map(present.map(relative => [relative.toLowerCase(), relative]))
  const expected = new Set(manifest.files.map(file => file.to.toLowerCase()))

  for (const file of manifest.files) {
    const actual = presentByKey.get(file.to.toLowerCase())
    if (!actual) problems.push(`Required file is missing: ${file.to}`)
    else if (fs.statSync(path.join(root, actual)).size === 0) {
      problems.push(`Required file is empty: ${file.to}`)
    }
  }
  // options.allowUnlistedFiles: only the recorder folder has an exact file list.
  // options.developerFolder: a developer's bin/ also holds logs and whatever
  // setup-obs.ps1 once copied. Those extras never ship, so they are tolerated
  // there; hook files are still reported through options.warnings.
  const allowUnlisted = options.allowUnlistedFiles || options.developerFolder
  for (const relative of present) {
    const name = relative.slice(relative.lastIndexOf('/') + 1)
    if ((manifest.forbidden ?? []).some(pattern => pattern.test(name))) {
      const message = `Forbidden file (ClipVault ships no capture hook, injector or debug symbols): ${relative}`
      if (options.developerFolder) options.warnings?.push(message)
      else problems.push(message)
    } else if (!allowUnlisted && !expected.has(relative.toLowerCase())) {
      problems.push(
        `Unlisted file (add it to runtimeManifest.cjs or stop shipping it): ${relative}`
      )
    }
  }

  // Imports only matter for files that ship.
  const ships = relative => !options.developerFolder || expected.has(relative.toLowerCase())
  const images = new Map()
  for (const relative of present.filter(relative => isBinary(relative) && ships(relative))) {
    try {
      images.set(relative.toLowerCase(), parsePe(fs.readFileSync(path.join(root, relative))))
    } catch (error) {
      problems.push(`${relative} is not a readable Windows binary: ${error.message}`)
    }
  }

  const windowsDlls = new Set(manifest.windowsDlls.map(name => name.toLowerCase()))
  const resolve = (relative, dll) => {
    const own = dirOf(relative.toLowerCase())
    // An .exe finds DLLs in its own folder. A DLL is found from the folder of
    // the process that hosts it, then from its own folder (OBS adds that one
    // to the search path while it loads a plugin). '*' names the host of every
    // folder without an entry of its own.
    const hosts = /\.exe$/i.test(relative)
      ? []
      : (manifest.hostDirs[own] ?? manifest.hostDirs['*'] ?? [])
    for (const dir of [...hosts, own]) {
      const candidate = dir === '.' ? dll : `${dir}/${dll}`
      if (images.has(candidate)) return candidate
    }
    return null
  }

  for (const [relative, image] of images) {
    const name = presentByKey.get(relative)
    for (const imported of image.imports) {
      const dll = imported.dll.toLowerCase()
      const shipped = resolve(relative, dll)
      if (!shipped) {
        if (windowsDlls.has(dll)) continue
        const kind = manifest.vcRuntimePattern.test(dll)
          ? 'the Visual C++ runtime, which Windows does not include'
          : 'neither shipped where the loader finds it nor part of Windows 10'
        problems.push(`${name} imports ${imported.dll}: ${kind}`)
        continue
      }
      const target = images.get(shipped)
      if (target.machine !== image.machine) {
        problems.push(
          `${name} imports ${imported.dll}, but the shipped copy has a different architecture`
        )
        continue
      }
      const exported = new Set(target.exports)
      const missing = imported.symbols.filter(
        symbol => !symbol.startsWith('#') && !exported.has(symbol)
      )
      if (missing.length > 0) {
        problems.push(
          `${name} needs ${missing.length} symbol(s) that the shipped ${imported.dll} does not export, e.g. ${missing.slice(0, 3).join(', ')}`
        )
      }
      // Binaries built with a newer MSVC toolset can crash on an older runtime.
      if (manifest.vcRuntimePattern.test(dll) && target.fileVersion) {
        const [major, minor] = image.linkerVersion
        const [runtimeMajor, runtimeMinor] = target.fileVersion
        if (runtimeMajor < major || (runtimeMajor === major && runtimeMinor < minor)) {
          problems.push(
            `${name} was built with MSVC ${major}.${minor}, newer than the shipped ${imported.dll} ${versionText(target.fileVersion)}`
          )
        }
      }
    }
  }

  return problems
}

function assertRuntimeTree(root, manifest, options) {
  if (!fs.existsSync(root)) throw new Error(`Runtime folder does not exist: ${root}`)
  const problems = checkRuntimeTree(root, manifest, options)
  if (problems.length > 0) {
    throw new Error(
      `Packaged recorder folder failed the dependency guard (${root}):\n  - ${problems.join('\n  - ')}`
    )
  }
}

// Everything outside the recorder folder: Electron, its DLLs and any native
// Node module. These have no fixed file list, but their imports must resolve
// too. A native module is loaded by the app's own .exe, so it also finds DLLs
// in the app folder.
function checkAppBinaries(appDir, manifest) {
  return checkRuntimeTree(
    appDir,
    {
      ...manifest,
      files: [],
      hostDirs: { '*': ['.'] },
      windowsDlls: [...manifest.windowsDlls, ...manifest.electronWindowsDlls],
    },
    { allowUnlistedFiles: true, skip: relative => relative.startsWith('resources/bin/') }
  )
}

function assertAppBinaries(appDir, manifest) {
  const problems = checkAppBinaries(appDir, manifest)
  if (problems.length > 0) {
    throw new Error(
      `Packaged app failed the dependency guard (${appDir}):\n  - ${problems.join('\n  - ')}`
    )
  }
}

module.exports = {
  checkRuntimeTree,
  assertRuntimeTree,
  checkAppBinaries,
  assertAppBinaries,
  listFiles,
}

if (require.main === module) {
  // node ui/build/packageGuard.cjs <resources/bin folder>
  const [folder] = process.argv.slice(2)
  if (!folder) {
    console.error('usage: node packageGuard.cjs <resources/bin folder>')
    process.exit(2)
  }
  const problems = checkRuntimeTree(path.resolve(folder), require('./runtimeManifest.cjs'))
  for (const problem of problems) console.error(`  - ${problem}`)
  console.log(
    problems.length ? `FAILED: ${problems.length} problem(s)` : 'OK: dependency guard passed'
  )
  process.exit(problems.length ? 1 : 0)
}
