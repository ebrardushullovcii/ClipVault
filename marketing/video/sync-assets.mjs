// Copies captured screenshots into public/ and cuts the gameplay segments the videos use (preserving real game audio!).
import { cpSync, mkdirSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const OUT = join(here, '..', '.out')
const FFMPEG = join(OUT, 'app', 'resources', 'bin', 'ffmpeg.exe')
const pub = join(here, 'public')

mkdirSync(join(pub, 'brand'), { recursive: true })
cpSync(join(here, '../../assets/brand/windows/app-256.png'), join(pub, 'brand/icon.png'))
cpSync(join(here, '../../assets/brand/logos/wordmark-dark.svg'), join(pub, 'brand/wordmark.svg'))

for (const layout of ['wide', 'compact']) {
  mkdirSync(join(pub, 'shots', layout), { recursive: true })
  cpSync(join(OUT, 'shots', layout), join(pub, 'shots', layout), {
    recursive: true,
    filter: src => !/probe|library-grid/.test(src),
  })
}

const clip = id => {
  for (const dir of ['clips', 'staging']) {
    const p = join(OUT, dir, `${id}.mp4`)
    if (existsSync(p)) return p
  }
  throw new Error('missing clip ' + id)
}

const ACE = '2026-11-30_22-38-22_VALORANT'
// [output, clip id, start seconds, duration, keepAudio]
const SEGMENTS = [
  ['ace-full', ACE, 103.5, 14.95, true],
  ['ace-kills1to4', ACE, 104.2, 5.0, true],
  ['ace-final-kill', ACE, 114.6, 3.85, true],
  ['game-open', ACE, 103.8, 6.0, true],
  ['game-won', ACE, 103.5, 14.95, true],
  ['tekken-fire', '2026-11-30_01-50-01_TEKKEN_8', 17, 8, false],
  ['league-fight', '2026-11-29_20-49-56_League_of_Legends', 0, 6, false],
]
mkdirSync(join(pub, 'media'), { recursive: true })
for (const [name, id, start, dur, keepAudio] of SEGMENTS) {
  const out = join(pub, 'media', `${name}.mp4`)
  if (existsSync(out) && !process.argv.includes('--force')) continue
  const args = [
    '-v', 'error', '-y', '-ss', String(start), '-i', clip(id), '-t', String(dur),
    '-map', '0:v:0',
  ]
  if (keepAudio) {
    args.push('-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000')
  } else {
    args.push('-an')
  }
  args.push('-r', '60', '-c:v', 'libx264', '-crf', '16', '-preset', 'medium', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out)
  execFileSync(FFMPEG, args)
  console.log('segment', name)
}

// Build ace-supercut.mp4: Kills 1-4 (104.3..108.9 = 4.6s) + tight cut -> Kill 5 ACE + knife (115.6..118.45 = 2.85s) = 7.45s of pure hype!
const supercutOut = join(pub, 'media', 'ace-supercut.mp4')
if (!existsSync(supercutOut) || process.argv.includes('--force')) {
  const part1 = join(OUT, 'ace-p1.mp4')
  const part2 = join(OUT, 'ace-p2.mp4')
  execFileSync(FFMPEG, [
    '-v', 'error', '-y', '-ss', '104.3', '-i', clip(ACE), '-t', '4.6',
    '-map', '0:v:0', '-map', '0:a:0', '-r', '60', '-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', part1,
  ])
  execFileSync(FFMPEG, [
    '-v', 'error', '-y', '-ss', '115.6', '-i', clip(ACE), '-t', '2.85',
    '-map', '0:v:0', '-map', '0:a:0', '-r', '60', '-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', part2,
  ])
  execFileSync(FFMPEG, [
    '-v', 'error', '-y', '-i', part1, '-i', part2,
    '-filter_complex', '[0:v][0:a][1:v][1:a]concat=n=2:v=1:a=1[v][a]',
    '-map', '[v]', '-map', '[a]', '-r', '60', '-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', supercutOut,
  ])
  rmSync(part1, { force: true })
  rmSync(part2, { force: true })
  console.log('segment ace-supercut')
}

// Fresh thumbnails from isolated capture profile
mkdirSync(join(pub, 'thumbs'), { recursive: true })
cpSync(join(OUT, 'profile', 'userdata', 'thumbnails'), join(pub, 'thumbs'), {
  recursive: true,
  filter: src => !src.endsWith('audio'),
})

// Gameplay still frames (existing + fresh Ace frames!)
mkdirSync(join(pub, 'frames'), { recursive: true })
for (const f of readdirSync(join(here, '..', 'sites', 'assets', 'frames'))) {
  if (f.endsWith('-1920.webp')) cpSync(join(here, '..', 'sites', 'assets', 'frames', f), join(pub, 'frames', f.replace('-1920', '')))
}
const ACE_FRAMES = [
  ['ace-kill1.webp', '105.6'],
  ['ace-kill4.webp', '108.1'],
  ['ace-win.webp', '117.3'],
  ['valorant-won.webp', '117.3'],
]
for (const [name, ts] of ACE_FRAMES) {
  execFileSync(FFMPEG, [
    '-v', 'error', '-y', '-ss', ts, '-i', clip(ACE), '-frames:v', '1',
    '-c:v', 'libwebp', '-quality', '88', join(pub, 'frames', name),
  ])
  console.log('frame', name)
}

// Also save the clean Sheriff Ace thumbnail for the new clip card so the card shows the hype kill instead of buy phase
execFileSync(FFMPEG, [
  '-v', 'error', '-y', '-ss', '108.1', '-i', clip(ACE), '-frames:v', '1',
  '-vf', 'scale=640:-2', '-q:v', '3', join(pub, 'thumbs', `${ACE}.jpg`),
])

console.log('assets synced')
