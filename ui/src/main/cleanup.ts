/**
 * File Cleanup Utility for ClipVault
 * Handles permanent deletion (bypassing recycle bin) and cache management
 */

import { unlink, readdir } from 'fs/promises'
import { existsSync } from 'fs'
import { join, basename } from 'path'
import { parsePictureFile } from './clipCut'

/**
 * Permanently delete a file (bypasses recycle bin on Windows)
 * Uses Node.js fs.unlink which performs permanent deletion
 */
export async function permanentDelete(filePath: string): Promise<boolean> {
  try {
    if (!existsSync(filePath)) {
      return true // Already deleted
    }

    await unlink(filePath)
    console.log(`[Cleanup] Permanently deleted: ${filePath}`)
    return true
  } catch (error) {
    console.error(`[Cleanup] Failed to delete ${filePath}:`, error)
    return false
  }
}

/**
 * Clean up orphaned cache files (thumbnails/audio for clips that no longer exist)
 * This should be called periodically or on app startup
 */
export async function cleanupOrphanedCache(
  clipsPath: string,
  thumbnailsPath: string,
  prelistedClipFiles?: readonly string[],
  isQuitting: () => boolean = () => false
): Promise<{ deletedCount: number; errors: string[] }> {
  const result = { deletedCount: 0, errors: [] as string[] }

  try {
    // Get list of valid clip IDs from the clips directory
    // Clip IDs are the full filename without .mp4 extension
    // e.g., "VALORANT__2025-10-12__20-52-36.mp4" -> "VALORANT__2025-10-12__20-52-36"
    const clipFiles = prelistedClipFiles ?? (await readdir(clipsPath))
    if (isQuitting()) return result
    const validClipIds = new Set(
      clipFiles.filter(f => f.endsWith('.mp4')).map(f => basename(f, '.mp4').toLowerCase())
    )

    // Clean up orphaned thumbnails
    if (existsSync(thumbnailsPath)) {
      const thumbFiles = await readdir(thumbnailsPath)
      for (const thumbFile of thumbFiles) {
        if (isQuitting()) return result
        const picture = parsePictureFile(thumbFile)
        if (!picture) continue

        if (!validClipIds.has(picture.clipId.toLowerCase())) {
          const thumbPath = join(thumbnailsPath, thumbFile)
          const deleted = await permanentDelete(thumbPath)
          if (deleted) {
            result.deletedCount++
            console.log(`[Cleanup] Deleted orphaned thumbnail: ${thumbFile}`)
          } else {
            result.errors.push(`Failed to delete thumbnail: ${thumbFile}`)
          }
        }
      }
    }

    if (isQuitting()) return result
    // Clean up orphaned audio cache
    const audioCachePath = join(thumbnailsPath, 'audio')
    if (existsSync(audioCachePath)) {
      const audioFiles = await readdir(audioCachePath)
      for (const audioFile of audioFiles) {
        if (isQuitting()) return result
        if (!audioFile.endsWith('.m4a')) continue

        // Extract clip ID from filename like "{clipId}_track1.m4a" .. "{clipId}_track6.m4a"
        // The clip ID contains multiple underscores, so we need to remove only the last part
        const clipId = audioFile.replace(/_track[1-6]\.m4a$/, '')
        if (!validClipIds.has(clipId.toLowerCase())) {
          const audioPath = join(audioCachePath, audioFile)
          const deleted = await permanentDelete(audioPath)
          if (deleted) {
            result.deletedCount++
            console.log(`[Cleanup] Deleted orphaned audio cache: ${audioFile}`)
          } else {
            result.errors.push(`Failed to delete audio cache: ${audioFile}`)
          }
        }
      }
    }

    console.log(`[Cleanup] Orphaned cache cleanup complete. Deleted ${result.deletedCount} files.`)
    return result
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error)
    console.error('[Cleanup] Error during orphaned cache cleanup:', error)
    result.errors.push(errorMsg)
    return result
  }
}
