/**
 * File Cleanup Utility for ClipVault
 * Handles permanent deletion (bypassing recycle bin) and cache management
 */

import { unlink, readdir, lstat, realpath } from 'fs/promises'
import { existsSync } from 'fs'
import { join, basename, dirname, resolve, relative } from 'path'
import { parsePictureFile } from './clipCut'

export const EXPORT_AUTO_DELETE_DEFAULT_DAYS = 7
export const EXPORT_AUTO_DELETE_MIN_DAYS = 1
export const EXPORT_AUTO_DELETE_MAX_DAYS = 365
export const EXPORT_AUTO_DELETE_INTERVAL_MS = 6 * 60 * 60 * 1000
const MS_PER_DAY = 24 * 60 * 60 * 1000

export function normalizeExportAutoDeleteDays(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number.NaN
  if (!Number.isFinite(numeric)) return EXPORT_AUTO_DELETE_DEFAULT_DAYS
  const days = Math.floor(numeric)
  if (days < EXPORT_AUTO_DELETE_MIN_DAYS) return EXPORT_AUTO_DELETE_DEFAULT_DAYS
  if (days > EXPORT_AUTO_DELETE_MAX_DAYS) return EXPORT_AUTO_DELETE_MAX_DAYS
  return days
}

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

export interface CleanupExpiredExportsOptions {
  now?: number
  protectedPaths?: Iterable<string>
  isProtected?: (candidatePaths: readonly string[]) => boolean | Promise<boolean>
  isQuitting?: () => boolean
}

export interface CleanupExpiredExportsResult {
  deletedCount: number
  freedBytes: number
  errors: string[]
}

/**
 * Permanently delete expired shared exports inside `<clipsPath>/exported-clips`.
 * Strictly scoped to direct regular `.mp4` files inside `exported-clips` — never touches
 * full recordings in `<clipsPath>/`, subdirectories, symlinks, junctions, or hardlinks.
 */
export async function cleanupExpiredExports(
  clipsPath: string,
  retentionDays: number,
  options: CleanupExpiredExportsOptions = {}
): Promise<CleanupExpiredExportsResult> {
  const result: CleanupExpiredExportsResult = { deletedCount: 0, freedBytes: 0, errors: [] }
  const isQuitting = options.isQuitting ?? (() => false)

  if (
    typeof clipsPath !== 'string' ||
    !clipsPath.trim() ||
    !Number.isInteger(retentionDays) ||
    retentionDays < EXPORT_AUTO_DELETE_MIN_DAYS ||
    retentionDays > EXPORT_AUTO_DELETE_MAX_DAYS
  ) {
    return result
  }

  const resolvedRoot = resolve(clipsPath)
  const exportedClipsPath = join(resolvedRoot, 'exported-clips')
  if (
    basename(exportedClipsPath) !== 'exported-clips' ||
    relative(resolvedRoot, exportedClipsPath) !== 'exported-clips'
  ) {
    return result
  }

  let dirInfo
  try {
    dirInfo = await lstat(exportedClipsPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result
    result.errors.push(error instanceof Error ? error.message : String(error))
    return result
  }

  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
    result.errors.push('Skipped exported-clips auto-delete: folder is not a regular directory.')
    return result
  }

  let canonicalRoot: string
  let canonicalExportDir: string
  try {
    canonicalRoot = await realpath(resolvedRoot)
    canonicalExportDir = await realpath(exportedClipsPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result
    result.errors.push(error instanceof Error ? error.message : String(error))
    return result
  }

  if (relative(canonicalRoot, canonicalExportDir) !== 'exported-clips') {
    result.errors.push('Skipped exported-clips auto-delete: folder resolves outside the library.')
    return result
  }

  const protectedSet = new Set<string>()
  if (options.protectedPaths) {
    for (const candidate of options.protectedPaths) {
      if (typeof candidate !== 'string' || !candidate.trim()) continue
      const resolvedCandidate = resolve(candidate)
      protectedSet.add(resolvedCandidate.toLowerCase())
      const canonicalCandidate = await realpath(resolvedCandidate).catch(() => null)
      if (canonicalCandidate) protectedSet.add(canonicalCandidate.toLowerCase())
    }
  }

  const now = options.now ?? Date.now()
  const cutoffMs = now - retentionDays * MS_PER_DAY

  let entries
  try {
    entries = await readdir(exportedClipsPath, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result
    result.errors.push(error instanceof Error ? error.message : String(error))
    return result
  }

  for (const entry of entries) {
    if (isQuitting()) return result
    if (!entry.isFile() || entry.isSymbolicLink()) continue
    if (
      !entry.name.toLowerCase().endsWith('.mp4') ||
      entry.name.includes('/') ||
      entry.name.includes('\\')
    ) {
      continue
    }

    const filePath = join(exportedClipsPath, entry.name)
    if (relative(exportedClipsPath, filePath) !== entry.name) continue

    const canonicalFilePath = join(canonicalExportDir, entry.name)
    if (
      protectedSet.has(filePath.toLowerCase()) ||
      protectedSet.has(canonicalFilePath.toLowerCase())
    ) {
      continue
    }

    // Re-verify directory identity right before each deletion so replacing exported-clips
    // with a junction mid-sweep fails closed and can never touch full recordings.
    let currentDirInfo
    let currentCanonicalDir: string
    try {
      currentDirInfo = await lstat(exportedClipsPath)
      currentCanonicalDir = await realpath(exportedClipsPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result
      result.errors.push(error instanceof Error ? error.message : String(error))
      return result
    }
    if (
      !currentDirInfo.isDirectory() ||
      currentDirInfo.isSymbolicLink() ||
      currentCanonicalDir.toLowerCase() !== canonicalExportDir.toLowerCase()
    ) {
      result.errors.push('Aborted exported-clips auto-delete: folder changed during cleanup.')
      return result
    }

    let info
    let verifiedRealPath: string
    try {
      info = await lstat(filePath)
      verifiedRealPath = await realpath(filePath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      result.errors.push(`Failed to stat exported clip ${entry.name}: ${String(error)}`)
      continue
    }

    if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) continue
    if (dirname(verifiedRealPath).toLowerCase() !== canonicalExportDir.toLowerCase()) continue
    if (info.mtimeMs > cutoffMs) continue

    if (
      options.isProtected &&
      (await options.isProtected([filePath, canonicalFilePath, verifiedRealPath]))
    ) {
      continue
    }

    try {
      await unlink(verifiedRealPath)
      result.deletedCount += 1
      result.freedBytes += info.size
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      result.errors.push(`Failed to delete exported clip ${entry.name}: ${String(error)}`)
    }
  }

  if (result.deletedCount > 0) {
    console.log(
      `[Cleanup] Auto-deleted ${result.deletedCount} exported clip(s) older than ${retentionDays} day(s) (${(result.freedBytes / (1024 * 1024)).toFixed(1)} MB freed).`
    )
  }

  return result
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
