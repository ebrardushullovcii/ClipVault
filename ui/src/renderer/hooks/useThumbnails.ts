import { createBatchedCache } from '../utils/batchedCache'
import { useState, useCallback, useEffect } from 'react'

// The pictures of each clip, by the cut they show. 0 is the beginning of the clip.
interface ThumbnailCache {
  [clipId: string]: { [cutMs: number]: string }
}

interface UseThumbnailsReturn {
  thumbnails: ThumbnailCache
  generateThumbnail: (
    clipId: string,
    videoPath: string,
    cutMs: number,
    refresh?: boolean | 'fromDisk',
    visible?: boolean
  ) => Promise<string | undefined>
  isLoading: boolean
}

const cache = createBatchedCache<ThumbnailCache>({})
const pending = new Map<string, Set<number>>()
const globalFailedSet = new Set<string>()
let initialLoad: Promise<void> | undefined
let initialized = false
const invalidatedDuringLoad = new Set<string>()

async function loadExisting() {
  try {
    const existing = await window.electronAPI.getExistingThumbnails()
    for (const [id, cuts] of Object.entries(existing)) {
      if (!invalidatedDuringLoad.has(id)) cache.values[id] = { ...cuts, ...cache.values[id] }
    }
    cache.publish(true)
  } catch (error) {
    console.error('[Thumbnails] Failed to load existing:', error)
  } finally {
    initialized = true
    invalidatedDuringLoad.clear()
  }
}

export const useThumbnails = (): UseThumbnailsReturn => {
  const thumbnails = cache.useSnapshot()
  const [isLoading, setIsLoading] = useState(!initialized)

  useEffect(() => {
    let mounted = true
    initialLoad ??= loadExisting()
    void initialLoad.then(() => {
      if (mounted) setIsLoading(false)
    })
    return () => {
      mounted = false
    }
  }, [])

  const generateThumbnail = useCallback(
    async (
      clipId: string,
      videoPath: string,
      cutMs: number,
      refresh: boolean | 'fromDisk' = false,
      visible = true
    ): Promise<string | undefined> => {
      if (refresh) {
        if (!initialized) invalidatedDuringLoad.add(clipId)
        pending.delete(clipId)
        if (cache.values[clipId]) {
          delete cache.values[clipId]
          cache.publish(visible)
        }
      }
      const cached = cache.values[clipId]?.[cutMs]
      if (cached) return cached

      const cuts = pending.get(clipId) ?? new Set<number>()
      if (cuts.has(cutMs)) {
        // A card coming back on screen promotes its pending job.
        if (visible)
          void window.electronAPI.generateThumbnail(clipId, videoPath, cutMs).catch(() => {})
        return undefined
      }
      cuts.add(cutMs)
      pending.set(clipId, cuts)
      try {
        const generatedUrl = await window.electronAPI.generateThumbnail(
          clipId,
          videoPath,
          cutMs,
          visible,
          refresh === true
        )
        // A trim invalidates every cut, including requests still in flight.
        if (pending.get(clipId) !== cuts) return undefined
        const url = refresh ? `${generatedUrl}?v=${Date.now()}` : generatedUrl
        cache.values[clipId] = { ...cache.values[clipId], [cutMs]: url }
        globalFailedSet.delete(clipId)
        cache.publish()
        return url
      } catch (err) {
        console.error(`[Thumbnails] Failed to generate for ${clipId}:`, err)
        if (pending.get(clipId) === cuts) globalFailedSet.add(clipId)
        return undefined
      } finally {
        cuts.delete(cutMs)
        if (!cuts.size && pending.get(clipId) === cuts) pending.delete(clipId)
      }
    },
    []
  )

  return { thumbnails, generateThumbnail, isLoading }
}

// Check if a thumbnail has failed and can be retried
export const hasThumbnailFailed = (clipId: string): boolean => {
  return globalFailedSet.has(clipId) && !cache.values[clipId]
}

// Retry a failed thumbnail
export const retryThumbnail = (clipId: string): void => {
  globalFailedSet.delete(clipId)
}
