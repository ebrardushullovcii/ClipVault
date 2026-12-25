// Tests for the packaging guard (ui/build/packageGuard.cjs) and for the
// packaging configuration it relies on. The guard itself runs on the real
// package from electron-builder's beforePack and afterPack hooks; these tests
// feed it small synthetic binaries so they run anywhere, without OBS or FFmpeg.
//
// To run the guard against a built package as well:
//   CLIPVAULT_PACKAGE_BIN=ui/release/win-unpacked/resources/bin npm run guardrails
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const { parsePe } = require('../ui/build/peFile.cjs')
const { checkRuntimeTree, checkAppBinaries } = require('../ui/build/packageGuard.cjs')
const manifest = require('../ui/build/runtimeManifest.cjs')
const { pruneStage, copyIfChanged } = require('../ui/build/stageRuntime.cjs')
const read = rel => readFileSync(join(root, rel), 'utf8')

// Builds a minimal Windows image with the given import and export tables.
function makePe({ imports = [], exports = [], bits = 64, linker = [14, 0], version } = {}) {
  const sectionRva = 0x1000
  const rawOffset = 0x200
  const section = Buffer.alloc(0x4000)
  let cursor = 0
  const reserve = size => {
    const at = cursor
    cursor += size + (size % 2)
    return at
  }
  const putString = text => {
    const at = reserve(text.length + 1)
    section.write(text, at, 'latin1')
    return sectionRva + at
  }
  const thunk = bits === 64 ? 8 : 4

  const importTable = reserve((imports.length + 1) * 20)
  imports.forEach(({ dll, symbols = [] }, index) => {
    const nameRva = putString(dll)
    const hints = symbols.map(symbol => {
      const at = reserve(2 + symbol.length + 1)
      section.write(symbol, at + 2, 'latin1')
      return sectionRva + at
    })
    const lookup = reserve((symbols.length + 1) * thunk)
    hints.forEach((rva, i) => section.writeUInt32LE(rva, lookup + i * thunk))
    const descriptor = importTable + index * 20
    section.writeUInt32LE(sectionRva + lookup, descriptor)
    section.writeUInt32LE(nameRva, descriptor + 12)
    section.writeUInt32LE(sectionRva + lookup, descriptor + 16)
  })

  let exportTable = 0
  if (exports.length > 0) {
    exportTable = reserve(40)
    const names = reserve(exports.length * 4)
    exports.forEach((name, i) => section.writeUInt32LE(putString(name), names + i * 4))
    section.writeUInt32LE(exports.length, exportTable + 24)
    section.writeUInt32LE(sectionRva + names, exportTable + 32)
  }

  if (version) {
    const at = reserve(16)
    section.writeUInt32LE(0xfeef04bd, at)
    section.writeUInt32LE(version[0] * 0x10000 + version[1], at + 8)
    section.writeUInt32LE(version[2] * 0x10000 + (version[3] ?? 0), at + 12)
  }

  const headers = Buffer.alloc(rawOffset)
  headers.writeUInt16LE(0x5a4d, 0)
  headers.writeUInt32LE(0x80, 0x3c)
  headers.writeUInt32LE(0x4550, 0x80)
  const coff = 0x84
  const optionalSize = bits === 64 ? 240 : 224
  headers.writeUInt16LE(bits === 64 ? 0x8664 : 0x14c, coff)
  headers.writeUInt16LE(1, coff + 2)
  headers.writeUInt16LE(optionalSize, coff + 16)
  const optional = coff + 20
  headers.writeUInt16LE(bits === 64 ? 0x20b : 0x10b, optional)
  headers[optional + 2] = linker[0]
  headers[optional + 3] = linker[1]
  headers.writeUInt32LE(16, optional + (bits === 64 ? 108 : 92))
  const directories = optional + (bits === 64 ? 112 : 96)
  if (exportTable || exports.length > 0) {
    headers.writeUInt32LE(sectionRva + exportTable, directories)
    headers.writeUInt32LE(40, directories + 4)
  }
  if (imports.length > 0) {
    headers.writeUInt32LE(sectionRva + importTable, directories + 8)
    headers.writeUInt32LE((imports.length + 1) * 20, directories + 12)
  }
  const sectionHeader = optional + optionalSize
  headers.write('.rdata', sectionHeader, 'latin1')
  headers.writeUInt32LE(section.length, sectionHeader + 8)
  headers.writeUInt32LE(sectionRva, sectionHeader + 12)
  headers.writeUInt32LE(section.length, sectionHeader + 16)
  headers.writeUInt32LE(rawOffset, sectionHeader + 20)
  return Buffer.concat([headers, section])
}

