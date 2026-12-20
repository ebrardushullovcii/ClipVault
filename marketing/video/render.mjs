// Render stills for review, full videos (with audio!), and web versions.
//   node render.mjs stills launch-v1-beat 0,100,200   -> out/stills/launch-v1-beat-100.png
//   node render.mjs video launch-v1-beat,hero-v1-beat -> out/full/<id>.mp4 (+ out/web/<id>.mp4, poster)
//   node render.mjs video variants                    -> all 20 variant compositions (5 x launch/hero/trim/tour)
//   node render.mjs video all
import { bundle } from '@remotion/bundler'
import { renderMedia, renderStill, selectComposition, getCompositions } from '@remotion/renderer'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, 'out')
const [mode, ids = 'all', frames = '0'] = process.argv.slice(2)

// The published filenames predate the final edits. Keep the production cut when refreshing the logo.
const siteCuts = {
  'riff-final-mashup': 'launch-film',
  'final-hero': 'hero-wide',
  'final-tour': 'tour-wide',
  'hero-compact': 'hero-compact',
  'tour-compact': 'tour-compact',
  'library-wide': 'library-wide',
  'library-compact': 'library-compact',
  vertical: 'vertical',
  exploded: 'exploded',
}
const serveUrl = await bundle({ entryPoint: join(here, 'src', 'index.ts') })
const all = (await getCompositions(serveUrl)).map(c => c.id)
const list =
  ids === 'branded' ? Object.keys(siteCuts) : ids === 'all'
    ? all
    : ids === 'variants'
      ? all.filter(id => /^(launch|hero|trim|tour)-v[1-5]-/.test(id))
      : ids.split(',')

for (const id of list) {
  const composition = await selectComposition({ serveUrl, id })
  if (mode === 'stills') {
    mkdirSync(join(out, 'stills'), { recursive: true })
    for (const f of frames.split(',').map(Number)) {
      const output = join(out, 'stills', `${id}-${f}.png`)
      await renderStill({ serveUrl, composition, frame: f, output })
      console.log(output)
    }
    continue
  }
  mkdirSync(join(out, 'full'), { recursive: true })
  mkdirSync(join(out, 'web'), { recursive: true })
  const full = join(out, 'full', `${id}.mp4`)
  const started = Date.now()
  await renderMedia({
    serveUrl,
    composition,
    codec: 'h264',
    audioCodec: 'aac',
    crf: 20,
    concurrency: Number(process.env.CONCURRENCY || 6),
    outputLocation: full,
    muted: false,
    onProgress: ({ progress }) => {
      const pct = Math.round(progress * 100)
      if (pct % 25 === 0) process.stdout.write(`\r${id} ${pct}%   `)
    },
  })
  console.log(`\n${id}: ${((Date.now() - started) / 1000).toFixed(0)}s`)
  // Web version: 1280 on the long side (960 for square), CRF 25, faststart, preserving crisp AAC audio!
  const webName = ids === 'branded' ? siteCuts[id] : id
  const webDir = ids === 'branded' ? join(here, '../sites/assets/video') : join(out, 'web')
  const scale =
    composition.width > composition.height
      ? 'scale=1280:-2'
      : composition.width < composition.height
        ? 'scale=-2:1280'
        : 'scale=960:960'
  execFileSync(
    'npx',
    [
      'remotion', 'ffmpeg', '-y', '-v', 'error',
      ...(id === 'final-hero' ? ['-ss', '0.016667'] : []), '-i', full,
      '-vf', scale,
      ...(['final-hero', 'final-tour'].includes(id) ? ['-r', '30'] : []),
      '-c:v', 'libx264', '-crf', '25', '-preset', 'medium', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k', '-ar', '48000',
      '-movflags', '+faststart',
      join(webDir, `${webName}.mp4`),
    ],
    { stdio: 'inherit', shell: true, cwd: here }
  )
  const posterFrame = composition.props?.posterFrame ?? Math.floor(composition.durationInFrames * 0.35)
  await renderStill({ serveUrl, composition, frame: posterFrame, output: join(webDir, `${webName}.jpg`), imageFormat: 'jpeg', jpegQuality: 88, scale: 2 / 3 })
}
