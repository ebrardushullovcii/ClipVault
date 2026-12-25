// How to land an export under a size limit. No Electron or FFmpeg here, so it can be tested alone.

export interface ExportShape {
  height: number
  fps: number
}

export interface BitratePlan {
  videoKbps: number
  audioKbps: number
}

// Below this even 360p30 is unrecognisable
const MIN_VIDEO_KBPS = 60
// Aim this close to the limit. Encoders drift a few percent either way.
const FILL = 0.95

/** Splits a size limit into bitrates, or returns null when the clip is too long for it. */
export const planBitrate = (
  targetBytes: number,
  durationSeconds: number,
  fps: number,
  hasAudio: boolean
): BitratePlan | null => {
  // The MP4 index stores about 16 bytes per video frame and 8 per audio packet (47 a second)
  const indexKbps = ((fps * 16 + (hasAudio ? 47 * 8 : 0)) * 8) / 1000
  const totalKbps = (targetBytes * 8 * FILL) / durationSeconds / 1000 - indexKbps
  const audioKbps = !hasAudio ? 0 : totalKbps >= 900 ? 128 : totalKbps >= 500 ? 96 : 64
  const videoKbps = Math.floor(totalKbps - audioKbps)
  return videoKbps >= MIN_VIDEO_KBPS ? { videoKbps, audioKbps } : null
}

/** The longest clip that fits a size limit, for telling the user what to trim to. */
export const longestDuration = (targetBytes: number, hasAudio: boolean): number => {
  let seconds = 1
  while (planBitrate(targetBytes, seconds + 1, 30, hasAudio)) seconds += 1
  return seconds
}

/**
 * Every encoder has a lowest bitrate for a given picture size, reached when it cannot compress
 * harder. Asking for less then changes nothing; only fewer pixels per second do.
 */
export const isAtFloor = (askedKbps: number, gotKbps: number): boolean => gotKbps > askedKbps * 1.15

const STEPS: ExportShape[] = [
  { height: 1080, fps: 60 },
  { height: 720, fps: 60 },
  { height: 720, fps: 30 },
  { height: 480, fps: 30 },
  { height: 360, fps: 30 },
]

/** The next smaller picture, or null at the bottom. Never raises the resolution or frame rate. */
export const stepDown = (shape: ExportShape): ExportShape | null => {
  const pixelRate = (s: ExportShape) => s.height * s.height * s.fps
  for (const step of STEPS) {
    const next = {
      height: Math.min(step.height, shape.height),
      fps: Math.min(step.fps, shape.fps),
    }
    // Small trims are not worth another pass
    if (pixelRate(next) < pixelRate(shape) * 0.8) return next
  }
  return null
}

/** Fit into the chosen canvas once, even on smaller retries of a size-limited export. */
export function exportVideoFilters(
  requested: ExportShape,
  shape: ExportShape,
  resolution?: string,
  fps?: number
) {
  const filters: string[] = []
  if (fps || shape.fps < requested.fps) filters.push(`fps=${shape.fps}`)
  if (resolution) {
    const parts = resolution.split('x')
    if (parts.length !== 2) throw new Error('Invalid export resolution.')
    const [width, height] = parts.map(Number)
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0)
      throw new Error('Invalid export resolution.')
    const w = Math.max(2, Math.round((width * shape.height) / height / 2) * 2)
    const h = shape.height
    filters.push(
      `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`
    )
  } else if (shape.height < requested.height) {
    filters.push(`scale=-2:${shape.height}`)
  }
  return filters
}

// fluent-ffmpeg's percent uses the entire source duration, even for a short trim.
export function exportPercent(timemark: string | undefined, duration: number, fallback?: number) {
  const time = timemark?.trim()
  const seconds = time ? time.split(':').reduce((total, part) => total * 60 + Number(part), 0) : NaN
  const value = Number.isFinite(seconds) ? (seconds / duration) * 100 : fallback
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0
}