// Writes a folder from { 'relative/path': Buffer | string } and returns it.
function makeTree(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'clipvault-guard-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [relative, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, relative)), { recursive: true })
    writeFileSync(join(dir, relative), content)
  }
  return dir
}

test('unpacked packaging runs the normal build without publishing', () => {
  const rootScripts = JSON.parse(read('package.json')).scripts
  const uiScripts = JSON.parse(read('ui/package.json')).scripts
  assert.match(rootScripts['package:dir'], /npm run ui:dist:dir/)
  assert.match(rootScripts['ui:dist:dir'], /npm --prefix ui run dist:dir/)
  assert.match(uiScripts['dist:dir'], /npm run build && electron-builder --win --dir --publish never/)
})

test('package staging preserves listed files and prunes stale paths and type conflicts', t => {
  const stage = makeTree(t, {
    'bin/keep.dll': 'keep',
    'bin/sub/keep.dll': 'nested',
    'bin/sub/stale.dll': 'stale',
    'bin/old/plugin.dll': 'stale',
    'bin/new': 'was a file',
    'bin/tool.exe/old': 'was a directory',
    'licenses/keep.txt': 'keep',
    'licenses/stale.txt': 'obsolete',
    stray: 'stray',
  })
  const files = ['bin/keep.dll', 'bin/sub/keep.dll', 'licenses/keep.txt']
  pruneStage(stage, [...files, 'bin/new/tool.dll', 'bin/tool.exe'])
  for (const file of files) assert.ok(existsSync(join(stage, file)), file)
  for (const file of ['bin/sub/stale.dll', 'bin/old', 'bin/new', 'bin/tool.exe', 'licenses/stale.txt', 'stray']) {
    assert.ok(!existsSync(join(stage, file)), file)
  }
})

test('package staging skips identical bytes and repairs same-size changes', async t => {
  const dir = makeTree(t, { source: 'good' })
  const source = join(dir, 'source')
  const staged = join(dir, 'stage', 'target')
  assert.equal(await copyIfChanged(source, staged), true)
  assert.equal(await copyIfChanged(source, staged), false)
  writeFileSync(staged, 'oops')
  assert.equal(await copyIfChanged(source, staged), true)
  assert.equal(readFileSync(staged, 'utf8'), 'good')
})

const rules = (files, extra = {}) => ({
  files: files.map(to => ({ to })),
  hostDirs: { 'obs-plugins/64bit': ['.'] },
  windowsDlls: ['kernel32.dll'],
  vcRuntimePattern: manifest.vcRuntimePattern,
  forbidden: manifest.forbidden,
  ...extra,
})

const kernel32 = { dll: 'KERNEL32.dll', symbols: ['CreateFileW'] }

