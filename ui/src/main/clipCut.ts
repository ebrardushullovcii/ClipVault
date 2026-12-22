// The part of a clip that was selected in the editor, and the library picture that goes with it.
// Plain functions, shared by the main process and the library.

export interface ClipCut {
  start: number
  /** 0 when the cut runs to the end of the clip. */
  end: number
}

// The editor calls a clip uncut when its handles are this close to the ends.
const TOLERANCE_SECONDS = 0.1
// Closer to the beginning, the picture of the beginning shows the same moment.
const MIN_PICTURE_CUT_SECONDS = 1

const seconds = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

/** Null when the whole clip is selected. */
export function clipCut(metadata: unknown, duration = 0): ClipCut | null {
  const trim = (metadata as { trim?: { start?: unknown; end?: unknown } } | null | undefined)?.trim
  const start = seconds(trim?.start)
  const end = seconds(trim?.end)
  // Early versions could save a start at or behind the end.
  if (end && start >= end) return null
  const hasStart = start > TOLERANCE_SECONDS && (!duration || start < duration)
  const hasEnd = end > start && (!duration || end < duration - TOLERANCE_SECONDS)
  return hasStart || hasEnd ? { start: hasStart ? start : 0, end: hasEnd ? end : 0 } : null
}

// Pictures are kept as
//   <clip>.jpg            the beginning, made by the recorder when the clip is saved
//   <clip>.cut-<ms>.jpg   the start of the cut
// The position tells whether a picture still fits, and gives every cut its own URL.

/** Where the clip's picture is taken, in milliseconds. 0 is the beginning. */
export function pictureCutMs(metadata: unknown): number {
  const start = clipCut(metadata)?.start ?? 0
  return start >= MIN_PICTURE_CUT_SECONDS ? Math.round(start * 1000) : 0
}

export const pictureFile = (clipId: string, cutMs: number): string =>
  cutMs > 0 ? `${clipId}.cut-${cutMs}.jpg` : `${clipId}.jpg`

export function parsePictureFile(file: string): { clipId: string; cutMs: number } | null {
  if (!file.endsWith('.jpg')) return null
  const name = file.slice(0, -'.jpg'.length)
  const cut = /^(.+)\.cut-(\d+)$/.exec(name)
  return cut ? { clipId: cut[1], cutMs: Number(cut[2]) } : { clipId: name, cutMs: 0 }
}
