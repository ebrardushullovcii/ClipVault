import { existsSync, readFileSync, writeFileSync } from 'fs'

/**
 * Decides whether ClipVault draws with the graphics card, and remembers when that went wrong.
 *
 * Chromium already recovers from a GPU crash inside a session, but it starts every launch with the
 * same driver, and with a bad enough driver it gives up and takes the app down. The record on disk
 * makes the next launch start in software mode instead:
 *  - a launch that never became stable, or had GPU crashes while starting, is a strike; two in a row
 *    turn hardware acceleration off
 *  - repeated GPU crashes inside one session turn it off right away
 * An app update (new Chromium) or turning the setting back on gives the driver a new chance.
 */
export interface GpuRecord {
  version: string
  strikes: number
  pending: boolean
  disabled: boolean
}

export const STABLE_AFTER_MS = 20_000
const MAX_STRIKES = 2
const CRASH_LIMIT = 3
const CRASH_WINDOW_MS = 10 * 60_000

const cleanRecord = (version: string): GpuRecord => ({
  version,
  strikes: 0,
  pending: false,
  disabled: false,
})

/** `raw` is null when there is no record. An unreadable record means the last write was cut short. */
export function resolveGpuRecord(raw: string | null, version: string): GpuRecord {
  if (raw === null) return cleanRecord(version)

  let saved: Partial<GpuRecord>
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') throw new Error('not a record')
    saved = parsed as Partial<GpuRecord>
  } catch {
    saved = { version, pending: true }
  }

  if (saved.version !== version) return cleanRecord(version)
  const strikes = (Number(saved.strikes) || 0) + (saved.pending === true ? 1 : 0)
  return {
    version,
    strikes,
    pending: false,
    disabled: saved.disabled === true || strikes >= MAX_STRIKES,
  }
}

export class GpuMode {
  readonly hardware: boolean
  private record: GpuRecord
  private crashes: number[] = []
  private started = false

  constructor(
    private readonly recordPath: string,
    version: string,
    allowed: boolean
  ) {
    let raw: string | null = null
    try {
      if (existsSync(recordPath)) raw = readFileSync(recordPath, 'utf-8')
    } catch {
      // An unreadable record must not stop the app from opening.
    }
    this.record = resolveGpuRecord(raw, version)
    this.hardware = allowed && !this.record.disabled
  }

  /** True when the driver, not the user, turned hardware acceleration off. */
  get disabledByCrashes(): boolean {
    return this.record.disabled
  }

  /** Call before the first window: from here until markStable() a dead process counts as a strike. */
  begin(): void {
    if (!this.hardware || this.started) return
    this.started = true
    this.save({ pending: true })
  }

  /** The window has been up for STABLE_AFTER_MS, or the user quit normally. */
  settle(stable: boolean): void {
    if (!this.record.pending) return
    if (this.crashes.length > 0) {
      const strikes = this.record.strikes + 1
      this.save({ pending: false, strikes, disabled: strikes >= MAX_STRIKES })
    } else {
      this.save({ pending: false, strikes: stable ? 0 : this.record.strikes })
    }
  }

  crashed(now = Date.now()): void {
    if (!this.hardware) return
    this.crashes = [...this.crashes.filter(time => now - time < CRASH_WINDOW_MS), now]
    if (this.crashes.length >= CRASH_LIMIT && !this.record.disabled) {
      this.save({ pending: false, disabled: true })
    }
  }

  /** The user turned the setting back on. Applies on the next start. */
  retry(): void {
    this.crashes = []
    this.save({ pending: false, strikes: 0, disabled: false })
  }

  private save(change: Partial<GpuRecord>): void {
    this.record = { ...this.record, ...change }
    try {
      // Flushed so the record survives a driver crash that takes Windows down with it.
      writeFileSync(this.recordPath, JSON.stringify(this.record), { flush: true })
    } catch (error) {
      console.warn('[GPU] Could not save graphics state:', error)
    }
  }
}