test('PE reader returns imports, exports, toolset and file version', () => {
  const image = parsePe(
    makePe({
      imports: [kernel32, { dll: 'obs.dll', symbols: ['obs_startup', 'obs_shutdown'] }],
      exports: ['obs_module_load'],
      linker: [14, 42],
      version: [31, 0, 0],
    })
  )
  assert.equal(image.is64, true)
  assert.deepEqual(
    image.imports.map(entry => [entry.dll, entry.symbols]),
    [
      ['KERNEL32.dll', ['CreateFileW']],
      ['obs.dll', ['obs_startup', 'obs_shutdown']],
    ]
  )
  assert.deepEqual(image.exports, ['obs_module_load'])
  assert.deepEqual(image.linkerVersion, [14, 42])
  assert.deepEqual(image.fileVersion, [31, 0, 0, 0])
  assert.equal(parsePe(makePe({ imports: [kernel32], bits: 32 })).is64, false)
})

// Put a misleading signature both before the resources and in a different
// resource. The directory starts inside .rdata, not at a section boundary.
function versionedPe(bits = 64) {
  const image = makePe({ bits, version: [1, 2, 3, 4] })
  const directory = 0x98 + (bits === 64 ? 112 : 96) + 2 * 8
  const rva = 0x1200
  image.writeUInt32LE(rva, directory)
  image.writeUInt32LE(0x200, directory + 4)
  const resources = image.subarray(0x400, 0x600)
  resources.writeUInt16LE(2, 14)
  resources.writeUInt32LE(3, 16) // RT_ICON
  resources.writeUInt32LE(0x80000080, 20)
  resources.writeUInt32LE(16, 24) // RT_VERSION
  resources.writeUInt32LE(0x80000020, 28)
  resources.writeUInt16LE(1, 0x20 + 14)
  resources.writeUInt32LE(1, 0x30)
  resources.writeUInt32LE(0x80000040, 0x34)
  resources.writeUInt16LE(1, 0x40 + 14)
  resources.writeUInt32LE(1033, 0x50)
  resources.writeUInt32LE(0x60, 0x54)
  resources.writeUInt32LE(rva + 0x100, 0x60)
  resources.writeUInt32LE(0x80, 0x64)
  resources.writeUInt32LE(0xfeef04bd, 0xb0)
  resources.writeUInt32LE(0xfeef04bd, 0x128)
  resources.writeUInt32LE(0x000e0034, 0x130)
  resources.writeUInt32LE(0x00070002, 0x134)
  return { image, resources, directory }
}

test('PE reader prefers RT_VERSION over earlier lookalikes in PE32 and PE32+', () => {
  for (const bits of [32, 64]) {
    assert.deepEqual(parsePe(versionedPe(bits).image).fileVersion, [14, 52, 7, 2])
  }
})

test('PE reader falls back for absent, malformed and truncated version resources', () => {
  for (const corrupt of [
    ({ image, directory }) => image.writeUInt32LE(0xffffffff, directory),
    ({ image, directory }) => image.writeUInt32LE(0x5000, directory + 4),
    ({ resources }) => resources.writeUInt16LE(0xffff, 14),
    ({ resources }) => resources.writeUInt32LE(17, 24),
    ({ resources }) => resources.writeUInt32LE(0x20, 28),
    ({ resources }) => resources.writeUInt32LE(0xffffffff, 0x34),
    ({ resources }) => resources.writeUInt32LE(0x1ff, 0x54),
    ({ resources }) => resources.writeUInt32LE(0x11ff, 0x60),
    ({ resources }) => resources.writeUInt32LE(0x200, 0x64),
    ({ resources }) => resources.writeUInt32LE(0x2c, 0x64),
    ({ resources }) => resources.writeUInt32LE(0, 0x128),
  ]) {
    const fixture = versionedPe()
    corrupt(fixture)
    assert.deepEqual(parsePe(fixture.image).fileVersion, [1, 2, 3, 4], String(corrupt))
  }
  assert.equal(parsePe(makePe()).fileVersion, null)
})

test('PE reader handles a real Windows binary', { skip: process.platform !== 'win32' }, () => {
  const image = parsePe(readFileSync(process.execPath))
  assert.ok(image.imports.some(entry => entry.dll.toLowerCase() === 'kernel32.dll'))
})

