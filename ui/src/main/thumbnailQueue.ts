interface Job {
  clipId: string
  path: string
  make: () => Promise<string>
  start: () => void
  result: Promise<string>
}

// After a screenful, service the oldest waiting request. Even during continuous
// scrolling, background work and scrolled-past cards both advance.
const VISIBLE_BURST = 12

export class ThumbnailQueue {
  private active: Job | undefined
  private waiting = new Map<string, Job>()
  private visible: Job[] = []
  private burst = 0

  runningFor(clipId: string): Promise<string> | undefined {
    return this.active?.clipId === clipId ? this.active.result : undefined
  }

  enqueue(
    clipId: string,
    path: string,
    requested: boolean,
    make: () => Promise<string>,
    forceRefresh = false
  ): Promise<string> {
    let job = this.waiting.get(path)
    // An active writer may still be decoding the pre-trim file. Queue one
    // replacement behind it and let later requests promote that replacement.
    if (!job && !forceRefresh && this.active?.path === path) return this.active.result
    if (!job) {
      let start!: () => void
      const result = new Promise<void>(resolve => {
        start = resolve
      })
        .then(() => job!.make())
        .finally(() => {
          this.active = undefined
          this.advance()
        })
      job = { path, clipId, make, start, result }
      this.waiting.set(path, job)
    } else if (forceRefresh) {
      job.make = make
    }
    if (requested) {
      // A card coming back into view promotes its job without starting a second writer.
      const index = this.visible.indexOf(job)
      if (index >= 0) this.visible.splice(index, 1)
      this.visible.push(job)
    }
    this.advance()
    return job.result
  }

  private advance(): void {
    if (this.active) return
    if (this.visible.length && this.burst < VISIBLE_BURST) {
      this.active = this.visible.pop()
      this.burst++
    } else {
      this.active = this.waiting.values().next().value
      this.burst = 0
      if (this.active) {
        const index = this.visible.indexOf(this.active)
        if (index >= 0) this.visible.splice(index, 1)
      }
    }
    if (!this.active) return
    this.waiting.delete(this.active.path)
    this.active.start()
  }
}
