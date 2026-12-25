import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from 'react'
import { pictureCutMs } from '../../main/clipCut'
import type { ClipInfo } from '../types/electron'
import type { useThumbnails } from './useThumbnails'
import type { useVideoMetadata } from './useVideoMetadata'

type Refresh = { timer?: ReturnType<typeof setTimeout> }

// The first watcher event is immediate. Group bursts (including asynchronous
// getClip replies) by filename so we filter, sort and render once per batch.
const BATCH_MS = 100

export function useClipEvents(
  setClips: Dispatch<SetStateAction<ClipInfo[]>>,
  generateThumbnail: ReturnType<typeof useThumbnails>['generateThumbnail'],
  fetchMetadata: ReturnType<typeof useVideoMetadata>['fetchMetadata']
) {
  const changes = useRef(new Map<string, ClipInfo | null>())
  const refreshes = useRef(new Map<string, Refresh>())
  // A file can be removed and re-created under the same name before a
  // multi-clip delete completes. Only an actual re-add overrides that delete.
  const readded = useRef<Set<string> | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>()

  const flush = useCallback(() => {
    timer.current = undefined
    if (readded.current || !changes.current.size) return
    const batch = changes.current
    changes.current = new Map()
    setClips(prev => {
      const remaining = new Map(batch)
      const kept: ClipInfo[] = []
      let changed = false
      for (const clip of prev) {
        const next = remaining.get(clip.filename)
        if (next === undefined) kept.push(clip)
        else {
          remaining.delete(clip.filename)
          if (next) kept.push(next)
          changed = true
        }
      }
      const added = [...remaining.values()].filter((clip): clip is ClipInfo => !!clip)
      return added.length ? [...added.reverse(), ...kept] : changed ? kept : prev
    })
  }, [setClips])

  useEffect(() => {
    const pending = refreshes.current
    const report = (filename: string, clip: ClipInfo | null) => {
      changes.current.set(filename, clip)
      if (timer.current || readded.current) return
      flush()
      timer.current = setTimeout(flush, BATCH_MS)
    }

    const cancel = (filename: string) => {
      clearTimeout(pending.get(filename)?.timer)
      pending.delete(filename)
    }

    const refresh = (filename: string, trimmed: boolean) => {
      const request: Refresh = {}
      pending.set(filename, request)
      const load = async (attempt: number) => {
        const clip = await window.electronAPI.getClip(filename.slice(0, -4)).catch(error => {
          console.error('[Library] Failed to refresh clip:', error)
          return null
        })
        // Ignore stale replies after removal, replacement or unmount.
        if (pending.get(filename) !== request) return
        if (clip && clip.size > 0) {
          pending.delete(filename)
          report(filename, clip)
          // Bulk imports are background work until a visible card asks for them.
          void generateThumbnail(clip.id, clip.path, pictureCutMs(clip.metadata), true, trimmed)
          void fetchMetadata(clip.id, clip.path, true)
        } else if (attempt < 2) {
          request.timer = setTimeout(() => void load(attempt + 1), 1000)
        } else pending.delete(filename)
      }
      void load(0)
    }

    const unsubscribeNew = window.electronAPI.on('clips:new', (data: unknown) => {
      const { filename, path } = data as { filename: string; path: string }
      if (pending.has(filename)) return
      if (changes.current.get(filename) === null) readded.current?.add(filename)
      const now = new Date().toISOString()
      report(filename, {
        id: filename.slice(0, -4),
        filename,
        path,
        size: 0,
        createdAt: now,
        modifiedAt: now,
        metadata: null,
      })
      refresh(filename, false)
    })
    const unsubscribeRemoved = window.electronAPI.on('clips:removed', (data: unknown) => {
      const { filename } = data as { filename: string }
      cancel(filename)
      readded.current?.delete(filename)
      report(filename, null)
    })
    const unsubscribeTrimmed = window.electronAPI.on('clip:trimmed', (data: unknown) => {
      const { filename } = data as { filename: string }
      cancel(filename)
      refresh(filename, true)
    })

    return () => {
      pending.forEach(request => clearTimeout(request.timer))
      pending.clear()
      clearTimeout(timer.current)
      timer.current = undefined
      changes.current.clear()
      unsubscribeNew?.()
      unsubscribeRemoved?.()
      unsubscribeTrimmed?.()
    }
  }, [flush, generateThumbnail, fetchMetadata])

  const beginDelete = useCallback(() => {
    readded.current = new Set()
    clearTimeout(timer.current)
    timer.current = undefined
  }, [])
  const finishDelete = useCallback(
    (deleted: string[]) => {
      for (const filename of deleted) {
        if (readded.current?.has(filename)) continue
        changes.current.set(filename, null)
        clearTimeout(refreshes.current.get(filename)?.timer)
        refreshes.current.delete(filename)
      }
      readded.current = null
      flush()
    },
    [flush]
  )
  return { beginDelete, finishDelete }
}