test('guard accepts a folder whose imports all resolve', t => {
  const dir = makeTree(t, {
    'recorder.exe': makePe({ imports: [kernel32, { dll: 'obs.dll', symbols: ['obs_startup'] }] }),
    'obs.dll': makePe({ imports: [kernel32], exports: ['obs_startup'] }),
    'obs-plugins/64bit/plugin.dll': makePe({
      imports: [{ dll: 'obs.dll', symbols: ['obs_startup'] }],
    }),
    'data/locale/en-US.ini': 'Name="value"',
  })
  const files = ['recorder.exe', 'obs.dll', 'obs-plugins/64bit/plugin.dll', 'data/locale/en-US.ini']
  assert.deepEqual(checkRuntimeTree(dir, rules(files)), [])
})

test('guard rejects a binary that needs the Visual C++ runtime when it is not shipped', t => {
  const dir = makeTree(t, {
    'obs.dll': makePe({ imports: [kernel32, { dll: 'VCRUNTIME140.dll', symbols: ['memcpy'] }] }),
  })
  const problems = checkRuntimeTree(dir, rules(['obs.dll']))
  assert.equal(problems.length, 1)
  assert.match(problems[0], /obs\.dll imports VCRUNTIME140\.dll: the Visual C\+\+ runtime/)

  const shipped = makeTree(t, {
    'obs.dll': makePe({ imports: [kernel32, { dll: 'VCRUNTIME140.dll', symbols: ['memcpy'] }] }),
    'vcruntime140.dll': makePe({
      imports: [kernel32],
      exports: ['memcpy'],
      version: [14, 52, 37029],
    }),
  })
  assert.deepEqual(checkRuntimeTree(shipped, rules(['obs.dll', 'vcruntime140.dll'])), [])
})

test('guard rejects an import that is neither shipped nor part of Windows 10', t => {
  const dir = makeTree(t, {
    'tool.exe': makePe({ imports: [kernel32, { dll: 'Qt6Core.dll', symbols: ['qVersion'] }] }),
  })
  assert.match(
    checkRuntimeTree(dir, rules(['tool.exe']))[0],
    /tool\.exe imports Qt6Core\.dll: neither shipped where the loader finds it nor part of Windows 10/
  )
})

test('guard resolves a helper started from another folder against that folder only', t => {
  const dir = makeTree(t, {
    'obs.dll': makePe({ imports: [kernel32], exports: ['obs_startup'] }),
    'obs-plugins/64bit/helper.exe': makePe({
      imports: [{ dll: 'obs.dll', symbols: ['obs_startup'] }],
    }),
  })
  assert.match(
    checkRuntimeTree(dir, rules(['obs.dll', 'obs-plugins/64bit/helper.exe']))[0],
    /helper\.exe imports obs\.dll/
  )
})

test('guard rejects a shipped DLL that lacks an imported symbol or has the wrong architecture', t => {
  const stale = makeTree(t, {
    'ffmpeg.exe': makePe({
      imports: [{ dll: 'avcodec-62.dll', symbols: ['avcodec_open2', 'avcodec_new'] }],
    }),
    'avcodec-62.dll': makePe({ exports: ['avcodec_open2'] }),
  })
  assert.match(
    checkRuntimeTree(stale, rules(['ffmpeg.exe', 'avcodec-62.dll']))[0],
    /ffmpeg\.exe needs 1 symbol\(s\) that the shipped avcodec-62\.dll does not export, e\.g\. avcodec_new/
  )

  const mixed = makeTree(t, {
    'ffmpeg.exe': makePe({ imports: [{ dll: 'avcodec-62.dll', symbols: ['avcodec_open2'] }] }),
    'avcodec-62.dll': makePe({ exports: ['avcodec_open2'], bits: 32 }),
  })
  assert.match(
    checkRuntimeTree(mixed, rules(['ffmpeg.exe', 'avcodec-62.dll']))[0],
    /different architecture/
  )
})

