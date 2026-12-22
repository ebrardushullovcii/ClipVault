import { readFile, rename, writeFile } from 'fs/promises'

export interface VideoMetadata {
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

type Entry = { size: number; mtimeMs: number; video: VideoMetadata }
type FileStamp = { size: number; mtimeMs: number }

const FILE_VERSION = 1
const SAVE_DELAY_MS = 1500
// A probe can start a 200 MB ffprobe.exe. Never one per visible card at once.
const MAX_PROBES = 3

const isEntry = (value: unknown): value is Entry => {
  const entry = value as Entry | null
  return (
    Boolean(entry && typeof entry === 'object' && entry.video) &&
    Number.isFinite(entry?.size) &&
    Number.isFinite(entry?.mtimeMs) &&
    Number.isFinite(entry?.video.duration) &&
    Array.isArray(entry?.video.audioCodecs)
  )
}

/**
 * Remembers what ffprobe said about each clip, so a clip is probed once instead of on every start.
 * Entries only count while the file's size and modified time still match.
 */
export class VideoMetadataCache {
  private entries = new Map<string, Entry>()
  private loading: Promise<void> | null = null
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private pending = new Map<string, Promise<VideoMetadata>>()
  private running = 0
  private waiting: Array<() => void> = []

  constructor(
    private readonly filePath: string,
    private readonly probe: (videoPath: string) => Promise<VideoMetadata>
  ) {}

  load(): Promise<void> {
    this.loading ??= readFile(this.filePath, 'utf-8')
      .then(content => {
        const parsed = JSON.parse(content) as { version?: number; clips?: Record<string, unknown> }
        if (parsed?.version !== FILE_VERSION || !parsed.clips) return
        for (const [path, entry] of Object.entries(parsed.clips)) {
          if (isEntry(entry)) this.entries.set(path, entry)
        }
      })
      .catch(() => {
        // Missing or damaged cache: clips are simply probed again.
      })
    return this.loading
  }

  /** Requires load() to have finished. */
  peek(videoPath: string, stamp: FileStamp): VideoMetadata | undefined {
    const entry = this.entries.get(videoPath)
    return entry && entry.size === stamp.size && entry.mtimeMs === stamp.mtimeMs
      ? entry.video
      : undefined
  }

  async get(videoPath: string, readStamp: () => Promise<FileStamp>): Promise<VideoMetadata> {
    await this.load()
    const stamp = await readStamp()
    const known = this.peek(videoPath, stamp)
    if (known) return known

    const key = `${videoPath}|${stamp.size}|${stamp.mtimeMs}`
    const running = this.pending.get(key)
    if (running) return running

    const job = this.limited(() => this.probe(videoPath))
      .then(video => {
        // A clip that is still being written probes without a duration. Ask again next time.
        if (video.duration > 0) {
          this.entries.set(videoPath, { size: stamp.size, mtimeMs: stamp.mtimeMs, video })
          this.scheduleSave()
        }
        return video
      })
      .finally(() => this.pending.delete(key))
    this.pending.set(key, job)
    return job
  }

  /** Forget clips that are gone from a folder that was just listed. */
  prune(isGone: (videoPath: string) => boolean): void {
    let changed = false
    for (const path of this.entries.keys()) {
      if (isGone(path)) {
        this.entries.delete(path)
        changed = true
      }
    }
    if (changed) this.scheduleSave()
  }

  private async limited<T>(task: () => Promise<T>): Promise<T> {
    if (this.running >= MAX_PROBES) await new Promise<void>(resolve => this.waiting.push(resolve))
    else this.running += 1
    try {
      return await task()
    } finally {
      // Hand the slot straight to the next waiter so the limit holds.
      const next = this.waiting.shift()
      if (next) next()
      else this.running -= 1
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      void this.save()
    }, SAVE_DELAY_MS)
  }

  private async save(): Promise<void> {
    const temporary = `${this.filePath}.tmp`
    try {
      const clips = Object.fromEntries(this.entries)
      await writeFile(temporary, JSON.stringify({ version: FILE_VERSION, clips }), 'utf-8')
      await rename(temporary, this.filePath)
    } catch (error) {
      console.warn('[VideoMetadata] Could not save cache:', error)
    }
  }
}
