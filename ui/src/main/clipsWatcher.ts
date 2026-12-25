import { watch, type FSWatcher } from 'fs'
import { readdir, stat } from 'fs/promises'
import { join } from 'path'

// Long enough for a trim's rename swap to finish, so replacing a clip is not a removal.
const SETTLE_MS = 100
// A new clip counts as finished once its size has not changed for this long.
const STABLE_MS = 1000
const POLL_MS = 200

interface ClipsWatcherEvents {
  onAdd: (filename: string) => void
  onRemove: (filename: string) => void
  onError: (error: unknown) => void
}

const isClip = (name: string): boolean => name.endsWith('.mp4') && !name.startsWith('.')

/**
 * Reports finished new clips and removed clips in one folder (not its subfolders).
 * Uses a single OS watch for the folder; a watch per clip costs seconds of CPU in large libraries.
 */
export class ClipsWatcher {
  private watcher: FSWatcher | null = null
  private known = new Map<string, string>()
  private settling = new Set<string>()
  private checks = new Map<string, ReturnType<typeof setTimeout>>()
  private listed: Promise<void>
  private closed = false

  constructor(
    private readonly directory: string,
    private readonly events: ClipsWatcherEvents
  ) {
    try {
      // Watch before listing, so a clip saved in between is not missed.
      this.watcher = watch(directory, (event, filename) => {
        if (filename === null) this.schedule('')
        else if (isClip(filename)) {
          const key = filename.toLowerCase()
          if (event === 'change' && (this.known.has(key) || this.settling.has(key))) return
          this.schedule(filename)
        }
      })
      this.watcher.on('error', error => this.fail(error))
    } catch (error) {
      queueMicrotask(() => this.fail(error))
    }
    this.listed = this.list()
      .then(names => names.forEach(name => this.known.set(name.toLowerCase(), name)))
      .catch(error => this.fail(error))
  }

  close(): void {
    this.closed = true
    this.watcher?.close()
    this.checks.forEach(clearTimeout)
    this.checks.clear()
  }

  private fail(error: unknown): void {
    if (this.closed) return
    this.close()
    this.events.onError(error)
  }

  private async list(): Promise<string[]> {
    return (await readdir(this.directory)).filter(isClip)
  }

  /** An empty name means Windows dropped events: compare the whole folder instead. */
  private schedule(filename: string): void {
    const key = filename.toLowerCase()
    clearTimeout(this.checks.get(key))
    this.checks.set(
      key,
      setTimeout(() => {
        this.checks.delete(key)
        void this.listed
          .then(() => (filename ? this.check(filename) : this.rescan()))
          .catch(error => console.error('[ClipsWatcher] Check failed:', error))
      }, SETTLE_MS)
    )
  }

  private async rescan(): Promise<void> {
    const names = await this.list()
    const present = new Set(names.map(name => name.toLowerCase()))
    const gone = [...this.known.entries()].filter(([key]) => !present.has(key))
    // A clip that is known and still listed has nothing to report, so only the differences are
    // looked at. Looking at every clip was one disk request per clip in the library, each time.
    const added = names.filter(name => {
      const key = name.toLowerCase()
      return !this.known.has(key) && !this.settling.has(key)
    })
    await Promise.all([...added, ...gone.map(([, name]) => name)].map(name => this.check(name)))
  }

  private async sizeOf(filename: string): Promise<number | null> {
    try {
      return (await stat(join(this.directory, filename))).size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  private async check(filename: string): Promise<void> {
    const key = filename.toLowerCase()
    let size = await this.sizeOf(filename)
    if (this.closed) return

    if (size === null) {
      const known = this.known.get(key)
      if (this.known.delete(key)) this.events.onRemove(known ?? filename)
      return
    }
    if (this.known.has(key) || this.settling.has(key)) return

    this.settling.add(key)
    try {
      let stableSince = Date.now()
      while (Date.now() - stableSince < STABLE_MS) {
        await new Promise(resolve => setTimeout(resolve, POLL_MS))
        const next = await this.sizeOf(filename)
        if (this.closed || next === null) return
        if (next !== size) {
          size = next
          stableSince = Date.now()
        }
      }
      this.known.set(key, filename)
    } finally {
      this.settling.delete(key)
    }
    this.events.onAdd(filename)
  }
}