test('guard rejects a Visual C++ runtime older than the binaries built against it', t => {
  const dir = makeTree(t, {
    'obs.dll': makePe({
      imports: [{ dll: 'MSVCP140.dll', symbols: ['_Mtx_lock'] }],
      linker: [14, 42],
    }),
    'msvcp140.dll': makePe({ exports: ['_Mtx_lock'], version: [14, 38, 33135] }),
  })
  assert.match(
    checkRuntimeTree(dir, rules(['obs.dll', 'msvcp140.dll']))[0],
    /obs\.dll was built with MSVC 14\.42, newer than the shipped MSVCP140\.dll 14\.38\.33135\.0/
  )
})

test('guard rejects missing, empty and unlisted files', t => {
  const dir = makeTree(t, {
    'obs.dll': makePe({ imports: [kernel32] }),
    'empty.ini': '',
    'stray.log': 'x',
  })
  const problems = checkRuntimeTree(dir, rules(['obs.dll', 'empty.ini', 'obs-ffmpeg-mux.exe']))
  assert.deepEqual(problems.sort(), [
    'Required file is empty: empty.ini',
    'Required file is missing: obs-ffmpeg-mux.exe',
    'Unlisted file (add it to runtimeManifest.cjs or stop shipping it): stray.log',
  ])
})

test("a developer's bin folder may hold old files that never ship, whatever those import", t => {
  const dir = makeTree(t, {
    'obs.dll': makePe({ imports: [kernel32] }),
    'Qt6Core.dll': makePe({ imports: [{ dll: 'MSVCP140_1.dll', symbols: ['a'] }] }),
  })
  const listed = rules(['obs.dll'])
  assert.equal(checkRuntimeTree(dir, listed).length, 2)
  assert.deepEqual(checkRuntimeTree(dir, listed, { developerFolder: true }), [])
})

test('guard rejects capture hook files and debug symbols even when they are listed', t => {
  const hookFiles = [
    'data/obs-plugins/win-capture/graphics-hook64.dll',
    'data/obs-plugins/win-capture/graphics-hook32.dll',
    'data/obs-plugins/win-capture/inject-helper64.exe',
    'data/obs-plugins/win-capture/get-graphics-offsets32.exe',
    'data/obs-plugins/win-capture/obs-vulkan64.json',
    'obs.pdb',
  ]
  const dir = makeTree(
    t,
    Object.fromEntries(hookFiles.map(file => [file, makePe({ imports: [kernel32] })]))
  )
  const problems = checkRuntimeTree(dir, rules(hookFiles))
  assert.equal(problems.length, hookFiles.length)
  for (const problem of problems) assert.match(problem, /^Forbidden file/)

  const warnings = []
  assert.deepEqual(checkRuntimeTree(dir, rules([]), { developerFolder: true, warnings }), [])
  assert.equal(warnings.length, hookFiles.length)
})

