import { open, type FileHandle } from 'fs/promises'

export interface Mp4Info {
  duration: number
  width: number
  height: number
  fps: number
  bitrate: number
  size: number
  format: string
  videoCodec: string
  audioTracks: number
  audioCodecs: string[]
}

const VIDEO_CODECS: Record<string, string> = {
  avc1: 'h264',
  avc3: 'h264',
  av01: 'av1',
  hvc1: 'hevc',
  hev1: 'hevc',
}
const MAX_INDEX_BYTES = 32 * 1024 * 1024
const AAC_OBJECT_TYPE = 0x40

type Box = { type: string; start: number; end: number }

/** Child boxes between two offsets. Throws on sizes that do not fit, so damaged files are refused. */
function boxes(data: Buffer, start: number, end: number): Box[] {
  const found: Box[] = []
  let offset = start
  while (offset + 8 <= end) {
    let size = data.readUInt32BE(offset)
    const type = data.toString('latin1', offset + 4, offset + 8)
    let header = 8
    if (size === 1) {
      size = Number(data.readBigUInt64BE(offset + 8))
      header = 16
    } else if (size === 0) size = end - offset
    if (size < header || offset + size > end) throw new Error(`Bad ${type} box`)
    found.push({ type, start: offset + header, end: offset + size })
    offset += size
  }
  return found
}

const child = (data: Buffer, parent: Box, ...path: string[]): Box => {
  let current = parent
  for (const type of path) {
    const next = boxes(data, current.start, current.end).find(box => box.type === type)
    if (!next) throw new Error(`No ${type} box`)
    current = next
  }
  return current
}

/** mvhd and mdhd share this layout. */
const seconds = (data: Buffer, box: Box): number => {
  const wide = data[box.start] === 1
  const timescale = data.readUInt32BE(box.start + (wide ? 20 : 12))
  const duration = wide
    ? Number(data.readBigUInt64BE(box.start + 24))
    : data.readUInt32BE(box.start + 16)
  return duration / timescale
}

/** Only clips with one constant frame rate; the last frame may be shorter or longer. */
const frameRate = (data: Buffer, track: Box, timescale: number): number => {
  const stts = child(data, track, 'mdia', 'minf', 'stbl', 'stts')
  const entries = data.readUInt32BE(stts.start + 4)
  const constant = entries === 1 || (entries === 2 && data.readUInt32BE(stts.start + 16) === 1)
  if (!constant) throw new Error('Variable frame rate')
  return timescale / data.readUInt32BE(stts.start + 12)
}

const isAac = (data: Buffer, entry: Box): boolean => {
  // Version 0 sample entry: 28 bytes of fields, then child boxes.
  if (entry.type !== 'mp4a' || data.readUInt16BE(entry.start + 8) !== 0) return false
  const esds = boxes(data, entry.start + 28, entry.end).find(box => box.type === 'esds')
  if (!esds) return false
  let offset = esds.start + 4
  const descriptor = (tag: number) => {
    if (data[offset] !== tag) throw new Error('Unexpected descriptor')
    offset += 1
    while (data[offset] & 0x80) offset += 1
    offset += 1
  }
  descriptor(0x03)
  offset += 3
  descriptor(0x04)
  return data[offset] === AAC_OBJECT_TYPE
}

async function readIndex(file: FileHandle, fileSize: number): Promise<Buffer | null> {
  const header = Buffer.alloc(16)
  for (let offset = 0; offset + 8 <= fileSize; ) {
    await file.read(header, 0, 16, offset)
    let size = header.readUInt32BE(0)
    const type = header.toString('latin1', 4, 8)
    if (size === 1) size = Number(header.readBigUInt64BE(8))
    else if (size === 0) size = fileSize - offset
    if (size < 8 || offset + size > fileSize || type === 'moof') return null
    if (type === 'moov') {
      if (size > MAX_INDEX_BYTES) return null
      const index = Buffer.alloc(size)
      const { bytesRead } = await file.read(index, 0, size, offset)
      return bytesRead === size ? index : null
    }
    offset += size
  }
  return null
}

/**
 * Reads what the app needs to know about a recorded clip from the MP4 index, in under a millisecond.
 * Returns null for anything out of the ordinary; ask ffprobe about those files.
 */
export async function readMp4Info(videoPath: string): Promise<Mp4Info | null> {
  const file = await open(videoPath, 'r')
  try {
    const { size } = await file.stat()
    const data = await readIndex(file, size)
    if (!data) return null

    const [moov] = boxes(data, 0, data.length)
    const parts = boxes(data, moov.start, moov.end)
    if (parts.some(box => box.type === 'mvex')) return null

    let video: Pick<Mp4Info, 'width' | 'height' | 'fps' | 'videoCodec' | 'duration'> | null = null
    const audioCodecs: string[] = []
    for (const track of parts.filter(box => box.type === 'trak')) {
      const hdlr = child(data, track, 'mdia', 'hdlr')
      const kind = data.toString('latin1', hdlr.start + 8, hdlr.start + 12)
      const stsd = child(data, track, 'mdia', 'minf', 'stbl', 'stsd')
      const [entry] = boxes(data, stsd.start + 8, stsd.end)

      if (kind === 'vide') {
        const videoCodec = VIDEO_CODECS[entry.type]
        if (video || !videoCodec) return null
        const mdhd = child(data, track, 'mdia', 'mdhd')
        const timescale = data.readUInt32BE(mdhd.start + (data[mdhd.start] === 1 ? 20 : 12))
        video = {
          videoCodec,
          width: data.readUInt16BE(entry.start + 24),
          height: data.readUInt16BE(entry.start + 26),
          fps: frameRate(data, track, timescale),
          duration: seconds(data, mdhd),
        }
      } else if (kind === 'soun') {
        if (!isAac(data, entry)) return null
        audioCodecs.push('aac')
      }
    }
    if (!video || !(video.duration > 0) || !Number.isFinite(video.fps)) return null

    const mvhd = parts.find(box => box.type === 'mvhd')
    if (!mvhd) return null
    // The longest track sets the length. The video's own clock is finer than the file's.
    const total = seconds(data, mvhd)
    const duration = Math.abs(total - video.duration) < 0.002 ? video.duration : total
    return {
      ...video,
      duration,
      bitrate: Math.floor((size * 8) / duration),
      size,
      format: 'mov,mp4,m4a,3gp,3g2,mj2',
      audioTracks: audioCodecs.length,
      audioCodecs,
    }
  } catch (error) {
    // A layout this reader does not know, not a problem with reading the file itself.
    if ((error as NodeJS.ErrnoException).code?.startsWith('E') && 'syscall' in (error as object)) {
      throw error
    }
    return null
  } finally {
    await file.close()
  }
}
