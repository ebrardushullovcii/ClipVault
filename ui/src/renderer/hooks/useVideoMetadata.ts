import { createBatchedCache } from '../utils/batchedCache'
import { useCallback } from 'react'
import type { ClipInfo } from '../types/electron'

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
}

interface MetadataCache {
  [clipId: string]: VideoMetadata | undefined
}

interface UseVideoMetadataReturn {
  metadata: MetadataCache
  fetchMetadata: (
    clipId: string,
    videoPath: string,
    force?: boolean
  ) => Promise<VideoMetadata | undefined>
  seedMetadata: (clips: ClipInfo[]) => void
  formatDuration: (seconds: number) => string
  formatResolution: (width: number, height: number) => string
}

const cache = createBatchedCache<MetadataCache>({})
const pending = new Map<string, symbol>()

export const useVideoMetadata = (): UseVideoMetadataReturn => {
  const metadata = cache.useSnapshot()

  // The clip list already carries what earlier sessions learned, so cards need no request each.
  const seedMetadata = useCallback((clips: ClipInfo[]) => {
    let added = false
    for (const clip of clips) {
      if (clip.video && !cache.values[clip.id]) {
        cache.values[clip.id] = clip.video
        added = true
      }
    }
    if (added) cache.publish(true)
  }, [])

  const fetchMetadata = useCallback(
    async (
      clipId: string,
      videoPath: string,
      force = false
    ): Promise<VideoMetadata | undefined> => {
      if (force && cache.values[clipId]) {
        delete cache.values[clipId]
        cache.publish()
      }
      if (cache.values[clipId]) return cache.values[clipId]
      if (!force && pending.has(clipId)) return undefined

      const request = Symbol()
      pending.set(clipId, request)
      try {
        const videoMetadata = await window.electronAPI.getVideoMetadata(videoPath)
        if (pending.get(clipId) !== request) return undefined
        cache.values[clipId] = videoMetadata
        cache.publish()
        return videoMetadata
      } catch (err) {
        console.error(`[VideoMetadata] Failed to fetch for ${clipId}:`, err)
        return undefined
      } finally {
        if (pending.get(clipId) === request) pending.delete(clipId)
      }
    },
    []
  )

  const formatDuration = (seconds: number): string => {
    const mins = Math.floor(seconds / 60)
    const secs = Math.floor(seconds % 60)
    return `${mins}:${secs.toString().padStart(2, '0')}`
  }

  const formatResolution = (width: number, height: number): string => {
    if (width >= 3840 && height >= 2160) return '4K'
    if (width >= 1920 && height >= 1080) return '1080p'
    if (width >= 1280 && height >= 720) return '720p'
    return `${width}x${height}`
  }

  return {
    metadata,
    fetchMetadata,
    seedMetadata,
    formatDuration,
    formatResolution,
  }
}