test('guard covers Electron, its DLLs and native modules outside the recorder folder', t => {
  const app = {
    'ClipVault.exe': makePe({ imports: [kernel32, { dll: 'ffmpeg.dll', symbols: ['av_malloc'] }] }),
    'ffmpeg.dll': makePe({ imports: [kernel32], exports: ['av_malloc'] }),
    // The recorder folder has its own exact check and is skipped here.
    'resources/bin/obs.dll': makePe({
      imports: [{ dll: 'VCRUNTIME140.dll', symbols: ['memcpy'] }],
    }),
  }
  const appRules = extra => ({ ...rules([]), electronWindowsDlls: ['winhttp.dll'], ...extra })
  assert.deepEqual(checkAppBinaries(makeTree(t, app), appRules()), [])

  const native = makePe({ imports: [kernel32, { dll: 'VCRUNTIME140.dll', symbols: ['memcpy'] }] })
  const withNativeModule = makeTree(t, {
    ...app,
    'resources/app.asar.unpacked/build/addon.node': native,
  })
  assert.match(
    checkAppBinaries(withNativeModule, appRules())[0],
    /addon\.node imports VCRUNTIME140\.dll: the Visual C\+\+ runtime/
  )
  // A native module is loaded by the app's .exe, so a runtime next to that .exe satisfies it.
  const fixed = makeTree(t, {
    ...app,
    'resources/app.asar.unpacked/build/addon.node': native,
    'vcruntime140.dll': makePe({ imports: [kernel32], exports: ['memcpy'], version: [14, 52, 0] }),
  })
  assert.deepEqual(checkAppBinaries(fixed, appRules()), [])

  const hook = makeTree(t, {
    ...app,
    'resources/graphics-hook64.dll': makePe({ imports: [kernel32] }),
  })
  assert.match(checkAppBinaries(hook, appRules())[0], /^Forbidden file/)
})

test('runtime manifest lists each file once and never a forbidden one', () => {
  const targets = manifest.files.map(file => file.to.toLowerCase())
  assert.equal(new Set(targets).size, targets.length, 'duplicate target in runtimeManifest.cjs')
  for (const file of manifest.files) {
    const name = file.to.slice(file.to.lastIndexOf('/') + 1)
    assert.ok(
      !manifest.forbidden.some(pattern => pattern.test(name)),
      `forbidden file listed: ${file.to}`
    )
  }
  for (const runtime of ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll']) {
    assert.ok(
      targets.includes(runtime),
      `the Visual C++ runtime file ${runtime} must ship next to the recorder`
    )
  }
  for (const required of [
    'clipvault.exe',
    'obs.dll',
    'obs-ffmpeg-mux.exe',
    'ffmpeg.exe',
    'ffprobe.exe',
  ]) {
    assert.ok(targets.includes(required), `${required} must ship in resources/bin`)
  }
  for (const plugin of manifest.obsPlugins) {
    assert.ok(
      targets.includes(`obs-plugins/64bit/${plugin}.dll`),
      `plugin ${plugin} is not shipped`
    )
  }
  assert.ok(
    !targets.some(target => target.startsWith('data/obs-plugins/win-capture/')),
    'win-capture must ship without a data folder: with one it checks obsproject.com for updates at every start'
  )
})

test('runtime manifest sources that live in the repository exist', () => {
  for (const file of [...manifest.files, ...manifest.licenses].filter(
    entry => entry.source === 'repo'
  )) {
    assert.ok(
      existsSync(join(root, file.from)),
      `missing repository file ${file.from} (for ${file.to})`
    )
  }
})

