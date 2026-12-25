import { watch, type FSWatcher } from 'fs'
import { readdir, stat } from 'fs/promises'
import { basename, isAbsolute, join } from 'path'

// Long enough for a trim's rename swap to finish, so replacing a clip is not a removal.
const SETTLE_MS = 100
// A new clip counts as finished once its size has not changed for this long.
const STABLE_MS = 1000
const POLL_MS = 200
const RETRY_MS = 500
const MAX_RETRY_MS = 30_000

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
  private initialized = false
  private retry?: ReturnType<typeof setTimeout>
  private retryDelay = RETRY_MS

  constructor(
    private readonly directory: string,
    private readonly events: ClipsWatcherEvents
  ) {
    this.listed = this.connect()
  }

  private async connect(): Promise<void> {
    let watcher: FSWatcher
    try {
      // Watch before listing, so a clip saved in between is not missed.
      watcher = watch(this.directory, (event, filename) => {
        if (this.watcher !== watcher) return
        // On Windows a deleted directory can emit its own absolute path continuously.
        // A debounced check would never fire. Release the handle on the first event.
        if (filename && isAbsolute(filename)) {
          this.fail(new Error(`Clips directory is no longer available: ${this.directory}`))
        } else if (!filename || filename === basename(this.directory)) {
          this.schedule('')
        } else if (isClip(filename)) {
          const key = filename.toLowerCase()
          if (event === 'change' && (this.known.has(key) || this.settling.has(key))) return
          this.schedule(filename)
        }
      })
    } catch (error) {
      // Keep constructor errors asynchronous for callers registering a new watcher.
      await Promise.resolve()
      this.fail(error)
      return
    }
    this.watcher = watcher
    watcher.on('error', error => {
      if (this.watcher === watcher) this.fail(error)
    })
    if (this.initialized) {
      // Reconcile changes during the outage against the last successful listing.
      this.schedule('')
      return
    }
    try {
      const names = await this.list()
      if (this.watcher !== watcher) return
      names.forEach(name => this.known.set(name.toLowerCase(), name))
      this.initialized = true
      this.retryDelay = RETRY_MS
    } catch (error) {
      if (this.watcher === watcher) this.fail(error)
    }
  }

  close(): void {
    this.closed = true
    clearTimeout(this.retry)
    this.disconnect()
  }

  private disconnect(): void {
    this.watcher?.close()
    this.watcher = null
    this.checks.forEach(clearTimeout)
    this.checks.clear()
    this.settling = new Set()
  }

  private fail(error: unknown): void {
    if (this.closed || this.retry) return
    this.disconnect()
    const delay = this.retryDelay
    this.retryDelay = Math.min(delay * 2, MAX_RETRY_MS)
    this.retry = setTimeout(() => {
      this.retry = undefined
      this.listed = this.connect()
    }, delay)
    // Report once per outage, even when a drive stays disconnected for hours.
    if (delay === RETRY_MS) this.events.onError(error)
  }

  private async list(): Promise<string[]> {
    return (await readdir(this.directory)).filter(isClip)
  }

  /** An empty name means Windows dropped events: compare the whole folder instead. */
  private schedule(filename: string): void {
    const key = filename.toLowerCase()
    if (!filename && this.checks.has(key)) return
    const watcher = this.watcher
    clearTimeout(this.checks.get(key))
    this.checks.set(
      key,
      setTimeout(() => {
        this.checks.delete(key)
        void this.listed
          .then(() => {
            if (this.watcher !== watcher) return
            return filename ? this.check(filename) : this.rescan()
          })
          .catch(error => console.error('[ClipsWatcher] Check failed:', error))
      }, SETTLE_MS)
    )
  }

  private async rescan(): Promise<void> {
    const watcher = this.watcher
    let names: string[]
    try {
      names = await this.list()
    } catch (error) {
      if (this.watcher === watcher) this.fail(error)
      return
    }
    if (this.watcher !== watcher) return
    this.retryDelay = RETRY_MS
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
    const watcher = this.watcher
    if (!watcher) return
    let size = await this.sizeOf(filename)
    if (this.watcher !== watcher) return

    if (size === null) {
      const known = this.known.get(key)
      if (this.known.delete(key)) this.events.onRemove(known ?? filename)
      return
    }
    if (this.known.has(key) || this.settling.has(key)) return

    const settling = this.settling
    settling.add(key)
    try {
      let stableSince = Date.now()
      while (Date.now() - stableSince < STABLE_MS) {
        await new Promise(resolve => setTimeout(resolve, POLL_MS))
        if (this.watcher !== watcher) return
        const next = await this.sizeOf(filename)
        if (this.watcher !== watcher || next === null) return
        if (next !== size) {
          size = next
          stableSince = Date.now()
        }
      }
      this.known.set(key, filename)
    } finally {
      settling.delete(key)
    }
    this.events.onAdd(filename)
  }
}
