// electron-builder copies .cache/package-stage into the app as extraResources,
// so the folder has to be assembled (and pass the dependency guard) first.
const { stageRuntime } = require('./stageRuntime.cjs')

exports.default = async function beforePack(context) {
  if (context.electronPlatformName !== 'win32') return
  console.log('  • staging the recorder folder from runtimeManifest.cjs')
  await stageRuntime()
}