test('FFmpeg is pinned to an exact release archive and checksum', () => {
  const { url, sha256, version, archiveRoot, requiredEncoders } = manifest.ffmpeg
  assert.match(url, /^https:\/\/github\.com\/GyanD\/codexffmpeg\/releases\/download\//)
  assert.ok(
    url.includes(`/${version}/`) && url.includes(archiveRoot),
    'URL, version and archive root must agree'
  )
  assert.match(sha256, /^[0-9a-f]{64}$/)
  for (const encoder of [
    'h264_nvenc',
    'av1_nvenc',
    'h264_amf',
    'av1_amf',
    'h264_qsv',
    'av1_qsv',
    'libx264',
    'libsvtav1',
  ]) {
    assert.ok(requiredEncoders.includes(encoder), `staging must verify the ${encoder} encoder`)
  }
  assert.doesNotMatch(
    read('build.ps1'),
    /Get-Command\s+ff(mpeg|probe)/,
    'build.ps1 must not copy FFmpeg from PATH'
  )
  assert.match(
    read('setup-obs.ps1'),
    /\$OBS_SHA256\s*=\s*"[0-9a-f]{64}"/,
    'the OBS download must be checksum-pinned'
  )
})

test('electron-builder packages the staged recorder folder and runs the guard', () => {
  const build = JSON.parse(read('ui/package.json')).build
  assert.equal(build.beforePack, 'build/beforePack.cjs')
  assert.equal(build.afterPack, 'build/afterPack.cjs')
  const resources = build.extraResources.map(entry => `${entry.from} -> ${entry.to}`)
  assert.ok(resources.includes('../.cache/package-stage/bin -> bin'))
  assert.ok(resources.includes('../.cache/package-stage/licenses -> licenses'))
  assert.ok(
    !build.extraResources.some(entry => entry.from === '../bin'),
    'never package the developer bin/ folder'
  )
  assert.match(read('ui/build/beforePack.cjs'), /stageRuntime\(\)/)
  assert.match(read('ui/build/afterPack.cjs'), /assertRuntimeTree\(/)
  assert.match(read('ui/build/afterPack.cjs'), /assertAppBinaries\(/)
  assert.match(read('ui/build/stageRuntime.cjs'), /assertRuntimeTree\(/)
})

test('editor and recorder look for the FFmpeg tools where the package puts them', () => {
  const mainTs = read('ui/src/main/main.ts')
  assert.match(mainTs, /join\(process\.resourcesPath, 'bin', 'ffmpeg\.exe'\)/)
  assert.match(mainTs, /join\(process\.resourcesPath, 'bin', 'ffprobe\.exe'\)/)
})

test('installer keeps settings and startup across upgrades and lets the recorder finish', () => {
  const nsh = read('ui/build/installer.nsh')
  assert.match(
    nsh,
    /ClipVault-settings-upgrade-backup\.json/,
    'settings backup must survive old uninstallers'
  )
  assert.match(
    nsh,
    /CopyFiles \/SILENT "\$APPDATA\\ClipVault\\settings\.secure\.json" "\$APPDATA\\ClipVault-secure-upgrade-backup\.json"\r?\n\s*\$\{If\} \$\{Errors\}[\s\S]*?Abort/,
    'secure settings backup failure must abort the upgrade'
  )
  assert.match(
    nsh,
    /CopyFiles \/SILENT "\$APPDATA\\ClipVault-secure-upgrade-backup\.json" "\$APPDATA\\ClipVault\\settings\.secure\.json"\r?\n\s*\$\{If\} \$\{Errors\}[\s\S]*?\$\{Else\}\r?\n\s*Delete "\$APPDATA\\ClipVault-secure-upgrade-backup\.json"/,
    'secure settings backup must only be deleted after restore succeeds'
  )
  assert.match(
    nsh,
    /WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "ClipVault" '\$\\"\$INSTDIR\\resources\\bin\\ClipVault\.exe\$\\" --tray'/,
    'Windows must start the recorder with --tray'
  )
  assert.match(nsh, /ExecWait '"\$R8\\resources\\bin\\ClipVault\.exe" --quit'/)
  assert.match(
    nsh,
    /\$\{If\} \$R9 > 2000001/,
    '--quit must only be sent to recorders newer than 2.0.1'
  )
  assert.match(
    nsh,
    /!insertmacro _CHECK_APP_RUNNING/,
    'the standard running-app check must still run'
  )
  assert.match(
    nsh,
    /_CHECK_APP_RUNNING\s+!insertmacro clipVaultEndLeftovers/,
    'a recorder without a window must not keep its files locked'
  )
})

test(
  'guard passes on a built package',
  {
    skip:
      !process.env.CLIPVAULT_PACKAGE_BIN && 'set CLIPVAULT_PACKAGE_BIN to a resources/bin folder',
  },
  () => {
    const bin = resolve(process.env.CLIPVAULT_PACKAGE_BIN)
    assert.deepEqual(checkRuntimeTree(bin, manifest), [])
    assert.deepEqual(checkAppBinaries(resolve(bin, '..', '..'), manifest), [])
  }
)
